import { CoreError, type EventInput, type Seq } from '@agnes/core-common/types'
import type { EffectHandle, EffectOutcome } from '@agnes/core-effects/effects/effect'
import { estimateRequestTokens } from '@agnes/extension-api/host'
import type { CostLedger } from '@agnes/extension-api/seams'
import { type InferenceEvent, type RequestBody, type Timing, validateAgainst } from '@agnes/protocol'
import { ModelRetryAttempt } from '@agnes/protocol/gen/agnes-v1'
import { CostLedger as CostLedgerSchema } from '@agnes/protocol/gen/session-v1'
import { bestEffort } from '../best-effort.js'
import { settleTreeSpend, type TreePermit, takeTreeSpend, treePermitOf } from '../child/runtime-budget.js'
import type { RequestHeaderData } from '../request/derive.js'
import { pricedOutputGate, primaryPriceGate } from '../request/primary-price-gate.js'
import type { DecisionQuote } from '../request/side-call-bounds.js'
import { runCoreReplacement } from '../step/reentry.js'
import type { OpContext, SessionImpl } from '../step/session.js'
import {
  armTurnDeadline,
  executionLimit,
  isDeadlineExceeded,
  requestTimeout,
  turnTimeLimit,
} from '../step/time-limit.js'
import { estimateTokens, interruptedInputTokens } from './model-tokens.js'
import { type ActionRequirement, actionAnswer } from './turn/action-evidence.js'
import { rememberMcpNames } from './turn/mcp-catalog.js'
import { PrivateDraftSize } from './turn/private-draft.js'
import { recordToolAvailability } from './turn/tool-availability.js'

type Usage = Extract<InferenceEvent, { type: 'usage' }>
type Failure = Extract<InferenceEvent, { type: 'error' }>
type AuditFields = Pick<CostLedger, 'route' | 'adapter' | 'endpointHost' | 'caller'>

/** Every optional control left out keeps the behaviour of a conversation request. */
type ModelExecutionInput = {
  sidePermit?: TreePermit
  decision?: DecisionQuote
  publicationCheck?: (() => void) | undefined
  action?: ActionRequirement
  softClosing?: boolean
  wire: RequestBody
  effect: EffectHandle
  intentSeq: Seq
  signal: AbortSignal
  context?: OpContext
  publicIterator?: boolean
  turnId: number
  step: number
  memory: SessionImpl['turn']
  onBillingFailure?: () => void
  sourceTurn?: number
  /** The purpose the cost row records. */
  purpose?: 'inference' | 'side-call'
  /**
   * The input tokens and credits to record when the call reports no usage. A call that may have
   * reached the provider records them as an interrupted estimate; a call cancelled before its first
   * read, or refused before any sent stamp, records zero tokens and zero credits.
   */
  inputTokens?: number
  unobserved?: { inputTokens: number; credits?: number }
  /** Settles the recorded spend against the tree budget, in place of the session's own permit. */
  settleTreeBudget?: (
    credits: number | undefined,
    costSeq: Seq,
    source: CostLedger['creditSource'],
  ) => Promise<void>
  /**
   * The caller chooses the settled outcome. A cancellation still marks the spend interrupted, and
   * the `outcome` getter reads only a session stop as aborted and any other cut as an error.
   */
  outcomeFromCaller?: boolean
  /** Private payment and raw-terminal observers for a bound physical request. */
  transport?: Pick<import('../request/context-send.js').SendOptions, 'beforePhysicalSend' | 'observeTerminal'>
  /** Asks the provider not to retry the request itself. */
  retry?: false
  /** Sends to the provider directly, past any installed Inference replacement. */
  replaceable?: false
  /** Caller, route, adapter and endpoint fields copied onto the cost row; nothing else is copied. */
  extraCostFields?: Readonly<{
    caller?: string
    route?: string
    adapter?: { id: string; version?: string }
    endpointHost?: string
  }>
  /** Appends settlement rows in place of a session transition, returning their sequence numbers in order. */
  write?: (events: EventInput[]) => Promise<readonly Seq[]>
} & (
  | {
      /** The request header the sent stamp is checked against, and the receipt row sources. */
      header: RequestHeaderData
      headerSeq: Seq
    }
  | {
      /** Without a header only the stamp's model and route are checked, and no receipt row is written. */
      header?: undefined
      headerSeq?: undefined
    }
)

function auditFields(extra: ModelExecutionInput['extraCostFields']): AuditFields {
  if (!extra) return {}
  const { route, adapter, endpointHost, caller } = extra
  return {
    ...(route !== undefined ? { route } : {}),
    ...(caller !== undefined ? { caller } : {}),
    ...(adapter
      ? {
          adapter: { id: adapter.id, ...(adapter.version !== undefined ? { version: adapter.version } : {}) },
        }
      : {}),
    ...(endpointHost !== undefined ? { endpointHost } : {}),
  }
}

/** Cancellation also covers factory/replacement admission, before an iterator exists. */
function interruptible<T>(work: Promise<T>, signal: AbortSignal, late?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let cancelled = false
    const abort = () => {
      cancelled = true
      signal.removeEventListener('abort', abort)
      reject(signal.reason)
    }
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort)
        if (cancelled) {
          try {
            late?.(value)
          } catch {
            /* detached replacement cleanup */
          }
        } else resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', abort)
        reject(error)
      },
    )
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

export function startInferenceEffect(s: SessionImpl, wire: RequestBody) {
  return s.effects.start(
    { kind: 'inference', replay: 'never', slot: wire.slot },
    treePermitOf(s, wire)?.effectId,
  )
}

/** Transport, receipts and spend belong to Core; retry and continuation policy belongs to the Loop. */
export class ModelExecution {
  readonly controller = new AbortController()
  readonly cancellation: AbortSignal
  readonly signal: AbortSignal
  deadlineExpired = false
  private usage: Usage | undefined
  reservationRefused = false
  private error: Failure | undefined
  private timing: Timing | undefined
  private rawDraft?: PrivateDraftSize
  private decodedDraft?: PrivateDraftSize
  private text = ''
  private thinking = ''
  private providerIterator: AsyncIterator<InferenceEvent> | undefined
  private providerClosed = false
  private readonly transport = new Set<Promise<unknown>>()
  private retainTransport<T>(work: Promise<T>): Promise<T> {
    this.transport.add(work)
    void work.then(
      () => this.transport.delete(work),
      () => this.transport.delete(work),
    )
    return work
  }
  /** Actual adapter work may outlive cancellation; callers retaining concurrency wait for it separately. */
  async transportSettled(): Promise<void> {
    while (this.transport.size) await Promise.allSettled([...this.transport])
  }
  // False until the first provider read starts unaborted, and again after a refusal before sent.
  private dispatched = false
  private completed = false
  private accounted = false
  private billed = false
  private deferred = false
  private deferredTreeSpend: ModelExecutionInput['settleTreeBudget']
  private pendingCost: EventInput | undefined
  private recording: Promise<void> | undefined
  private readonly release: () => void
  private readonly finishReceipt: () => void
  private readonly cancelReceipt = () => {
    if (this.s.loopScope.failed && (this.input.purpose ?? 'inference') === 'inference') {
      this.deferSettlement()
      return
    }
    if (this.accounted) return
    this.controller.abort()
    this.closeProvider()
    void this.commit(this.rows(this.outcome, this.outcome !== 'ok'), (cur) => cur).catch((error) => {
      if (!(error instanceof CoreError && error.code === 'E_CLOSED'))
        this.s.d.logger.warn('model receipt settlement failed', {
          sessionKey: this.s.key,
          error: String(error),
        })
    })
  }
  private closeProvider(): void {
    if (!this.providerIterator || this.providerClosed) return
    this.providerClosed = true
    try {
      void this.retainTransport(Promise.resolve(this.providerIterator.return?.())).catch(
        bestEffort(this.s.d.logger, 'provider-close'),
      )
    } catch (error) {
      bestEffort(this.s.d.logger, 'provider-close')(error)
      /* provider cleanup cannot hold settlement */
    }
  }

  get settled(): boolean {
    return this.accounted
  }
  /** False only when the request certainly did not reach the provider. */
  get mayHaveSent(): boolean {
    return this.dispatched
  }
  private readonly primaryPermit
  private readonly turn
  private readonly op

  constructor(
    private readonly s: SessionImpl,
    private readonly input: ModelExecutionInput,
  ) {
    this.primaryPermit = input.settleTreeBudget ? undefined : treePermitOf(s, input.wire)
    if (this.primaryPermit) this.deferredTreeSpend = takeTreeSpend(s, () => this.dispatched, input.wire)
    this.turn = input.memory
    this.op = { turn: input.turnId, step: input.step }
    this.cancellation = AbortSignal.any([input.signal, s.ac.signal])
    this.signal = AbortSignal.any([this.cancellation, this.controller.signal])
    let finish!: () => void
    const freezing = s.trackEffectReceipt(
      new Promise<void>((resolve) => {
        finish = resolve
      }),
      (input.purpose ?? 'inference') === 'inference' ? () => this.deferSettlement() : undefined,
    )
    this.finishReceipt = finish
    this.release = s.loopScope.alive ? s.loopScope.own(this.cancelReceipt) : () => undefined
    // A public iterator can be abandoned at yield; Core's phase consumer always drives its finally.
    if (input.publicIterator) this.cancellation.addEventListener('abort', this.cancelReceipt, { once: true })
    if (freezing) this.deferSettlement()
    else if ((input.publicIterator && this.cancellation.aborted) || !s.loopScope.alive) this.cancelReceipt()
  }

  async *stream(): AsyncIterable<InferenceEvent> {
    const { s, input } = this
    let iterator: AsyncIterator<InferenceEvent> | undefined
    if (input.action) this.decodedDraft = new PrivateDraftSize()
    const draft = this.decodedDraft
    let hasCalls = false
    const limit = input.softClosing ? executionLimit(s) : turnTimeLimit(input.memory)
    const disarm =
      limit &&
      armTurnDeadline(
        limit,
        () => s.d.clock(),
        () => {
          this.deadlineExpired = true
          this.controller.abort('turn deadline reached')
        },
      )
    let ended = false
    let sent = false
    let done = false
    try {
      s.loopScope.assertAlive()
      this.signal.throwIfAborted()
      const permit = input.sidePermit ?? this.primaryPermit
      // A durable permit authorizes one physical send. Core settles it before scheduling a retry
      // with a separate permit, keeping ambiguous usage held against the same budget.
      const singleSend = input.retry === false || permit !== undefined
      const priced = !!s.d.provider.catalogPricing?.(input.wire.route, input.wire.model)
      const quoted = !!(permit && (permit.quote || permit.unpricedQuote))
      const decisionUnpriced = !!(input.decision?.unpriced && !priced)
      const guarded = !!(
        priced ||
        decisionUnpriced ||
        s.d.log.contextIdentity ||
        s.d.resolveAuthSnapshot ||
        quoted ||
        (permit && s.d.provider.physicalSendGate)
      )
      if (
        (input.decision &&
          (priced === Boolean(input.decision.unpriced) ||
            permit ||
            input.purpose !== 'side-call' ||
            input.transport)) ||
        ((priced ||
          decisionUnpriced ||
          quoted ||
          (permit && typeof s.d.provider.catalogPricing === 'function')) &&
          !s.d.provider.physicalSendGate)
      ) {
        this.reservationRefused = true
        this.error = {
          type: 'error',
          reason: 'error',
          code: 'AUTH',
          retryable: false,
          message: 'Physical model send unavailable',
        }
        yield this.error
        return
      }
      const options = {
        ...(guarded
          ? {
              onPhysicalDispatch: () => {
                this.dispatched = true
              },
            }
          : {}),
        ...input.transport,
        ...((priced || decisionUnpriced) && !permit
          ? {
              beforePhysicalSend:
                input.decision?.beforePhysicalSend ??
                pricedOutputGate(s, input.wire, input.transport?.beforePhysicalSend),
            }
          : {}),
        ...(permit && (s.d.provider.physicalSendGate || input.transport?.beforePhysicalSend)
          ? {
              beforePhysicalSend: primaryPriceGate(
                s,
                input.wire,
                permit,
                input.transport?.beforePhysicalSend,
                () => {
                  this.reservationRefused = true
                },
              ),
            }
          : {}),
        ...(draft
          ? {
              checkPrivateDelta: (stream: string, delta: string) => {
                this.rawDraft ??= new PrivateDraftSize()
                this.rawDraft.add(stream, delta)
              },
            }
          : {}),
        signal: this.signal,
        ...(input.inputTokens === undefined ? {} : { inputTokens: input.inputTokens }),
        toolNames: input.wire.tools.map((tool) => tool.name),
        ...(singleSend ? { retry: false as const } : {}),
      }
      recordToolAvailability(s, input.wire, input.headerSeq)
      const send = () => {
        s.loopScope.assertAlive()
        if (limit?.hardTimeLimit && isDeadlineExceeded(limit, s.d.clock())) {
          this.deadlineExpired = true
          this.controller.abort('turn deadline reached')
        }
        this.signal.throwIfAborted()
        if (input.purpose === 'side-call' || singleSend) return s.d.provider.infer(input.wire, options)
        return s.d.provider.infer(input.wire, {
          ...options,
          reportRetry: (retry) => {
            if (!this.signal.aborted && validateAgainst(ModelRetryAttempt, retry).ok)
              void s.diag('model-retry', { effectId: input.effect.effectId, retry })
          },
        })
      }
      const source = await interruptible(
        Promise.resolve(
          s.d.segments?.Inference && input.replaceable !== false && !guarded
            ? runCoreReplacement(
                s,
                'Inference',
                input.context ?? s.operationContext(),
                { request: input.wire, options },
                async () => send(),
              )
            : send(),
        ),
        this.signal,
        (source) => {
          if (source && typeof source[Symbol.asyncIterator] === 'function')
            void Promise.resolve(source[Symbol.asyncIterator]().return?.()).catch(
              bestEffort(s.d.logger, 'late-provider-close'),
            )
        },
      )
      if (!source || typeof source[Symbol.asyncIterator] !== 'function')
        throw new Error('Inference replacement returned a non-async stream')
      iterator = source[Symbol.asyncIterator]()
      this.providerIterator = iterator
      // A provider stream does its work on the first read; a non-streaming one yields nothing until
      // its response arrives, so from here on the request may have left even with no event seen.
      this.dispatched = !guarded && !this.signal.aborted
      for (;;) {
        const active = iterator
        const next = await interruptible(
          this.retainTransport(Promise.resolve().then(() => active.next())),
          this.signal,
        )
        if (next.done) {
          ended = true
          break
        }
        input.publicationCheck?.()
        let event = next.value
        if (input.action && draft) {
          input.action.check()
          if (event.type === 'text_delta' || event.type === 'thinking_delta') {
            if (!sent) throw new CoreError('E_ENVELOPE', 'missing sent')
            draft.add(event.type, event.delta)
            continue
          }
          if (event.type === 'toolcall_end') hasCalls = true
          if (event.type === 'toolcall_delta' || event.type === 'media') continue
          if (event.type === 'error')
            event = { ...event, message: 'Action response interrupted before verification.' }
          if (event.type === 'done') {
            draft.finish()
            event = { type: 'done', reason: event.reason, ...(event.timing ? { timing: event.timing } : {}) }
          }
        }
        if (event.type === 'sent') {
          if (sent) throw new CoreError('E_ENVELOPE', 'duplicate sent')
          const { stamp } = event
          if (
            (input.header &&
              (stamp.derived_hash !== input.header.derived_hash ||
                stamp.tool_schema_hash !== input.header.tool_schema_hash ||
                stamp.parser_version !== input.header.parser_version ||
                stamp.contract_id !== input.header.contract_id)) ||
            stamp.model.id !== input.wire.model ||
            stamp.model.route !== input.wire.route
          ) {
            this.error = {
              type: 'error',
              reason: 'error',
              code: 'CONTRACT_MISMATCH',
              message: 'provider sent stamp does not match the dispatched request',
              retryable: false,
            }
            this.controller.abort()
            this.closeProvider()
            yield this.error
            return
          }
          if (input.header)
            await s.d.log.append([
              s.ev(
                'request/sent',
                { ...stamp, tools: input.wire.tools },
                {
                  sourceEventSeqs: [input.headerSeq, input.intentSeq],
                },
              ),
            ])
          rememberMcpNames(s, input.wire.tools)
          sent = true
        } else if (!sent && event.type !== 'error') throw new CoreError('E_ENVELOPE', 'missing sent')
        s.loopScope.note()
        if (event.type === 'text_delta') this.text += event.delta
        if (event.type === 'thinking_delta') this.thinking += event.delta
        // Usage events describe totals for this request; the latest provider total wins.
        if (event.type === 'usage') this.usage = event
        if (event.type === 'done') {
          done = true
          this.completed = true
        }
        if (event.type === 'error') {
          this.error = event
          // Any other event before sent has already failed, so this error is the first event: the
          // request was refused before it was sent.
          if (!sent && !guarded) this.dispatched = false
        }
        if (event.type === 'done' || event.type === 'error') {
          this.timing = event.timing
          // Resume past the terminal yield so provider wrappers can finish their receipt/recording.
          // return() would skip that normal completion; cancellation still interrupts a stuck drain.
          const tail = await interruptible(
            this.retainTransport(Promise.resolve().then(() => active.next())),
            this.signal,
          )
          if (!tail.done) throw new CoreError('E_ENVELOPE', 'events after terminal')
          input.publicationCheck?.()
          this.providerClosed = true
          ended = true
        }
        if (
          input.action &&
          input.publicIterator &&
          event.type === 'done' &&
          event.reason === 'stop' &&
          !hasCalls
        ) {
          this.text = actionAnswer(input.action)
          yield { type: 'text_delta', delta: this.text }
        }
        yield event
        if (event.type === 'done') return
        if (event.type === 'error') return
      }
      if (!sent || !done) {
        this.error = {
          type: 'error',
          reason: 'error',
          code: 'TRANSPORT',
          message: !sent ? 'missing sent' : 'missing done',
          // A verified send followed by EOF is an interrupted request. Core discards its partial output.
          retryable: sent && !this.signal.aborted,
        }
        yield this.error
      }
    } catch (error) {
      if (!this.error || this.cancellation.aborted)
        this.error = {
          type: 'error',
          reason: this.cancellation.aborted ? 'aborted' : 'error',
          code: this.cancellation.aborted ? 'ABORTED' : 'TRANSPORT',
          message: input.action
            ? 'Action response interrupted before verification.'
            : error instanceof Error
              ? error.message
              : String(error),
          retryable:
            !this.cancellation.aborted &&
            !this.completed &&
            !(error instanceof CoreError && error.code === 'E_ENVELOPE'),
        }
      this.controller.abort()
      this.closeProvider()
      yield this.error
    } finally {
      disarm?.()
      if (!ended) {
        this.controller.abort()
        // Provider cleanup must also run when the driver abandons its public iterator.
        this.closeProvider()
      }
    }
  }

  get outcome(): EffectOutcome {
    const outcome =
      this.cancellation.aborted || this.error?.reason === 'aborted'
        ? 'aborted'
        : this.error
          ? 'error'
          : this.completed
            ? 'ok'
            : 'aborted'
    // A caller that chooses its own outcome reads only a session stop as aborted.
    return outcome === 'aborted' &&
      this.input.outcomeFromCaller &&
      this.s.op()?.control.status !== 'cancel_requested'
      ? 'error'
      : outcome
  }

  get content(): Array<{ type: 'text' | 'thinking'; text: string }> {
    return [
      ...(this.thinking ? [{ type: 'thinking' as const, text: this.thinking }] : []),
      ...(this.text ? [{ type: 'text' as const, text: this.text }] : []),
    ]
  }

  withinWindow(window?: { input: number; limit: number }): boolean {
    const tokens = this.usage?.tokens
    if (!window || !tokens || this.outcome !== 'ok') return false
    const input = tokens.input + tokens.cacheRead + tokens.cacheWrite
    return (
      this.dispatched &&
      input > 0 &&
      input <= window.limit &&
      tokens.output > 0 &&
      tokens.output <= (this.input.wire.sampling?.maxTokens ?? 0)
    )
  }

  rows(outcome: EffectOutcome, interrupted: boolean): EventInput[] {
    const { usage, error, timing, input } = this
    if (this.cancellation.aborted) {
      if (!input.outcomeFromCaller) outcome = 'aborted'
      interrupted = true
    }
    const response = usage?.response ?? error?.response
    // The caller's estimate stands in for missing usage only when the request may have been sent. A
    // request that certainly was not cost nothing, and streamed no text to estimate output from.
    const estimate =
      usage || !input.unobserved
        ? undefined
        : this.dispatched
          ? input.unobserved
          : { inputTokens: 0, credits: 0 }
    // A provider rejection without output (e.g. AUTH or RATE_LIMIT) is not a lost stream.
    const estimateWire =
      this.dispatched &&
      (!error ||
        error.reason === 'aborted' ||
        error.code === 'TRANSPORT' ||
        error.code === 'TIMEOUT' ||
        this.text.length > 0 ||
        this.thinking.length > 0)
    const spend: CostLedger = {
      purpose: input.purpose ?? 'inference',
      ...(input.sourceTurn === undefined ? {} : { sourceTurn: input.sourceTurn }),
      effectId: input.effect.effectId,
      model: input.wire.model,
      tokens: usage?.tokens ?? {
        input: estimate
          ? this.dispatched
            ? interruptedInputTokens(input.wire, input.inputTokens, estimate.inputTokens)
            : 0
          : estimateWire
            ? interruptedInputTokens(input.wire, input.inputTokens, estimateRequestTokens(input.wire))
            : 0,
        output:
          (this.rawDraft ?? this.decodedDraft)?.estimatedTokens ?? estimateTokens(this.text + this.thinking),
        cacheRead: 0,
        cacheWrite: 0,
      },
      ...(usage?.credits !== undefined
        ? { credits: usage.credits }
        : estimate?.credits !== undefined
          ? { credits: estimate.credits }
          : {}),
      creditSource: usage?.creditSource ?? 'estimated',
      ...(usage?.billing ? { billing: usage.billing } : {}),
      ...(usage?.timing || timing ? { timing: { ...usage?.timing, ...timing } } : {}),
      ...(response ? { response } : {}),
      ...(interrupted || (!usage && this.dispatched) ? { interrupted: true } : {}),
      ...auditFields(input.extraCostFields),
    }
    return [this.s.ev('cost/ledger', spend), input.effect.settle(outcome)]
  }

  /** A phase failure leaves durable settlement to the terminal transaction or next open. */
  deferSettlement(): void {
    const [candidate] = this.pendingCost ? [this.pendingCost] : this.rows('error', true)
    const cost = candidate && validateAgainst(CostLedgerSchema, candidate.data).ok ? candidate : undefined
    if (this.s.state.pendingEffects.has(this.input.effect.effectId)) {
      this.deferredTreeSpend ??= this.input.settleTreeBudget ?? takeTreeSpend(this.s)
      this.s.inferenceFailureSettlements.set(this.input.effect.effectId, {
        ...(cost ? { cost } : {}),
        committed: (row, seq) => this.accountCost(row.data as CostLedger, seq),
      })
    }
    this.deferred = true
    this.controller.abort()
    this.closeProvider()
    if (this.accounted) return
    this.accounted = true
    this.cancellation.removeEventListener('abort', this.cancelReceipt)
    this.release()
    this.finishReceipt()
  }

  /** The same atomic settlement and billing record, whether called by a phase or a generic port. */
  commit(events: EventInput[], next: Parameters<SessionImpl['transition']>[1]): Promise<void> {
    if (this.deferred)
      return Promise.reject(new CoreError('E_CLOSED', 'Model settlement belongs to failed turn'))
    if (this.recording)
      return this.recording.then(async () => {
        const continuation = events.filter(
          (row) =>
            !(
              ['cost/ledger', 'effect/settled'].includes(row.type) &&
              (row.data as { effectId?: string }).effectId === this.input.effect.effectId
            ),
        )
        if (continuation.length) {
          this.s.loopScope.assertAlive()
          await this.append(continuation, next)
        }
      })
    this.accounted = true
    this.recording = this.record(events, next).finally(() => {
      this.cancellation.removeEventListener('abort', this.cancelReceipt)
      this.release()
      this.finishReceipt()
    })
    return this.recording
  }

  /** The caller's writer when it brings one, otherwise a session transition to `next`. */
  private append(
    events: EventInput[],
    next: Parameters<SessionImpl['transition']>[1],
  ): Promise<readonly Seq[]> {
    return this.input.write ? this.input.write(events) : this.s.transition(events, next)
  }

  private async record(events: EventInput[], next: Parameters<SessionImpl['transition']>[1]): Promise<void> {
    // Public loop iterators can settle directly, without the primary inference driver.
    if (this.deadlineExpired && this.s.op()?.meta.turn === this.input.turnId) await requestTimeout(this.s)
    const index = events.findIndex(
      (row) => row.type === 'cost/ledger' && (row.data as CostLedger).effectId === this.input.effect.effectId,
    )
    const cost = events[index]?.data as CostLedger | undefined
    if (!cost) throw new CoreError('E_RELATION', 'Model settlement requires exactly one spend')
    this.pendingCost = events[index]
    let costSeq: Seq | undefined
    let failed = false
    let failure: unknown
    try {
      costSeq = (await this.append(events, next))[index]
    } catch (error) {
      failed = true
      failure = error
      if (error instanceof CoreError && typeof error.detail?.costSeq === 'number')
        costSeq = error.detail.costSeq
    }
    if (validateAgainst(CostLedgerSchema, cost).ok) await this.accountCost(cost, costSeq)
    if (failed) throw failure
  }

  private async accountCost(cost: CostLedger, costSeq?: Seq): Promise<void> {
    if (!this.billed) {
      this.billed = true
      const ok = await this.s.d.runtime
        .billingRecord({
          ...cost,
          sessionKey: this.s.key,
          lane: this.s.lane,
          turn: this.op.turn,
          step: this.op.step,
        })
        .catch((error: unknown) => {
          this.input.onBillingFailure?.()
          throw error
        })
      if (!ok) {
        this.input.onBillingFailure?.()
        if (this.turn) this.turn.ledgerFailed = true
        if (this.s.loopScope.alive) await this.s.diag('seam-failed', { seam: 'billing', op: 'record' })
      }
    }
    if (costSeq !== undefined)
      await (
        this.deferredTreeSpend ??
        this.input.settleTreeBudget ??
        ((credits, seq, source) => settleTreeSpend(this.s, credits, seq, source))
      )(cost.credits, costSeq, cost.creditSource)
  }
}
