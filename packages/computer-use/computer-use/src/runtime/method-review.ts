import { isDeepStrictEqual as equal } from 'node:util'
import {
  type CuaProvider,
  digest,
  interactionLimits,
  MethodError,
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
import type { Call, Connection, LaunchSpec } from '@agnes/cua-contract'
import type { ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import { readOptions } from '../read-options.js'
import type { desktopApproval } from './desktop-approval.js'
import { submissionRequest, textBody } from './input.js'
import { bindService, type Prepared } from './service-binding.js'

type Report = Parameters<ActionReviewPort['prepare']>[4]
type Stage = Parameters<ReturnType<ActionReviewPort['invocation']>['invoke']>[3]
type Send = Parameters<NonNullable<RuntimePorts['around']>>[4]
type SampleOperation = { invoke(send: () => ReturnType<Send>): ReturnType<Send> }

// The optional fixture owns its evidence, display text and local confirmation.
// An observation alone cannot present or approve an outward action.
export interface SampleReview {
  isStandaloneProbe(
    id: ActionReviewCall,
    source: NonNullable<Parameters<ActionReviewPort['prepare']>[3]>,
  ): boolean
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
  owner: Call
  target: LaunchSpec
  identity: string
  connection?: Connection
  discovery?(imageInput?: boolean): CuaCapabilities
  clipboard?(): boolean
  mode: 'app' | 'step'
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
  authorize(op: CuaOperation, id: ActionReviewCall, signal: AbortSignal): Promise<void>
  resolveAction?: NativeChannel['resolveAction']
  invoke(
    op: CuaOperation,
    id: ActionReviewCall,
    operationId: string,
    signal: AbortSignal,
    send?: Send,
    stage?: Stage,
    turnSignal?: AbortSignal,
  ): Promise<unknown>
}
function check(value: unknown): asserts value {
  if (!value) throw Error('STALE_REVIEW')
}

type Limits = ReturnType<typeof interactionLimits>
type Task = { seq: number; policy: string; sourceDigest: string; limits: Limits }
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

function releasing(op: CuaOperation) {
  return (op.method === 'toggleMouse' || op.method === 'sendKeyEvent') && op.params.direction === 'up'
}

function blocked(scope: ReviewScope, op: CuaOperation, target: ReplayTarget | undefined, sample: boolean) {
  if (scope.isolated) return 'INPUT_ISOLATED'
  if (scope.inFlight) return 'RESOURCE_BUSY'
  // The diagnostic fixture has exactly one outward effect. A reworded prompt or
  // a different interaction on the same control cannot authorize a second send.
  if (!releasing(op) && ((sample && scope.sampleUsed) || scope.overlaps(target))) return 'VERIFY_REQUIRED'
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

function taskLimits(scope: ReviewScope, seq: number, policy: string, text: string) {
  const previous = scope.task
  if (!Number.isSafeInteger(seq) || seq <= 0 || !policy || (previous && seq < previous.seq)) return
  const sourceDigest = digest(text)
  if (previous?.seq === seq && previous.policy === policy && previous.sourceDigest === sourceDigest)
    return previous.limits
  const next = interactionLimits(text)
  if (previous?.seq === seq) {
    const prior = previous.limits
    if (prior.maxWay === 'background') next.maxWay = 'background'
    next.allowActivation &&= prior.allowActivation
    next.allowWindowRestore &&= prior.allowWindowRestore
    next.allowUnhide &&= prior.allowUnhide
    next.allowReopen &&= prior.allowReopen
    next.refuseReopen ||= prior.refuseReopen
    next.allowClipboard &&= prior.allowClipboard
    next.allowSemanticHover &&= prior.allowSemanticHover
    next.deniedEffects = [...new Set([...prior.deniedEffects, ...next.deniedEffects])]
    if (policy === previous.policy && equal(prior, next)) return prior
  }
  // Replacing the snapshot also invalidates reviews on sibling application rows.
  Object.freeze(next.deniedEffects)
  scope.task = { seq, policy, sourceDigest, limits: Object.freeze(next) }
  return next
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
): ActionReviewPort & { close(): Promise<void> } {
  const viewOptions = readOptions(platform)
  let active: Prepared | undefined
  let runtime: ReturnType<typeof bindService> | undefined
  let busy = false
  function live() {
    const r = active
    check(r && equal(r.id, r.reviewedId) && scope.task?.limits === r.limits)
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
        const instruction = source.text
        const submission =
          submissionRequest(source) &&
          !['listApps', 'findApps', 'listWindows', 'getCapabilities', 'handoff'].includes(op.method)
        const submit = submission && ['invoke', 'performAction', 'click'].includes(op.method)
        // Unbound probes of an existing diagnostic sample cannot advance
        // its observation sequence. Native decisions always update task scope.
        const prior = scope.task
        if (
          submit &&
          prior &&
          seq > prior.seq &&
          prior.policy === reviewedId.policyHash &&
          prior.sourceDigest === digest(instruction) &&
          runtime?.device.mode === 'step' &&
          runtime.device.sample?.isStandaloneProbe(reviewedId, source)
        )
          return { kind: 'deny', code: 'UNVERIFIED' }
        const limits = taskLimits(scope, seq, reviewedId.policyHash, instruction)
        if (!limits) return { kind: 'deny', code: 'STALE_REVIEW' }
        if (submission && !submit && op.method !== 'getApp' && op.method !== 'getState')
          return { kind: 'deny', code: 'UNVERIFIED' }
        if (submission && op.method === 'getApp' && op.params.selector !== 'selected')
          return { kind: 'deny', code: 'UNVERIFIED' }
        const kind = operationKind(op.method)
        if (kind === 'write' && scope.isolated) return { kind: 'deny', code: 'INPUT_ISOLATED' }
        if (kind === 'write' && scope.inFlight) return { kind: 'deny', code: 'RESOURCE_BUSY' }
        const body = textBody(op, source)
        if (body === false) return { kind: 'deny', code: 'NO_DRAFT' }
        const request = digest(op)
        const device = await open(id, op, signal, report, seq)
        const mode = device.mode
        check(scope.task?.limits === limits && device.target.platform === platform)
        check((mode === 'app' || mode === 'step') && mode === device.owner.permissionMode)
        const target = replayTarget(device)
        const refusal = kind === 'write' && blocked(scope, op, target, !!device.sample)
        if (refusal) return { kind: 'deny', code: refusal }
        const sample = submission && mode === 'step' ? device.sample?.prepare(op, source) : undefined
        if (submission && !sample && !(op.method === 'getApp' && device.sample && device.selected))
          return { kind: 'deny', code: 'UNVERIFIED' }
        if (op.method === 'launchApp') await report?.('waiting', device.label, true)
        const revision = device.revision()
        const allowClipboard = limits.allowClipboard && device.clipboard?.() === true
        await device.authorize(op, id, signal)
        signal.throwIfAborted()
        check(current() && device.current() && revision === device.revision() && equal(id, reviewedId))
        check(scope.task?.limits === limits && device.mode === mode)
        check(
          seq === source.seq &&
            instruction === source.text &&
            equal(body, textBody(op, source)) &&
            digest(input) === request,
        )
        const deadline = performance.now() + 12000
        const preview =
          body &&
          (body.fields.source === 'proposal' ||
            mode === 'step' ||
            op.method === 'paste' ||
            op.method === 'performAction')
        active = {
          id,
          reviewedId,
          op,
          revision,
          device,
          sample,
          target,
          limits,
          mode,
          allowClipboard,
          scope: digest({
            limits,
            mode,
            allowClipboard,
            id,
            request,
            revision,
            sourceSeq: seq,
            contentSeq: body?.sourceSeq,
            identity: device.identity,
            epoch: device.epoch,
            deadline,
          }),
          ...(preview && { edit: Object.freeze(body.fields) }),
          ordinary: releasing(op) || (op.method === 'getApp' && device.selected === true),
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
            return await invocation.invoke(toolUseId, input, signal, stage, turnSignal)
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
