import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'

export type Axis = 'prompt' | 'tool' | 'live-note' | 'combined' | 'a-a'
export interface Fingerprint {
  inferenceControls: Record<string, unknown>
  inferenceControlsSha256: string
  messageRoles: (string | null)[]
  rolesWithoutNotes: (string | null)[]
  userTaskMessagesSha256: string
  liveNoteMessagesSha256: string
  hasSystemPrompt: boolean
  systemSha256: string
  toolsSha256: string
  firstTurnMessagesSha256: string
  clockControlledMessagesSha256: string
}

type Message = { role?: string; content?: unknown }
const hash = (value: unknown) => sha256Hex(canonicalJson(value))

// Core wraps hook output in a user message. Only the complete stock clock format
// identifies the clock hook; a user can type the same header in ordinary input.
const clockSample =
  /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4} at \d{1,2}:\d{2}:\d{2}(?:[ \u00a0\u202f][ap]\.m\.)?/
const stockClock = new RegExp(
  [
    /^\[hook context\]/.source,
    'Current time: ' + clockSample.source + ' [A-Za-z0-9:+-]+',
    /Time zone: [\w/+:-]+\.(?: This is the configured display zone; ask for clarification when the user's zone matters\.)?/
      .source,
    /Elapsed since the preceding turn ended: (?:unavailable \(first turn\)|\d+ seconds)\.$/.source,
  ].join('\n'),
)

// Normalize the two stock time-dependent fields when comparing identical probes.
// Preserve its zone, wording and all other live notes, as well as an independent exact wire hash.
function controlClock(text: string) {
  if (text.startsWith('[runtime context]\n')) {
    const prefix = '[runtime context]\n'
    try {
      const data = JSON.parse(text.slice(prefix.length))
      if (typeof data.environment?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.environment.date)) {
        // Stock snapshots use canonical JSON. Other runtime context formats compare exactly.
        if (canonicalJson(data) === text.slice(prefix.length)) {
          data.environment.date = '<UTC date>'
          return prefix + canonicalJson(data)
        }
      }
    } catch {
      /* Non-stock runtime context is compared exactly. */
    }
  }
  return stockClock.test(text) && text.endsWith('unavailable (first turn).')
    ? text.replace(clockSample, '<clock sample>')
    : text
}
function clockControlled(message: Message) {
  if (message.role !== 'user') return message
  const content = message.content
  if (typeof content === 'string') return { ...message, content: controlClock(content) }
  if (!Array.isArray(content)) return message
  return {
    ...message,
    content: content.map((atom) => {
      if ((atom?.type === 'text' || atom?.type === 'input_text') && typeof atom.text === 'string')
        return { ...atom, text: controlClock(atom.text) }
      return atom
    }),
  }
}

// These stock notes reach the provider as standalone user messages. Ordinary user
// text and mixed/multipart messages remain part of the immutable task evidence.
function isLiveNote(message: Message) {
  if (message.role !== 'user') return false
  const content = message.content
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content) && content.length === 1 && ['text', 'input_text'].includes(content[0]?.type)
        ? content[0].text
        : undefined
  if (typeof text !== 'string') return false
  if (/^\[live context [a-f0-9]{64}\]\n[^\n]+\n[\s\S]+$/.test(text)) return true
  if (stockClock.test(text)) return true
  if (!text.startsWith('[runtime context]\n')) return false
  const snapshot = text.slice('[runtime context]\n'.length)
  try {
    const obj = JSON.parse(snapshot)
    return !!obj && typeof obj === 'object' && !Array.isArray(obj) && canonicalJson(obj) === snapshot
  } catch {
    return false
  }
}

export function wireFingerprint(body: Record<string, unknown>): Fingerprint {
  const messages: Message[] = Array.isArray(body.messages)
    ? body.messages
    : Array.isArray(body.input)
      ? body.input
      : [{ role: 'user', content: body.input }]
  const isSystem = (message: Message) => message.role === 'system' || message.role === 'developer'
  const hasText = (content: unknown) =>
    typeof content === 'string'
      ? !!content.trim()
      : Array.isArray(content) &&
        content.some(
          (part) =>
            ['text', 'input_text'].includes(part?.type) &&
            typeof part.text === 'string' &&
            !!part.text.trim(),
        )
  const hasSystemPrompt = [
    body.system,
    body.instructions,
    ...messages.filter(isSystem).map((m) => m.content),
  ].some(hasText)
  const conversation = messages.filter((m) => !isSystem(m))
  const notes = new Set(conversation.filter(isLiveNote))
  const inferenceControls = Object.fromEntries(
    Object.entries(body).filter(
      ([k]) => !['instructions', 'messages', 'input', 'tools', 'system'].includes(k),
    ),
  )
  return {
    inferenceControls,
    messageRoles: messages.map((message) => message.role ?? null),
    rolesWithoutNotes: messages.filter((m) => !notes.has(m)).map((m) => m.role ?? null),
    userTaskMessagesSha256: hash(conversation.filter((m) => !notes.has(m))),
    liveNoteMessagesSha256: hash(conversation.filter((m) => notes.has(m)).map(clockControlled)),
    hasSystemPrompt,
    inferenceControlsSha256: hash(inferenceControls),
    systemSha256: hash([body.system ?? null, body.instructions ?? null, messages.filter(isSystem)]),
    toolsSha256: hash(body.tools ?? []),
    firstTurnMessagesSha256: hash(conversation),
    clockControlledMessagesSha256: hash(conversation.map(clockControlled)),
  }
}

export function verifyAxis(a: Fingerprint, b: Fingerprint, axis: Axis) {
  const valid = (hash: string) => /^[0-9a-f]{64}$/.test(hash)
  if (![a.firstTurnMessagesSha256, b.firstTurnMessagesSha256].every(valid))
    throw new Error('Missing exact first-turn fingerprint')
  for (const wire of [a, b])
    if (!wire.inferenceControls || hash(wire.inferenceControls) !== wire.inferenceControlsSha256)
      throw new Error('Invalid inferenceControls evidence')
  const notesChange = axis === 'live-note' || axis === 'combined'
  const promptChanges = axis === 'prompt' || axis === 'combined'
  const roles = (wire: Fingerprint) => (notesChange ? wire.rolesWithoutNotes : wire.messageRoles)
  const left = roles(a),
    right = roles(b)
  if (!Array.isArray(left) || !Array.isArray(right)) throw new Error('Missing ordered message roles')
  if (canonicalJson(left) !== canonicalJson(right)) {
    const [longer, shorter] = left.length > right.length ? [left, right] : [right, left]
    if (
      !promptChanges ||
      !['system', 'developer'].includes(longer[0] ?? '') ||
      canonicalJson(longer.slice(1)) !== canonicalJson(shorter)
    )
      throw new Error('Wire fingerprint mismatch on ordered message roles')
  }
  // On immutable-note axes this also checks interleaving of ordinary user messages and notes.
  if (!notesChange && a.clockControlledMessagesSha256 !== b.clockControlledMessagesSha256)
    throw new Error('Wire fingerprint mismatch on first-turn conversation')
  const changed = {
    inferenceControlsSha256: false,
    systemSha256: promptChanges,
    toolsSha256: axis === 'tool' || axis === 'combined',
    userTaskMessagesSha256: false,
    liveNoteMessagesSha256: notesChange,
  }
  for (const key of Object.keys(changed) as Array<keyof typeof changed>) {
    if (![a[key], b[key]].every(valid) || (a[key] !== b[key]) !== changed[key])
      throw new Error('Wire fingerprint mismatch for ' + axis + ' on ' + key)
  }
}

export interface RepWire {
  arm: string
  rep: number
  wire: Fingerprint | null
}
export function verifyInferenceRepetitions(rows: RepWire[]) {
  const first = rows[0]?.wire
  for (const { wire } of rows) {
    if (
      !wire ||
      !first ||
      hash(wire.inferenceControls) !== wire.inferenceControlsSha256 ||
      wire.inferenceControlsSha256 !== first.inferenceControlsSha256
    )
      throw new Error('Inconsistent repetition inferenceControls')
  }
}
function indexRepetitions(rows: RepWire[], arm: string, reps: number) {
  const found = new Map<number, Fingerprint>()
  for (const r of rows) {
    if (r.arm !== arm || !Number.isInteger(r.rep) || r.rep < 1 || r.rep > reps || !r.wire || found.has(r.rep))
      throw new Error('Invalid arm/repetition evidence')
    if (
      ['a0', 'a05'].includes(arm) &&
      (r.wire.hasSystemPrompt !== (arm === 'a05') || r.wire.toolsSha256 !== hash([]))
    )
      throw new Error('Invalid prompt or tools on control arm ' + arm)
    found.set(r.rep, r.wire)
  }
  if (found.size !== reps) throw new Error('Missing repetition evidence')
  for (const item of found.values()) verifyAxis(found.get(1)!, item, 'a-a')
  return found
}
export function verifyRepetitions(a: RepWire[], b: RepWire[], reps: number, axis: Axis) {
  const left = indexRepetitions(a, 'a', reps),
    right = indexRepetitions(b, 'b', reps)
  for (const [rep, wire] of left) verifyAxis(wire, right.get(rep)!, axis)
}

export function verifyControlRepetitions(reports: RepWire[], arms: string[], reps: number) {
  const indexed = new Map(
    arms.map((arm) => [
      arm,
      indexRepetitions(
        reports.filter((r) => r.arm === arm),
        arm,
        reps,
      ),
    ]),
  )
  if (reports.length !== arms.length * reps) throw new Error('Unexpected control repetition evidence')
  const left = indexed.get('a0'),
    right = indexed.get('a05')
  if (left && right) for (const [rep, wire] of left) verifyAxis(wire, right.get(rep)!, 'prompt')
}
