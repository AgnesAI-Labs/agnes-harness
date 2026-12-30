import { isDeepStrictEqual as equal } from 'node:util'
import {
  type CuaProvider,
  digest,
  type InteractionConstraints,
  interactionPlan,
  isInputRelease,
  isMode,
  MethodError,
  macScreenshotReviewMs,
  type NativeChannel,
  type RuntimePorts,
  type SendEvidence,
} from '@agnes/cua'
import {
  actionDescription,
  actionSchema,
  type CuaCapabilities,
  type CuaOperation,
  operationKind,
  snapshotOperation,
} from '@agnes/cua/protocol'
import type { Call, Connection, LaunchSpec, Mode } from '@agnes/cua-contract'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import { readOptions } from '../read-options.js'
import type { desktopApproval } from './desktop-approval.js'
import { editContent } from './input.js'
import { bindService, type Prepared } from './service-binding.js'

type Report = Parameters<ActionReviewPort['prepare']>[4]
type Stage = Parameters<ReturnType<ActionReviewPort['invocation']>['invoke']>[3]
type Send = Parameters<NonNullable<RuntimePorts['around']>>[4]
type SampleOperation = { invoke(send: () => ReturnType<Send>): ReturnType<Send> }

// The optional fixture owns its evidence, display text and local confirmation.
// An observation alone cannot present or approve an outward action.
export interface SampleReview {
  readonly requiredMode: Mode
  prepare(
    op: CuaOperation,
    source: NonNullable<Parameters<ActionReviewPort['prepare']>[3]>,
  ):
    | (SampleOperation & { present?: never; approve?: never })
    | (SampleOperation & {
        present: NonNullable<ActionReviewPort['present']>
        evidence: SendEvidence
        summary(revision: string): string
        approve(decisionId: string | undefined, signal: AbortSignal): Promise<void>
      })
    | undefined
}

export interface MethodDevice {
  systemInput?(): boolean
  owner: Call
  target: LaunchSpec
  identity: string
  connection?: Connection
  discovery?(imageInput?: boolean): CuaCapabilities
  clipboard?(): boolean
  mode: Mode
  selected?: boolean
  bundle?: string
  strongIdentity?: boolean
  signedLaunch?: boolean
  sample?: SampleReview
  presentEdit?: ReturnType<typeof desktopApproval>['releasePresenter']
  epoch: number
  revision(): number
  current(): boolean
  label: string
  authorize(op: CuaOperation, id: ActionReviewCall, signal: AbortSignal): Promise<void | 'empty' | 'existing'>
  resolveAction?: NativeChannel['resolveAction']
  invoke(
    op: CuaOperation,
    id: ActionReviewCall,
    operationId: string,
    signal: AbortSignal,
    send?: Send,
    stage?: Stage,
    turnSignal?: AbortSignal,
    offerFocus?: boolean,
  ): Promise<unknown>
}
function check(value: unknown): asserts value {
  if (!value) throw Error('STALE_REVIEW')
}

export type Constraints = (id: ActionReviewCall) => InteractionConstraints
type Task = { seq: number; policy: string; current: InteractionConstraints; limits: InteractionConstraints }

export function interactionScope(limits: InteractionConstraints = {}) {
  const deniedEffects = limits.deniedEffects ?? []
  return {
    maxWay: limits.maxWay ?? 'focus',
    deniedEffects,
    allowActivation: !deniedEffects.includes('activate'),
    allowWindowRestore: !deniedEffects.includes('restoreWindow'),
    allowUnhide: !deniedEffects.includes('show'),
    allowClipboard: limits.maxWay !== 'background' && !deniedEffects.includes('paste'),
    allowSemanticHover: limits.allowSemanticHover !== false,
  }
}
export type ReplayTarget = Pick<MethodDevice, 'identity' | 'bundle'> & Pick<LaunchSpec, 'device' | 'desktop'>

// Window IDs, handles and selectors can change across observations and reconnects.
// Only a separately authenticated application on this desktop proves independence.
function replayTarget(device: MethodDevice): ReplayTarget | undefined {
  if (
    !device.selected ||
    !device.strongIdentity ||
    !device.signedLaunch ||
    !/^[a-f0-9]{64}$/u.test(device.identity)
  )
    return
  return {
    device: device.target.device,
    desktop: device.target.desktop,
    identity: device.identity,
    ...(device.bundle && { bundle: device.bundle.toLowerCase() }),
  }
}

export class ReviewScope {
  task?: Task
  inFlight = false
  isolated = false
  sampleUsed = false
  readonly pending = new Set<ReplayTarget | undefined>()

  overlaps(target?: ReplayTarget | Pick<ReplayTarget, 'identity' | 'bundle'>) {
    if (this.pending.size >= 256) return true
    for (const prior of this.pending) {
      if (
        !prior ||
        !target ||
        prior.identity === target.identity ||
        (prior.bundle && prior.bundle === target.bundle?.toLowerCase())
      )
        return true
      if ('desktop' in target && (prior.device !== target.device || prior.desktop !== target.desktop))
        return true
    }
    return false
  }
}

function blocked(scope: ReviewScope, op: CuaOperation, target: ReplayTarget | undefined, sample: boolean) {
  if (scope.isolated) return 'INPUT_ISOLATED'
  if (scope.inFlight) return 'RESOURCE_BUSY'
  // The diagnostic fixture has exactly one outward effect. A reworded prompt or
  // a different interaction on the same control cannot authorize a second send.
  if (!isInputRelease(op) && ((sample && scope.sampleUsed) || scope.overlaps(target)))
    return 'VERIFY_REQUIRED'
}

// A fresh review is possible only for a technical failure known to precede dispatch.
// Do not infer non-delivery from an error code or trust arbitrary provider details.
function unsent(error: unknown, r: Prepared) {
  if (!(error instanceof MethodError) || !r.ready || !r.effectId) return false
  if (
    ![
      'TIMEOUT',
      'USER_BUSY',
      'DESKTOP_QUEUE_TIMEOUT',
      'UNSUPPORTED',
      'STALE_TARGET',
      'WINDOW_NOT_EXPOSED',
      'WINDOW_UNAVAILABLE',
      'WINDOW_CHANGED',
      'STALE_SNAPSHOT',
      'BACKGROUND_RESTORE_UNAVAILABLE',
    ].includes(error.code)
  )
    return false
  const details = Object.getOwnPropertyDescriptor(error, 'details')?.value
  const connection = r.device.connection?.peer?.connection
  return (
    !!connection &&
    Object.isFrozen(details) &&
    equal(details, {
      connection,
      operationId: r.ready.operationId,
      epoch: r.ready.cancelEpoch,
      actionId: r.ready.actionId,
      effectId: r.effectId,
      dispatched: false,
    })
  )
}

// Rewording the same input cannot grant a wider policy. A fresh input can
// replace it. Replacing the scope invalidates pending sibling reviews.
function bindTask(scope: ReviewScope, seq: number, policy: string, current: InteractionConstraints) {
  const previous = scope.task
  if (!Number.isSafeInteger(seq) || seq <= 0 || !policy || (previous && seq < previous.seq)) return
  if (previous?.seq === seq && previous.policy === policy && equal(previous.current, current)) return previous
  const prior = previous?.seq === seq ? previous.limits : undefined
  const deniedEffects = Object.freeze([
    ...new Set([...(prior?.deniedEffects ?? []), ...(current.deniedEffects ?? [])]),
  ])
  const limits: InteractionConstraints = Object.freeze({
    ...(prior?.maxWay || current.maxWay
      ? { maxWay: prior?.maxWay === 'background' || current.maxWay === 'background' ? 'background' : 'focus' }
      : {}),
    allowReopen: current.allowReopen === true && prior?.allowReopen !== false,
    allowSemanticHover: current.allowSemanticHover !== false && prior?.allowSemanticHover !== false,
    deniedEffects,
  })
  scope.task = { seq, policy, current: structuredClone(current), limits }
  return scope.task
}

function fieldReceipt(r: Prepared, result: unknown) {
  if (
    r.device.target.platform !== 'darwin' ||
    r.op.method !== 'setValue' ||
    r.ready?.kind !== 'write' ||
    !result ||
    typeof result !== 'object' ||
    !('dispatched' in result) ||
    result.dispatched !== true
  )
    return
  const { windowId, value } = r.op.params
  if (
    windowId &&
    typeof value === 'string' &&
    value.length <= 253 &&
    /^https:\/\/(?:[a-z0-9-]+\.)+[a-z]{2,63}\/?#?$/.test(value)
  ) {
    return {
      operation: r.ready.operationId,
      address: value,
      window: windowId,
      revision: r.revision,
      until: performance.now() + 30000,
    }
  }
}

export function methodReview(
  identity: Pick<ActionReviewPort, 'instanceId' | 'integrity' | 'generation'>,
  scope: ReviewScope,
  open: (
    id: ActionReviewCall,
    op: CuaOperation,
    signal: AbortSignal,
    report: Report,
    sourceSeq: number,
  ) => Promise<MethodDevice>,
  current: () => boolean,
  platform: LaunchSpec['platform'],
  actionCatalog?: CuaProvider['actionCatalog'],
  constraints?: Constraints,
): ActionReviewPort & { close(): Promise<void> } {
  const viewOptions = readOptions(platform)
  let active: Prepared | undefined
  // One short-lived receipt per bound connection. No arbitrary draft text.
  let recent: ReturnType<typeof fieldReceipt>
  let runtime: ReturnType<typeof bindService> | undefined
  let busy = false
  function live() {
    const r = active
    check(
      r &&
        equal(r.id, r.reviewedId) &&
        scope.task === r.task &&
        (!constraints || equal(r.task.current, constraints(r.id))),
    )
    check(equal(r.target, replayTarget(r.device)))
    check(r.mode === r.device.mode && r.mode === r.device.owner.permissionMode)
    if (r.decision) check(r.decision.expires > Date.now())
    check(
      current() && r.device.current() && r.device.revision() === r.revision && performance.now() < r.deadline,
    )
    return r
  }
  function bound() {
    check(runtime)
    return runtime.review
  }
  return {
    async close() {
      active = undefined
      await runtime?.service.close()
    },
    ...identity,
    textModelDescription: () => actionDescription('text', viewOptions),
    textModelParameters: () => actionSchema('text', viewOptions),
    async prepare(id, input, signal, source, report) {
      if (
        !current() ||
        busy ||
        id.generation !== identity.generation ||
        id.name !== 'computer_use' ||
        !source
      )
        return { kind: 'deny', code: 'NOT_CURRENT' }
      // A replacement attempt retires the old scope even if rejected locally.
      active = undefined
      busy = true
      try {
        signal.throwIfAborted()
        const op = snapshotOperation(input, id.imageInput ? 'vision' : 'text', viewOptions)
        const reviewedId = { ...id }
        const seq = source.seq
        const task = bindTask(scope, seq, reviewedId.policyHash, constraints?.(id) ?? {})
        if (!task) return { kind: 'deny', code: 'STALE_REVIEW' }
        const { limits } = task
        const kind = operationKind(op.method)
        if (kind === 'write' && scope.isolated) return { kind: 'deny', code: 'INPUT_ISOLATED' }
        if (kind === 'write' && scope.inFlight) return { kind: 'deny', code: 'RESOURCE_BUSY' }
        const body = editContent(op, source)
        if (body === false) return { kind: 'deny', code: 'INVALID_REQUEST' }
        const sourceHash = digest(source)
        const request = digest(op)
        const device = await open(id, op, signal, report, seq)
        if ('useSystemInput' in op.params && (!device.systemInput?.() || limits.maxWay))
          throw Error('INVALID_REQUEST')
        const mode = device.mode
        check(scope.task === task && device.target.platform === platform)
        check(isMode(mode) && mode === device.owner.permissionMode)
        const target = replayTarget(device)
        const refusal = kind === 'write' && blocked(scope, op, target, !!device.sample)
        if (refusal) return { kind: 'deny', code: refusal }
        const sample = device.sample?.requiredMode === mode ? device.sample.prepare(op, source) : undefined
        if (
          device.sample &&
          kind === 'write' &&
          !sample?.present &&
          !(op.method === 'getApp' && device.selected && op.params.selector === 'selected')
        )
          return { kind: 'deny', code: 'UNVERIFIED' }
        const plan = interactionPlan(
          op,
          platform,
          device.connection?.device?.capabilities.features ?? [],
          limits,
        )
        if (!plan) return { kind: 'deny', code: 'BLOCKED' }
        if (mode === 'step' && op.method === 'launchApp') await report?.('waiting', device.label, true)
        const revision = device.revision()
        const enter = platform === 'darwin' && op.method === 'pressKey' && op.params.key === 'Enter'
        const confirmation = enter ? recent : undefined
        if (kind === 'write') recent = undefined
        const access = interactionScope(limits)
        access.allowClipboard &&= device.clipboard?.() === true
        const inventory = await device.authorize(op, id, signal)
        if (inventory === 'existing') plan.reopen = false
        if (
          inventory === 'empty' &&
          plan.reopen &&
          platform === 'darwin' &&
          access.maxWay === 'focus' &&
          access.allowActivation
        )
          plan.way = 'focus'
        if (inventory === 'empty' && !plan.reopen) return { kind: 'deny', code: 'WINDOW_NOT_EXPOSED' }
        signal.throwIfAborted()
        check(current() && device.current() && revision === device.revision() && equal(id, reviewedId))
        check(scope.task === task && device.mode === mode)
        check(sourceHash === digest(source) && digest(input) === request)
        // Keep the review live through a single signed launch and its process receipt.
        const opening = platform === 'darwin' && (op.method === 'getApp' || op.method === 'launchApp')
        // A consumed screenshot is acknowledged at inference completion.
        // Keep its review alive for that receipt, not the image bytes.
        const screenshot = op.method === 'screenshot'
        const reviewMs = opening || plan.reopen || screenshot ? 30_000 : 12_000
        const deadline =
          performance.now() + (screenshot && platform === 'darwin' ? macScreenshotReviewMs : reviewMs)
        active = {
          id,
          reviewedId,
          op,
          revision,
          device,
          sample,
          target,
          task,
          plan,
          mode,
          access,
          scope: digest({
            limits,
            plan,
            mode,
            access,
            id,
            request,
            revision,
            sourceSeq: seq,
            contentSeq: body?.sourceSeq,
            fieldWrite: confirmation?.operation,
            identity: device.identity,
            epoch: device.epoch,
            deadline,
          }),
          ...(confirmation && { confirmation }),
          ...(body && { edit: Object.freeze(body.fields) }),
          ordinary: isInputRelease(op) || (op.method === 'getApp' && device.selected === true),
          deadline,
        }
        runtime ??= bindService(identity, device, live, actionCatalog)
        check(runtime.device === device)
        const ready = await runtime.review.prepare(id, op, signal)
        if (ready.kind === 'access') return { kind: 'deny', code: 'STALE_REVIEW' }
        if (ready.kind !== 'deny') active.ready = ready
        return ready
      } finally {
        busy = false
      }
    },
    async present(id, ready, decision, signal) {
      const r = live()
      check(id === r.id && equal(ready, r.ready))
      if (r.edit) {
        const fields = r.edit
        check(ready.kind === 'write' && ready.localPreview && r.device.presentEdit && !r.decision)
        const present = r.device.presentEdit(
          r.device.owner,
          {
            preview: (_, plan, ticket) => ({ ...ticket, summary: plan.summary, fields }),
          },
          bound(),
          () =>
            active === r &&
            current() &&
            r.device.current() &&
            r.device.revision() === r.revision &&
            performance.now() < r.deadline,
        )
        const ticket = Object.freeze({ ...decision })
        check(Number.isSafeInteger(ticket.expires) && ticket.expires <= Date.parse(ready.expiresAt))
        const clicked = await present(id, ready, ticket, signal)
        return async () => {
          if (live() !== r || r.decision || signal.aborted || !(await clicked())) return false
          if (live() !== r || r.decision || signal.aborted || ticket.expires <= Date.now()) return false
          r.decision = { id: ticket.id, expires: ticket.expires }
          return true
        }
      }
      check(r.sample?.present)
      const clicked = await r.sample.present(id, ready, decision, signal)
      return async () => live() === r && (await clicked()) && live() === r
    },
    recheck: (...args) => bound().recheck(...args),
    commitCheck: (...args) => runtime?.review.commitCheck(...args) ?? false,
    issuePermit: (...args) => bound().issuePermit(...args),
    invocation(token) {
      const invocation = bound().invocation(token)
      return {
        async invoke(toolUseId, input, signal, stage, turnSignal, outputMaxBytes) {
          check(!busy)
          const r = live()
          const write = r.ready?.kind === 'write'
          if (write) {
            const refusal = blocked(scope, r.op, r.target, !!r.device.sample)
            if (refusal) {
              active = undefined
              throw Error(refusal)
            }
            scope.inFlight = true
          }
          busy = true
          r.stage = stage
          r.turnSignal = turnSignal
          r.outputMaxBytes = outputMaxBytes
          try {
            const result = await invocation.invoke(toolUseId, input, signal, stage, turnSignal)
            if (write) recent = fieldReceipt(r, result)
            return result
          } catch (error) {
            if (write && r.attempted && !unsent(error, r)) scope.pending.add(r.target)
            if (error instanceof MethodError && error.code === 'CLEANUP_FAILED') scope.isolated = true
            throw error
          } finally {
            if (r.device.connection?.peer?.inputIsolation?.aborted) scope.isolated = true
            if (r.attempted && r.sample?.approve) scope.sampleUsed = true
            if (write) scope.inFlight = false
            busy = false
            active = undefined
          }
        },
      }
    },
  }
}
