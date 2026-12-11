import { hasChildControl, hasDurableReservations } from '@agnes/core-child-control/child/store'
import {
  type Candidate,
  type CommitResult,
  type DiscardReason,
  type FrozenBasis,
  type FrozenPlan,
  isDiscardReason,
  type JobState,
  type MissReason,
  ticketId,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import type { RequestBody } from '@agnes/protocol'
import { reserveTakeoverBudget } from '../child/runtime-budget.js'
import type { PhysicalAdmission } from '../execution/turn/compaction-admission.js'
import {
  checkpointPrimaryWire,
  compatibleBackgroundSummary,
  freezeBackgroundSummary,
} from '../execution/turn/compaction-producer.js'
import { contextWindowFor } from '../execution/turn/gate.js'
import { resolveModel } from '../execution/turn/inference.js'
import type { SummaryEvidence } from '../orchestrator/context-paid-attempt.js'
import type { SideCallExecutionSource } from '../orchestrator/side-call-executor.js'
import type { ContextHistory } from '../request/context-history.js'
import { isChildSession } from '../step/child-session.js'
import { observeAdmittedInput, TURN_BUDGET_EVENT, type TurnBudgetOverride } from '../step/inbox.js'
import type { SessionImpl } from '../step/session.js'
import {
  type PollResult,
  type Pressure,
  SpeculationHistory,
  type TicketDisposition,
} from './background-compaction-policy.js'
import { runBackgroundSegment } from './background-side-call.js'
import {
  claimedCompaction,
  keepRawReceipt,
  reconcileCompactionReceipt,
  recoverSummaryReceipts,
  type SegmentReceipt,
  speculativeSpend,
  TICKET_AUDIT,
} from './late-receipt.js'
import { recoveryUnit } from './overflow-recovery.js'
import { sessionIdentity } from './scope.js'

export {
  compactionGate,
  type PollResult,
  type Pressure,
  SpeculationHistory,
} from './background-compaction-policy.js'

type Boundary = Pick<SideCallExecutionSource, 'turn' | 'startSeq' | 'endSeq' | 'lastAssistantSeq'>
export type PreparedSummary = {
  basis: FrozenBasis
  plan: Omit<FrozenPlan, 'mode' | 'ticket'>
  beforeAdopt?(): Promise<boolean>
  /** Render the same C5 segments, then bind the foreground validation on the issued ticket. */
  render(plan: FrozenPlan): Promise<{
    history: ContextHistory
    segments: readonly RequestBody[]
    admitPhysical(wire: RequestBody): Promise<PhysicalAdmission>
    candidate(
      text: readonly string[],
      attempts: readonly string[],
      admission: PhysicalAdmission,
    ): Promise<Candidate>
  }>
}
export interface BackgroundProducer {
  /** Positively identifies a compatible engine, isolated route and non-intercepting hooks. */
  compatible(s: SessionImpl): boolean
  freeze(s: SessionImpl, source: Boundary, cut: number, signal: AbortSignal): Promise<PreparedSummary | null>
  /** O arms share this switch. Product paths retain the engine's existing warm-cache policy. */
  strictThreshold?: boolean
  primaryProjection?(s: SessionImpl): Promise<import('./background-primary-wire.js').PrimaryProjection>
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
  const storage = s.d.log.storage
  if (s.preset.treeBudgetCredits !== null && !hasDurableReservations(storage))
    throw new CoreError('E_BUDGET', 'configured summary tree unavailable')
  const child = hasChildControl(storage) ? await storage.lookupByKey(s.key) : null
  const delegation = s.state.session?.delegation
  if (
    (isChildSession(s) || child) &&
    (!child ||
      child.childKey !== s.key ||
      !child.rootTaskId ||
      (delegation &&
        (delegation.rootTaskId !== child.rootTaskId ||
          delegation.creationId !== child.creationId ||
          delegation.generationDepth !== child.generationDepth)) ||
      child.ancestorScopeIds[0] !== 'root:' + child.rootTaskId ||
      !child.ancestorScopeIds.length ||
      !child.ancestorScopeIds.includes(child.budgetScopeId) ||
      !hasDurableReservations(storage))
  )
    throw new CoreError('E_BUDGET', 'delegated summary has no verified tree budget')
  const caps = [s.turnBudgetCap(), cap?.creditsCap ?? s.preset.budget.perRequestCap].filter(
    (n): n is number => n !== null,
  )
  return {
    ...source,
    ...(child
      ? { inheritedPath: { rootTaskId: child.rootTaskId, scopeIds: [...child.ancestorScopeIds] } }
      : {}),
    hard: !!cap?.hard || s.turn?.hardBudgetCap !== undefined,
    budgetCap: caps.length ? Math.min(...caps) : null,
    treeBudgetCap: s.preset.treeBudgetCredits,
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
  foreground: AbortSignal
  unlink(): void
  applying?: Promise<CommitResult>
  revoked?: { reason: DiscardReason; miss: MissReason }
  controller: AbortController
  cut: number
  stamp: number
  revision: number
  trigger: number
  plan?: FrozenPlan
  candidate?: Candidate
  beforeAdopt?: PreparedSummary['beforeAdopt']
  receipts: Receipt[]
  disposition?: TicketDisposition
  miss?: MissReason
  refusal?: 'budget' | 'usage-unrecorded'
  completedAtEnd?: number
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
export class BackgroundCompaction {
  producer?: BackgroundProducer
  readonly pending = new Set<Promise<unknown>>()
  history = new SpeculationHistory()
  private degraded: { trigger: number; ticket: string } | undefined
  takeDegradation(trigger: number) {
    const notice = this.degraded
    this.degraded = undefined
    return notice?.trigger === trigger ? notice : undefined
  }
  private state: JobState = 'idle'
  private job?: Job
  private listeners = new Set<() => void>()
  private escrow?: { release(): Promise<void> } | undefined
  private releaseEscrow() {
    if (this.escrow) this.track(this.escrow.release())
    this.escrow = undefined
  }
  private frozenSpend = false
  private unknownSpend = false
  private completed = 0
  private readonly openedAt: number
  private refreshedAt = -1
  private recovery?: Promise<void>
  private cancelledTrigger: number | undefined
  private lastStart: { trigger: number; stamp: number } | undefined
  private lastTakeover: { trigger: number; unit: number; stamp: number; generation: number } | undefined
  constructor(private readonly s: SessionImpl) {
    if (s.d.log.contextIdentity?.metadata.contextPipeline.summary === 'structured-async')
      this.producer = {
        compatible: compatibleBackgroundSummary,
        freeze: freezeBackgroundSummary,
        primaryProjection: checkpointPrimaryWire,
      }
    this.openedAt = s.lastSeq
    const input = observeAdmittedInput(s, () => {
      this.releaseEscrow()
      this.revoke('stale', 'stale')
    })
    const cancel = s.onCancelled(() => {
      this.cancelledTrigger = s.op()?.meta.triggerSeq
      this.releaseEscrow()
      this.revoke(s.closingOrClosed ? 'closed' : 'cancelled')
    })
    const end = s.d.log.observeCommitted('*', (rows) => {
      if (
        this.endTakeover &&
        s.op()?.phase.kind !== 'compaction' &&
        rows.some(
          (r) =>
            r.lane === s.lane &&
            (r.type === 'turn/end' || r.type === 'x/core/op-mark' || r.type === 'x/core/compaction-end'),
        )
      ) {
        this.endTakeover()
        this.endTakeover = undefined
      }
      for (const row of rows)
        if (row.type === 'turn/end' && row.lane === s.lane) {
          this.releaseEscrow()
          this.degraded = undefined
          if (s.state.completedTurns.has(row.seq)) this.completed++
          if (this.job?.trigger !== s.op()?.meta.triggerSeq) this.revoke('stale')
        }
    })
    s.onClosed(() => {
      this.endTakeover?.()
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
      this.unknownSpend ||= recovered.unknown
    })
    return this.recovery.then(async () => {
      if (!this.unknownSpend || this.refreshedAt === this.s.lastSeq) return
      this.refreshedAt = this.s.lastSeq
      const recovered = await recoverSummaryReceipts(this.s, this.refreshedAt)
      this.history = new SpeculationHistory()
      for (const { reason, credits, completed } of recovered.settled)
        this.history.settle(reason, credits, completed)
      this.unknownSpend = recovered.unknown
    })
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
  observe(): { state: PollResult['state'] } {
    if (this.s.closingOrClosed) return { state: 'closed' }
    return { state: this.state === 'running' || this.state === 'ready' ? this.state : 'empty' }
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
  private spanSeq = 0
  private endTakeover: (() => void) | undefined
  measureThreshold(trigger: number) {
    return this.span('measure', trigger)
  }
  private span(
    stage: 'measure' | 'freeze' | 'generate' | 'wait' | 'apply' | 'takeover',
    trigger: number,
    job?: Job,
  ) {
    const spanId = this.s.contextWriter.writerEpoch + ':' + ++this.spanSeq
    const turn = this.s.op()?.meta.turn ?? null
    const emit = (edge: 'start' | 'end') => {
      try {
        this.s.d.logger.debug('compaction stage', {
          stage,
          edge,
          spanId,
          monotonicMs: performance.now(),
          sessionKey: this.s.key,
          lane: this.s.lane,
          turn,
          trigger,
          ticketId: job?.plan ? ticketId(job.plan.ticket) : null,
          miss: job?.miss ?? null,
        })
      } catch {
        /* passive diagnostics */
      }
    }
    emit('start')
    return () => emit('end')
  }
  private note(reason: MissReason, detail?: DiscardReason | 'busy', job?: Job) {
    this.s.d.logger.debug('background compaction', {
      sessionKey: this.s.key,
      lane: this.s.lane,
      monotonicMs: performance.now(),
      turn: this.s.op()?.meta.turn ?? null,
      trigger: job?.trigger ?? this.s.op()?.meta.triggerSeq ?? null,
      reason,
      discard: detail ?? null,
      refusal: job?.refusal ?? null,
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
          if (bill.credits === null) this.unknownSpend = true
          total += bill.credits ?? 0
        }
        this.history.settle(reason, total, job.completedAtEnd ?? this.completed)
      })(),
    )
  }

  private finish(job: Job, state: JobState, reason: TicketDisposition, miss: MissReason) {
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
    job.completedAtEnd = this.completed
    if (job.plan) {
      const ticket = job.plan.ticket
      this.track(
        this.s.d.log
          .append([
            this.s.ev(
              TICKET_AUDIT,
              {
                incarnation: ticket.incarnation,
                ticketId: ticketId(ticket),
                reason,
                completed: this.completed,
                ...(job.refusal ? { refusal: job.refusal } : {}),
              },
              { ignorable: true },
            ),
          ])
          .then(() => {}),
      )
    }
    job.disposition = reason
    job.miss = miss
    this.state = state
    if (miss !== 'takeover' && (reason === 'adopted' || state === 'revoked')) this.releaseEscrow()
    job.unlink()
    if (reason === 'adopted') this.degraded = undefined
    if (
      state === 'failed' &&
      miss !== 'skipped-busy' &&
      job.plan &&
      this.s.op()?.meta.triggerSeq === job.trigger
    )
      this.degraded = { trigger: job.trigger, ticket: ticketId(job.plan.ticket) }
    this.note(miss, reason === 'adopted' ? undefined : reason, job)
    this.wake()
    job.controller.abort(reason)
    this.settle(job)
  }
  revoke(reason: DiscardReason, miss?: MissReason) {
    const job = this.job
    if (job && !job.disposition) {
      if (job.applying) {
        job.revoked ??= { reason, miss: miss ?? 'stale' }
        if (job.plan) {
          try {
            this.s.contextWriter.assertCurrent(job.plan.ticket)
            this.s.contextWriter.revoke()
          } catch {
            /* the newer ticket owns its own slot */
          }
        }
        this.state = 'revoked'
        job.controller.abort(reason)
        this.wake()
        return
      }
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
    const quota = s.d.sideCallQuota
    if (
      quota &&
      'hasBackgroundSlot' in quota &&
      typeof quota.hasBackgroundSlot === 'function' &&
      !quota.hasBackgroundSlot()
    ) {
      this.note('skipped-busy')
      return
    }
    if (this.job && !this.job.disposition) return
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
    this.lastStart = { trigger, stamp: s.admittedInputStamp }
    const foreground = s.ac.signal
    const abort = () => {
      this.cancelledTrigger = trigger
      this.releaseEscrow()
      this.revoke('cancelled')
    }
    const job: Job = {
      foreground,
      unlink: () => foreground.removeEventListener('abort', abort),
      cut: s.lastSeq,
      stamp: s.admittedInputStamp,
      revision: s.contextAbortRevision,
      trigger,
      receipts: [],
      controller: new AbortController(),
      finished: false,
    }
    this.job = job
    foreground.addEventListener('abort', abort, { once: true })
    this.state = 'running'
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
      job.foreground.throwIfAborted()
      signal.throwIfAborted()
      if (
        s.closingOrClosed ||
        s.op()?.meta.triggerSeq !== job.trigger ||
        s.contextAbortRevision !== job.revision ||
        s.admittedInputStamp !== job.stamp
      )
        throw new CoreError('E_CAS', 'background planning inputs changed')
    }
    let endStage = this.span('freeze', job.trigger, job)
    try {
      await Promise.all([this.recover(), s.admissionHistoryReady])
      current()
      if (!this.history.allowed(this.completed)) {
        this.finish(job, 'revoked', 'budget', 'failed')
        return
      }
      if (
        this.frozenSpend ||
        this.unknownSpend ||
        (await claimedCompaction(s, job.trigger, await recoveryUnit(s, job.trigger)))
      )
        throw new CoreError('E_BUDGET', 'background receipts require reconciliation')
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
      const target = resolveModel(s, 'compaction')
      const escrow = await reserveTakeoverBudget(
        s,
        logicalId,
        target,
        contextWindowFor(s, target.route, target.model, 'compaction'),
        source.budgetCap,
        source.inheritedPath,
      )
      let plan: FrozenPlan
      try {
        current()
        plan = s.contextWriter.issue({ ...draft.plan, mode: 'async' }, draft.basis, logicalId)
      } catch (error) {
        await escrow.release()
        throw error
      }
      job.plan = plan
      this.escrow = escrow
      endStage()
      endStage = this.span('generate', job.trigger, job)
      this.state = 'running'
      const rendered = await draft.render(plan)
      current()
      if (!rendered.segments.length || rendered.segments.length > 3)
        throw new CoreError('E_BUDGET', 'invalid speculative segment count')
      const texts: string[] = []
      let admission: PhysicalAdmission | undefined
      for (const [i, wire] of rendered.segments.entries()) {
        if (i) await job.receipts.at(-1)?.drained()
        current()
        texts.push(
          await runBackgroundSegment(
            s,
            { ...source, takeoverCredits: escrow.credits },
            plan,
            i,
            wire,
            rendered.history,
            async (wire) => (admission = await rendered.admitPhysical(wire)),
            escrow.check,
            signal,
            current,
            (evidence) => {
              const receipt = job.receipts[i]!.segment
              const raw = evidence.reconciliation(s, receipt.effectId)
              keepRawReceipt(s, plan.ticket, receipt, raw)
              // Normally the settled cost transaction carries the enriched evidence. Retain it
              // immediately for a dead writer and replay directly if settlement has already closed.
              if (raw.length && !s.d.log.isClosed && (!evidence.hasBuckets || job.disposition))
                this.track(
                  reconcileCompactionReceipt(
                    s,
                    plan.ticket,
                    receipt,
                    job.disposition ?? 'stale',
                    raw,
                    job.miss,
                    !job.finished || !job.disposition,
                  ).then(() => {}),
                )
            },
            (segment, evidence, drained) => job.receipts.push({ segment, evidence, drained }),
          ),
        )
      }
      current()
      const ids = job.receipts.flatMap((r) => r.segment.attemptIds)
      if (!admission) throw new CoreError('E_BUDGET', 'missing physical summary admission')
      const candidate = await rendered.candidate(texts, ids, admission)
      current()
      s.contextWriter.assertCurrent(plan.ticket)
      if (
        canonicalJson(candidate.ticket) !== canonicalJson(plan.ticket) ||
        candidate.proposed.refTable.some((r) => r.ref !== null) ||
        !ids.length ||
        canonicalJson(ids) !== canonicalJson(candidate.attemptIds)
      )
        throw new CoreError('E_ENVELOPE', 'invalid background candidate')
      job.beforeAdopt = draft.beforeAdopt
      job.candidate = structuredClone(candidate)
      this.state = 'ready'
      clearTimeout(job.timer)
      this.wake()
    } catch (error) {
      if (!job.disposition) {
        const busy = (error as { code?: string })?.code === 'skipped-busy'
        const refusal = error instanceof CoreError && error.detail?.refusal
        if (refusal === 'budget' || refusal === 'usage-unrecorded') job.refusal = refusal
        const reason = busy ? 'busy' : discardReason(error)
        const stale = ['stale', 'cancelled', 'closed', 'auth-changed'].includes(reason)
        this.finish(
          job,
          stale ? 'revoked' : 'failed',
          reason,
          busy ? 'skipped-busy' : stale ? 'stale' : 'failed',
        )
      }
    } finally {
      endStage()
      job.finished = true
      this.settle(job)
      await Promise.all(job.receipts.map((receipt) => receipt.drained()))
    }
  }

  /** Register first and recheck in the same stack. No writer lock survives this wait. */
  async wait() {
    const job = this.job
    const end = job && this.span('wait', job.trigger, job)
    await new Promise<void>((resolve) => {
      const wake = () => {
        this.listeners.delete(wake)
        resolve()
      }
      this.listeners.add(wake)
      if (
        !job ||
        this.job !== job ||
        job.disposition ||
        job.controller.signal.aborted ||
        this.s.closingOrClosed ||
        this.state === 'ready'
      )
        wake()
    })
    end?.()
  }
  async apply(): Promise<CommitResult> {
    const job = this.job
    if (job?.applying) return job.applying
    if (
      !job?.candidate ||
      job.foreground.aborted ||
      job.revision !== this.s.contextAbortRevision ||
      this.observe().state !== 'ready'
    )
      return { kind: 'discarded', reason: 'stale' }
    if (!this.producer?.compatible(this.s)) {
      this.revoke('unsafe', 'skipped-hook')
      return { kind: 'discarded', reason: 'unsafe' }
    }
    const end = this.span('apply', job.trigger, job)
    job.applying = this.commit(job, job.candidate).finally(end)
    this.track(job.applying.then(() => {}))
    return job.applying
  }
  private async commit(job: Job, candidate: Candidate): Promise<CommitResult> {
    try {
      const observe = job.beforeAdopt
      const result = await this.s.contextWriter.tryCommit(
        candidate,
        observe &&
          (async () => {
            const allowed = await observe()
            if (!allowed) job.revoked ??= { reason: 'unsafe', miss: 'skipped-hook' }
            return allowed
          }),
      )
      if (result.kind === 'discarded') return this.discardAdoption(job, result.reason)
      this.finish(job, 'applied', 'adopted', 'adopted')
      return result
    } catch (error) {
      const ticket = candidate.ticket
      const seq = this.s.d.log.isClosed
        ? undefined
        : this.s.d.log.contextReplaceSeq(ticket.incarnation, ticket.lane, ticketId(ticket))
      if (seq !== undefined) {
        this.finish(job, 'applied', 'adopted', 'adopted')
        return { kind: 'applied', replaceSeq: seq }
      }
      if (job.revoked) return this.discardAdoption(job, job.revoked.reason)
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
  private discardAdoption(job: Job, discard: DiscardReason): CommitResult {
    const { reason, miss } = job.revoked ?? { reason: discard, miss: 'stale' }
    this.finish(job, 'revoked', reason, miss)
    return { kind: 'discarded', reason }
  }
  takeoverUnresolved(trigger: number) {
    return (
      this.lastTakeover?.trigger === trigger &&
      this.lastTakeover.stamp === this.s.admittedInputStamp &&
      this.lastTakeover.generation === this.s.d.surface.replaceGeneration
    )
  }
  takeover(trigger: number, unit = trigger) {
    const stamp = this.s.admittedInputStamp
    if (this.lastTakeover?.unit === unit && this.lastTakeover.stamp === stamp) return false
    this.degraded = undefined
    this.endTakeover?.()
    this.endTakeover = this.span('takeover', trigger, this.job)
    this.lastTakeover = { trigger, unit, stamp, generation: this.s.d.surface.replaceGeneration }
    if (!this.job || this.job.disposition) this.note('takeover')
    this.revoke('stale', 'takeover')
    return true
  }
}
