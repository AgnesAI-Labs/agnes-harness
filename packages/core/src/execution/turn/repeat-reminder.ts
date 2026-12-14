import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { DecisionSnapshot, ToolResult } from '@agnes/extension-api'

/**
 * A notice when the model runs the same call again and again: the same tool, the same arguments and
 * the same result, in a row. The result is part of the key on purpose: polling a job or a status
 * repeats its arguments while the answer changes, and that is not a loop. Times and short durations
 * in the result are ignored (see `withoutTiming`), since they differ on every run of the same command.
 * The notice is written before the next model request, after the results of the batch that earned it;
 * the tool result itself is recorded as the tool returned it. It only advises; the call is never
 * refused or rewritten.
 */

/** The run lengths that get a note: a gentle one, then two that name the call. */
export const REPEAT_REMINDER_AT: readonly number[] = [3, 5, 8]
const ARGS_PREVIEW_CHARS = 500

export const unattendedRefusalText =
  'unattended-refused: this turn refuses approval-dependent steps because no approver is available.'
export const refusalReminder = (_snapshot: DecisionSnapshot) => unattendedRefusalText

export function rememberRefusalReminder(owner: object, snapshot: DecisionSnapshot) {
  if (snapshot.result?.code !== 'unattended-refused') return
  const call = (snapshot.request.spec.subject as { call?: { name?: string; args?: unknown } } | null)?.call
  if (!call?.name) return
  noteRepeatedCall(
    owner,
    call.name,
    call.args,
    { content: [{ type: 'text' as const, text: unattendedRefusalText }] },
    'This action requires an approver. Stop repeating it. Use an allowed action or report the blocked work in your final answer.',
  )
}

const GENTLE =
  'You are repeating the exact same tool call with identical arguments and the same result. Analyze the previous result before calling again; if the task is not done, try a different approach or different arguments.'

// Times and short durations differ on every run of the same command, so they are blanked before the
// result is compared: a failing test that prints "Done in 2.31s" and then "Done in 2.34s" is one loop, not
// two answers. A wait that counts down ("30s left", "10 seconds remaining") and minutes or longer are kept,
// so they still read as progress.
const CLOCK =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?|(?<![\d:])\d{1,2}:\d{2}:\d{2}(?:\.\d+)?(?![\d:])/g
const SHORT_DURATION =
  /(?<![\w.-])\d+(?:\.\d+)?[ ]?(?:ms|s|secs?|seconds?)\b(?!\s+(?:left|remaining|to go|until|more)\b)/g

function withoutTiming(content: ToolResult['content']): ToolResult['content'] {
  return content.map((block) =>
    block.type === 'text'
      ? { ...block, text: block.text.replace(CLOCK, '<time>').replace(SHORT_DURATION, '<duration>') }
      : block,
  )
}

/** Per session (the owner is the session object): the key of the last call and how many times in a row. */
const runs = new WeakMap<object, { key: string; count: number }>()

/** Per session: the notices its repeated calls have earned and no request has carried yet. */
const pending = new WeakMap<object, string[]>()

/** Counts one settled call and queues a notice when it completes a run of identical calls. */
export function noteRepeatedCall(
  owner: object,
  name: string,
  args: unknown,
  result: Pick<ToolResult, 'content'>,
  guidance?: string,
): void {
  let argsJson: string
  let key: string
  try {
    argsJson = canonicalJson(args)
    key = `${name}\u0000${argsJson}\u0000${sha256Hex(canonicalJson(withoutTiming(result.content)))}`
  } catch {
    return
  }
  const last = runs.get(owner)
  const count = last?.key === key ? last.count + 1 : 1
  runs.set(owner, { key, count })
  if (!REPEAT_REMINDER_AT.includes(count)) return
  const text =
    count === REPEAT_REMINDER_AT[0]
      ? (guidance ?? GENTLE)
      : `Repeated tool call detected: ${name} called ${count} times in a row with the same arguments and the same result: ${argsJson.slice(0, ARGS_PREVIEW_CHARS)}. Stop repeating it; change the approach or ask the user.`
  pending.set(owner, [...(pending.get(owner) ?? []), text])
}

/** The queued notices, for the request being prepared; they stay queued until one is sent. */
export const repeatedCallNotices = (owner: object): readonly string[] => pending.get(owner) ?? []

/** A request carrying the queued notices was recorded as sent. */
export function repeatedCallNoticesSent(owner: object): void {
  pending.delete(owner)
}
