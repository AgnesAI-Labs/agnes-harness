import type { InferenceEvent } from '@agnes/protocol'
import { sha256Hex } from './hash-sha256.js'
import { RULES } from './rules/index.js'
import { type Balance, balancedClose, scanBalanced } from './rules/inline-json.js'
import {
  CAPTURE_MAX,
  type DecodeContext,
  type DecodeInput,
  type DecodeState,
  type Rule,
  TAIL_MAX,
} from './types.js'

const FENCE = '```'

// A copied or edited state can rebuild this scan from its public strings.
const inlineScan = Symbol('inlineScan')
type MachineState = DecodeState & {
  // The inactive channel keeps only its fence mode and up to two already emitted backticks.
  suspendedFence?: { mode: 'IDLE' | 'FENCE'; edge: string }
  emittedFenceEdge?: string
  [inlineScan]?: { rule: Rule; opened: string; pending: string; balance: Balance }
}

export function createState(): DecodeState {
  return { mode: 'IDLE', pending: '', source: 'text' }
}

function deltaEvent(source: 'text' | 'thinking', text: string): InferenceEvent[] {
  return text ? [{ type: source === 'text' ? 'text_delta' : 'thinking_delta', delta: text }] : []
}

/**
 * Adjacent deltas of one kind, joined. Where a chunk boundary fell is not part of what the model
 * said, so a comparison against a recorded event list has to be made after this runs - otherwise two
 * chunkings of one stream would disagree about a stream they decoded identically.
 */
export function mergeDeltas(events: InferenceEvent[]): InferenceEvent[] {
  const out: InferenceEvent[] = []
  for (const e of events) {
    const last = out.at(-1)
    if (last && (e.type === 'text_delta' || e.type === 'thinking_delta') && last.type === e.type) {
      out[out.length - 1] = { type: e.type, delta: last.delta + e.delta }
      continue
    }
    out.push(e)
  }
  return out
}

/** How many characters at the end of `pending` could still turn into an opening tag or a fence. */
function tailHold(pending: string): number {
  let hold = 0
  const max = Math.min(TAIL_MAX, pending.length)
  for (let k = 1; k <= max; k++) {
    const tail = pending.slice(-k)
    // A complete fence would already have been found by the caller, so only a partial one counts.
    if (RULES.some((r) => r.couldOpen(tail)) || (FENCE.startsWith(tail) && FENCE !== tail)) hold = k
  }
  return hold
}

/** The earliest opening tag in `pending`, with rule order breaking a tie. */
function findOpen(pending: string): { rule: Rule; index: number; opened: string } | undefined {
  let best: { rule: Rule; index: number; opened: string } | undefined
  for (const rule of RULES) {
    const m = rule.open.exec(pending)
    if (m && (!best || m.index < best.index)) best = { rule, index: m.index, opened: m[0] }
  }
  return best
}

/**
 * Whether text nothing parsed still looks like an attempt at a call. Only such text is worth a
 * deviation row: counting every unparsed fragment would drown the signal the row exists to carry.
 */
export function looksLikeCall(text: string, toolNames: readonly string[]): boolean {
  const inline = text.trimStart().startsWith('{')
  // Truncation can leave the closing quote missing. A bare identifier is also a recognizable attempt.
  const nameField = /(["'])name\1\s*:\s*(?:(["'])([^"'\\]+)(?:\2|$)|(\w+)(?=\s*[,}]|\s*$))/g
  for (const match of text.matchAll(nameField)) {
    const name = match[3] ?? match[4]
    const offered = name !== undefined && toolNames.includes(name)
    // A bare inline call starts with its own name. A nested record can name a tool as data.
    if (inline) return offered && text.slice(0, match.index).trim() === '{'
    // A tagged capture can contain a malformed JSON call inside the wrapper.
    if (offered) return true
  }
  return false
}

/**
 * A closed capture, as events. Thinking leaves as thinking; a call to a tool the model was actually
 * offered leaves as a finished call when it came out of prose and the model opted into the rule that
 * read it; anything else goes back out as the text it was - because a decoder that promoted a name
 * nobody disclosed would be inventing a call.
 *
 * Reasoning never yields a call: it is where a model weighs a call it may then decline. A call that
 * was read but not promoted still leaves an `unparsed` deviation, so a caller that must not accept
 * call-shaped output - a compaction summary - can still tell it apart from an answer.
 */
function promote(
  state: DecodeState,
  ctx: DecodeContext,
  rule: Rule,
  opened: string,
  body: string,
  closed: string,
): InferenceEvent[] {
  const r = rule.extract(opened, body)
  if (r && 'thinking' in r) return deltaEvent('thinking', r.thinking)
  const offered = r !== null && ctx.toolNames.includes(r.name)
  if (
    offered &&
    state.source === 'text' &&
    (ctx.recover.includes(rule.id) || (r.via !== undefined && ctx.recover.includes(r.via)))
  ) {
    const ordinal = ctx.nextOrdinal()
    return [
      {
        type: 'toolcall_end',
        call: { toolUseId: `dc-${ordinal}`, name: r.name, args: r.args as never, ordinal },
        via: r.via ?? rule.id,
      },
    ]
  }
  const raw = opened + body + closed
  const events = deltaEvent(state.source, raw)
  if (offered || looksLikeCall(raw, ctx.toolNames))
    events.push({ type: 'deviation', rule: 'unparsed', sampleHash: sha256Hex(raw) })
  return events
}

function switchChannel(state: MachineState, input: DecodeInput): MachineState {
  const incoming = state.suspendedFence
  const next: MachineState = {
    mode: incoming?.mode ?? 'IDLE',
    pending: input.delta,
    source: input.kind,
  }
  if (incoming?.edge) next.emittedFenceEdge = incoming.edge
  if (state.mode !== 'CAPTURE') {
    const tail = (state.emittedFenceEdge ?? '') + state.pending
    const edge = tail.endsWith('``') ? '``' : tail.endsWith('`') ? '`' : ''
    if (state.mode === 'FENCE' || edge) next.suspendedFence = { mode: state.mode, edge }
  }
  return next
}

/**
 * One chunk of a model's output, as events. Pure: the state it returns is the only thing carried
 * from one chunk to the next, so the same stream decodes identically however it was split.
 */
export function step(
  state: DecodeState,
  input: DecodeInput,
  ctx: DecodeContext,
): { state: DecodeState; events: InferenceEvent[] } {
  const previous = state as MachineState
  const switching = state.source !== input.kind
  const events = switching ? flushPending(state, ctx) : []
  let s = switching ? switchChannel(previous, input) : { ...previous, pending: state.pending + input.delta }
  if (s.emittedFenceEdge) {
    // The old edge already left before the channel switch. Use it only to recognize a fence.
    // Tag and JSON rules must see only fresh input from the resumed channel.
    const missing = FENCE.slice(s.emittedFenceEdge.length)
    if (s.pending.startsWith(missing)) {
      events.push(...deltaEvent(s.source, missing))
      s.pending = s.pending.slice(missing.length)
      s.mode = s.mode === 'FENCE' ? 'IDLE' : 'FENCE'
    } else if (missing.startsWith(s.pending)) {
      return { state: s, events }
    }
    delete s.emittedFenceEdge
  }
  for (;;) {
    if (s.mode === 'CAPTURE' && s.capture) {
      const { rule, opened } = s.capture
      let closeAt: number | undefined
      if (rule.closeAt === balancedClose) {
        const saved = s.capture === state.capture ? previous[inlineScan] : undefined
        const result =
          saved?.rule === rule && saved.opened === opened && saved.pending === state.pending
            ? scanBalanced(input.delta, saved.balance)
            : scanBalanced(opened + s.pending)
        if (typeof result === 'number') closeAt = result
        else {
          Object.defineProperty(s, inlineScan, {
            value: { rule, opened, pending: s.pending, balance: result },
          })
          closeAt = -1
        }
      } else closeAt = rule.closeAt?.(opened + s.pending)
      const m = closeAt === undefined ? rule.close.exec(s.pending) : undefined
      if ((closeAt === undefined && !m) || closeAt === -1) {
        if (s.pending.length > CAPTURE_MAX) {
          events.push(...deltaEvent(s.source, opened + s.pending))
          s = { ...s, mode: 'IDLE', pending: '' }
          delete s.capture
          continue
        }
        return { state: s, events }
      }
      const bodyEnd = closeAt === undefined ? (m?.index ?? 0) : closeAt - opened.length
      const closed = closeAt === undefined ? (m?.[0] ?? '') : s.pending.slice(bodyEnd, bodyEnd + 1)
      events.push(...promote(s, ctx, rule, opened, s.pending.slice(0, bodyEnd), closed))
      s = {
        ...s,
        mode: 'IDLE',
        pending: s.pending.slice(bodyEnd + closed.length),
      }
      delete s.capture
      continue
    }
    if (s.mode === 'FENCE') {
      const i = s.pending.indexOf(FENCE)
      if (i < 0) {
        const hold = tailHold(s.pending)
        events.push(...deltaEvent(s.source, s.pending.slice(0, s.pending.length - hold)))
        return { state: { ...s, pending: s.pending.slice(s.pending.length - hold) }, events }
      }
      events.push(...deltaEvent(s.source, s.pending.slice(0, i + FENCE.length)))
      s = { ...s, mode: 'IDLE', pending: s.pending.slice(i + FENCE.length) }
      continue
    }
    const fenceAt = s.pending.indexOf(FENCE)
    const open = findOpen(s.pending)
    // A fenced block is quoted material, not output: whatever it holds is passed through untouched,
    // which is what stops a code sample that shows a call from being read as one.
    if (fenceAt >= 0 && (!open || fenceAt < open.index)) {
      events.push(...deltaEvent(s.source, s.pending.slice(0, fenceAt + FENCE.length)))
      s = { ...s, mode: 'FENCE', pending: s.pending.slice(fenceAt + FENCE.length) }
      continue
    }
    if (open) {
      events.push(...deltaEvent(s.source, s.pending.slice(0, open.index)))
      s = {
        ...s,
        mode: 'CAPTURE',
        pending: s.pending.slice(open.index + open.opened.length),
        capture: { rule: open.rule, opened: open.opened },
      }
      continue
    }
    const hold = tailHold(s.pending)
    events.push(...deltaEvent(s.source, s.pending.slice(0, s.pending.length - hold)))
    return { state: { ...s, pending: s.pending.slice(s.pending.length - hold) }, events }
  }
}

function flushPending(state: DecodeState, ctx: DecodeContext): InferenceEvent[] {
  const trailing =
    state.mode === 'CAPTURE' && state.capture ? state.capture.opened + state.pending : state.pending
  const events = deltaEvent(state.source, trailing)
  if (looksLikeCall(trailing, ctx.toolNames))
    events.push({ type: 'deviation', rule: 'unparsed', sampleHash: sha256Hex(trailing) })
  return events
}

/**
 * End of stream. Whatever was being held back - a tail that might have been an opening tag, a
 * capture whose closing tag never came - leaves as the text it always was, so nothing the model
 * wrote is dropped on the way out.
 */
export function finish(
  state: DecodeState,
  ctx: DecodeContext,
): { state: DecodeState; events: InferenceEvent[] } {
  return { state: createState(), events: flushPending(state, ctx) }
}

export type { DecodeContext, DecodeInput, DecodeState } from './types.js'
