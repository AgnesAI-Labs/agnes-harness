import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { outwardApprover } from '@agnes/core-effects/effects/approval-answer'
import type { ToolContext, ToolPolicyDecision } from '@agnes/extension-api'
import type { ActionReady, ActionReviewCall, ActionReviewPort } from '@agnes/extension-api/action-review'
import type { AssistantMessage, JsonValue, UserMessage } from '@agnes/protocol'
import { actionReviewFor } from '../../registry/tools.js'
import {
  type ComputerFrame,
  computerFrameRoute,
  computerFrames,
} from '../../request/transient-computer-frames.js'
import type { SessionImpl } from '../../step/session.js'
import { directRuleMessage, ruleSources } from '../../step/session-rule-source.js'
import { inputTrigger, sessionUnattended } from '../../step/turn-restore.js'
import { computerAction } from './computer-action.js'
import { ToolReviewChanged } from './tool-gate-contract.js'
import type { PlannedCall } from './tools.js'

export type {
  ActionAccess,
  ActionPermitProof,
  ActionReady,
  ActionReview,
  ActionReviewCall,
  ActionReviewPort,
} from '@agnes/extension-api/action-review'

function validRef(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512
}

// Never expose exceptions or arbitrary provider denial strings to the model.
const verifyOutcome =
  'Verify the result with the user. Use only authorized reads of the original target. Do not repeat the action.'
const reviewHints = new Map([
  ['NATIVE_UNAVAILABLE', 'The native control session is unavailable. Check the current window and session.'],
  ['UNVERIFIED_HELPER', 'Desktop could not verify the installed Helper. Check the paired installation.'],
  ['HELPER_RUNNING', 'The Helper is busy. Wait for the active operation to finish.'],
  ['DESKTOP_UNAVAILABLE', 'Check the helper connection in Desktop under Plugins > Computer Use.'],
  [
    'INPUT_ISOLATED',
    'Action not dispatched. A previous input release was not confirmed. Ask the user to release keys and mouse buttons, verify the last result, wait for control to end, then check again. Do not retry automatically or request permissions again.',
  ],
  ['SESSION_LOCKED', 'The desktop is locked. Unlock it before continuing.'],
  [
    'PREPARE_FAILED',
    'Could not prepare the operation. It was not sent. Stop and check the desktop connection.',
  ],
  ['CATALOG_TIMEOUT', 'App search timed out. No app was opened.'],
  ['CATALOG_UNAVAILABLE', 'Could not read the local app list.'],
  ['READ_TIMEOUT', 'The read timed out.'],
  ['READ_FAILED', 'The read failed.'],
  ['INVALID_REQUEST', 'The request was invalid or duplicated. Verify the previous result. Do not replay it.'],
  ['INVALID_RESULT', 'The device returned invalid data.'],
  ['VISION_UNAVAILABLE', 'VISION_UNAVAILABLE. Use AX instead. 当前模型无法读取截图，请使用 AX。'],
  [
    'STALE_TARGET',
    'STALE_TARGET. Observe the window again with listWindows. If discovery failed, discard the handle. Use findApps, verify the same running app, then getApp. Use only fresh references. Do not repeat a write.',
  ],
  [
    'WINDOW_NOT_EXPOSED',
    'Window metadata alone cannot identify controls. Keep the app in the background. Refresh with listWindows and getState if the window changes. Do not reopen or activate it.',
  ],
  ['EXPIRED_PLAN', 'The plan expired. Check the target and prepare a new plan.'],
  ['STALE_REVIEW', 'The review changed. Check the target and prepare a new plan for review.'],
  ['PERMISSION_REQUIRED', 'Ask the user to check system permissions in Computer Use before continuing.'],
  [
    'USER_BUSY',
    'Action not dispatched. Wait for the user. Do not retry automatically or request access again.',
  ],
  ['DESKTOP_QUEUE_TIMEOUT', 'The queue timed out. Action not dispatched. Do not retry automatically.'],
  ['APP_ACCESS_REVOKED', 'App access was revoked. Stop. Do not request access again automatically.'],
  ['AMBIGUOUS_APP', 'Ask the user to narrow the app search. Do not guess.'],
  ['FRAME_EXPIRED', 'The screenshot expired. Observe again. Do not reuse an earlier image.'],
  ['RESOURCE_BUSY', 'Another operation is running. Wait for the user to request a new action.'],
  ['AMBIGUOUS', 'Ask the user to identify the intended target. Do not guess.'],
  ['UNVERIFIED', 'Ask the user to verify the target before continuing.'],
  ['CONTROL_LOST', 'The desktop connection or control was lost. Stop and ask the user to check it.'],
  [
    'CLEANUP_FAILED',
    'Stop all writes. Ask the user to verify that held keys and buttons have been released.',
  ],
  ['SENSITIVE', 'Ask the user to complete the sensitive step directly. Do not request secrets.'],
  ['LOGIN_REQUIRED', 'Ask the user to sign in directly. Do not request credentials.'],
  ['UNKNOWN_OUTCOME', verifyOutcome],
  ['VERIFY_REQUIRED', verifyOutcome],
  ['READBACK_FAILED', verifyOutcome],
  ['PARTIAL', verifyOutcome],
  ['DENIED', 'Access or the requested action was denied. Stop and do not retry.'],
  ['CANCELLED', 'The action was cancelled. Stop and do not retry.'],
  ['BLOCKED', 'The current restrictions block this action. Stop and do not bypass them.'],
  ['UNAVAILABLE', 'The requested operation is unavailable. Stop and ask the user to check the target.'],
  ['UNSUPPORTED', 'This operation is unsupported. Stop and ask the user to complete it directly.'],
  [
    'NOT_RUNNING',
    'The app is not running. Only if the user requested opening it, request access with getApp.',
  ],
  [
    'APP_ACCESS_TIMED_OUT',
    'Application approval expired. Wait for a new user instruction. Do not repeat the operation.',
  ],
  [
    'APP_APPROVAL_UNAVAILABLE',
    'Application approval requires an interactive local Desktop session. Wait for a new user instruction.',
  ],
  [
    'DESKTOP_PEER_MISMATCH',
    'The installed Helper does not match Desktop. Update the Helper before retrying.',
  ],
  ['TIMEOUT', 'The request timed out before dispatch. Stop and check the target with the user.'],
  ['NOT_CURRENT', 'The active tool changed. Start a new conversation after checking plugin status.'],
  ['DIRECT_INPUT_REQUIRED', 'A direct message in an attended conversation is required.'],
  ['RESOURCE_RETIRED', 'The connection is closing or its shutdown is unconfirmed. Check plugin status.'],
  [
    'RESOURCE_UNAVAILABLE',
    'The plugin runtime did not start. Restart the desktop app and start a new conversation.',
  ],
  [
    'SESSION_BUSY',
    'Another connection is in progress. Stop the previous connection before switching sessions.',
  ],
  [
    'DEVICE_UNAVAILABLE',
    'Check device availability and required permissions in Desktop under Plugins > Computer Use.',
  ],
  [
    'PAIRING_INCOMPLETE',
    'Local connection failed while opening this app session. The cause is unknown. Do not assume plugin setup failed. The app may have opened. Do not retry automatically.',
  ],
  ['DESKTOP_UPDATE_REQUIRED', 'Update Desktop and its Computer Use helper together before retrying.'],
  ['APP_NOT_RUNNING', 'No matching selectable app. Ask the user to open the target application.'],
  ['ACCESS_CANCELLED', 'The user cancelled app access. Stop and do not retry.'],
  ['PAIRING_REQUIRED', 'Start with findApps or listApps to request application access.'],
  ['NO_DRAFT', 'Use getState again and match the exact quoted input or visible agh-draft from this turn.'],
])
class ReviewRefusal extends Error {}
export class NativePreparationFailure extends ReviewRefusal {}
function publicCode(error: unknown, fallback: string) {
  if (!(error instanceof Error) || !reviewHints.has(error.message)) return fallback
  if (fallback === 'READ_FAILED') {
    if (error.message === 'TIMEOUT') return 'READ_TIMEOUT'
    if (['UNKNOWN_OUTCOME', 'VERIFY_REQUIRED', 'READBACK_FAILED', 'PARTIAL'].includes(error.message))
      return fallback
  }
  return error.message
}
export function actionReviewFeedback(error: unknown, phase: 'prepare' | 'recheck') {
  const hint = error instanceof ReviewRefusal ? reviewHints.get(error.message) : undefined
  if (hint) return error instanceof NativePreparationFailure ? error.message + '. ' + hint : hint
  return phase === 'recheck'
    ? 'Action changed. Check the target again.'
    : 'Action review failed before dispatch. Stop. Do not infer that the target app denied access.'
}

function stale(): never {
  throw new ToolReviewChanged('Action review is invalid or expired. Check the target again.')
}

function nativeRequest(call: PlannedCall) {
  const args = call.args
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).length !== 2 ||
    !('method' in args) ||
    typeof args.method !== 'string' ||
    !args.method ||
    !('params' in args) ||
    !args.params ||
    typeof args.params !== 'object' ||
    Array.isArray(args.params)
  )
    return
  return { method: args.method, params: args.params as { windowId?: string } }
}

function validate(ready: ActionReady, call: PlannedCall, now: number) {
  if (
    ![ready.reviewId, ready.subjectRevision, ready.actionId, ready.operationId].every(validRef) ||
    !Number.isSafeInteger(ready.cancelEpoch) ||
    ready.cancelEpoch < 0 ||
    !validRef(ready.expiresAt) ||
    !(Date.parse(ready.expiresAt) > now)
  )
    stale()
  if (ready.kind === 'read' || ready.kind === 'handoff') {
    if ('risk' in ready || 'approval' in ready || 'planRevision' in ready || 'localPreview' in ready) stale()
    return
  }
  if (
    ready.kind !== 'write' ||
    call.resolvedPolicy.isReadOnly ||
    call.resolvedPolicy.replay !== 'never' ||
    !validRef(ready.planRevision) ||
    !validRef(ready.summary) ||
    !['app', 'step'].includes(ready.mode) ||
    !['ordinary', 'outward', 'critical'].includes(ready.risk)
  )
    stale()
  if ('localPreview' in ready) {
    if (ready.localPreview !== true || ready.risk !== 'critical' || ready.approval !== 'human_once') stale()
    return
  }
  const action = nativeRequest(call)?.method
  const independent = call.name === 'computer_use' && (action === 'paste' || action === 'closeWindow')
  // An application grant cannot authorize an outward effect. A trusted
  // reviewer can also require a fresh human decision for a narrower scope.
  if (ready.risk === 'outward') {
    if (independent || ready.approval !== 'outward_once') stale()
    return
  }
  if (ready.approval === 'human_once') return
  if (ready.approval !== 'covered' || independent || (ready.mode === 'step' && ready.risk !== 'ordinary'))
    stale()
}

// Private review input only. Never copy user text into the call, permit or plugin context.
async function directInput(s: SessionImpl, call: PlannedCall) {
  const op = s.op()
  if (!op || call.name !== 'computer_use') return
  const row = await inputTrigger(s, op)
  if (
    !row ||
    row.seq <= (s.d.log.parent?.boundarySeq ?? 0) ||
    (row.lane ?? 'main') !== s.lane ||
    row.actor.id !== s.d.actor.id ||
    row.actor.org !== s.d.actor.org ||
    !directRuleMessage(row, await ruleSources(s))
  )
    return
  const { content } = row.data as UserMessage
  const part = content[0]
  if (
    content.length !== 1 ||
    part?.type !== 'text' ||
    part.reference !== undefined ||
    part.text.length > 8192
  )
    return
  const direct = { seq: row.seq, text: part.text }
  if (op.phase.kind !== 'tools') return Object.freeze(direct)
  const { assistantSeq, calls } = op.phase.batch
  if (assistantSeq <= row.seq || calls.length !== 1 || calls[0]?.toolUseId !== call.toolUseId)
    return Object.freeze(direct)
  // Only the committed, visible text accompanying this exact call is a draft.
  // Never look through historical messages, reasoning blocks or tool output.
  const [event] = await s.d.log.scan({ fromSeq: assistantSeq, toSeq: assistantSeq, limit: 1 })
  if (event?.type === 'assistant/message' && event.origin === 'model' && (event.lane ?? 'main') === s.lane) {
    const parts = (event.data as AssistantMessage).content.filter((p) => p.type === 'text')
    const body = parts.length === 1 ? parts[0]?.text : undefined
    const text = body && body.length <= 8192 && /^```agh-draft\n([\s\S]+)\n```\s*$/u.exec(body)?.[1]
    if (text && !text.includes('```'))
      return Object.freeze({ ...direct, draft: Object.freeze({ seq: event.seq, text }) })
  }
  return Object.freeze(direct)
}

function reviewIdentity(
  s: SessionImpl,
  call: PlannedCall,
  generation: string,
  nativeComputer: boolean,
): ActionReviewCall {
  return Object.freeze({
    session: s.key,
    actor: s.d.actor.id,
    org: s.d.actor.org,
    lane: s.lane,
    toolUseId: call.toolUseId,
    name: call.name,
    definitionFingerprint: call.definitionFingerprint,
    policyHash: call.policyHash,
    generation,
    imageInput: s.computerUseAllowed(),
    ...(nativeComputer
      ? {
          approvalDecisionId: crypto.randomUUID(),
          approvalRevision: 1,
          approvalExpiresAt: s.d.clock() + s.preset.approval.pendingTtlMs,
        }
      : {}),
  })
}

/** The port is looked up by the live Host registration. No authority travels on a ToolDef. */
function reviewedRegistration(s: SessionImpl, call: PlannedCall) {
  if (sessionUnattended(s)) throw new ReviewRefusal('DIRECT_INPUT_REQUIRED')
  const current = () => s.currentTools().resolve(call.name)
  const def = current()
  const port: ActionReviewPort | undefined = def && actionReviewFor(def)
  if (
    !port ||
    typeof s.d.hostToolDispatch?.dispatch !== 'function' ||
    def?.definitionFingerprint !== call.definitionFingerprint
  )
    throw new ReviewRefusal('NOT_CURRENT')
  const { generation } = port
  const registrationCurrent = () => current() === def && actionReviewFor(def) === port
  return { def, port, generation, registrationCurrent }
}

export async function prepareAction(s: SessionImpl, call: PlannedCall, signal: AbortSignal) {
  const { def, port, generation, registrationCurrent } = reviewedRegistration(s, call)
  const nativeComputer =
    call.name === 'computer_use' &&
    def.packageIdentity === '@agnes/computer-use' &&
    def.executionDomain === 'host-native-action'
  const request = nativeRequest(call)

  if (nativeComputer && !request) throw new ReviewRefusal('INVALID_REQUEST')
  const feedback = nativeComputer && request?.params.windowId && request.method !== 'handoff'
  if (nativeComputer && !feedback) computerFrames(s).stopFeedback()
  const capture = nativeComputer && request?.method === 'screenshot'
  const route = capture ? computerFrameRoute(s) : undefined
  if (capture && !route) throw new ReviewRefusal('VISION_UNAVAILABLE')
  const identity = reviewIdentity(s, call, generation, nativeComputer)
  const alive = () => {
    if (signal.aborted || (route && route.key !== computerFrameRoute(s)?.key) || !registrationCurrent())
      stale()
  }
  const progress = nativeComputer && request ? computerAction(s, call, identity, request.method) : undefined
  const source = await directInput(s, call)
  const prepare = () => {
    alive()
    return port.prepare(identity, structuredClone(call.args) as JsonValue, signal, source, progress?.report)
  }
  async function checkedPrepare() {
    try {
      return await prepare()
    } catch (error) {
      if (!nativeComputer || !request?.method || signal.aborted) throw error
      const code = publicCode(error, 'PREPARE_FAILED')
      await progress?.deny(code)
      throw new NativePreparationFailure(code)
    }
  }
  let result = await checkedPrepare()
  if (result.kind === 'access') {
    computerFrames(s).stopFeedback()
    alive()
    if (!validRef(result.subjectRevision) || (await port.requestAccess?.(identity, result, signal)) !== true)
      stale()
    result = await checkedPrepare()
  }
  alive()
  if (result.kind === 'deny') {
    if (nativeComputer && request?.method && result.code !== 'ACCESS_CANCELLED') {
      const code = reviewHints.has(result.code) ? result.code : 'PREPARE_FAILED'
      await progress?.deny(code)
      if (code === 'NO_DRAFT') throw new ReviewRefusal(code)
      throw new NativePreparationFailure(code)
    }
    await progress?.deny(result.code)
    throw new ReviewRefusal(result.code)
  }
  if (result.kind === 'access') stale()
  const ready = Object.freeze(structuredClone(result))
  validate(ready, call, s.d.clock())
  const requiresPerson = ready.kind === 'write' && ready.approval !== 'covered'
  const present = port.present?.bind(port)
  if (ready.kind === 'write' && ready.localPreview && !present) stale()
  if (requiresPerson) computerFrames(s).stopFeedback()
  if (requiresPerson) await progress?.waiting()
  const digest = sha256Hex(canonicalJson({ domain: 'action-review-v1', identity, ready }))
  function commitCheck() {
    try {
      alive()
      validate(ready, call, s.d.clock())
      if (port?.commitCheck(identity, ready) !== true) stale()
    } catch {
      stale()
    }
  }
  const nativeRead =
    nativeComputer &&
    !!request?.method &&
    ready.kind === 'read' &&
    call.resolvedPolicy.isReadOnly &&
    !call.resolvedPolicy.isDestructive
  const writes = reviewedWrites(
    nativeComputer && ready.kind === 'write' ? ready : undefined,
    registrationCurrent,
  )
  return {
    digest,
    writeFailure: writes.lookup,
    // Keep never-replay for reads. Missing read data is a failure, not an uncertain mutation.
    readFailure: nativeRead
      ? async (error: unknown, timedOut: boolean) => {
          const code = timedOut ? 'READ_TIMEOUT' : publicCode(error, 'READ_FAILED')
          await progress?.readFailed(code)
          return { code, message: code + '. ' + reviewHints.get(code) }
        }
      : undefined,
    present:
      ready.kind === 'write' && (ready.approval === 'outward_once' || ready.localPreview) && present
        ? (decision: { id: string; revision: number; expires: number }) => {
            commitCheck()
            return present(identity, ready, decision, signal)
          }
        : undefined,
    summary: ready.kind === 'write' ? ready.summary : undefined,
    expiresAt: Date.parse(ready.expiresAt),
    constrain(base: ToolPolicyDecision, defaultPolicy: boolean, mandatory: boolean): ToolPolicyDecision {
      if (base.effect === 'deny') return base
      if (!requiresPerson) {
        if (mandatory || base.approval || (base.effect === 'ask' && !defaultPolicy))
          return {
            effect: 'deny',
            reason: 'Action coverage conflicts with an independent approval requirement',
          }
        return { effect: 'allow', reason: 'Covered by verified action authority' }
      }
      return {
        effect: 'ask',
        reason: base.reason,
        approval: {
          reviewerRequirement: 'human',
          grantConstraints: 'once',
          checkpoint: 'outward',
          subjectRevision: sha256Hex(
            canonicalJson({ digest, policy: base.approval?.subjectRevision ?? null }),
          ),
        },
      }
    },
    async recheck() {
      try {
        alive()
        if (requiresPerson && progress) {
          await progress.verifying()
          alive()
        }
        const fresh = await port.recheck(identity, ready.reviewId, signal)
        alive()
        if (canonicalJson(ready) !== canonicalJson(fresh)) stale()
        validate(ready, call, s.d.clock())
      } catch (error) {
        const code = error instanceof Error ? error.message : undefined
        await progress?.deny(code)
        alive()
        if (typeof code === 'string' && reviewHints.has(code)) throw new ReviewRefusal(code)
        stale()
      }
    },
    commitCheck,
    async bind(
      ctx: ToolContext,
      effectId: string,
      intentSeq: number,
      authorizationId: string,
      approval: ToolContext['approval'],
      authorize?: () => Promise<() => void>,
    ) {
      commitCheck()
      ctx.signal.throwIfAborted()
      if (requiresPerson && (!approval || !outwardApprover(approval.answeredBy))) stale()
      const permit = await port.issuePermit(
        identity,
        Object.freeze({
          ...ready,
          effectId,
          intentSeq: String(intentSeq),
          attempt: 1 as const,
          generation: identity.generation,
          authorizationId,
          ...(approval ? { decisionId: approval.requestId } : {}),
        }),
        ctx.signal,
      )
      if (!validRef(permit)) stale()
      ctx.signal.throwIfAborted()
      commitCheck()
      const invocation = port.invocation(permit)
      if (typeof invocation?.invoke !== 'function') stale()
      let used = false
      // Neither object spread nor the public tool registry may transfer this capability.
      Object.defineProperty(ctx, 'nativeActionInvocation', {
        value: Object.freeze({
          async invoke(id: string, input: JsonValue, requested: AbortSignal) {
            if (used || id !== call.toolUseId || canonicalJson(input) !== canonicalJson(call.args)) stale()
            used = true
            const approvedInput = structuredClone(call.args) as JsonValue
            const combined = AbortSignal.any([requested, ctx.signal])
            return invokeReviewed(
              progress,
              ready,
              authorize,
              () => {
                combined.throwIfAborted()
                commitCheck()
              },
              () =>
                invocation.invoke(
                  id,
                  approvedInput,
                  combined,
                  route && ready.kind === 'read'
                    ? frameSink(s, call, route, Date.parse(ready.expiresAt), registrationCurrent, combined)
                    : undefined,
                  feedback ? computerFrames(s).feedbackSignal(s.ac.signal) : undefined,
                  ready.kind === 'read' ? ctx.outputMaxBytes : undefined,
                ),
              nativeRead,
              (error) => writes.capture(error, effectId),
            )
          },
        }),
      })
    },
  }
}

// Accept only the private, single-use invocation's own failure. Never inspect a
// tool result, Host wrapper error or provider message for dispatch authority.
function reviewedWrites(ready: ActionReady | undefined, current: () => boolean) {
  let failure: ReturnType<typeof writeDiagnostic>
  return {
    capture(error: unknown, effectId: string) {
      if (!ready || !current()) return
      failure = writeDiagnostic(error, ready, effectId)
      return failure?.diagnostic
    },
    lookup(error: unknown) {
      return failure && failure.error === error && current() ? failure.diagnostic : undefined
    },
  }
}

function writeDiagnostic(error: unknown, ready: ActionReady, effectId: string) {
  if (!(error instanceof Error)) return
  const facts = Object.getOwnPropertyDescriptor(error, 'details')?.value as
    | Record<string, unknown>
    | undefined
  if (
    !facts ||
    !Object.isFrozen(facts) ||
    !validRef(facts.connection) ||
    facts.operationId !== ready.operationId ||
    facts.epoch !== ready.cancelEpoch ||
    facts.actionId !== ready.actionId ||
    facts.effectId !== effectId
  )
    return
  const { dispatch, effect, cleanup } = facts
  if (
    (dispatch !== 'not_sent' &&
      dispatch !== 'may_have_sent' &&
      dispatch !== 'partial' &&
      dispatch !== 'sent') ||
    (effect !== 'not_attempted' &&
      effect !== 'effect_unconfirmed' &&
      effect !== 'effect_verified' &&
      effect !== 'effect_mismatch') ||
    (cleanup !== 'clear' && cleanup !== 'unknown' && cleanup !== 'failed') ||
    (dispatch === 'not_sent') !== (effect === 'not_attempted')
  )
    return
  const notSent = dispatch === 'not_sent' && cleanup === 'clear'
  const code = publicCode(error, notSent ? 'UNAVAILABLE' : 'UNKNOWN_OUTCOME')
  const structured = { code, dispatch, effect, cleanup }
  const hint = notSent
    ? reviewHints.get(code)
    : cleanup === 'clear'
      ? verifyOutcome
      : reviewHints.get('CLEANUP_FAILED')
  const message = `${hint}\n${JSON.stringify(structured)}`
  return { error, diagnostic: { notSent, message, structured } }
}

async function invokeReviewed(
  progress: ReturnType<typeof computerAction>,
  ready: ActionReady,
  authorize: (() => Promise<() => void>) | undefined,
  check: () => void,
  invoke: () => Promise<JsonValue>,
  nativeRead: boolean,
  writeFailure: ReturnType<typeof reviewedWrites>['lookup'],
) {
  try {
    check()
    if (progress) await progress.executing()
    // No await between the final live checks and entry to the native port.
    const live = await authorize?.()
    live?.()
    check()
  } catch (error) {
    await progress?.deny()
    throw error
  }
  // A synchronous throw from the native port can also follow a dispatch.
  let value: JsonValue
  try {
    value = await invoke()
  } catch (error) {
    const diagnostic = writeFailure(error)
    if (diagnostic?.notSent) await progress?.deny(diagnostic.structured.code)
    else if (!nativeRead) await progress?.unknown()
    throw error
  }
  await progress?.finish(value, ready)
  return value
}

// The invocation signal is valid only during the read. After staging, recheck
// the session, registration, approval deadline and original window at dispatch.
function frameSink(
  s: SessionImpl,
  call: PlannedCall,
  route: NonNullable<ReturnType<typeof computerFrameRoute>>,
  deadline: number,
  registrationCurrent: () => boolean,
  invocation: AbortSignal,
) {
  return Object.assign(
    async (frame: ComputerFrame, signal: AbortSignal) => {
      invocation.throwIfAborted()
      signal.throwIfAborted()
      const valid = frame.current
      const expires = performance.now() + deadline - s.d.clock()
      computerFrames(s).stage(
        call.toolUseId,
        call.argsSeq,
        { ...frame, until: Math.min(frame.until, expires) },
        route,
        () =>
          !s.ac.signal.aborted &&
          registrationCurrent() &&
          s.d.clock() < deadline &&
          route.key === computerFrameRoute(s)?.key &&
          valid(),
      )
    },
    { maxEdge: route.maxEdge, maxBytes: Math.min(route.limits.maxBytes, 4 * 1024 * 1024) },
  )
}
