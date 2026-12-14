import { validateAgainst } from '@agnes/protocol'
import { ContextPipelinePins as PinsSchema } from '@agnes/protocol/gen/context-pipeline'
import type { CallUsage, CompactionTicket, ContextPipelinePins } from './contracts.js'

export const DEFAULT_CONTEXT_PIPELINE_PINS: ContextPipelinePins = Object.freeze({
  assembly: 'legacy',
  results: 'legacy',
  summary: 'legacy',
  refs: 'legacy',
})
export function isContextPipelinePins(value: unknown): value is ContextPipelinePins {
  return validateAgainst(PinsSchema, value).ok
}

type TicketIdentity = Pick<CompactionTicket, 'writerEpoch' | 'issueSeq'>
export function ticketId({ writerEpoch, issueSeq }: TicketIdentity): string {
  if (
    !writerEpoch ||
    /[\r\n\u2028\u2029]/u.test(writerEpoch) ||
    !Number.isSafeInteger(issueSeq) ||
    issueSeq < 1
  )
    throw new RangeError('invalid compaction ticket')
  return `${writerEpoch}:${issueSeq}`
}
export function parseTicketId(id: string): TicketIdentity | null {
  const match = /^(.+):([1-9][0-9]*)$/.exec(id)
  if (!match) return null
  const issueSeq = Number(match[2])
  return Number.isSafeInteger(issueSeq) ? { writerEpoch: match[1]!, issueSeq } : null
}

/** Classify a ticket after the writer has checked for an already committed receipt. */
export function ticketDiscardReason(
  flags: Readonly<{
    closed: boolean
    cancelled: boolean
    authChanged: boolean
    stale: boolean
  }>,
) {
  if (flags.closed) return 'closed'
  if (flags.cancelled) return 'cancelled'
  if (flags.authChanged) return 'auth-changed'
  return flags.stale ? 'stale' : null
}

type UsageFields = Pick<
  CallUsage,
  'provider' | 'account' | 'attemptId' | 'stage' | 'rawSemantics' | 'disposition'
>
export type RawCallUsage = UsageFields &
  Readonly<{
    /** Provider prompt total, or ordinary input alone for disjoint buckets. */
    input?: number | null
    cachedRead?: number | null
    cachedWrite?: number | null
    output?: number | null
  }>

function isTokenCount(value: number | null): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function tokenCount(value: number | null | undefined): number | null {
  if (value == null) return null
  if (!isTokenCount(value)) throw new RangeError('invalid token count')
  return value
}
export function normalizeCallUsage(raw: RawCallUsage): CallUsage {
  const { provider, account, attemptId, stage, rawSemantics, disposition } = raw
  const input = tokenCount(raw.input)
  const cachedRead = tokenCount(raw.cachedRead)
  const cachedWrite = tokenCount(raw.cachedWrite)
  let inputTotal = input
  if (rawSemantics === 'disjoint buckets') {
    inputTotal =
      input === null || cachedRead === null || cachedWrite === null
        ? null
        : tokenCount(input + cachedRead + cachedWrite)
  }
  return {
    provider,
    account,
    attemptId,
    stage,
    rawSemantics,
    disposition,
    inputTotal,
    cachedRead,
    cachedWrite,
    output: tokenCount(raw.output),
  }
}

export interface SummaryTerminal {
  readonly finishReasons: readonly string[]
  readonly text: string
  readonly toolCall: boolean
  readonly deviation: boolean
  readonly cancelled: boolean
  readonly failed: boolean
  readonly stale: boolean
  readonly attemptId: string | null
  readonly usage: CallUsage | null
}
/** Passing permits content validation only. It grants neither adoption nor payment authority. */
export function isAcceptableSummaryTerminal(terminal: SummaryTerminal): boolean {
  const { usage } = terminal
  return (
    terminal.finishReasons.length === 1 &&
    terminal.finishReasons[0] === 'stop' &&
    terminal.text.trim().length > 0 &&
    !terminal.toolCall &&
    !terminal.deviation &&
    !terminal.cancelled &&
    !terminal.failed &&
    !terminal.stale &&
    !!terminal.attemptId &&
    usage != null &&
    !!usage.provider &&
    !!usage.account &&
    usage.attemptId === terminal.attemptId &&
    isTokenCount(usage.inputTotal) &&
    isTokenCount(usage.output) &&
    usage.disposition === 'used'
  )
}

/** The lane owner supplies its latest issued sequence even when that newer attempt failed. */
export function classifyCompactionTicket(
  ticket: CompactionTicket,
  head: Pick<CompactionTicket, 'session' | 'incarnation' | 'lane'> &
    Readonly<{
      writerEpoch: string
      latestIssueSeq: number
      abortRevision: number
      admittedInputStamp: number
      replaceGeneration: number
      authEpoch: string
      configHash: string
      closed: boolean
    }>,
) {
  return ticketDiscardReason({
    closed: head.closed,
    cancelled: ticket.abortRevision !== head.abortRevision,
    authChanged: ticket.authEpoch !== head.authEpoch,
    stale:
      ticket.session !== head.session ||
      ticket.incarnation !== head.incarnation ||
      ticket.lane !== head.lane ||
      ticket.writerEpoch !== head.writerEpoch ||
      ticket.issueSeq !== head.latestIssueSeq ||
      ticket.admittedInputStamp !== head.admittedInputStamp ||
      ticket.baseGeneration !== head.replaceGeneration ||
      ticket.configHash !== head.configHash,
  })
}
