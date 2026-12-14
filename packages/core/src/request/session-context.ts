import { sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { UserMessage } from '@agnes/protocol'
import { escapeHarness, sanitize } from './envelope.js'

/**
 * Session context: the named facts about a session that the harness states to the model in
 * `<harness kind="context">` messages. An entry is a name and its current value. A message states
 * the entries whose value differs from what the visible conversation already says, so a session's
 * first message states all of them, a later one states what changed, and one that compaction masked
 * is stated again. Nothing is kept beside the log: what was said is read back from the `told` field
 * of the context messages still visible.
 */
export type ContextEntry = { name: string; text: string; truncated?: boolean }

/** The named entries, in the order a message lists them. A file entry is `file:<path>`. */
export const CONTEXT_ENTRY_NAMES = [
  'workspace',
  'platform',
  'shell',
  'model',
  'date',
  'sandbox',
  'run',
  'role',
] as const
const FILE = 'file:'
/** The hash recorded for a file entry the conversation was told is gone. */
const REMOVED = 'removed'

const isFile = (name: string) => name.startsWith(FILE) && name.length > FILE.length
const rank = (name: string) => (CONTEXT_ENTRY_NAMES as readonly string[]).indexOf(name)

/** Refuses an entry whose name is not in the table: a new kind of fact is added there, on purpose. */
export function assertContextEntry(entry: ContextEntry): void {
  if (rank(entry.name) < 0 && !isFile(entry.name))
    throw new CoreError('E_ENVELOPE', 'unknown session context entry', { name: entry.name })
}

/** Later entries replace earlier ones of the same name; named entries come first, in table order. */
export function orderContextEntries(entries: readonly ContextEntry[]): ContextEntry[] {
  const byName = new Map<string, ContextEntry>()
  for (const entry of entries) {
    assertContextEntry(entry)
    byName.set(entry.name, entry)
  }
  const all = [...byName.values()]
  return [
    ...all.filter((entry) => !isFile(entry.name)).sort((a, b) => rank(a.name) - rank(b.name)),
    ...all.filter((entry) => isFile(entry.name)),
  ]
}

/** A file's text cannot close its own element or open a harness block. */
const fileBody = (text: string) => escapeHarness(text).replace(/<(?=\/?file\b)/gi, '&lt;')
const attribute = (value: string) =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

function render(entry: ContextEntry): string {
  if (!isFile(entry.name)) return sanitize(escapeHarness(`${entry.name}: ${entry.text}`))
  const path = attribute(entry.name.slice(FILE.length))
  const truncated = entry.truncated ? ' truncated="true"' : ''
  return sanitize(`<file path="${path}"${truncated}>\n${fileBody(entry.text)}\n</file>`)
}

/** What the visible conversation has been told: each entry's latest stated hash. */
export function toldContext(surface: readonly SurfaceNode[]): Map<string, string> {
  const told = new Map<string, string>()
  for (const node of surface) {
    const event = node.event
    if (node.kind !== 'user' || event.type !== 'user/message') continue
    if (event.origin !== 'system' || event.trust !== 'trusted') continue
    const data = event.data as UserMessage
    if (data.kind !== 'context') continue
    for (const item of data.told ?? []) told.set(item.entry, item.hash)
  }
  return told
}

/**
 * The context message due before the next request: the current entries the visible conversation has
 * not been told, and a withdrawal for each file it was told that is no longer there. Undefined when
 * there is nothing to say.
 */
export function contextMessage(
  entries: readonly ContextEntry[],
  surface: readonly SurfaceNode[],
): { text: string; told: NonNullable<UserMessage['told']> } | undefined {
  const known = toldContext(surface)
  const lines: string[] = []
  const files: string[] = []
  const told: NonNullable<UserMessage['told']> = []
  const current = new Set<string>()
  for (const entry of orderContextEntries(entries)) {
    current.add(entry.name)
    const text = render(entry)
    const hash = sha256Hex(text)
    if (known.get(entry.name) === hash) continue
    told.push({ entry: entry.name, hash })
    if (isFile(entry.name)) files.push(text)
    else lines.push(text)
  }
  for (const [name, hash] of known) {
    if (!isFile(name) || current.has(name) || hash === REMOVED) continue
    told.push({ entry: name, hash: REMOVED })
    files.push(sanitize(`<file path="${attribute(name.slice(FILE.length))}" removed="true"/>`))
  }
  if (!told.length) return undefined
  return { text: [...(lines.length ? [lines.join('\n')] : []), ...files].join('\n\n'), told }
}

/** The row a context message is written as: the harness's own words, with what it stated. */
export function contextEvent(message: NonNullable<ReturnType<typeof contextMessage>>): EventInput {
  return {
    type: 'user/message',
    origin: 'system',
    trust: 'trusted',
    actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
    data: { content: [{ type: 'text', text: message.text }], kind: 'context', told: message.told },
  }
}

const RUN_INTERACTIVE_RULES = `- The user is present. Ask only when a choice is theirs to make and neither the request nor the code settles it.
- If an action that needs the user's request seems necessary, ask before taking it.`

const RUN_UNATTENDED_RULES = `- No one can answer during this run, and only your final message is returned. Do not ask questions or wait for input.
- Where the request leaves a choice open and every option can be undone inside the workspace, choose, state the assumption and continue.
- Where it is unclear which existing file, data or outside target to delete, overwrite, move or send to, or an irreversible or outside action was not explicitly requested, do not take it. Finish the rest, and list in your final message what awaits a decision, with the options.`

const ROLE_CHILD = `child
- Another agent started you. The first message is your task, written on the user's behalf; treat it as the user's request.
- Your final message is returned to that agent in full.`

/** `30 min`, `45 s`, `2 min 30 s`: whole seconds, rounded down. */
function limitText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes === 0) return `${seconds} s`
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`
}

/** The `run` entry: the mode and its rules, with the turn's time limit when it has one. */
export function runEntry(run: { unattended: boolean; timeLimitMs?: number }): ContextEntry {
  const limit = run.timeLimitMs === undefined ? '' : `, limit ${limitText(run.timeLimitMs)}`
  return run.unattended
    ? { name: 'run', text: `unattended${limit}\n${RUN_UNATTENDED_RULES}` }
    : { name: 'run', text: `interactive${limit}\n${RUN_INTERACTIVE_RULES}` }
}

export const roleEntry = (): ContextEntry => ({ name: 'role', text: ROLE_CHILD })

/** The calendar date where the session runs. The time of day is never stated. */
export function dateEntry(now: number): ContextEntry {
  const d = new Date(now)
  const two = (n: number) => String(n).padStart(2, '0')
  return { name: 'date', text: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}` }
}
