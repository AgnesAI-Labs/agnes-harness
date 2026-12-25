import { isDeepStrictEqual as equal } from 'node:util'
import {
  type CuaProvider,
  digest,
  interactionLimits,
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
import { submissionRequest, textBody, type writeGuard } from './input.js'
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

// desktopOwners shares one write guard across the application rows of a single
// principal and lane. Keep only the latest direct message's restrictions there,
// never its text, a device grant or an approval decision.
type Limits = ReturnType<typeof interactionLimits>
type Task = { seq: number; policy: string; sourceDigest: string; limits: Limits }
const tasks = new WeakMap<ReturnType<typeof writeGuard>, Task>()

function taskLimits(writes: ReturnType<typeof writeGuard>, seq: number, policy: string, text: string) {
  const previous = tasks.get(writes)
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
  tasks.set(writes, { seq, policy, sourceDigest, limits: Object.freeze(next) })
  return next
}

export function methodReview(
  identity: Pick<ActionReviewPort, 'instanceId' | 'integrity' | 'generation'>,
  writes: ReturnType<typeof writeGuard>,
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
    check(r && equal(r.id, r.reviewedId) && tasks.get(writes)?.limits === r.limits)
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
        const prior = tasks.get(writes)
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
        const limits = taskLimits(writes, seq, reviewedId.policyHash, instruction)
        if (!limits) return { kind: 'deny', code: 'STALE_REVIEW' }
        if (submission && !submit && op.method !== 'getApp' && op.method !== 'getState')
          return { kind: 'deny', code: 'UNVERIFIED' }
        if (submission && op.method === 'getApp' && op.params.selector !== 'selected')
          return { kind: 'deny', code: 'UNVERIFIED' }
        const kind = operationKind(op.method)
        const releasing =
          (op.method === 'toggleMouse' || op.method === 'sendKeyEvent') && op.params.direction === 'up'
        const layout = op.method === 'moveWindow' || op.method === 'resizeWindow'
        if (kind === 'write' && !layout && !writes.allowed(reviewedId.session))
          return { kind: 'deny', code: 'VERIFY_REQUIRED' }
        const body = textBody(op, source)
        if (body === false) return { kind: 'deny', code: 'NO_DRAFT' }
        const request = digest(op)
        const device = await open(id, op, signal, report, seq)
        const mode = device.mode
        check(tasks.get(writes)?.limits === limits && device.target.platform === platform)
        check((mode === 'app' || mode === 'step') && mode === device.owner.permissionMode)
        // Only a selected provider target identifies the owner of a window.
        // Diagnostic handles, new leases and window references cannot do so.
        const geometry =
          layout &&
          device.selected &&
          device.strongIdentity &&
          device.signedLaunch &&
          /^[a-f0-9]{64}$/u.test(device.identity)
            ? { device: device.target.device, desktop: device.target.desktop, app: device.identity }
            : undefined
        if (layout && !writes.allowed(reviewedId.session, geometry))
          return { kind: 'deny', code: 'VERIFY_REQUIRED' }
        const sample = submission && mode === 'step' ? device.sample?.prepare(op, source) : undefined
        if (submission && !sample && !(op.method === 'getApp' && device.sample && device.selected))
          return { kind: 'deny', code: 'UNVERIFIED' }
        if (op.method === 'launchApp') await report?.('waiting', device.label, true)
        const revision = device.revision()
        const allowClipboard = limits.allowClipboard && device.clipboard?.() === true
        await device.authorize(op, id, signal)
        signal.throwIfAborted()
        check(current() && device.current() && revision === device.revision() && equal(id, reviewedId))
        check(tasks.get(writes)?.limits === limits && device.mode === mode)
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
          geometry,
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
          ordinary: releasing || (op.method === 'getApp' && device.selected === true),
          deadline,
        }
        runtime ??= bindService(identity, device, live, writes, actionCatalog)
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
          busy = true
          r.stage = stage
          r.turnSignal = turnSignal
          r.outputMaxBytes = outputMaxBytes
          try {
            return await invocation.invoke(toolUseId, input, signal, stage, turnSignal)
          } finally {
            busy = false
            active = undefined
          }
        },
      }
    },
  }
}
