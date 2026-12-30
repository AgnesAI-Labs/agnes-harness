import { type FrozenPlan, ticketId } from '@agnes/core-common/context-pipeline'
import { CoreError } from '@agnes/core-common/types'
import { withTimeout } from '@agnes/core-effects/effects/wrap'
import { createBackgroundAppendAuthority } from '@agnes/core-ledger/log/session-log'
import type { SideCallPort } from '@agnes/extension-api'
import type { RequestBody } from '@agnes/protocol'
import type { PhysicalAdmission } from '../execution/turn/compaction-admission.js'
import type { SummaryEvidence } from '../orchestrator/context-paid-attempt.js'
import { createSideCallEffectPort } from '../orchestrator/side-call-effect-port.js'
import {
  executeSideCall,
  type IndependentSideCallExecution,
  type SideCallExecutionSource,
} from '../orchestrator/side-call-executor.js'
import type { ContextHistory } from '../request/context-history.js'
import { bindWire } from '../request/context-send.js'
import { omitsEnvelope, wrapNoteData } from '../request/envelope.js'
import { LoopScope } from '../step/loop-deadline.js'
import type { SessionImpl } from '../step/session.js'
import { type SegmentReceipt, summaryCaller } from './late-receipt.js'
import { sessionForLoop, sessionIdentity } from './scope.js'
import { namespacedInvocationId, type ScopedSideCallPort } from './scoped-side-call.js'
import { inFlight } from './side-call-receipts.js'
import { sideCallRequests } from './side-call-request.js'

const claims = new WeakMap<object, Set<string>>()
const billingFailures = new WeakSet<object>()

/** Fresh authority for one completed source. It owns no foreground operation or turn claim. */
export function createSessionWorkSideCall(
  session: SessionImpl,
  input: { caller: string; source: SideCallExecutionSource; signal?: AbortSignal },
): ScopedSideCallPort & { spendAllowed(): boolean; billingFailed(): void; drained(): Promise<void> } {
  return sessionWorkPort(session, input)
}

type WorkInput = { caller: string; source: SideCallExecutionSource; signal?: AbortSignal }
type PaidSegment = NonNullable<IndependentSideCallExecution['compaction']> & {
  admitPhysical(wire: RequestBody): Promise<PhysicalAdmission>
  logicalId: string
  segment: number
}

function sessionWorkPort(session: SessionImpl, input: WorkInput, paid?: PaidSegment) {
  const controller = new AbortController()
  const scope = new LoopScope()
  const authority = createBackgroundAppendAuthority(session.d.log, input.source, input.caller)
  const s = sessionForLoop(session, { scope, controller, backgroundAuthority: authority.token })
  const owner = sessionIdentity(session)
  const execution: IndependentSideCallExecution = {
    source: Object.freeze({ ...input.source }),
    get ledgerFailed() {
      return billingFailures.has(owner)
    },
    set ledgerFailed(failed: boolean) {
      if (failed) billingFailures.add(owner)
    },
  }
  const { turn, startSeq, endSeq, lastAssistantSeq } = execution.source
  const requests = sideCallRequests(s, input.caller, { turn, startSeq, endSeq, lastAssistantSeq })
  const effects = createSideCallEffectPort(s)
  const pending = new Set<Promise<unknown>>()
  const transports = new Set<Promise<void>>()
  const identity = session.state.session
  let closed = false
  const cancel = () => {
    authority.revoke()
    controller.abort()
    scope.revoke()
  }
  const off = session.onCancelled(cancel)
  input.signal?.addEventListener('abort', cancel, { once: true })
  if (input.signal?.aborted) cancel()
  const assertLive = () => {
    if (closed || controller.signal.aborted || session.closingOrClosed || session.state.session !== identity)
      throw new CoreError('E_CLOSED', 'Background invocation is closed')
    scope.assertAlive()
    paid?.current()
    const actual = session.state.completedTurns.get(endSeq)
    if (
      !execution.source.hard &&
      (!actual ||
        actual.lane !== session.lane ||
        actual.turn !== turn ||
        actual.startSeq !== startSeq ||
        actual.lastAssistantSeq !== lastAssistantSeq)
    )
      throw new CoreError('E_RELATION', 'Background source boundary is not a completed turn')
  }
  const track = <T>(work: () => Promise<T>) => {
    const promise = Promise.resolve().then(() => {
      assertLive()
      return work()
    })
    pending.add(promise)
    void promise.then(
      () => pending.delete(promise),
      () => pending.delete(promise),
    )
    return promise
  }
  const port: SideCallPort = {
    prepare: (options) =>
      track(async () => {
        const prepared = await requests.prepare({
          ...options,
          invocationId: namespacedInvocationId(input.caller, options.invocationId ?? s.d.ids.effectId()),
        })
        assertLive()
        return prepared
      }),
    invoke: (prepared, signal) => {
      let transport = Promise.resolve()
      let release = () => {}
      const logical = track(async () => {
        if (!(signal instanceof AbortSignal))
          throw new CoreError('E_ENVELOPE', 'Invalid side call signal', { reason: 'signal' })
        const call = requests.resolve(prepared)
        const held = claims.get(owner) ?? new Set<string>()
        const id = call.binding.effectId
        if (held.has(id)) throw inFlight()
        held.add(id)
        claims.set(owner, held)
        release = () => {
          held.delete(id)
        }
        const prior = await effects.status(prepared.invocationId)
        assertLive()
        if (prior.status === 'in-flight') throw inFlight()
        if (prior.status === 'finished') {
          if (prior.requestHash !== prepared.requestHash)
            throw new CoreError('E_RELATION', 'Side call identity reused', { reason: 'invocation-reused' })
          return prior.result
        }
        const callSignal = AbortSignal.any([signal, controller.signal])
        if (paid) bindWire(call.request, paid.history, paid.current)
        const plan = paid
          ? {
              ...call,
              compactionAdmission: await withTimeout(
                paid.admitPhysical(call.request),
                5000,
                'final summary admission',
                callSignal,
              ),
              binding: { ...call.binding, compaction: { logicalId: paid.logicalId, segment: paid.segment } },
            }
          : call
        return executeSideCall(s, effects, plan, callSignal, {
          ...(paid
            ? {
                compaction: {
                  ...paid,
                  current() {
                    paid.current()
                    requests.resolve(prepared)
                  },
                },
              }
            : {}),
          source: execution.source,
          get ledgerFailed() {
            return execution.ledgerFailed
          },
          set ledgerFailed(failed: boolean) {
            execution.ledgerFailed = failed
          },
          retainTransport(work) {
            transport = work
            transports.add(work)
            void work.then(
              () => transports.delete(work),
              () => transports.delete(work),
            )
          },
        })
      })
      const physical = logical
        .then(
          async (result) => {
            await transport
            return result
          },
          async (error: unknown) => {
            await transport
            throw error
          },
        )
        .finally(() => release())
      if (!paid) return physical
      void physical.catch(() => undefined)
      return logical
    },
    status: (id) => track(() => effects.status(namespacedInvocationId(input.caller, id))),
  }
  return Object.freeze({
    ...port,
    drained: async () => {
      await Promise.allSettled([...pending])
      while (transports.size) await Promise.allSettled([...transports])
    },
    spendAllowed: () => !execution.ledgerFailed && !execution.source.hard,
    billingFailed: () => {
      execution.ledgerFailed = true
    },
    async close() {
      closed = true
      cancel()
      off()
      input.signal?.removeEventListener('abort', cancel)
      await Promise.allSettled([...pending])
    },
  })
}

/** The C5 producer supplies a narrow, already authorised summary request. Side calls have
 * no tools: preserve call/result identity as quoted data and reject non-text media/replay. */
export function compactionMessages(
  messages: RequestBody['messages'],
  nonce: string,
  plain = false,
): RequestBody['messages'] {
  return messages.map((message, index) => {
    if (message.content.some((block) => block.type !== 'text'))
      throw new CoreError('E_ENVELOPE', 'background summary requires text-only frozen sources')
    if (message.role === 'tool_result' || (message.role === 'assistant' && message.toolCalls?.length))
      return {
        role: 'user',
        content: [{ type: 'text', text: wrapNoteData(nonce, JSON.stringify(message), index, plain) }],
      }
    return { role: message.role, content: message.content } as RequestBody['messages'][number]
  })
}

export async function runBackgroundSegment(
  session: SessionImpl,
  source: SideCallExecutionSource,
  plan: FrozenPlan,
  segment: number,
  wire: RequestBody,
  history: ContextHistory,
  admitPhysical: PaidSegment['admitPhysical'],
  checkEscrow: PaidSegment['checkEscrow'],
  signal: AbortSignal,
  checkOwner: () => void,
  terminal: (value: SummaryEvidence) => void,
  register: (
    receipt: SegmentReceipt,
    evidence: () => SummaryEvidence | undefined,
    drained: () => Promise<void>,
  ) => void,
) {
  const ticket = plan.ticket
  const current = () => {
    checkOwner()
    signal.throwIfAborted()
    session.contextWriter.assertCurrent(ticket)
    history.check()
    if (
      source.hard ||
      !session.d.sideCallQuota ||
      wire.kind !== 'summary' ||
      wire.tools.length ||
      history.session !== ticket.session ||
      history.lane !== ticket.lane ||
      history.cut !== ticket.baseUpto ||
      history.consumer !== session.envelopeCache ||
      history.incarnation !== ticket.incarnation ||
      history.authEpoch !== ticket.authEpoch ||
      wire.sessionKey !== session.key ||
      ticket.range.endSeq > source.endSeq
    )
      throw new CoreError('E_RELATION', 'background summary is outside its frozen scope')
  }
  current()
  let evidence: SummaryEvidence | undefined
  const attemptIds: string[] = []
  const work = sessionWorkPort(
    session,
    { caller: summaryCaller, source, signal },
    {
      history,
      admitPhysical,
      checkEscrow,
      current,
      terminal,
      logicalId: ticket.logicalId,
      segment,
      attempted: (id) => attemptIds.push(id),
      evidence: (value) => {
        evidence = value
      },
    },
  )
  try {
    const prepared = await work.prepare({
      label: 'core.compaction',
      target: { route: wire.route, model: wire.model },
      invocationId: ticketId(ticket) + ':' + segment,
      system: wire.system,
      messages: compactionMessages(wire.messages, session.turn!.nonce, omitsEnvelope(session.preset)),
      sampling: {
        ...wire.sampling,
        maxTokens: wire.sampling?.maxTokens ?? plan.maxSummaryTokens,
      },
    })
    register(
      { segment, effectId: 'side:' + prepared.invocationId, requestHash: prepared.requestHash, attemptIds },
      () => evidence,
      work.drained,
    )
    const result = await work.invoke(prepared, signal)
    current()
    if (result.status !== 'ok')
      throw new CoreError(
        result.status === 'refused' ? 'E_BUDGET' : 'E_ENVELOPE',
        'background summary terminal rejected',
        result.status === 'refused'
          ? { reason: 'budget', refusal: result.reason }
          : { reason: 'terminal-rejected' },
      )
    return result.text
  } finally {
    await work.close()
  }
}
