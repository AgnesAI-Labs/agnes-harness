import type { AuthDep } from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { LoopEffectStatus, LoopRequest, LoopToolCall, ToolResult } from '@agnes/extension-api'
import type { InferenceEvent } from '@agnes/protocol'
import { headerEvidence } from '../execution/turn/request-offer.js'
import { freezeContextHistory } from '../request/context-history.js'
import { usesLayeredAssembly } from '../request/context-layers.js'
import { preparedHistory } from '../request/context-send.js'
import type { SessionImpl } from '../step/session.js'
import { readCheckpoint, type SavedCheckpoint } from './checkpoint-read.js'
import { bindDelivery, checkDelivery } from './delivery.js'
import { sessionIdentity } from './scope.js'
import { authorResponse, lateToolResponse } from './tool-response.js'

// All Loop contexts of one live session compete for the same invocation IDs.
const admissions = new WeakMap<object, Map<string, Promise<void>>>()
const EVENT = 'x/core/loop-invocation'
/** Abort a competing dispatch transaction and give its caller the first invocation's response. */
export class ReplayedModelInvocation extends Error {
  constructor(
    private readonly events: readonly InferenceEvent[],
    private readonly check?: () => void,
  ) {
    super('Model invocation already responded')
  }
  *published() {
    for (const event of this.events) {
      this.check?.()
      yield bindDelivery(structuredClone(event), this.check)
    }
  }
}
type Record = SavedCheckpoint & {
  loop: { id: string; version: string }
  invocationId: string
  fingerprint: string
  status: 'may-have-sent' | 'responded'
  publication?: { headerSeq: number; authEpoch?: string; deps?: readonly AuthDep[] }
  result?: ToolResult | readonly InferenceEvent[]
}
export class LoopInvocations {
  constructor(
    private readonly s: SessionImpl,
    private readonly checkpoint: () => SavedCheckpoint,
  ) {}
  async acquire(ids: readonly string[]) {
    const owner = sessionIdentity(this.s)
    let queue = admissions.get(owner)
    if (!queue) {
      queue = new Map()
      admissions.set(owner, queue)
    }
    const previous = ids.map((id) => queue.get(id))
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    for (const id of ids) queue.set(id, promise)
    await Promise.all(previous)
    return () => {
      for (const id of ids) if (queue.get(id) === promise) queue.delete(id)
      resolve()
    }
  }
  private async record(id: string): Promise<Record | undefined> {
    if (!id || id.length > 256)
      throw new CoreError('E_ENVELOPE', 'invocationId must contain 1 to 256 characters')
    const rows = await scanAll((query) => this.s.d.log.scan(query), {
      type: EVENT,
      lane: this.s.lane,
      fromSeq: (this.s.d.log.parent?.boundarySeq ?? 0) + 1,
      toSeq: this.s.lastSeq,
    })
    const event = rows
      .reverse()
      .find(
        (row) =>
          row.origin === 'system' &&
          row.trust === 'trusted' &&
          (row.data as { invocationId?: string }).invocationId === id,
      )
    if (!event) return undefined
    const record = event.data as unknown as Record
    if (record.loop?.id !== this.s.loop.id || record.loop?.version !== this.s.loop.version)
      throw new CoreError('E_RELATION', 'Invocation receipt does not match the pinned loop')
    return record
  }
  private async currentPublication(publication: Record['publication']) {
    if (!publication?.headerSeq) return false
    const history = await freezeContextHistory(this.s)
    if (!history) return false
    const notes = headerEvidence(history, publication.headerSeq)
    if (publication.deps?.length) {
      if (publication.authEpoch !== history.authEpoch) return false
    } else if (!notes?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch))
      return false
    for (const { event } of history.rows.values()) {
      if (
        event.seq > publication.headerSeq &&
        event.type === 'user/message' &&
        event.origin === 'principal' &&
        event.trust === 'trusted'
      )
        return false
    }
    const inbox = this.s.latest('inbox') as { items?: unknown[] } | undefined
    history.check()
    if (inbox?.items?.length) return false
    const inputStamp = this.s.admittedInputStamp
    return () => {
      history.checkReplayRead(publication.deps ?? history.deps)
      if (this.s.admittedInputStamp !== inputStamp)
        throw new CoreError('E_ENVELOPE', 'The saved publication expired.')
    }
  }
  private readonly sentRequests = new WeakMap<LoopRequest, number>()
  sent(request: LoopRequest, headerSeq: number) {
    this.sentRequests.set(request, headerSeq)
  }
  async sealSelection(
    call: LoopToolCall & { toolUseId: string },
    modelInvocationId: string,
    headerSeq?: number,
  ) {
    if (!usesLayeredAssembly(this.s) || !headerSeq) return
    await this.s.d.log.append([
      this.s.ev(
        'x/core/loop-selection',
        {
          modelInvocationId,
          toolUseId: call.toolUseId,
          digest: sha256Hex(canonicalJson([call.name, call.args])),
        },
        { ignorable: true, sourceEventSeqs: [headerSeq] },
      ),
    ])
  }

  async source(call: LoopToolCall & { toolUseId?: string }, chooseFrom?: LoopRequest) {
    if (!this.s.d.log.contextIdentity) return
    if (!usesLayeredAssembly(this.s)) {
      const history = await freezeContextHistory(this.s)
      if (!history) throw new CoreError('E_ENVELOPE', 'Missing tool invocation authority')
      return {
        deps: history.deps,
        authEpoch: history.authEpoch,
        ...(this.s.turn?.lastHeaderSeq ? { headerSeq: this.s.turn.lastHeaderSeq } : {}),
      }
    }
    if (chooseFrom && Object.hasOwn(call, 'toolUseId'))
      throw new CoreError('E_ENVELOPE', 'Model selections require their own original request.')
    const history = await freezeContextHistory(this.s)
    if (!history) throw new CoreError('E_ENVELOPE', 'Missing tool selection history')
    const digest = sha256Hex(canonicalJson([call.name, call.args]))
    const headers = new Set<number>()
    const effects = new Map<string, string>()
    const responses = new Map<number, string>()
    const matched: number[] = []
    const turn = this.s.op()?.meta.turn
    for (const { event, origin } of history.rows.values()) {
      if (
        origin.incarnation !== history.incarnation ||
        event.origin !== 'system' ||
        event.trust !== 'trusted'
      )
        continue
      if (event.type === 'x/core/loop-effect') {
        const link = event.data as { effectId?: string; invocationId?: string }
        if (link.effectId && link.invocationId) effects.set(link.effectId, link.invocationId)
      }
      const seq = event.sourceEventSeqs?.[0]
      if (!seq) continue
      if (event.type === 'request/sent' && event.sourceEventSeqs?.[1] === seq + 1) {
        const intent = history.rows.get(seq + 1)?.event
        const response =
          intent?.type === 'effect/intent' && effects.get((intent.data as { effectId: string }).effectId)
        if (response) responses.set(seq, response)
      }
      if (event.type === 'request/sent' && headerEvidence(history, seq)?.some((d) => d.turn === turn))
        headers.add(seq)
      if (
        event.type === 'x/core/loop-selection' &&
        responses.has(seq) &&
        responses.get(seq) === (event.data as { modelInvocationId?: string }).modelInvocationId &&
        (!call.toolUseId || (event.data as { toolUseId?: string }).toolUseId === call.toolUseId) &&
        (event.data as { digest: string }).digest === digest
      )
        matched.push(seq)
    }
    const headerSeq = chooseFrom
      ? this.sentRequests.get(chooseFrom)
      : matched.length === 1
        ? matched[0]
        : undefined
    if (!headerSeq || !headers.has(headerSeq))
      throw new CoreError('E_ENVELOPE', 'Tool selection requires one original request')
    return { headerSeq, deps: history.deps, authEpoch: history.authEpoch }
  }

  private async readableTool(id: string) {
    const history = await freezeContextHistory(this.s)
    if (!history) return false
    for (const { event, origin } of history.rows.values()) {
      if (
        origin.incarnation !== history.incarnation ||
        event.type !== 'x/core/loop-effect' ||
        event.trust !== 'trusted' ||
        event.origin !== 'system'
      )
        continue
      const link = event.data as {
        invocationId?: string
        toolUseId?: string
        readDeps?: AuthDep[]
        authEpoch?: string
      }
      if (link.invocationId !== id || !link.toolUseId || !link.readDeps?.length) continue
      const call = history.rows.get(event.seq - 1)?.event
      if (
        call?.type !== 'tool/call' ||
        call.origin !== 'model' ||
        call.trust !== 'trusted' ||
        (call.data as { toolUseId: string }).toolUseId !== link.toolUseId
      )
        return false
      if (
        (link.authEpoch !== undefined && link.authEpoch !== history.authEpoch) ||
        (usesLayeredAssembly(this.s)
          ? !headerEvidence(history, call.sourceEventSeqs?.[0])?.some(
              (d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch,
            )
          : !link.authEpoch)
      )
        return false
      const deps = link.readDeps
      return () => history.checkReplayRead(deps)
    }
    return false
  }

  async status(id: string): Promise<LoopEffectStatus> {
    const row = await this.record(id)
    if (!row) return { status: 'not-sent', invocationId: id }
    if (!this.s.d.log.contextIdentity) return this.recover(id, row)
    const withheld = { status: 'may-have-sent' as const, invocationId: id, checkpoint: null }
    try {
      const result = await this.recover(id, row)
      if (result.status === 'not-sent') return result
      const history = row.checkpoint ? await freezeContextHistory(this.s) : undefined
      const check =
        result.status === 'responded'
          ? Array.isArray(result.result)
            ? await this.currentPublication(row.publication)
            : await this.readableTool(id)
          : undefined
      if (result.status === 'responded') {
        if (!check) return withheld
        check()
        bindDelivery(result.result, check)
      }
      const checkpoint = readCheckpoint(this.s, history, row)
      return bindDelivery({ ...result, checkpoint }, () => {
        if (check) check()
        checkDelivery(checkpoint)
      })
    } catch {
      return withheld
    }
  }

  async deliverTool(id: string, result: ToolResult): Promise<ToolResult> {
    if (!this.s.d.log.contextIdentity) return result
    try {
      const check = await this.readableTool(id)
      if (check) {
        check()
        return bindDelivery(result, check)
      }
    } catch {
      // The call can have settled while its body became unreadable.
    }
    return { isError: true, content: [{ type: 'text', text: 'Tool response is no longer readable.' }] }
  }

  private async recover(id: string, row: Record): Promise<LoopEffectStatus> {
    if (row.status === 'responded' && row.result !== undefined)
      return {
        status: 'responded',
        invocationId: id,
        checkpoint: row.checkpoint,
        result: structuredClone(row.result),
      }
    // A process can die after Core committed a tool response but before the driver's receipt.
    // Associate the public id with that call in its original transaction, then recover the result.
    const links = await scanAll((query) => this.s.d.log.scan(query), {
      type: 'x/core/loop-effect',
      lane: this.s.lane,
      fromSeq: (this.s.d.log.parent?.boundarySeq ?? 0) + 1,
      toSeq: this.s.lastSeq,
    })
    const link = links
      .reverse()
      .find(
        (event) =>
          event.origin === 'system' &&
          event.trust === 'trusted' &&
          (event.data as { invocationId?: string }).invocationId === id,
      )
    const toolUseId = (link?.data as { toolUseId?: string } | undefined)?.toolUseId
    if (toolUseId) {
      const late = await lateToolResponse(this.s, toolUseId)
      if (late) return { status: 'responded', invocationId: id, checkpoint: row.checkpoint, result: late }
      const results = await scanAll((query) => this.s.d.log.scan(query), {
        type: 'tool/result',
        lane: this.s.lane,
        fromSeq: (this.s.d.log.parent?.boundarySeq ?? 0) + 1,
        toSeq: this.s.lastSeq,
      })
      const result = results
        .reverse()
        .find((event) => (event.data as { toolUseId?: string }).toolUseId === toolUseId)
      if (result) {
        const saved = await authorResponse(this.s, result, toolUseId)
        if (saved)
          return {
            status: 'responded',
            invocationId: id,
            checkpoint: row.checkpoint,
            result: structuredClone(saved),
          }
        const data = result.data as {
          content: ToolResult['content']
          isError?: boolean
          code?: string
          structured?: unknown
        }
        // A recovery placeholder is uncertainty, not a real response from the external tool.
        if (data.code !== 'TOOL_OUTCOME_UNKNOWN')
          return {
            status: 'responded',
            invocationId: id,
            checkpoint: row.checkpoint,
            result: structuredClone({
              content: data.content,
              ...(data.code === 'UNATTENDED_APPROVAL_REFUSED'
                ? { details: { code: data.code, reason: 'no-approver' } }
                : {}),
              ...(data.structured === undefined ? {} : { structured: data.structured }),
              ...(data.isError === undefined ? {} : { isError: data.isError }),
            }),
          }
      }
    }
    if (toolUseId) {
      const markers = await scanAll((q) => this.s.d.log.scan(q), {
        type: 'x/core/deferred-job',
        lane: this.s.lane,
        fromSeq: (this.s.d.log.parent?.boundarySeq ?? 0) + 1,
        toSeq: this.s.lastSeq,
      })
      const marker = markers.find((event) => (event.data as { toolUseId: string }).toolUseId === toolUseId)
      if (marker?.origin === 'system' && marker.trust === 'trusted') {
        const jobId = (marker.data as { jobId: string }).jobId
        const result = { content: [], deferred: { jobId } }
        return { status: 'responded', invocationId: id, checkpoint: row.checkpoint, result }
      }
    }

    return { status: 'may-have-sent', invocationId: id, checkpoint: row.checkpoint }
  }
  async toolUseId(id: string): Promise<string | undefined> {
    await this.record(id)
    const links = await scanAll((query) => this.s.d.log.scan(query), {
      type: 'x/core/loop-effect',
      lane: this.s.lane,
      fromSeq: (this.s.d.log.parent?.boundarySeq ?? 0) + 1,
      toSeq: this.s.lastSeq,
    })
    return (
      links
        .reverse()
        .find(
          (row) =>
            row.origin === 'system' &&
            row.trust === 'trusted' &&
            (row.data as { invocationId?: string }).invocationId === id,
        )?.data as { toolUseId?: string } | undefined
    )?.toolUseId
  }
  /** Whether `id` has a receipt for exactly this input; none, or one for another input, is false. */
  async recordedFor(id: string, input: unknown): Promise<boolean> {
    return (await this.record(id))?.fingerprint === sha256Hex(canonicalJson(input))
  }
  /** Whether `id` has a receipt for exactly this input; a receipt for another input is refused. */
  async claimedFor(id: string, input: unknown): Promise<boolean> {
    const previous = await this.record(id)
    if (previous && previous.fingerprint !== sha256Hex(canonicalJson(input)))
      throw new CoreError('E_RELATION', 'invocationId was reused for a different operation')
    return previous !== undefined
  }
  async settleTool(id: string, result: ToolResult): Promise<void> {
    const previous = await this.record(id)
    if (!previous) throw new CoreError('E_RELATION', 'Approval invocation is missing')
    await this.s.d.log.append([
      this.s.ev(
        EVENT,
        {
          ...previous,
          status: 'responded',
          ...this.checkpoint(),
          result,
        },
        { ignorable: true },
      ),
    ])
  }
  async awaitingApproval(toolUseId: string): Promise<boolean> {
    return [...this.s.state.registers.decisionStates.values()].some(
      ({ value }) =>
        value.request.owner === 'core/tool-permission' &&
        value.request.sourcePackage === '@agnes/core' &&
        value.request.operationId === toolUseId &&
        !value.consumption &&
        !value.invalidation &&
        (!value.result || value.result.reason === 'answered'),
    )
  }

  private async replay(
    id: string,
    input: unknown,
  ): Promise<ToolResult | readonly InferenceEvent[] | undefined> {
    if (!(await this.claimedFor(id, input))) return undefined
    const recovered = await this.status(id)
    if (recovered.status !== 'responded')
      throw new CoreError('E_RELATION', 'Invocation may have been sent; reconcile its effect before replay', {
        invocationId: id,
      })
    return recovered.result
  }

  async checkModelReplay(id: string, input: unknown): Promise<void> {
    if (!(await this.claimedFor(id, input))) return
    const row = await this.record(id)
    if (row?.status !== 'responded' || !Array.isArray(row.result))
      throw new CoreError('E_RELATION', 'Invocation may have been sent; reconcile its effect before replay', {
        invocationId: id,
      })
    if (!this.s.d.log.contextIdentity) throw new ReplayedModelInvocation(row.result)
    const check = await this.currentPublication(row.publication)
    if (!check) throw new CoreError('E_RELATION', 'The saved publication expired.')
    throw new ReplayedModelInvocation(row.result, check)
  }

  claimEvent(id: string, input: unknown) {
    return this.s.ev(
      EVENT,
      {
        loop: this.s.loop,
        invocationId: id,
        fingerprint: sha256Hex(canonicalJson(input)),
        status: 'may-have-sent',
        ...this.checkpoint(),
      },
      { ignorable: true },
    )
  }

  admission(id: string, input: unknown) {
    return {
      event: this.claimEvent(id, input),
      beforeCommit: async () => {
        if (await this.claimedFor(id, input))
          throw new CoreError('E_RELATION', 'Tool invocation was recorded concurrently')
      },
    }
  }
  async claim(id: string, input: unknown): Promise<ToolResult | readonly InferenceEvent[] | undefined> {
    return this.s.locked(async () => {
      const cached = await this.replay(id, input)
      if (cached === undefined) await this.s.d.log.append([this.claimEvent(id, input)])
      return cached
    })
  }
  async settle(
    id: string,
    input: unknown,
    result: ToolResult | readonly InferenceEvent[],
    headerSeq?: number,
    prepared?: object,
  ): Promise<void> {
    const history = prepared && preparedHistory(prepared)
    await this.s.d.log.append([
      this.s.ev(
        EVENT,
        {
          loop: this.s.loop,
          invocationId: id,
          fingerprint: sha256Hex(canonicalJson(input)),
          ...(Array.isArray(result) && headerSeq && history
            ? { publication: { headerSeq, authEpoch: history.authEpoch, deps: history.deps } }
            : {}),
          status: 'responded',
          ...this.checkpoint(),
          result,
        },
        { ignorable: true },
      ),
    ])
  }
  async run<T extends ToolResult | readonly InferenceEvent[]>(
    id: string,
    input: unknown,
    invoke: (admitted: () => void) => Promise<T>,
  ): Promise<T> {
    const release = await this.acquire([id])
    try {
      const cached = await this.replay(id, input)
      if (cached !== undefined) return cached as T
      const result = await invoke(release)
      await this.settle(id, input, result)
      return result
    } finally {
      release()
    }
  }
}
