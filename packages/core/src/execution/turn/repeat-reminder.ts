import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { type RetentionAttempt, retentionCost } from '@agnes/core-effects/effects/tool-result'
import type { DecisionSnapshot, ToolResult } from '@agnes/extension-api'

/**
 * A note on a tool result when the model runs the same call again and again: the same tool, the same
 * arguments and the same result, in a row. The result is part of the key on purpose: polling a job or a
 * status repeats its arguments while the answer changes, and that is not a loop. Times and short durations in the
 * result are ignored (see `withoutTiming`), since they differ on every run of the same command. The note rides at the end
 * of the result the ledger keeps, so it adds no message of its own and moves no cached prefix. It only
 * advises; the call itself is never refused or rewritten.
 */

/** The run lengths that get a note: a gentle one, then two that name the call. */
export const REPEAT_REMINDER_AT: readonly number[] = [3, 5, 8]
const ARGS_PREVIEW_CHARS = 500
const BLOCK_LIMIT = 256

export const unattendedRefusalText =
  'unattended-refused: this turn refuses approval-dependent steps because no approver is available.'
const refusalText = new WeakMap<DecisionSnapshot, string>()
export const refusalReminder = (snapshot: DecisionSnapshot) =>
  refusalText.get(snapshot) ?? unattendedRefusalText

export function rememberRefusalReminder(owner: object, snapshot: DecisionSnapshot) {
  if (snapshot.result?.code !== 'unattended-refused') return
  const call = (snapshot.request.spec.subject as { call?: { name?: string; args?: unknown } } | null)?.call
  if (!call?.name) return
  const result = withRepeatReminder(
    owner,
    call.name,
    call.args,
    {
      content: [{ type: 'text' as const, text: unattendedRefusalText }],
    },
    undefined,
    undefined,
    'This action requires an approver. Stop repeating it. Use an allowed action or report the blocked work in your final answer.',
  )
  refusalText.set(snapshot, result.content.map((block) => block.text).join('\n'))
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

export function withRepeatReminder<T extends Pick<ToolResult, 'content'>>(
  owner: object,
  name: string,
  args: unknown,
  result: T,
  retention?: RetentionAttempt,
  byteLimit = Infinity,
  guidance?: string,
  deliveryTurn?: object,
  trackInterleaved = false,
): T {
  let argsJson: string
  let key: string
  try {
    argsJson = canonicalJson(args)
    key = `${name}\u0000${argsJson}\u0000${sha256Hex(canonicalJson(withoutTiming(result.content)))}`
  } catch {
    return result
  }
  const last = runs.get(owner)
  const count = last?.key === key ? last.count + 1 : 1
  runs.set(owner, { key, count })
  const advice = deliveryTurn
    ? deliveryLoopNote(deliveryTurn, name, args, result, trackInterleaved)
    : undefined
  if (!advice && !REPEAT_REMINDER_AT.includes(count)) return result
  const text =
    advice ??
    (count === REPEAT_REMINDER_AT[0]
      ? (guidance ?? GENTLE)
      : `Repeated tool call detected: ${name} called ${count} times in a row with the same arguments and the same result: ${argsJson.slice(0, ARGS_PREVIEW_CHARS)}. Stop repeating it; change the approach or ask the user.`)
  const note = `\n[Repeat reminder] ${text}`
  if (result.content.length >= BLOCK_LIMIT) return result
  const content = [...result.content, { type: 'text' as const, text: note }]
  if (!retention && Buffer.byteLength(JSON.stringify(content)) > byteLimit) return result
  if (retention) {
    if (
      retention.dispatchedView !== sha256Hex(JSON.stringify(result.content)) ||
      retentionCost(content, retention) > Math.max(retention.maxBytes, retentionCost([], retention))
    )
      return result
    retention.maintenance = new Set(retention.maintenance).add(note)
    retention.dispatchedView = sha256Hex(JSON.stringify(content))
  }
  return { ...result, content }
}

type Streak = { key: string; count: number; code: number | undefined; sameCode: number; noted: boolean }
const deliveryRuns = new WeakMap<object, Streak>()

// Advice is bounded to one uninterrupted streak in this turn. A new result is appended
// through the same retention path as an exact repeat, never by replaying earlier messages.
function deliveryLoopNote(
  owner: object,
  name: string,
  args: unknown,
  r: ToolResult,
  trackInterleaved: boolean,
) {
  const direct = consecutiveNote(owner, name, args, r)
  if (!trackInterleaved) return direct
  const warn = alternatingFailure(owner, name, args, r, direct === failureAdvice)
  if (direct && direct !== failureAdvice) return direct
  return warn ? failureAdvice : undefined
}

const failureAdvice =
  'Repeated failure. Stop retrying unchanged. Inspect the earliest diagnostic and environment, then test a different approach.'
type Observation = { code?: number; file?: string }
const windows = new WeakMap<object, { recent: Observation[]; alerted: boolean }>()

// Only keep exit codes and path digests for nine tool results in the current turn.
// Neutral probes, successful commands and unrelated actions break the chain.
function alternatingFailure(owner: object, name: string, args: unknown, r: ToolResult, direct: boolean) {
  const state = windows.get(owner) ?? { recent: [] as Observation[], alerted: false }
  const { path, command } = (args ?? {}) as { path?: unknown; command?: unknown }
  const code = r.exitCode
  const failure =
    name === 'shell' &&
    r.isError &&
    code &&
    !r.signal &&
    !r.timedOut &&
    typeof command === 'string' &&
    command.trim() &&
    !ambiguousProbe(code, command)
  if (failure && code) state.recent.push({ code })
  else if ((name === 'write' || name === 'edit') && !r.isError && typeof path === 'string' && path.trim())
    state.recent.push({ file: sha256Hex(path.replace(/^\.\//, '')) })
  else if (name === 'read') state.recent.push({})
  else {
    windows.delete(owner)
    return false
  }
  if (state.recent.length > 9) state.recent.shift()
  windows.set(owner, state)
  const last = state.recent.filter((v) => v.code !== undefined).slice(-3)
  if (last.length === 0) state.alerted = false
  if (!failure || state.alerted) return false
  if (!direct) {
    const [a, b, c] = last
    if (!a || !b || !c) return false
    const first = state.recent.indexOf(a)
    const middle = state.recent.indexOf(b)
    const files = new Set(
      state.recent
        .slice(first + 1, middle)
        .map((v) => v.file)
        .filter(Boolean),
    )
    const sameFile = state.recent.slice(middle + 1).some((v) => v.file && files.has(v.file))
    if (!sameFile && !last.every((v) => v.code === code)) return false
  }
  state.alerted = true
  return true
}

function consecutiveNote(owner: object, name: string, args: unknown, r: ToolResult) {
  const prev = deliveryRuns.get(owner)
  deliveryRuns.delete(owner)
  const params = args as { path?: unknown; command?: unknown } | null
  const write = (name === 'write' || name === 'edit') && !r.isError
  const value = write ? params?.path : params?.command
  if (typeof value !== 'string' || !value.trim()) return
  const code = write ? undefined : r.exitCode
  if (!write && (name !== 'shell' || !r.isError || !code || r.signal || r.timedOut)) return
  // Exit 1 in a compound probe is ambiguous. Do not mistake it for a failing test.
  if (code && ambiguousProbe(code, value)) return
  const key = (write ? 'file:' : 'command:') + sha256Hex(value)
  const count = prev?.key === key ? prev.count + 1 : 1
  const sameCode = code && code === prev?.code ? prev.sameCode + 1 : 1
  const streak = {
    key,
    count,
    code: code ?? undefined,
    sameCode,
    noted: Boolean(prev?.noted && (count > 1 || sameCode > 1)),
  }
  deliveryRuns.set(owner, streak)
  if (streak.noted || (write ? count < 5 : Math.max(count, sameCode) < 3)) return
  streak.noted = true
  return write
    ? 'Five consecutive changes to one file. Check the overall design and run a focused check before patching again.'
    : failureAdvice
}

function ambiguousProbe(code: number, value: string) {
  return code === 1 && /(?:^|[;&|\s])(?:grep|rg|diff|cmp|test|\[)\s/.test(value)
}
