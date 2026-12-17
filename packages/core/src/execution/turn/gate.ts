import { canonicalJson } from '@agnes/core-common/request/hash'
import { type CheckpointPhase, type OpStateObj, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import type { VerifierVerdict } from '@agnes/core-effects/effects/seams'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { BudgetState, Inbox, PlanItems, RepairDecision } from '@agnes/core-ledger/reduce/shapes'
import { minimumContextBudget } from '@agnes/protocol'
import { HARNESS_TURN_RESUME, HARNESS_TURN_TASKS, HARNESS_TURN_WAIT } from '@agnes/protocol/minimal-harness'
import { waitForChildHandoff } from '../../child/passive-handoff.js'
import { compactionGate, installedCompaction } from '../../loop/background-compaction.js'
import { bindStrictPrimaryWire } from '../../loop/background-primary-wire.js'
import {
  cleared,
  compactionBudget,
  reclaimCheckpoint,
  stopCompactionBudget,
  thresholdCheckpoint,
} from '../../loop/background-threshold.js'
import { sanitize } from '../../request/envelope.js'
import { escapeHarness, HARNESS_TASK_OPEN } from '../../request/minimal-harness.js'
import { primaryOutputLimit } from '../../request/model-limits.js'
import { primaryRecount } from '../../request/projected-primary.js'
import { matchesCalibration } from '../../step/calibrate.js'

export { acceptedThreshold } from '../../loop/background-threshold.js'

import { quoteBudget } from '../../step/calibrate.js'
import { finishAborted } from '../../step/control.js'
import { claimFrom } from '../../step/inbox.js'
import { resolvedModelRecord } from '../../step/model-tools.js'
import { replacementEffects, runCoreReplacement, runSlot } from '../../step/reentry.js'
import type {
  BudgetReplacementOutput,
  InboxReplacementOutput,
  OpContext,
  SessionImpl,
  StepOutcome,
  StopGateReplacementOutput,
  TurnEndReason,
  TurnMemory,
} from '../../step/session.js'
import { turnMaxSteps, wrapUpEnabled } from '../../step/step-cap.js'
import { isDeadlineExceeded, requestTimeout, turnTimeLimit } from '../../step/time-limit.js'
import { type CoreVerifyInput, turnVerifyInput } from '../../step/verify-input.js'
import { discloseTools, estimateTokens, resolveModel } from './inference.js'
import { settleToolGate } from './tool-gate-contract.js'
import { closingRequest } from './wrap-up.js'

// A provider is free to publish nothing for a route, same as resolveModel's own fallback; this is
// the only value used when a real ModelRecord could not be found, never a default layered on top of
// one that was.
const CONTEXT_WINDOW_DEFAULT = 128_000
const BUDGET_END_REASONS = new Set<TurnEndReason>(['budget', 'max_steps', 'blocked'])
const STOP_END_REASONS = new Set<TurnEndReason>(['completed', 'blocked'])

/**
 * What the model is currently being shown. Counts from the most recent non-interrupted
 * `cost/ledger` entry's reported token total, then adds the cheap surface-character estimate for
 * whatever was appended after that request — so a long session's preflight cost stays bounded by
 * what changed since the last real count, instead of re-estimating the whole surface every step.
 */
export function tokensSince(s: SessionImpl, anchor: { seq: Seq; total: number } | null): number {
  let n = anchor?.total ?? 0
  for (const node of s.surface()) {
    if (anchor && node.seq <= anchor.seq) continue
    const d = node.event.data as { content?: Array<{ text?: string }> } | null
    for (const b of d?.content ?? []) n += estimateTokens(b.text ?? '')
  }
  return n
}

/** Whether less than half the reserve is left below the window, so waiting for a later attempt is not safe. */
export function nearlyFull(s: SessionImpl, contextWindow: number, reserveTokens: number): boolean {
  return contextWindow - compactionTriggerTokens(s) < reserveTokens / 2
}

export function contextTokens(s: SessionImpl): number {
  return tokensSince(s, s.state.lastLedgerTokens)
}

export function currentCountAnchor(s: SessionImpl) {
  const anchor = (s.latest('budget.state') as BudgetState | undefined)?.lastPreflight
  const ledger = s.state.lastLedgerTokens
  return anchor?.source === 'count' && anchor.seq !== undefined && (!ledger || anchor.seq >= ledger.seq)
    ? anchor
    : undefined
}

/**
 * What the compaction trigger reads, distinct from `contextTokens`'s own anchor: prefers a real
 * `provider.count()` calibration over the reported-usage anchor when the calibration is the more
 * recent of the two, since a count is a measurement of the wire body itself rather than a sum of
 * whatever the provider's usage event reported. Falls back to `contextTokens`'s own anchor whenever
 * no calibration exists, the last one was only ever an estimate, or it predates the reported-usage
 * anchor and so is the staler of the two — an estimate-sourced `lastPreflight` is exactly the same
 * chars-per-token estimate this function would fall back to anyway, so preferring it over the real
 * usage anchor would not be "consulting a calibration," it would be re-estimating under a
 * different name.
 */
export function contextTokenAnchor(s: SessionImpl, wire?: import('@agnes/protocol').RequestBody) {
  const anchor = currentCountAnchor(s)
  return anchor && (!wire || matchesCalibration(s, wire, anchor))
    ? { seq: anchor.seq as Seq, total: anchor.tokens }
    : s.state.lastLedgerTokens
}

export function compactionTriggerTokens(s: SessionImpl, wire?: import('@agnes/protocol').RequestBody) {
  return tokensSince(s, contextTokenAnchor(s, wire))
}

/** The most recent inference's cache-read/input token counts, when a ledger anchor exists. */
export function lastCacheHint(s: SessionImpl): { cacheRead: number; input: number } | undefined {
  const last = s.state.lastLedgerTokens
  return last ? { cacheRead: last.cacheRead, input: last.input } : undefined
}

function modelCapacityFor(s: SessionImpl, route: string, model: string): number {
  try {
    return (
      s.d.provider.models().find((m) => m.route === route && m.id === model)?.contextWindow ??
      CONTEXT_WINDOW_DEFAULT
    )
  } catch {
    return CONTEXT_WINDOW_DEFAULT
  }
}

/** The slot's saved window, or the capacity advertised by its provider. */
export function contextWindowFor(s: SessionImpl, route: string, model: string, slot = 'primary'): number {
  const selected = resolveModel(s, slot)
  const window =
    selected.route === route && selected.model === model ? s.preset.model.contextWindow?.[slot] : undefined
  return window ?? modelCapacityFor(s, route, model)
}

/** What the fixed instructions and tool schemas cost every request, estimated the way budgets judge it. */
export function fixedPrefixTokens(prefix: { system: string; tools: readonly unknown[] }): number {
  return estimateTokens(canonicalJson(prefix))
}

/**
 * Fit the preset policy to a window without changing the saved preset. The recent tail kept by a
 * compaction sits in the next request beside the fixed prefix and the summary, so it may take only
 * half of what is left below the trigger line after that prefix; otherwise the first request after
 * a compaction already lands on the line and compacts again. With a large window the configured
 * keep stays the smaller bound, so only small windows change.
 */
export function compactionSettingsFor(s: SessionImpl, contextWindow: number, fixedTokens = 0) {
  const configured = s.preset.compaction
  if (!Number.isFinite(configured.reserveTokens) || configured.reserveTokens < 0)
    throw new CoreError('E_ENVELOPE', 'compaction reserveTokens must be nonnegative')
  const target = resolveModel(s, 'primary')
  // Fit to the selected budget itself, not its ratio to a potentially huge model capacity.
  const reserveTokens =
    contextWindow >= modelCapacityFor(s, target.route, target.model) &&
    configured.reserveTokens < contextWindow
      ? configured.reserveTokens
      : Math.min(configured.reserveTokens, Math.floor(contextWindow / 4))
  // Typed receipts must leave the next primary output intact, even when the
  // compaction trigger is smaller. Size the retained tail against that same cap.
  const pins = s.d.log.contextIdentity?.metadata.contextPipeline
  const output =
    fixedTokens > 0 && pins?.results === 'typed' && pins.summary !== 'legacy'
      ? primaryOutputLimit(s.preset.model.maxTokens, resolvedModelRecord(s.d.provider, target))
      : undefined
  const keepRecentTokens = Math.min(
    configured.keepRecentTokens,
    Math.max(
      0,
      Math.floor((contextWindow - Math.max(reserveTokens, output ?? 0) - Math.max(0, fixedTokens)) / 2),
    ),
  )
  if (reserveTokens === configured.reserveTokens && keepRecentTokens === configured.keepRecentTokens)
    return configured
  return {
    reserveTokens,
    keepRecentTokens,
  }
}

/** A reduced conversation budget cannot compact away fixed instructions and tool schemas. */
export function contextBudgetError(
  s: SessionImpl,
  slot: string,
  prefix: { system: string; tools: readonly unknown[] },
) {
  const window = s.preset.model.contextWindow?.[slot]
  if (window === undefined) return undefined
  const target = resolveModel(s, slot)
  const capacity = modelCapacityFor(s, target.route, target.model)
  if (window >= capacity) return undefined
  const fixedTokens = fixedPrefixTokens(prefix)
  const { reserveTokens } = compactionSettingsFor(s, window)
  if (window >= minimumContextBudget(capacity) && fixedTokens + reserveTokens < window) return undefined
  return {
    code: 'BUDGET_EXCEEDED',
    message: `Session context budget (${window} tokens) cannot fit fixed instructions/tools (${fixedTokens} estimated tokens) and reserved space. Increase the context budget or reset it to automatic.`,
  }
}

/**
 * The check before a request is minted. It answers with the turn-end reason rather than a bare
 * "stop", because running out of steps, running out of credit and waiting on a human are three
 * different endings and the ledger has to say which one happened.
 */
export function admittedStep(s: SessionImpl): number {
  return s.state.openStep.get(s.lane)?.step ?? (s.op()?.step ?? 0) + 1
}

async function evaluateBudgetPreflight(s: SessionImpl): Promise<'ok' | { reason: TurnEndReason }> {
  const { model } = resolveModel(s, 'primary')
  const tokensEstimate = contextTokens(s)
  const projected = await s.d.runtime.billingProjected({ tokensEstimate, model })
  const prev = s.latest('budget.state') as BudgetState | undefined
  const budget: BudgetState = {
    slot: 'primary',
    escalate: prev?.escalate ?? false,
    creditsUsed: s.state.creditsUsed,
    creditsCap: s.turnBudgetCap(),
    // Always an estimate here: the preflight runs before the request exists, so there is nothing
    // for provider.count() to count even when the preset asks for one. The recount after minting
    // rewrites this with source 'count' and the hash it was bound to.
    lastPreflight: { tokens: tokensEstimate, source: 'estimate' },
  }
  await s.d.log.append([s.ev('budget.state', budget, { register: 'budget.state' })])
  const cap = s.turnBudgetCap()
  if (cap !== null && projected.credits > cap) {
    if (s.turn?.hardBudgetCap !== undefined || s.preset.budget.onExceed === 'deny') {
      await s.endTurn('budget')
      return { reason: 'budget' }
    }
    return quoteBudget(s, `next request estimated ${projected.credits} credits > cap ${cap}`)
  }
  return 'ok'
}

export async function builtinBudgetPreflight(
  s: SessionImpl,
  mandatoryOnly = false,
): Promise<'ok' | { reason: TurnEndReason }> {
  const op = s.op()
  if (!op) throw new CoreError('E_RELATION', 'Budget admission requires an accepted input')
  const limit = turnTimeLimit(s.turn)
  if (limit?.hardTimeLimit && isDeadlineExceeded(limit, s.d.clock())) {
    await requestTimeout(s)
    await finishAborted(s)
    return { reason: 'aborted' }
  }
  const max = turnMaxSteps(s)
  const closing = closingRequest(s)
  if (closing && !mandatoryOnly) {
    // A custom loop reaching the ceiling through a tool port gets the same Core-owned summary.
    const outcome = await s.runInference()
    if (!outcome.reason) throw new CoreError('E_RELATION', 'closing inference did not end the turn')
    return { reason: outcome.reason }
  }
  if (max !== null && admittedStep(s) > max && closing !== 'max_steps') {
    await s.endTurn('max_steps')
    return { reason: s.committedTurnReason === 'aborted' ? 'aborted' : 'max_steps' }
  }
  if (mandatoryOnly && s.turnBudgetCap() === null) return 'ok'
  const previous = s.turn?.budgetAdmission
  const step = admittedStep(s)
  const cap = s.turnBudgetCap()
  if (previous?.step === step && previous.cap === cap && previous.creditsUsed === s.state.creditsUsed)
    return 'ok'
  const result = await evaluateBudgetPreflight(s)
  if (result === 'ok' && s.turn) s.turn.budgetAdmission = { step, cap, creditsUsed: s.state.creditsUsed }
  return result
}

export { reserveTreeBudget } from '../../child/runtime-budget.js'

export async function budgetPreflight(s: SessionImpl): Promise<'ok' | { reason: TurnEndReason }> {
  if (!s.d.segments?.Budget) return builtinBudgetPreflight(s)
  const op = s.op() as OpStateObj
  let delegated = false
  const out = await runCoreReplacement(
    s,
    'Budget',
    s.operationContext(),
    {
      nextStep: op.step + 1,
      maxSteps: turnMaxSteps(s),
      creditsUsed: s.state.creditsUsed,
      creditsCap: s.turnBudgetCap(),
    },
    async () => {
      delegated = true
      const result = await builtinBudgetPreflight(s)
      return { action: 'delegated', outcome: result } as BudgetReplacementOutput
    },
  )
  if (!out || (out.action !== 'allow' && out.action !== 'end' && out.action !== 'delegated'))
    throw new CoreError('E_ENVELOPE', 'Budget replacement returned an invalid decision')
  if (out.action === 'delegated') {
    if (!delegated) throw new CoreError('E_RELATION', 'Budget replacement forged a delegated result')
    return out.outcome
  }
  if (out.action === 'allow') return builtinBudgetPreflight(s)
  if (!BUDGET_END_REASONS.has(out.reason))
    throw new CoreError('E_ENVELOPE', `Budget replacement returned invalid reason ${String(out.reason)}`)
  if (!delegated && s.op())
    await s.endTurn(out.reason, {
      ...(out.error ? { error: out.error } : {}),
      events: replacementEffects(s, 'Budget', out.effects),
    })
  return { reason: out.reason }
}

/**
 * The `before_step` edge. Every loop crosses it when a step opens, whichever port opens the step:
 * a park or a block ends the turn here and the caller starts no work under that step.
 */
export async function beforeStepGate(s: SessionImpl, step: number): Promise<'ok' | StepOutcome> {
  const op = s.op() as OpStateObj
  const gate = await s.hooks.beforeStep({ turn: op.meta.turn, step, depth: 0 })
  if (!gate.park && !gate.block) return 'ok'
  // A fail-closed hook that the cancel cut off reports a block, but nobody blocked the turn: the
  // user stopped it, and that is what the ledger and the client should say.
  if (s.ac.signal.aborted) return finishAborted(s)
  if (gate.block) {
    await s.endTurn('blocked', { error: { code: 'HOOK_BLOCKED', message: gate.reason ?? '' } })
    return { phase: 'terminal', reason: 'blocked' }
  }
  await s.endTurn('parked')
  return { phase: 'terminal', reason: 'parked' }
}

type PreparedStepGate = {
  hooks: SessionImpl['hooks']
  step: number
  trigger: number
}
const preparedStepGates = new WeakMap<TurnMemory, PreparedStepGate>()

/** A checkpoint may open the hook gate before preparing the primary for compaction. Its
 * approval belongs to that one step and accepted input, even across the compaction transition. */
export async function beforePrimaryStep(s: SessionImpl, step: number, prepare = false) {
  const turn = s.turn!
  const current = { hooks: s.hooks, step, trigger: s.op()!.meta.triggerSeq }
  const prior = preparedStepGates.get(turn)
  if (prior?.step === step && prior.hooks === current.hooks && prior.trigger === current.trigger) return 'ok'

  const result = await beforeStepGate(s, step)
  if (prepare && result === 'ok') preparedStepGates.set(turn, current)
  return result
}

/** A loop may stop at its completion edge or request another model round. */
export type GateResume = 'continue' | 'complete'

/** What each of the built-in verifier's reasons means, said so the model can act on it. */
const REASON_TEXT: Record<string, (input: CoreVerifyInput, n?: string) => string> = {
  schema_invalid: (input) => {
    const names = [...new Set(input.toolCalls.filter((c) => !c.schemaOk && !c.rejected).map((c) => c.name))]
    return `a tool call's arguments did not match its schema and no later valid call to the same tool replaced it, or one tool was called invalidly more than once${names.length ? ` (invalid calls to: ${names.join(', ')})` : ''}`
  },
  tool_call_as_text: () => 'a tool call was written as text, so it did not run',
  output_truncated: () => 'the last reply was cut off at the output limit',
  repeated_write: (input, n) =>
    `the same call${input.toolCalls.at(-1) ? ` to ${input.toolCalls.at(-1)?.name}` : ''} was repeated ${n ?? 'several'} times in a row`,
  no_progress: (_input, n) =>
    `the last ${n ?? 'several'} replies were the same, with no new tool results between them`,
}

/**
 * The note a repair round opens with. It names each check that failed and what it saw, because a
 * bare "could not verify completion" reads as "the task is not done" and a model will then undo
 * work it had already checked. Reasons from another verifier are quoted as they came.
 */
function repairNote(verdict: VerifierVerdict, input: CoreVerifyInput): string {
  if (verdict.verdict === 'pass')
    return 'The automatic checks passed, but the task plan still has unfinished items. Review the requested result against the work and checks already completed. Update the plan accurately, finish any remaining requirement that fits the turn limits, then give the final answer. Preserve verified work. If the plan is stale or work remains blocked, explain that plainly; do not invent completion.'
  const checks = verdict.reasons.map((reason) => {
    const [code = reason, n] = reason.split(':', 2)
    const explain = REASON_TEXT[code]
    return `- ${reason.slice(0, 200)}${explain ? `: ${explain(input, n)}` : ''}`
  })
  return [
    `The turn's automatic check did not pass (${verdict.verdict}). ${checks.length ? 'Check that failed:' : 'It gave no reason.'}`,
    ...checks,
    'This check is about how the turn ran; it does not say the task result is wrong. Keep the work you have already verified, and do not undo or redo it. Fix only what is named above if it still matters, then give the final answer. Keep internal errors in diagnostics. If the task cannot be completed, explain the limitation plainly.',
  ].join('\n')
}

/** How long a held turn waits before asking the `turn_stopping` hooks again. */
const HARNESS_HOLD_MS = 1000
/** Resolves after `ms`, or as soon as the turn is cancelled. */
function holdTurn(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

/** The gate a turn has to pass to be allowed to finish. */
async function builtinStopGate(s: SessionImpl, _resume: GateResume): Promise<StepOutcome> {
  const op = s.op() as OpStateObj
  const stopping = { turn: op.meta.turn, step: op.step, proposedReason: 'completed' as const }
  let hook = await s.hooks.turnStopping(stopping)
  if (s.preset.tools.evalTweaks.includes('minimal-harness')) {
    // Bench switch: a command that outlived its timeout became a background task the model is still
    // waiting on. Its report is what the model needs next, so the turn is held, asking again at
    // intervals, until the command ends, the turn is cancelled or its time is up.
    while (hook.action === 'continue' && hook.note === HARNESS_TURN_WAIT) {
      if (s.ac.signal.aborted) return finishAborted(s)
      const limit = turnTimeLimit(s.turn)
      if (limit?.hardTimeLimit && isDeadlineExceeded(limit, s.d.clock())) {
        await requestTimeout(s)
        return finishAborted(s)
      }
      await holdTurn(HARNESS_HOLD_MS, s.ac.signal)
      hook = await s.hooks.turnStopping(stopping)
    }
    // The command has ended and its report is not in the conversation yet: back to the model. The
    // report is written with the next request, so no note is written here.
    if (hook.action === 'continue' && hook.note === HARNESS_TURN_RESUME) {
      await s.transition(
        [],
        withPhase(op, { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: op.meta.triggerSeq }),
      )
      return { phase: 'checkpoint' }
    }
  }
  if (hook.action === 'continue') {
    // Bench switch: a list of tasks still running quotes their commands, so it goes out as a task
    // message whose text is untrusted content. The tag is the row's first block, the list its data.
    const tasks =
      s.preset.tools.evalTweaks.includes('minimal-harness') && hook.note.startsWith(`${HARNESS_TURN_TASKS}\n`)
        ? hook.note.slice(HARNESS_TURN_TASKS.length + 1)
        : undefined
    await s.transition(
      [
        tasks === undefined
          ? s.ev('user/message', { content: [{ type: 'text', text: hook.note }], kind: 'runtime_context' })
          : s.ev(
              'user/message',
              {
                content: [
                  { type: 'text', text: `${HARNESS_TASK_OPEN}>` },
                  { type: 'text', text: escapeHarness(sanitize(tasks)) },
                ],
                kind: 'runtime_context',
              },
              { trust: 'untrusted' },
            ),
      ],
      withPhase(op, { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: op.meta.triggerSeq }),
    )
    return { phase: 'checkpoint' }
  }
  // Built once, reused for every 'completed' exit below: each is this turn's own ending,
  // not a fresh request, so the model/disclosure pair an after-core Operation
  // reads describes the turn that is about to close rather than one about to be sent.
  const { route, model } = resolveModel(s, 'primary')
  // `s.turn` is populated for the whole time a turn is open, and `stopGate` only ever runs mid-turn
  // (before whichever `endTurn` call below actually closes it), so the non-null assertion names a
  // real invariant rather than papering over a gap.
  const afterCoreCtx: OpContext = {
    session: s,
    preset: s.preset,
    state: op,
    snapshot: (s.turn as NonNullable<typeof s.turn>).snapshot,
    signal: s.ac.signal,
    disclosed: discloseTools(s),
    model: { slot: 'primary', route, model },
  }
  const verifyInput = await turnVerifyInput(s, op.meta.triggerSeq)
  const verdict: VerifierVerdict & { unavailable?: true } = await s.d.runtime.verify(
    'turn',
    verifyInput,
    s.ac.signal,
  )
  if (s.ac.signal.aborted) return finishAborted(s)
  const signal = s.ev('verifier/signal', {
    scope: 'turn',
    tier: s.preset.verifier.defaultTier,
    verdict: verdict.verdict,
    reasons: verdict.reasons,
  })
  const verifiedAfterCoreCtx: OpContext = { ...afterCoreCtx, verifier: verdict }
  const finishCompleted = async (
    events: EventInput[] | ((seq: Seq) => EventInput[]),
  ): Promise<StepOutcome> => {
    await runSlot(s, 'after-core', verifiedAfterCoreCtx)
    if (s.ac.signal.aborted) return finishAborted(s)
    await s.endTurn('completed', { events })
    return { phase: 'terminal', reason: s.committedTurnReason ?? 'completed' }
  }
  const finishUnavailable = async (unavailable: 'verifier' | 'repair'): Promise<StepOutcome> => {
    return finishCompleted([
      signal,
      s.ev(
        'x/core/verifier-recovery',
        {
          verdict,
          handling: 'unavailable',
          unavailable,
        },
        { ignorable: true },
      ),
    ])
  }
  if (verdict.unavailable) return finishUnavailable('verifier')
  const plan = s.latest('plan.items') as PlanItems | undefined
  const openPlan =
    s.preset.completionGate.enabled !== false &&
    plan &&
    plan.items.length >= s.preset.completionGate.minItems &&
    plan.items.some((item) => item.status !== 'done')
  if (verdict.verdict === 'pass' && !openPlan) {
    return finishCompleted([signal])
  }
  const history = (
    await scanAll((q) => s.d.log.scan(q), {
      fromSeq: op.meta.triggerSeq,
      toSeq: s.lastSeq,
      type: 'repair/decision',
      lane: s.lane,
    })
  ).map((e) => e.data as unknown as RepairDecision)
  const proposed = await s.d.runtime.repairDecide(
    { turn: op.meta.turn, round: history.length + 1, history, ...(plan ? { plan } : {}) },
    verdict,
  )
  if (s.ac.signal.aborted) return finishAborted(s)
  const stalePlan = verdict.verdict === 'pass' && openPlan && history.length >= 1
  if (proposed === 'unavailable' && !stalePlan) return finishUnavailable('repair')
  const decision = stalePlan
    ? 'complete'
    : verdict.verdict === 'pass' && proposed !== 'complete'
      ? 'repair'
      : proposed === 'complete'
        ? 'complete'
        : history.length >= 1
          ? 'park'
          : proposed === 'park'
            ? 'repair'
            : proposed
  const repairEvents = (verdictSeq: Seq): EventInput[] => [
    signal,
    s.ev('repair/decision', { round: history.length + 1, decision, verdictSeq }),
    s.ev(
      'x/core/verifier-recovery',
      {
        verdict,
        proposed,
        handling: decision === 'park' ? 'blocked' : decision === 'complete' ? 'complete' : 'repair',
        ...(stalePlan
          ? {
              diagnostic: 'completion_gate_stale_plan',
              openItems: plan?.items.filter((item) => item.status !== 'done').length,
            }
          : {}),
      },
      { ignorable: true },
    ),
  ]
  if (decision === 'complete') {
    return finishCompleted(repairEvents)
  }
  if (decision === 'park') {
    // Verification is a system judgment, never an authorization request. Preserve the rejected
    // evidence and stop after one automatic repair even if an extension keeps requesting retries.
    await s.endTurn('blocked', { events: repairEvents })
    return { phase: 'terminal', reason: 'blocked' }
  }
  const prev = (s.latest('budget.state') as BudgetState | undefined) ?? {
    slot: 'primary',
    escalate: false,
    creditsUsed: 0,
    creditsCap: null,
  }
  const extra: EventInput[] =
    decision === 'escalate'
      ? [s.ev('budget.state', { ...prev, escalate: true }, { register: 'budget.state' })]
      : []
  await s.transition(
    (seq) => [
      ...repairEvents(seq),
      ...extra,
      s.ev('user/message', {
        kind: 'runtime_context',
        content: [
          {
            type: 'text',
            text: repairNote(verdict, verifyInput),
          },
        ],
      }),
    ],
    withPhase(op, { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: op.meta.triggerSeq }),
  )
  return { phase: 'checkpoint' }
}

export async function stopGate(s: SessionImpl, resume: GateResume = 'continue'): Promise<StepOutcome> {
  await s.requireVerifiedHistory()
  const handoff = await waitForChildHandoff(s)
  if (handoff === 'claimed') return { phase: 'checkpoint' }
  if (handoff === 'aborted') return finishAborted(s)
  if (handoff === 'timeout') {
    await s.endTurn('blocked', {
      error: { code: 'CHILD_WAIT_TIMEOUT', message: 'Timed out waiting for background child results.' },
    })
    return { phase: 'terminal', reason: 'blocked' }
  }
  if (!s.d.segments?.StopGate) return builtinStopGate(s, resume)
  const op = s.op() as OpStateObj
  let delegated = false
  const out = await runCoreReplacement(
    s,
    'StopGate',
    s.operationContext(),
    { turn: op.meta.turn, step: op.step, proposedReason: 'completed' },
    async () => {
      delegated = true
      const outcome = await builtinStopGate(s, resume)
      return { action: 'delegated', outcome } as StopGateReplacementOutput
    },
  )
  if (!out || (out.action !== 'continue' && out.action !== 'end' && out.action !== 'delegated'))
    throw new CoreError('E_ENVELOPE', 'StopGate replacement returned an invalid decision')
  if (out.action === 'delegated') {
    if (!delegated) throw new CoreError('E_RELATION', 'StopGate replacement forged a delegated result')
    return out.outcome
  }
  const effects = replacementEffects(s, 'StopGate', out.effects)
  if (out.action === 'end') {
    if (!STOP_END_REASONS.has(out.reason))
      throw new CoreError('E_ENVELOPE', `StopGate replacement returned invalid reason ${String(out.reason)}`)
    await s.endTurn(out.reason, { ...(out.error ? { error: out.error } : {}), events: effects })
    return { phase: 'terminal', reason: out.reason }
  }
  if (typeof out.note !== 'string' || out.note.length === 0)
    throw new CoreError('E_ENVELOPE', 'StopGate continue decision requires a note')
  await s.transition(
    [
      ...effects,
      s.ev('user/message', { content: [{ type: 'text', text: out.note }], kind: 'runtime_context' }),
    ],
    withPhase(op, { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: op.meta.triggerSeq }),
  )
  return { phase: 'checkpoint' }
}

async function claimCheckpointInbox(s: SessionImpl, inbox: Inbox | undefined) {
  if (!s.d.segments?.Inbox) return claimFrom(inbox, 'next-step')
  const builtin = claimFrom(inbox, 'next-step')
  const decision = await runCoreReplacement(
    s,
    'Inbox',
    s.operationContext(),
    { inbox, target: 'next-step' },
    async (): Promise<InboxReplacementOutput> =>
      builtin ? { action: 'claim', itemId: builtin.item.itemId } : { action: 'none' },
  )
  if (!decision || (decision.action !== 'none' && decision.action !== 'claim'))
    throw new CoreError('E_ENVELOPE', 'Inbox replacement returned an invalid decision')
  if (decision.action === 'none') return undefined
  if (typeof decision.itemId !== 'string' || decision.itemId.length === 0)
    throw new CoreError('E_ENVELOPE', 'Inbox replacement returned an invalid itemId')
  const index = inbox?.items.findIndex(
    (item) => item.itemId === decision.itemId && item.target === 'next-step',
  )
  if (index === undefined || index < 0)
    throw new CoreError('E_RELATION', `Inbox replacement selected unavailable item ${decision.itemId}`)
  const item = inbox?.items[index]
  if (!item)
    throw new CoreError('E_RELATION', `Inbox replacement selected unavailable item ${decision.itemId}`)
  return {
    item,
    rest: { items: [...(inbox?.items.slice(0, index) ?? []), ...(inbox?.items.slice(index + 1) ?? [])] },
  }
}

export function checkStrictPrimarySend(
  s: SessionImpl,
  wire: import('@agnes/protocol').RequestBody,
  notes?: import('../../request/derive.js').DeriveOutput['notes'],
) {
  if (wire.slot === 'primary' && installedCompaction(s)?.producer?.strictThreshold)
    bindStrictPrimaryWire(s, wire, notes)
}

const checkpoints = new WeakMap<object, Promise<StepOutcome>>()
export function checkpointRoutine(s: SessionImpl): Promise<StepOutcome> {
  const scope = s.loopScope
  let active = checkpoints.get(scope)
  if (!active) {
    active = runCheckpoint(s).finally(() => checkpoints.delete(scope))
    checkpoints.set(scope, active)
  }
  return active
}

async function runCheckpoint(s: SessionImpl): Promise<StepOutcome> {
  const op = s.op() as OpStateObj
  const ph = op.phase as CheckpointPhase
  if (await settleToolGate(s, op.meta.triggerSeq)) return { phase: 'terminal', reason: 'blocked' }
  const max = turnMaxSteps(s)
  if (max !== null && op.step > max && wrapUpEnabled(s)) {
    await s.endTurn('max_steps')
    return { phase: 'terminal', reason: s.committedTurnReason ?? 'max_steps' }
  }
  if (ph.skipInboxOnce) await s.admissionHistoryReady
  const stamp = s.admittedInputStamp
  const inbox = s.latest('inbox') as Inbox | undefined
  if (!ph.skipInboxOnce || s.latestAdmissionSeq > (ph.skipAdmissionSeq ?? s.opSeq() ?? 0)) {
    const claimed = await claimCheckpointInbox(s, inbox)
    if (stamp !== s.admittedInputStamp) return reclaimCheckpoint(s)
    if (claimed) {
      const item = await s.controls.claim(claimed.item.itemId)
      if (item) return { phase: 'checkpoint' }
    }
  }
  const t = s.turn
  if (t && t.compactionRequested !== false && s.preset.compaction.enabled) {
    const policy = installedCompaction(s)
    const gate = compactionGate(
      {
        input: 0,
        window: 0,
        reserve: 0,
        manual: true,
        budget: !policy?.producer || compactionBudget(s),
        cancelled:
          s.ac.signal.aborted ||
          !!policy?.cancelled(op.meta.triggerSeq) ||
          op.control.status === 'cancel_requested',
      },
      policy?.observe() ?? { state: 'empty' },
    )
    if (gate.choice === 'stop' && gate.reason === 'budget') return stopCompactionBudget(s)
    if (gate.choice === 'stop')
      return s.closingOrClosed ? { phase: 'terminal', reason: 'aborted' } : finishAborted(s)
    policy?.revoke('stale', 'takeover')
    const custom = t.compactionRequested
    const changed = new Error('new manual checkpoint input')
    try {
      await s.transition(
        [],
        withPhase(op, {
          kind: 'compaction',
          reason: 'requested',
          resumeAfter: cleared(ph),
          ...(custom ? { plan: { customInstructions: custom } } : {}),
        }),
        {
          commitCheck() {
            if (stamp !== s.admittedInputStamp) throw changed
          },
        },
      )
    } catch (error) {
      if (error !== changed) throw error
      return reclaimCheckpoint(s)
    }
    t.compactionRequested = false
    return { phase: 'compaction' }
  }
  // Reuse an admitted original-request preflight if threshold preparation needed it.
  let preflight: ReturnType<typeof budgetPreflight> | undefined
  const admit = () => (preflight ??= budgetPreflight(s))
  if (
    s.preset.compaction.enabled &&
    (ph.thresholdCheckedSeq !== ph.triggerSeq ||
      installedCompaction(s)?.producer?.strictThreshold ||
      // The foreground may have kept a newly measured original. Its pending send
      // is checked on the final wire, not against the older usage that led here.
      (installedCompaction(s)?.takeoverUnresolved(ph.triggerSeq) && !primaryRecount(s)))
  ) {
    const outcome = await thresholdCheckpoint(s, op, ph, stamp, admit)
    if (outcome) return outcome
  }
  if (ph.continuation === 'need_assistant') {
    const pre = await admit()
    if (pre !== 'ok') return { phase: 'terminal', reason: pre.reason }
    // Write the phase, do not merely report it: step() dispatches on op().phase.kind, so a
    // checkpoint that only returned { phase: 'inference' } would be re-entered forever and the
    // inference segment would never run.
    const cur = s.op() as OpStateObj
    if (s.admittedInputStamp !== stamp) return reclaimCheckpoint(s)
    const changed = new Error('new inbox admission')
    try {
      await s.transition([], withPhase(cur, { kind: 'inference', gen: { status: 'ready', attempt: 0 } }), {
        commitCheck() {
          if (s.admittedInputStamp !== stamp) throw changed
        },
      })
    } catch (error) {
      if (error !== changed) throw error
      return reclaimCheckpoint(s)
    }
    return { phase: 'inference' }
  }
  return stopGate(s)
}
