import {
  type Candidate,
  type CommitResult,
  type DiscardReason,
  type FrozenBasis,
  type FrozenPlan,
  type GateChoice,
  isDiscardReason,
  type JobState,
  type MissReason,
  ticketId,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import type { SummaryEvidence } from '../orchestrator/context-paid-attempt.js'
import type { SideCallExecutionSource } from '../orchestrator/side-call-executor.js'
import type { ContextHistory } from '../request/context-history.js'
import { observeAdmittedInput, TURN_BUDGET_EVENT, type TurnBudgetOverride } from '../step/inbox.js'
import type { SessionImpl } from '../step/session.js'
import { runBackgroundSegment } from './background-side-call.js'
import {
  reconcileCompactionReceipt,
  recoverSummaryReceipts,
  type SegmentReceipt,
  speculativeSpend,
} from './late-receipt.js'
import { sessionIdentity } from './scope.js'

export type PollResult = { state: 'empty' | 'closed' | 'running' } | { state: 'ready'; candidate: Candidate }
type Decision = (
  | { choice: 'continue-original' | 'await-running' | 'apply-ready' }
  | { choice: 'stop'; reason: 'budget' | 'no-safe-range' | 'cancelled' }
  | { choice: 'takeover'; reason: 'manual' | 'provider-overflow' | 'must-compact' }
) & { choice: GateChoice }
export type Pressure = { input: number; window: number; reserve: number }
type GateInput = Pressure & {
  cancelled?: boolean
  providerOverflow?: boolean
  manual?: boolean
  budget?: boolean
  safeRange?: boolean
  /** Product policy's single threshold observation. O leaves this absent and uses the strict line. */
  threshold?: boolean
}
export function compactionGate(input: GateInput, poll: PollResult): Decision {
  if (input.cancelled || poll.state === 'closed') return { choice: 'stop', reason: 'cancelled' }
  if (
    !(
      input.providerOverflow ||
      input.manual ||
      (input.threshold ?? input.input > input.window - input.reserve)
    )
  )
    return { choice: 'continue-original' }
  if (input.budget === false) return { choice: 'stop', reason: 'budget' }
  if (input.safeRange === false) return { choice: 'stop', reason: 'no-safe-range' }
  if (input.providerOverflow) return { choice: 'takeover', reason: 'provider-overflow' }
  if (input.manual) return { choice: 'takeover', reason: 'manual' }
  if (poll.state === 'ready') return { choice: 'apply-ready' }
  if (poll.state === 'running') return { choice: 'await-running' }
  return { choice: 'takeover', reason: 'must-compact' }
}

type Boundary = Pick<SideCallExecutionSource, 'turn' | 'startSeq' | 'endSeq' | 'lastAssistantSeq'>
export type PreparedSummary = {
  basis: FrozenBasis
  plan: Omit<FrozenPlan, 'mode' | 'ticket'>
  /** Render the same C5 segments, then bind the foreground validation on the issued ticket. */
  render(plan: FrozenPlan): Promise<{
    history: ContextHistory
    segments: readonly RequestBody[]
    candidate(text: readonly string[], attempts: readonly string[]): Promise<Candidate>
  }>
}
export interface BackgroundProducer {
  /** Positively identifies a compatible engine, isolated route and non-intercepting hooks. */
  compatible(s: SessionImpl): boolean
  freeze(s: SessionImpl, source: Boundary, cut: number, signal: AbortSignal): Promise<PreparedSummary | null>
  /** O arms share this switch. Product paths retain the engine's existing warm-cache policy. */
  strictThreshold?: boolean
  deadlineMs?: number
}

function latestCompleted(s: SessionImpl) {
  let latest: Boundary | undefined
  for (const [endSeq, source] of s.state.completedTurns)
    if (source.lane === s.lane && (!latest || latest.endSeq < endSeq)) latest = { ...source, endSeq }
  return latest
}

async function budgetedSource(s: SessionImpl, source: Boundary): Promise<SideCallExecutionSource> {
  const [row] = await s.scan({
    type: TURN_BUDGET_EVENT,
    lane: s.lane,
    fromSeq: source.startSeq,
    toSeq: source.endSeq,
    order: 'desc',
    limit: 1,
  })
  const cap = row?.data as TurnBudgetOverride | undefined
  if (row && (row.origin !== 'system' || row.trust !== 'trusted' || cap?.turn !== source.turn))
    throw new CoreError('E_BUDGET', 'unverified source budget')
  const caps = [s.turnBudgetCap(), cap?.creditsCap ?? s.preset.budget.perRequestCap].filter(
    (n): n is number => n !== null,
  )
  return {
    ...source,
    hard: !!cap?.hard || s.turn?.hardBudgetCap !== undefined,
    budgetCap: caps.length ? Math.min(...caps) : null,
    treeBudgetCap: s.preset.treeBudgetCredits,
  }
}

/** Only settled tickets enter the rolling window. A probe either reopens admission or starts a new cooldown. */
export class SpeculationHistory {
  private window: { reason: DiscardReason | 'adopted'; credits: number }[] = []
  private resumeAfter = 0
  allowed(completed: number) {
    return completed >= this.resumeAfter
  }
  settle(reason: DiscardReason | 'adopted', credits: number, completed: number) {
    this.window.push({ reason, credits })
    if (this.window.length > 20) this.window.shift()
    const spent = this.window.reduce((sum, r) => sum + r.credits, 0)
    const wasted = this.window.reduce((sum, r) => sum + (r.reason === 'adopted' ? 0 : r.credits), 0)
    if (wasted > spent * 0.2 || (reason !== 'adopted' && this.window.at(-2)?.reason === reason))
      this.resumeAfter = completed + 2
  }
}

function discardReason(error: unknown): DiscardReason {
  if (error instanceof CoreError) {
    if (isDiscardReason(error.detail?.reason)) return error.detail.reason
    if (error.code === 'E_CAS') return 'stale'
    if (error.code === 'E_BUDGET') return 'budget'
    if (error.code === 'E_CLOSED') return 'closed'
    if (error.code === 'E_SURFACE_RANGE') return 'unsafe'
  }
  return 'invalid-output'
}

type Receipt = { segment: SegmentReceipt; evidence(): SummaryEvidence | undefined; drained(): Promise<void> }
type Job = {
  controller: AbortController
  cut: number
  stamp: number
  revision: number
  trigger: number
  plan?: FrozenPlan
  candidate?: Candidate
  receipts: Receipt[]
  disposition?: DiscardReason | 'adopted'
  miss?: MissReason
  finished: boolean
  settling?: boolean
  timer?: ReturnType<typeof setTimeout>
}
const schedulers = new WeakMap<object, BackgroundCompaction>()
export function backgroundCompaction(s: SessionImpl) {
  const owner = sessionIdentity(s) as SessionImpl
  let policy = schedulers.get(owner)
  if (!policy) {
    policy = new BackgroundCompaction(owner)
    schedulers.set(owner, policy)
  }
  return policy
}
export function installedCompaction(s: SessionImpl) {
  return schedulers.get(sessionIdentity(s))
}

/** One owner per live SessionImpl/lane. No wait queue for a physical slot. */
class BackgroundCompaction {
  producer?: BackgroundProducer
  readonly pending = new Set<Promise<unknown>>()
  readonly history = new SpeculationHistory()
  private degraded = false
  takeDegradation() {
    const degraded = this.degraded
    this.degraded = false
    return degraded
  }
  private state: JobState = 'idle'
  private job?: Job
  private listeners = new Set<() => void>()
  private frozenSpend = false
  private completed = 0
  private readonly openedAt: number
  private recovery?: Promise<void>
  private cancelledTrigger: number | undefined
  private lastStart: { trigger: number; stamp: number } | undefined
  private lastTakeover: { trigger: number; stamp: number; generation: number } | undefined
  constructor(private readonly s: SessionImpl) {
    this.openedAt = s.lastSeq
    const input = observeAdmittedInput(s, () => this.revoke('stale', 'stale'))
    const cancel = s.onCancelled(() => {
      this.cancelledTrigger = s.op()?.meta.triggerSeq
      this.revoke(s.closingOrClosed ? 'closed' : 'cancelled')
    })
    const end = s.d.log.observeCommitted(['turn/end', 'step/end'], (rows) => {
      const op = s.op()
      if (
        op?.phase.kind === 'compaction' &&
        op.phase.reason === 'overflow' &&
        rows.some((row) => row.lane === s.lane && row.type === 'step/end')
      ) {
        // The provider's physical overflow is committed together with step/end.
        const decision = compactionGate(
          {
            input: 0,
            window: 0,
            reserve: 0,
            providerOverflow: true,
            cancelled: this.cancelled(op.meta.triggerSeq) || s.closingOrClosed,
          },
          this.poll(),
        )
        if (decision.choice === 'takeover') this.takeover(op.meta.triggerSeq)
      }
      for (const row of rows)
        if (row.type === 'turn/end' && row.lane === s.lane) {
          if (s.state.completedTurns.has(row.seq)) this.completed++
          if (this.job?.trigger !== s.op()?.meta.triggerSeq) this.revoke('stale')
        }
    })
    s.onClosed(() => {
      input()
      cancel()
      end()
    })
  }

  cancelled(trigger: number) {
    return this.cancelledTrigger === trigger
  }
  private recover() {
    this.recovery ??= recoverSummaryReceipts(this.s, this.openedAt).then((recovered) => {
      for (const { reason, credits, completed } of recovered.settled)
        this.history.settle(reason, credits, completed)
      this.completed += recovered.completed
      this.frozenSpend ||= recovered.unknown
    })
    return this.recovery
  }
  outstanding() {
    const job = this.job
    if (!job || !this.pending.size) return []
    return [
      {
        ticketId: job.plan ? ticketId(job.plan.ticket) : null,
        logicalId: job.plan?.ticket.logicalId ?? null,
        sourceCut: job.cut,
        effects: job.receipts.map(({ segment }) => ({ ...segment, attemptIds: [...segment.attemptIds] })),
      },
    ]
  }
  get jobState(): JobState {
    return this.state
  }
  poll(): PollResult {
    if (this.s.closingOrClosed) return { state: 'closed' }
    if (this.state === 'ready' && this.job?.candidate)
      return { state: 'ready', candidate: structuredClone(this.job.candidate) }
    return { state: this.state === 'running' ? 'running' : 'empty' }
  }
  private wake() {
    for (const listener of [...this.listeners]) listener()
  }
  private track(promise: Promise<void>) {
    this.pending.add(promise)
    void promise.then(
      () => this.pending.delete(promise),
      (error) => {
        this.pending.delete(promise)
        this.frozenSpend = true
        this.s.d.logger.warn('background compaction requires reconciliation', {
          sessionKey: this.s.key,
          error: String(error),
        })
      },
    )
  }
  private note(reason: MissReason, detail?: DiscardReason, job?: Job) {
    this.s.d.logger.debug('background compaction', {
      sessionKey: this.s.key,
      lane: this.s.lane,
      reason,
      discard: detail ?? null,
      ticketId: job?.plan ? ticketId(job.plan.ticket) : null,
      attemptIds: job?.receipts.flatMap((r) => r.segment.attemptIds) ?? [],
    })
  }
  private settle(job: Job) {
    if (!job.finished || !job.disposition || job.settling || !job.plan) return
    job.settling = true
    const ticket = job.plan.ticket
    const reason = job.disposition
    this.track(
      (async () => {
        let total = 0
        for (const r of job.receipts) {
          const raw = r.evidence()?.reconciliation(this.s, r.segment.effectId) ?? []
          const bill = await reconcileCompactionReceipt(this.s, ticket, r.segment, reason, raw, job.miss)
          if (bill.credits === null) this.frozenSpend = true
          total += bill.credits ?? 0
        }
        this.history.settle(reason, total, this.completed)
      })(),
    )
  }

  private finish(job: Job, state: JobState, reason: DiscardReason | 'adopted', miss: MissReason) {
    if (job.disposition) return
    if (job.plan && reason !== 'adopted') {
      // A foreground takeover may already own a newer ticket.
      try {
        this.s.contextWriter.assertCurrent(job.plan.ticket)
        this.s.contextWriter.revoke()
      } catch {
        /* already revoked */
      }
    }
    clearTimeout(job.timer)
    job.disposition = reason
    job.miss = miss
    this.state = state
    if (state === 'failed' && miss !== 'skipped-busy') this.degraded = true
    this.note(miss, reason === 'adopted' ? undefined : reason, job)
    this.wake()
    job.controller.abort(reason)
    this.settle(job)
  }
  revoke(reason: DiscardReason, miss?: MissReason) {
    const job = this.job
    if (job && !job.disposition) {
      const t = job.plan?.ticket
      if (
        t &&
        !this.s.d.log.isClosed &&
        this.s.d.log.contextReplaceSeq(t.incarnation, t.lane, ticketId(t)) !== undefined
      )
        this.finish(job, 'applied', 'adopted', 'adopted')
      else this.finish(job, 'revoked', reason, miss ?? (this.state === 'ready' ? 'ready-unused' : 'stale'))
    } else this.wake()
  }

  /** Called at an admitted input's checkpoint. Source eligibility is local and precedes every count, freeze and issue. */
  start(pressure: Pressure, independentWork: boolean) {
    const s = this.s
    const producer = this.producer
    if (
      !producer ||
      s.closingOrClosed ||
      !independentWork ||
      !s.op() ||
      !s.turn ||
      s.d.log.contextIdentity?.metadata.contextPipeline.summary !== 'structured-async'
    )
      return
    const trigger = s.op()!.meta.triggerSeq
    if (this.lastStart?.trigger === trigger && this.lastStart.stamp === s.admittedInputStamp) return
    if (
      pressure.input < pressure.window - 1.5 * pressure.reserve ||
      pressure.input > pressure.window - pressure.reserve ||
      s.op()?.phase.kind !== 'checkpoint' ||
      s.op()?.control.status !== 'running' ||
      s.ac.signal.aborted ||
      this.cancelled(trigger)
    )
      return
    const source = latestCompleted(s)
    if (!source) {
      this.note('no-completed-source')
      return
    }
    if (this.job && !this.job.disposition) return
    this.lastStart = { trigger, stamp: s.admittedInputStamp }
    if (this.pending.size || !s.d.sideCallQuota || !this.history.allowed(this.completed)) {
      this.note(
        !s.d.sideCallQuota ? 'skipped-hook' : this.pending.size ? 'skipped-busy' : 'failed',
        this.history.allowed(this.completed) ? undefined : 'budget',
      )
      return
    }
    if (this.frozenSpend || s.turn.ledgerFailed || s.turn.hardBudgetCap !== undefined) {
      this.note('failed', 'budget')
      return
    }
    if (!producer.compatible(s)) {
      this.note('skipped-hook')
      return
    }
    const job: Job = {
      cut: s.lastSeq,
      stamp: s.admittedInputStamp,
      revision: s.contextAbortRevision,
      trigger,
      receipts: [],
      controller: new AbortController(),
      finished: false,
    }
    this.job = job
    this.state = 'idle'
    job.timer = setTimeout(
      () => this.finish(job, 'failed', 'terminal-rejected', 'failed'),
      producer.deadlineMs ?? 10_000,
    )
    this.track(this.generate(job, producer, source))
  }

  private async generate(job: Job, producer: BackgroundProducer, boundary: Boundary) {
    const s = this.s
    const signal = job.controller.signal
    const current = () => {
      signal.throwIfAborted()
      if (
        s.closingOrClosed ||
        s.op()?.meta.triggerSeq !== job.trigger ||
        s.contextAbortRevision !== job.revision ||
        s.admittedInputStamp !== job.stamp
      )
        throw new CoreError('E_CAS', 'background planning inputs changed')
    }
    try {
      await this.recover()
      current()
      if (!this.history.allowed(this.completed)) {
        this.finish(job, 'revoked', 'budget', 'failed')
        return
      }
      if (this.frozenSpend) throw new CoreError('E_BUDGET', 'background receipts require reconciliation')
      const source = await budgetedSource(s, boundary)
      current()
      if (source.hard) throw new CoreError('E_BUDGET', 'hard-bounded source')
      const logicalId = sha256Hex(canonicalJson([s.d.log.contextIdentity!.incarnation, s.lane, job.trigger]))
      const guard = await speculativeSpend(s, logicalId, current)
      guard.off()
      const draft = await producer.freeze(s, source, job.cut, signal)
      current()
      if (
        !draft ||
        draft.basis.baseUpto !== job.cut ||
        draft.basis.range.endSeq > source.endSeq ||
        draft.basis.range.startSeq > draft.basis.range.endSeq ||
        !producer.compatible(s)
      )
        throw new CoreError('E_SURFACE_RANGE', 'no eligible completed prefix')
      const plan = s.contextWriter.issue({ ...draft.plan, mode: 'async' }, draft.basis, logicalId)
      job.plan = plan
      this.state = 'running'
      const rendered = await draft.render(plan)
      current()
      if (!rendered.segments.length || rendered.segments.length > 3)
        throw new CoreError('E_BUDGET', 'invalid speculative segment count')
      const texts: string[] = []
      for (const [i, wire] of rendered.segments.entries()) {
        if (i) await job.receipts.at(-1)?.drained()
        current()
        texts.push(
          await runBackgroundSegment(
            s,
            source,
            plan,
            i,
            wire,
            rendered.history,
            signal,
            (segment, evidence, drained) => job.receipts.push({ segment, evidence, drained }),
          ),
        )
      }
      current()
      const ids = job.receipts.flatMap((r) => r.segment.attemptIds)
      const candidate = await rendered.candidate(texts, ids)
      current()
      s.contextWriter.assertCurrent(plan.ticket)
      if (
        canonicalJson(candidate.ticket) !== canonicalJson(plan.ticket) ||
        candidate.proposed.refTable.some((r) => r.ref !== null) ||
        !ids.length ||
        canonicalJson(ids) !== canonicalJson(candidate.attemptIds)
      )
        throw new CoreError('E_ENVELOPE', 'invalid background candidate')
      job.candidate = structuredClone(candidate)
      this.state = 'ready'
      clearTimeout(job.timer)
      this.wake()
    } catch (error) {
      if (!job.disposition) {
        const busy = (error as { code?: string })?.code === 'skipped-busy'
        const reason = busy ? 'budget' : discardReason(error)
        const stale = ['stale', 'cancelled', 'closed', 'auth-changed'].includes(reason)
        this.finish(
          job,
          stale ? 'revoked' : 'failed',
          reason,
          busy ? 'skipped-busy' : stale ? 'stale' : 'failed',
        )
      }
    } finally {
      await Promise.all(job.receipts.map((receipt) => receipt.drained()))
      job.finished = true
      this.settle(job)
    }
  }

  /** Register first and recheck in the same stack. No writer lock survives this wait. */
  async wait() {
    const job = this.job
    await new Promise<void>((resolve) => {
      const wake = () => {
        this.listeners.delete(wake)
        resolve()
      }
      this.listeners.add(wake)
      if (!job || this.job !== job || job.disposition || this.s.closingOrClosed || this.state === 'ready')
        wake()
    })
  }
  async apply(): Promise<CommitResult> {
    const job = this.job
    if (!job?.candidate || this.poll().state !== 'ready') return { kind: 'discarded', reason: 'stale' }
    if (!this.producer?.compatible(this.s)) {
      this.revoke('unsafe', 'skipped-hook')
      return { kind: 'discarded', reason: 'unsafe' }
    }
    try {
      const result = await this.s.contextWriter.tryCommit(job.candidate)
      if (result.kind === 'applied') this.finish(job, 'applied', 'adopted', 'adopted')
      else this.finish(job, 'revoked', result.reason, 'stale')
      return result
    } catch (error) {
      const ticket = job.candidate.ticket
      const seq = this.s.d.log.isClosed
        ? undefined
        : this.s.d.log.contextReplaceSeq(ticket.incarnation, ticket.lane, ticketId(ticket))
      if (seq !== undefined) {
        this.finish(job, 'applied', 'adopted', 'adopted')
        return { kind: 'applied', replaceSeq: seq }
      }
      const reason = discardReason(error)
      this.finish(job, 'failed', reason, 'failed')
      if (
        error instanceof CoreError &&
        ['E_CAS', 'E_ENVELOPE', 'E_BUDGET', 'E_SURFACE_RANGE'].includes(error.code)
      )
        return { kind: 'discarded', reason }
      throw error
    }
  }
  takeoverUnresolved(trigger: number) {
    return (
      this.lastTakeover?.trigger === trigger &&
      this.lastTakeover.stamp === this.s.admittedInputStamp &&
      this.lastTakeover.generation === this.s.d.surface.replaceGeneration
    )
  }
  takeover(trigger: number) {
    const stamp = this.s.admittedInputStamp
    if (this.lastTakeover?.trigger === trigger && this.lastTakeover.stamp === stamp) return false
    this.lastTakeover = { trigger, stamp, generation: this.s.d.surface.replaceGeneration }
    if (!this.job || this.job.disposition) this.note('takeover')
    this.revoke('stale', 'takeover')
    return true
  }
}
