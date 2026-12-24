import type { DecisionSnapshot, EventEnvelope, SessionStart, ToolCall, TurnEndReason } from '@agnes/protocol'

export const RESULT_V = 'agnes-cli-result/v1' as const

export type CliResult = {
  sessionId: string
  reason: TurnEndReason
  exitCode: number
  lastSeq: number
  credits?: unknown
  cancelledTools?: Array<{ toolUseId: string; name: string; outcome: 'aborted' }>
  ticket?: string
  text?: string
  /** An `error` turn's code (never its message, which can carry provider text). */
  error?: { code: string; closeError?: { code: string } }
  /** `--output-schema`: the final reply parsed and validated. */
  structured?: unknown
}

/** One line, machine-first: the last thing `--mode json` writes, and the only thing it promises. */
export function cliResultLine(o: CliResult): string {
  return `${JSON.stringify({ v: RESULT_V, ...o })}\n`
}

export type TerminalFrame = { exitCode: number; written: Promise<void> }

/**
 * Only the server assigns ledger cursors. A CLI interruption receipt references its observed
 * call without inventing a server seq or claiming a remote effect was rolled back.
 */
export function printTranscript(streamEvents: boolean, write: (text: string) => Promise<void>) {
  const pending = new Map<string, { toolUseId: string; name: string; seq: number; lane: string }>()
  let terminal: TerminalFrame | undefined
  return {
    observe(event: EventEnvelope) {
      if (terminal) return
      if (event.type !== 'tool/call' && event.type !== 'tool/result') return
      const { toolUseId, name } = event.data as ToolCall
      if (event.type === 'tool/call')
        pending.set(toolUseId, { toolUseId, name, seq: event.seq, lane: event.lane ?? 'main' })
      if (event.type === 'tool/result') pending.delete(toolUseId)
    },
    finish(result: CliResult, interrupted: boolean) {
      if (terminal) return terminal
      const cancelled = interrupted ? [...pending.values()] : []
      const receipts = streamEvents
        ? cancelled.map(
            ({ toolUseId, seq, lane }) =>
              JSON.stringify({
                schema: 'agnes-cli-interruption/v1',
                sessionId: result.sessionId,
                event: {
                  type: 'tool/result',
                  lane,
                  sourceEventSeqs: [seq],
                  data: {
                    toolUseId,
                    isError: true,
                    aborted: true,
                    code: 'CLI_INTERRUPTED',
                    content: [
                      {
                        type: 'text',
                        text: 'Observation interrupted before the tool returned a result. Its outcome is unknown.',
                      },
                    ],
                  },
                },
              }) + '\n',
          )
        : []
      const written = write(
        receipts.join('') +
          cliResultLine({
            ...result,
            ...(cancelled.length
              ? {
                  cancelledTools: cancelled.map(({ toolUseId, name }) => ({
                    toolUseId,
                    name,
                    outcome: 'aborted' as const,
                  })),
                }
              : {}),
          }),
      )
      terminal = { exitCode: result.exitCode, written }
      return terminal
    },
  }
}

/** Keep only the current answer and the candidate needed if completion review is interrupted. */
export function collectPrintAnswer() {
  let latest = '',
    nonempty = '',
    completed = ''
  let interruptedLane: string | undefined
  let continuationLane: string | undefined
  return {
    observe(event: EventEnvelope) {
      const lane = event.lane ?? 'main'
      if (
        event.type === 'x/core/output-continuation' &&
        event.origin === 'system' &&
        event.trust === 'trusted' &&
        lane === interruptedLane
      )
        continuationLane = lane
      if (event.type !== 'assistant/message') return
      const message = event.data as { stopReason?: string }
      latest = (continuationLane === lane ? latest : '') + lastAssistantText([event])
      continuationLane = undefined
      interruptedLane = message.stopReason === 'max_tokens' ? lane : undefined
      if (latest) {
        nonempty = latest
        if (message.stopReason === 'end_turn') completed = latest
      }
    },
    text: (review: boolean) => (review ? completed || nonempty : latest),
  }
}

export const EVENT_V = 'agnes-cli-event/v1' as const

/** One session event per line, as it arrives: what `--mode stream-json` writes before the result line. */
export function cliEventLine(event: EventEnvelope): string {
  // Keep the public envelope valid without exposing private, pinned prompt text.
  // The stored session and the model still use the original configuration.
  if (event.type === 'session/start') {
    const data = event.data as SessionStart
    if (data.systemPrompt) {
      const { hash, provider } = data.systemPrompt
      const safe = { ...data, systemPrompt: { provider, hash, config: {} } }
      return `${JSON.stringify({ schema: EVENT_V, event: { ...event, data: safe } })}\n`
    }
  }
  return `${JSON.stringify({ schema: EVENT_V, event })}\n`
}

/**
 * The current unanswered decision a parked turn left behind. Read only each handle's latest
 * state so an answered, consumed or invalidated request cannot revive its earlier open state.
 */
export function findParkedTicket(events: EventEnvelope[]): string | undefined {
  const seen = new Set<string>()
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as EventEnvelope
    if (e.type === 'decision/state') {
      const value = e.data as Partial<DecisionSnapshot> | null
      const id = value?.handle?.id
      if (typeof id !== 'string' || !id || seen.has(id)) continue
      seen.add(id)
      if (value?.result === null && value.consumption === null && value.invalidation === null) return id
    }
  }
  return undefined
}

/**
 * The answer a `-p` run prints. `assistant/message.content` is a union of text and thinking blocks
 * (session-v1.json), and only the text half is the answer: printing thinking would put reasoning
 * the model was not asked to publish into a script's stdout.
 * An incomplete review prefers a completed candidate; older streams fall back to visible text.
 */
export function lastAssistantText(events: EventEnvelope[], reviewCandidate = false): string {
  let fallback = ''
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i] as EventEnvelope
    if (e.type !== 'assistant/message') continue
    const message = e.data as { content?: Array<{ type: string; text?: string }>; stopReason?: string } | null
    const content = message?.content ?? []
    const text = content
      .filter((b) => b.type === 'text')
      .map((b) => b.text ?? '')
      .join('')
    if (!reviewCandidate) return text
    if (text) {
      fallback ||= text
      if (message?.stopReason === 'end_turn') return text
    }
  }
  return fallback
}
