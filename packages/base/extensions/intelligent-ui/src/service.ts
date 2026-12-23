import { createHash } from 'node:crypto'
import type { IntelligentUiInstance, IntelligentUiServicePorts } from '@agnes/intelligent-ui-contract'
import type { DeferredInvocationReceipt } from '@agnes/plugin-runtime/deferred-contract'
import {
  jcs,
  rpcError,
  type UiActionParams as UiActionInput,
  type UiActionReceipt,
  type UiRefusal,
  type UiSurfaceRecord,
  uiDataBinding,
  validateAgainst,
} from '@agnes/protocol'
import {
  UiActionParams,
  UiArtifactFileData,
  type UiArtifactStatus,
  UiCloseParams,
  UiReadParams,
  UiRefreshParams,
  UiRenderParams,
  UiUpdateParams,
  X_AGNES_UI_LIMITS,
} from '@agnes/protocol/gen/intelligent-ui'
import { scanOwnUiEvents, uiCursorMac, uiSerial } from '../../../src/intelligent-ui-runtime.js'
import { rejectLiveSurfaceLimit, rejectUiSource } from './input-rejection.js'
import {
  type ActionRecord,
  advanceUiState,
  applyUiEvent,
  initialUiState,
  UI_OWNER,
  type UiState,
} from './state.js'
import { bindArguments, bounded, json, validateSurface, validateUiParameters } from './validation.js'

const unfinished = (record: ActionRecord) =>
  ['received', 'executing', 'pending-approval'].includes(record.receipt.status)
const terminal = (record: ActionRecord) => ['rejected', 'succeeded', 'failed'].includes(record.receipt.status)
const stale = (closed = false, revision?: number): UiRefusal => ({
  reason: closed ? 'closed' : 'stale',
  code: closed ? 'UI_CLOSED' : 'UI_STALE',
  message: 'data changed, please re-confirm',
  ...(revision ? { currentRevision: revision } : {}),
})
const invalid = (message: string): UiRefusal => ({
  reason: 'invalid',
  code: 'UI_INVALID',
  message: message.slice(0, 1024),
})
const unauthorized = (): UiRefusal => ({
  reason: 'unauthorized',
  code: 'UI_UNAUTHORIZED',
  message: 'The declared tool was denied by the existing tool policy.',
})
/** Absent or non-integer watermark would let a future cursor through the ceiling check. */
const requireSeq = (seq: number): number => {
  if (!Number.isSafeInteger(seq) || seq < 0) throw rpcError('CAPABILITY_DENIED')
  return seq
}
export function createIntelligentUiService(ports: IntelligentUiServicePorts): IntelligentUiInstance {
  const { binding, capabilities: cap, ledger, input } = ports
  const session = binding.session
  const owner = binding.owner
  if (!session || !ledger || !input || !cap?.queue) throw rpcError('CAPABILITY_DENIED')
  const { serial, secret } = uiSerial(ports)
  // Each grant owns its cache. A new bind has no proof it can resume this ledger's history.
  let checkpoint: { through: number; value: UiState } | undefined
  const state = async (through?: number) => {
    binding.signal.throwIfAborted()
    const live = requireSeq(ports.lastSeq)
    through ??= live
    if (checkpoint && live < checkpoint.through) checkpoint = undefined
    if (checkpoint?.through === through) return checkpoint.value
    const value = initialUiState()
    const complete = await scanOwnUiEvents(ledger, through, (row) => applyUiEvent(value, row))
    binding.signal.throwIfAborted()
    if (complete && (!checkpoint || through >= checkpoint.through)) checkpoint = { through, value }
    return value
  }
  const append = async (name: string, value: unknown, sourceSeq?: number) => {
    const data = json(value)
    const payload =
      sourceSeq && data && typeof data === 'object' && !Array.isArray(data) ? { ...data, sourceSeq } : data
    const seq = await ledger.appendOwn(name, payload)
    // A contiguous acknowledged append proves the whole delta. Gaps require reading the ledger.
    if (owner === UI_OWNER && checkpoint && seq === checkpoint.through + 1)
      checkpoint = { through: seq, value: advanceUiState(checkpoint.value, name, seq, payload) }
    return seq
  }
  const boundSession = (id: string) => {
    if (id !== session.key) throw rpcError('CAPABILITY_DENIED')
  }
  const blocked = (value: UiState, id: string) =>
    Object.values(value.actions).some(
      (action) =>
        action.request.surfaceId === id && (unfinished(action) || action.receipt.failure?.outcomeUnknown),
    )
  const openSurfaceIds = (value: UiState) =>
    Object.values(value.surfaces)
      .filter((item) => item.status === 'open')
      .map((item) => item.surface.id)
  const present = async (
    surface: UiSurfaceRecord['surface'],
    signal: AbortSignal,
    purpose: 'read' | 'write' | 'refresh' | 'action',
    ids: readonly string[],
    action?: UiActionInput,
  ) => {
    if (!Object.values(surface.data).some((item) => uiDataBinding(item))) return undefined
    if (!cap.resolveSources) throw rpcError('CAPABILITY_DENIED')
    const view = await cap.resolveSources({
      purpose,
      surface: structuredClone(surface),
      openSurfaceIds: ids,
      signal,
      ...(action ? { action: structuredClone(action) } : {}),
    })
    for (const fact of view.audits) await append(fact.name, fact.data)
    return view
  }
  const artifacts = async (surface: UiSurfaceRecord['surface'], signal: AbortSignal) => {
    const statuses: Record<string, UiArtifactStatus> = {}
    for (const component of surface.components) {
      if ('fallback' in component || component.kind !== 'artifact-file') continue
      signal.throwIfAborted()
      const file = validateAgainst<UiArtifactFileData>(UiArtifactFileData, surface.data[component.dataKey])
      let status: UiArtifactStatus = 'unavailable'
      try {
        status = !file.ok
          ? 'identity_mismatch'
          : cap.checkArtifact
            ? await cap.checkArtifact(file.value.artifact, signal)
            : 'unavailable'
      } catch {
        signal.throwIfAborted()
      }
      signal.throwIfAborted()
      statuses[component.id] = status
      if (status !== 'available')
        rejectUiSource(
          `UI_ARTIFACT_${status.toUpperCase()}` as import('./input-rejection.js').UiArtifactFailure,
        )
    }
    return Object.keys(statuses).length ? { artifacts: statuses } : {}
  }
  const delivery = async (record: ActionRecord, signal: AbortSignal) => {
    if (!terminal(record) || record.deliveredSeq) return
    const receipt = record.receipt
    if (record.invocation?.tool === 'ui_submit' && receipt.status === 'succeeded') {
      const latest = await state(),
        surface = latest.surfaces[record.request.surfaceId]
      if (surface?.status === 'open')
        await storeSurface('surface.closed', { ...surface, status: 'closed' }, latest, 'submitted')
    }
    const latest = await state()
    const action = latest.surfaces[record.request.surfaceId]?.surface.actions.find(
      (value) => value.id === record.request.actionId,
    )
    const operation =
      record.invocation?.tool === 'ui_submit' || action?.tool === 'ui_submit' ? 'submit' : 'action'
    const args = record.invocation?.args
    const answers = args && typeof args === 'object' && !Array.isArray(args) ? args.answers : undefined
    const fields =
      answers && typeof answers === 'object' && !Array.isArray(answers)
        ? Object.keys(answers)
            .slice(0, 32)
            .filter(Boolean)
            .map((key) => key.slice(0, 128))
        : []
    const deferred = record.invocation ? await cap.queue.read(record.invocation.id, signal) : null
    const inboxSeq = await input.deliver(
      `ui-result:${receipt.commandId}`,
      {
        type: 'action-result',
        summary: `UI ${operation} ${receipt.status}: ${action?.label ?? record.request.actionId}`,
        data: json({
          ...receipt,
          ...(record.invocation
            ? { invocation: deferred?.invocation ?? { ...record.invocation, sourceSeq: record.receivedSeq } }
            : {}),
          ...(deferred?.result ? { result: deferred.result } : {}),
          ...(deferred?.error ? { error: deferred.error } : {}),
          ...(record.invocation?.tool === 'ui_submit' && receipt.status === 'succeeded'
            ? { submitted: record.invocation.args }
            : {}),
        }),
        presentation: {
          kind: 'ui-action',
          operation,
          status:
            receipt.status === 'succeeded'
              ? 'succeeded'
              : receipt.status === 'rejected'
                ? 'rejected'
                : 'failed',
          label: action?.label ?? record.request.actionId,
          fields,
        },
      },
      signal,
    )
    await append(
      'action.delivered',
      { commandId: receipt.commandId, receiptSeq: receipt.seq, inboxSeq },
      receipt.seq,
    )
  }
  const queue = async (record: ActionRecord, signal: AbortSignal) => {
    if (record.invocation && unfinished(record)) {
      try {
        await cap.queue.enqueue(
          structuredClone({ ...record.invocation, sourceSeq: record.receivedSeq }),
          signal,
        )
      } catch {
        signal.throwIfAborted()
        // A failed wake after admission must keep the original queued invocation executable.
        const admitted = await cap.queue.read(record.invocation.id, signal)
        if (
          admitted &&
          jcs(admitted.invocation) === jcs({ ...record.invocation, sourceSeq: record.receivedSeq })
        )
          return
        await append(
          'action.failed',
          {
            commandId: record.request.commandId,
            receipt: {
              ...record.receipt,
              status: 'failed',
              failure: {
                code: 'UI_NOT_DISPATCHED',
                message: 'Invocation admission failed before dispatch',
                retryable: true,
                outcomeUnknown: false,
              },
            },
          },
          record.receipt.seq,
        )
        await delivery((await state()).actions[record.request.commandId]!, signal)
      }
    }
  }
  const recover = async (signal: AbortSignal) => {
    // Producer callbacks have their own serialization; do not notify while holding this serial lock.
    const through = requireSeq(ports.lastSeq)
    const value = await state(through)
    for (const record of Object.values(value.actions)) {
      if (record.receipt.status === 'received') {
        if (record.invocation) await queue(record, signal)
        else await refusal(record, record.refusalPending ?? invalid('Interrupted action validation'), signal)
      }
      if (terminal(record)) await delivery(record, signal)
    }
    // Every repair appends, so this fold is still current while the session stays at `through`.
    return { through, value }
  }
  const storeSurface = async (name: string, record: UiSurfaceRecord, value: UiState, reason?: string) => {
    // Projection byte budget includes current snapshots and a bounded receipt page.
    const surfaces = { ...value.surfaces, [record.surface.id]: record }
    bounded(
      Object.fromEntries(Object.entries(surfaces).filter(([, item]) => item.status === 'open')),
      X_AGNES_UI_LIMITS.projectionBytes - 65536,
      20,
    )
    await append(name, { record, ...(reason ? { reason } : {}) }, record.updatedSeq || undefined)
    return structuredClone((await state()).surfaces[record.surface.id]!)
  }
  const refusal = async (record: ActionRecord, reason: UiRefusal, signal: AbortSignal) => {
    const received = record.receivedSeq ? record : { ...record, refusalPending: reason }
    const receivedSeq = received.receivedSeq || (await append('action.received', { record: received }))
    const receipt = { ...record.receipt, status: 'rejected', refusal: reason }
    await append('action.rejected', { record: { ...received, receivedSeq, receipt } }, receivedSeq)
    const persisted = (await state()).actions[record.request.commandId]!
    await delivery(persisted, signal)
    return structuredClone(persisted.receipt)
  }
  const changed = (receipt: DeferredInvocationReceipt, signal: AbortSignal) =>
    serial(async () => {
      signal.throwIfAborted()
      const value = await state()
      const record = Object.values(value.actions).find(
        (item) => item.receipt.invocationId === receipt.invocation.id,
      )
      if (
        !record ||
        !record.invocation ||
        jcs({ ...record.invocation, sourceSeq: record.receivedSeq }) !== jcs(receipt.invocation)
      )
        throw new Error('Unbound UI invocation receipt')
      if (receipt.state === 'queued') return
      if (record.deferredSeq === receipt.seq || terminal(record)) {
        await delivery(record, signal)
        return
      }
      const text = receipt.result?.content
        .filter((item) => item.type === 'text')
        .map((item) => (item as { text: string }).text)
        .join('\n')
        .slice(0, 4096)
      const denied =
        receipt.state === 'failed' &&
        [
          'CAPABILITY_DENIED',
          'HOOK_DENIED',
          'AUTHZ_DENIED',
          'POLICY_DENIED',
          'POLICY_HARD_BLOCKED',
          'APPROVAL_REJECTED',
          'APPROVAL_TIMEOUT',
          'APPROVAL_UNAVAILABLE',
          'SANDBOX_UNAVAILABLE',
          'E_FS_DENIED',
        ].includes(receipt.error?.code ?? '')
      const next: UiActionReceipt = {
        ...record.receipt,
        status: denied ? 'rejected' : receipt.state,
        ...(receipt.approvalId ? { approvalId: receipt.approvalId } : {}),
        ...(receipt.resultSeq ? { resultSeq: receipt.resultSeq } : {}),
        ...(text ? { summary: text } : {}),
        ...(denied ? { refusal: unauthorized() } : receipt.error ? { failure: receipt.error } : {}),
      }
      if (denied) {
        await append(
          'action.rejected',
          { record: { ...record, deferredSeq: receipt.seq, receipt: next } },
          record.receipt.seq,
        )
      } else
        await append(
          `action.${next.status}`,
          { commandId: record.request.commandId, deferredSeq: receipt.seq, receipt: next },
          record.receipt.seq,
        )
      await delivery((await state()).actions[record.request.commandId]!, signal)
    })
  return {
    submittedInput: (toolUseId, args, signal) =>
      serial(async () => {
        signal.throwIfAborted()
        const id = await cap.invocationId(toolUseId)
        const record = Object.values((await state()).actions).find((item) => item.invocation?.id === id)
        if (
          !record?.invocation ||
          record.invocation.tool !== 'ui_submit' ||
          record.receipt.status !== 'executing' ||
          jcs(record.invocation.args) !== jcs(args)
        )
          throw rpcError('CAPABILITY_DENIED', { reason: 'An authenticated surface submission is required' })
        // Return only the originally admitted data. Model-origin calls cannot mint human replies.
        return structuredClone(record.invocation.args)
      }),
    render: (input, signal) =>
      serial(async () => {
        signal.throwIfAborted()
        validateUiParameters(UiRenderParams, input)
        input = structuredClone(input)
        validateSurface(input.surface, cap)
        const value = await state(),
          old = value.surfaces[input.surface.id]
        if (old || input.surface.revision !== 1) throw rpcError('SEMANTIC_REJECTED', { code: 'UI_STALE' })
        if (
          Object.values(value.surfaces).filter((item) => item.status === 'open').length >=
          X_AGNES_UI_LIMITS.liveSurfaces
        )
          rejectLiveSurfaceLimit()
        const view = await present(input.surface, signal, 'write', openSurfaceIds(value))
        if (view && !view.ok) rejectUiSource(view.code)
        const checked = await artifacts(view?.surface ?? input.surface, signal)
        const stored = await storeSurface(
          'surface.opened',
          {
            surface: input.surface,
            status: 'open',
            createdSeq: 0,
            updatedSeq: 0,
            owner,
            lane: session.lane,
            taskId: cap.taskId(),
          },
          value,
        )
        return { ...stored, ...checked }
      }),
    update: (input, signal) =>
      serial(async () => {
        signal.throwIfAborted()
        validateUiParameters(UiUpdateParams, input)
        input = structuredClone(input)
        validateSurface(input.surface, cap)
        const value = await state(),
          old = value.surfaces[input.surfaceId]
        if (
          !old ||
          old.status !== 'open' ||
          old.surface.revision !== input.expectedRevision ||
          input.surface.id !== input.surfaceId ||
          input.surface.revision !== input.expectedRevision + 1
        )
          throw rpcError('SEMANTIC_REJECTED', { code: 'UI_STALE' })
        if (blocked(value, input.surfaceId)) throw rpcError('SEMANTIC_REJECTED', { code: 'UI_BUSY' })
        const view = await present(input.surface, signal, 'write', openSurfaceIds(value))
        if (view && !view.ok) rejectUiSource(view.code)
        const checked = await artifacts(view?.surface ?? input.surface, signal)
        return {
          ...(await storeSurface('surface.updated', { ...old, surface: input.surface }, value)),
          ...checked,
        }
      }),
    close: (input, signal) =>
      serial(async () => {
        signal.throwIfAborted()
        validateUiParameters(UiCloseParams, input)
        const value = await state(),
          old = value.surfaces[input.surfaceId]
        if (!old || old.surface.revision !== input.expectedRevision)
          throw rpcError('SEMANTIC_REJECTED', { code: 'UI_STALE' })
        if (old.status === 'closed') {
          cap.dropSources?.(input.surfaceId)
          return structuredClone(old)
        }
        if (blocked(value, input.surfaceId)) throw rpcError('SEMANTIC_REJECTED', { code: 'UI_BUSY' })
        cap.dropSources?.(input.surfaceId)
        return storeSurface('surface.closed', { ...old, status: 'closed' }, value, input.reason)
      }),
    action: (input, actor, signal) =>
      serial(async () => {
        signal.throwIfAborted()
        const admittedActor = cap.authenticatedActor
        if (!admittedActor || jcs(admittedActor) !== jcs(actor)) throw rpcError('CAPABILITY_DENIED')
        bounded(input, X_AGNES_UI_LIMITS.actionBytes)
        if (!validateAgainst(UiActionParams, input).ok) throw rpcError('INVALID_PARAMS')
        boundSession(input.sessionId)
        const request = structuredClone(input),
          value = await state(),
          old = value.actions[request.commandId]
        if (old) {
          if (jcs(old.request) !== jcs(request) || jcs(old.actor) !== jcs(actor))
            throw rpcError('SEMANTIC_REJECTED', { code: 'UI_COMMAND_CONFLICT', reason: 'duplicate' })
          await queue(old, signal)
          await delivery(old, signal)
          return { ...structuredClone((await state()).actions[request.commandId]!.receipt), duplicate: true }
        }
        const recent = Object.values(value.actions).filter((item) => item.receivedAt > ports.now() - 60000)
        if (
          recent.length >= X_AGNES_UI_LIMITS.newCommandsPerMinute ||
          Object.values(value.actions).filter(unfinished).length >=
            X_AGNES_UI_LIMITS.pendingCommandsPerSession
        )
          throw rpcError('OVERLOADED', { code: 'UI_RATE_LIMIT', retryAfterMs: 60000 })
        const record: ActionRecord = {
          request,
          actor: structuredClone(actor),
          receivedAt: ports.now(),
          receivedSeq: 0,
          receipt: {
            sessionId: request.sessionId,
            surfaceId: request.surfaceId,
            revision: request.revision,
            actionId: request.actionId,
            commandId: request.commandId,
            status: 'received',
            seq: 1,
            duplicate: false,
            ...(request.retryOf ? { retryOf: request.retryOf } : {}),
          },
        }
        const surface = value.surfaces[request.surfaceId]
        if (!surface || surface.surface.revision !== request.revision || surface.status === 'closed')
          return refusal(record, stale(surface?.status === 'closed', surface?.surface.revision), signal)
        if (!cap.supportsDeferredInvocations || surface.owner !== owner || surface.lane !== session.lane)
          return refusal(record, unauthorized(), signal)
        if (request.retryOf) {
          const prior = value.actions[request.retryOf]
          if (
            !prior ||
            prior.receipt.status !== 'failed' ||
            !prior.receipt.failure?.retryable ||
            prior.receipt.failure.outcomeUnknown ||
            prior.request.surfaceId !== request.surfaceId ||
            prior.request.actionId !== request.actionId ||
            Object.values(value.actions).some((item) => item.request.retryOf === request.retryOf)
          )
            return refusal(record, invalid('Original action cannot be retried'), signal)
        }
        if (blocked(value, request.surfaceId))
          throw rpcError('OVERLOADED', { code: 'UI_BUSY', reason: 'surface has an unfinished action' })
        const view = await present(surface.surface, signal, 'action', openSurfaceIds(value), request)
        if (view && !view.ok) {
          if (view.code === 'UI_STALE') return refusal(record, stale(false, surface.surface.revision), signal)
          throw rpcError('SEMANTIC_REJECTED', { code: view.code })
        }
        let args: ReturnType<typeof bindArguments>
        try {
          args = bindArguments(view?.surface ?? surface.surface, request, cap, surface.surface)
        } catch (error) {
          return refusal(
            record,
            invalid(error instanceof Error ? error.message : 'Invalid UI action'),
            signal,
          )
        }
        const action = surface.surface.actions.find((item) => item.id === request.actionId)!
        const id =
          'ui:' +
          createHash('sha256')
            .update(
              jcs({ surfaceId: request.surfaceId, revision: request.revision, commandId: request.commandId }),
            )
            .digest('hex')
        record.taskId = surface.taskId
        record.surfaceSeq = surface.updatedSeq
        record.receipt.invocationId = id
        record.invocation = {
          id,
          sessionKey: session.key,
          lane: session.lane,
          source: owner,
          sourceSeq: 1,
          actor: record.actor,
          tool: action.tool,
          args,
        }
        await append('action.received', { record }, surface.updatedSeq)
        const persisted = (await state()).actions[request.commandId]!
        if (request.retryOf)
          await append(
            'action.retried',
            { commandId: request.commandId, retryOf: request.retryOf },
            persisted.receivedSeq,
          )
        await queue(persisted, signal)
        return structuredClone((await state()).actions[request.commandId]!.receipt)
      }),
    read: async (input, signal) => {
      if (!validateAgainst(UiReadParams, input).ok) throw rpcError('INVALID_PARAMS')
      boundSession(input.sessionId)
      const recovered = await serial(() => recover(signal))
      await cap.queue.notify(signal)
      return serial(async () => {
        signal.throwIfAborted()
        const filter = createHash('sha256')
          .update(
            jcs({
              surfaceId: input.surfaceId ?? null,
              commandId: input.commandId ?? null,
              limit: input.limit ?? 16,
            }),
          )
          .digest('hex')
        const latest = requireSeq(ports.lastSeq)
        let watermark = latest,
          offset = 0,
          expires = ports.now() + 60000
        if (input.cursor) {
          const [body, signature, extra] = input.cursor.split('.')
          if (!body || !signature || extra || uiCursorMac(secret, body) !== signature)
            throw rpcError('INVALID_PARAMS', { reason: 'UI cursor invalid' })
          const cursor = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as {
            w: number
            o: number
            e: number
            f: string
          }
          if (
            !Number.isSafeInteger(cursor.w) ||
            cursor.w < 0 ||
            cursor.w > latest ||
            !Number.isSafeInteger(cursor.o) ||
            cursor.o < 1 ||
            !Number.isSafeInteger(cursor.e) ||
            cursor.e <= ports.now() ||
            cursor.f !== filter
          )
            throw rpcError('INVALID_PARAMS', { reason: 'UI cursor expired or filter changed' })
          watermark = cursor.w
          offset = cursor.o
          expires = cursor.e
        }
        const value =
            recovered.through === latest && watermark === latest ? recovered.value : await state(watermark),
          all = Object.values(value.surfaces)
            .filter((item) =>
              input.surfaceId ? item.surface.id === input.surfaceId : item.status === 'open',
            )
            .sort((a, b) => a.createdSeq - b.createdSeq)
        const limit = input.limit ?? 16,
          page = all.slice(offset, offset + limit),
          ids = openSurfaceIds(value),
          surfaces: UiSurfaceRecord[] = []
        for (const record of page) {
          const view = await present(record.surface, signal, 'read', ids)
          if (view && !view.ok) throw rpcError('SEMANTIC_REJECTED', { code: view.code })
          surfaces.push(view ? { ...record, surface: view.surface, sources: view.sources } : record)
        }
        // One bounded receipt page per snapshot, never duplicated on subsequent surface pages.
        const actions = offset
          ? []
          : Object.values(value.actions)
              .filter(
                (item) =>
                  (!input.commandId || item.request.commandId === input.commandId) &&
                  (!input.surfaceId || item.request.surfaceId === input.surfaceId),
              )
              .sort((a, b) => Number(unfinished(b)) - Number(unfinished(a)) || b.receipt.seq - a.receipt.seq)
              .slice(0, 64)
              .map((item) => item.receipt)
        while (Buffer.byteLength(JSON.stringify(actions)) > 64512 && actions.length) actions.pop()
        const next =
          offset + limit < all.length
            ? Buffer.from(jcs({ w: watermark, o: offset + limit, e: expires, f: filter })).toString(
                'base64url',
              )
            : undefined
        const result = {
          sessionId: session.key,
          lastSeq: watermark,
          surfaces,
          actions,
          ...(next ? { nextCursor: next + '.' + uiCursorMac(secret, next) } : {}),
        }
        bounded(result, X_AGNES_UI_LIMITS.projectionBytes, 20)
        return structuredClone(result)
      })
    },
    refresh: (input, signal) =>
      serial(async () => {
        signal.throwIfAborted()
        if (!validateAgainst(UiRefreshParams, input).ok) throw rpcError('INVALID_PARAMS')
        boundSession(input.sessionId)
        const value = await state(),
          old = value.surfaces[input.surfaceId]
        if (!old || old.status !== 'open') throw rpcError('SEMANTIC_REJECTED', { code: 'UI_CLOSED' })
        if (blocked(value, input.surfaceId)) throw rpcError('SEMANTIC_REJECTED', { code: 'UI_BUSY' })
        const view = await present(old.surface, signal, 'refresh', openSurfaceIds(value))
        if (view && !view.ok) throw rpcError('SEMANTIC_REJECTED', { code: view.code })
        return structuredClone(view ? { ...old, surface: view.surface, sources: view.sources } : old)
      }),
    validate: async (invocation, signal) => {
      signal.throwIfAborted()
      if (!cap.supportsDeferredInvocations) throw new Error('Pinned Loop does not drain deferred invocations')
      const value = await state(),
        record = Object.values(value.actions).find((item) => item.receipt.invocationId === invocation.id)
      if (
        !record?.invocation ||
        !unfinished(record) ||
        jcs({ ...record.invocation, sourceSeq: record.receivedSeq }) !== jcs(invocation)
      )
        throw new Error('UI invocation is not bound to its durable request')
      const surface = value.surfaces[record.request.surfaceId]
      if (
        !surface ||
        surface.taskId !== record.taskId ||
        surface.updatedSeq !== record.surfaceSeq ||
        surface.status !== 'open' ||
        surface.surface.revision !== record.request.revision
      )
        throw new Error('UI invocation validation is stale')
      const view = await present(surface.surface, signal, 'action', openSurfaceIds(value), record.request)
      if (
        (view && !view.ok) ||
        jcs(bindArguments(view?.surface ?? surface.surface, record.request, cap, surface.surface)) !==
          jcs(invocation.args)
      )
        throw new Error('UI invocation validation is stale')
    },
    changed,
  }
}
