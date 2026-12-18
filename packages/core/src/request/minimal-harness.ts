import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import {
  HARNESS_CONTEXT_SECTION,
  HARNESS_FILE_SECTION,
  HARNESS_TASK_SECTION,
  readHarnessSectionText,
} from '@agnes/protocol/minimal-harness'
import type { PromptSection } from './contribute.js'
import { sanitize } from './envelope.js'
import type { RequestMessage } from './mint.js'

/**
 * Bench switch `minimal-harness`: what the harness says to the model travels as `<harness kind="…">`
 * messages instead of the prefixed notes the ordinary request carries.
 *
 * - `context`: the named facts about the session. A message states the entries whose value differs
 *   from what the visible conversation already says, so the first one states all of them, a later
 *   one states what changed, and one that compaction masked is stated again. Nothing is kept beside
 *   the log: what was said is read back from the context messages still visible.
 * - `task`: the report on a background task that ended, written once.
 * - `notice`: every other note the harness writes.
 *
 * The rows on the ledger keep their ordinary form (a system note row); only a context or task row
 * stores its tag, and a notice gets its tag when the request is rendered.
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
/** What `toldContext` records for a file the conversation was told is gone; never a rendered text. */
const REMOVED = '\u0000removed'
const CONTEXT_OPEN = '<harness kind="context">\n'
const NOTICE_OPEN = '<harness kind="notice">\n'
/** How a task report row begins: its tag, stored as the row's first block. */
export const HARNESS_TASK_OPEN = '<harness kind="task"'
const CLOSE = '\n</harness>'
const TASK_ATTRIBUTES = ['id', 'status', 'exit', 'signal', 'seconds', 'steps'] as const
/** Live notes whose content the context message now carries, so they are not sent as notes. */
const REPLACED_NOTES: ReadonlySet<string> = new Set([
  'core:unattended-run',
  'core:turn-limits',
  'jobs:completed',
])
const REPLACED_NOTE_FAMILY = 'agents-md:'

const isFile = (name: string) => name.startsWith(FILE) && name.length > FILE.length
const rank = (name: string) => (CONTEXT_ENTRY_NAMES as readonly string[]).indexOf(name)

/**
 * Defuses a harness tag in text the harness did not write. `<harness ...>` blocks are how the harness
 * speaks to the model, so text from anywhere else that spells the tag is shown with its bracket
 * written as an entity: readable, and not a block.
 */
export function escapeHarness(text: string): string {
  return text.replace(/<(?=\/?harness\b)/gi, '&lt;')
}

/** Later entries replace earlier ones of the same name; named entries come first, in table order. */
function orderContextEntries(entries: readonly ContextEntry[]): ContextEntry[] {
  const byName = new Map<string, ContextEntry>()
  // An unknown name is dropped rather than refused: a request must not fail on a stray entry.
  for (const entry of entries) if (rank(entry.name) >= 0 || isFile(entry.name)) byName.set(entry.name, entry)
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
const unattribute = (value: string) =>
  value
    .replace(/&lt;/g, '<')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')

function render(entry: ContextEntry): string {
  // Cleaned first: removing an invisible character can bring a tag together.
  if (!isFile(entry.name)) return escapeHarness(sanitize(`${entry.name}: ${entry.text}`))
  const path = attribute(entry.name.slice(FILE.length))
  const truncated = entry.truncated ? ' truncated="true"' : ''
  return sanitize(`<file path="${path}"${truncated}>\n${fileBody(sanitize(entry.text))}\n</file>`)
}

/** The first text of a note row the harness wrote, or undefined for any other node. */
function noteText(node: SurfaceNode, trusted: boolean): string | undefined {
  if (node.kind !== 'user' || node.event.type !== 'user/message' || node.event.origin !== 'system')
    return undefined
  if (trusted && node.event.trust !== 'trusted') return undefined
  const data = node.event.data as { kind?: unknown; content?: Array<{ type?: string; text?: string }> }
  const text = data.content?.[0]?.text
  return data.kind === 'runtime_context' && typeof text === 'string' ? text : undefined
}

const ENTRY_LINE = new RegExp(`^(${CONTEXT_ENTRY_NAMES.join('|')}): `)
const FILE_ELEMENT =
  /<file path="([^"]*)"(?: truncated="true")?>\n[\s\S]*?\n<\/file>|<file path="([^"]*)" removed="true"\/>/g

/**
 * What the visible conversation has been told: each entry's latest statement, exactly as rendered.
 * Read from the context messages' own text, so a fork, a resume and a compaction all get the right
 * answer without any state beside the log.
 */
export function toldContext(surface: readonly SurfaceNode[]): Map<string, string> {
  const told = new Map<string, string>()
  for (const node of surface) {
    const text = noteText(node, true)
    if (!text?.startsWith(CONTEXT_OPEN) || !text.endsWith(CLOSE)) continue
    const body = text.slice(CONTEXT_OPEN.length, text.length - CLOSE.length)
    // Lines first, then file elements, with a blank line between: see `contextBlock`.
    const cut = body.startsWith('<file path="') ? 0 : body.indexOf('\n\n<file path="')
    const lines = cut < 0 ? body : body.slice(0, cut)
    let name: string | undefined
    let value: string[] = []
    const close = () => {
      if (name !== undefined) told.set(name, value.join('\n'))
    }
    for (const line of lines ? lines.split('\n') : []) {
      const start = ENTRY_LINE.exec(line)?.[1]
      if (start === undefined) value.push(line)
      else {
        close()
        name = start
        value = [line]
      }
    }
    close()
    if (cut < 0) continue
    for (const match of body.slice(cut).matchAll(FILE_ELEMENT)) {
      if (match[2] !== undefined) told.set(FILE + unattribute(match[2]), REMOVED)
      else told.set(FILE + unattribute(match[1] as string), match[0])
    }
  }
  return told
}

/**
 * The context message due before the next request: the current entries the visible conversation has
 * not been told, and a withdrawal for each file it was told that is no longer there. Undefined when
 * there is nothing to say.
 */
export function contextBlock(
  entries: readonly ContextEntry[],
  surface: readonly SurfaceNode[],
): string | undefined {
  const known = toldContext(surface)
  const lines: string[] = []
  const files: string[] = []
  const current = new Set<string>()
  for (const entry of orderContextEntries(entries)) {
    current.add(entry.name)
    const text = render(entry)
    if (known.get(entry.name) === text) continue
    if (isFile(entry.name)) files.push(text)
    else lines.push(text)
  }
  for (const [name, text] of known) {
    if (!isFile(name) || current.has(name) || text === REMOVED) continue
    files.push(sanitize(`<file path="${attribute(name.slice(FILE.length))}" removed="true"/>`))
  }
  if (!lines.length && !files.length) return undefined
  const body = [...(lines.length ? [lines.join('\n')] : []), ...files].join('\n\n')
  return `${CONTEXT_OPEN}${body}${CLOSE}`
}

const RUN_INTERACTIVE_RULES = `- The user is present. Ask only when a choice is theirs to make and neither the request nor the code settles it.
- If an action that needs the user's request seems necessary, ask before taking it.`

const RUN_UNATTENDED_RULES = `- No one can answer during this run, and only your final message is returned. Do not ask questions or wait for input.
- Where the request leaves a choice open and every option can be undone inside the workspace, choose, state the assumption and continue.
- Where it is unclear which existing file, data or outside target to delete, overwrite, move or send to, or an irreversible or outside action was not explicitly requested, do not take it. Finish the rest, and list in your final message what awaits a decision, with the options.`

/** `30 min`, `45 s`, `2 min 30 s`: whole seconds, rounded down. */
function limitText(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes === 0) return `${seconds} s`
  return seconds === 0 ? `${minutes} min` : `${minutes} min ${seconds} s`
}

/**
 * The `run` entry: the mode and its rules, with the turn's time limit when it has one. `limits`
 * (bench switch `minimal-harness-limits`) is one more rule: what the turn's limits are and how far
 * along they are. Its text changes only when a threshold is crossed, so the entry is restated then.
 */
export function runEntry(run: { unattended: boolean; timeLimitMs?: number; limits?: string }): ContextEntry {
  const limit = run.timeLimitMs === undefined ? '' : `, limit ${limitText(run.timeLimitMs)}`
  const rules = run.unattended ? RUN_UNATTENDED_RULES : RUN_INTERACTIVE_RULES
  const more = run.limits === undefined ? '' : `\n- ${run.limits}`
  return { name: 'run', text: `${run.unattended ? 'unattended' : 'interactive'}${limit}\n${rules}${more}` }
}

/** The calendar date where the session runs. The time of day is never stated. */
export function dateEntry(now: number): ContextEntry {
  const d = new Date(now)
  const two = (n: number) => String(n).padStart(2, '0')
  return { name: 'date', text: `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}` }
}

export type HarnessTask = { id: string; open: string; body: string; started?: number }

/** The opening tag of a task report, with its attributes in a fixed order. */
function taskOpen(header: Record<string, unknown>): string {
  const attributes = TASK_ATTRIBUTES.flatMap((name) => {
    const value = header[name]
    if (typeof value !== 'string' && typeof value !== 'number') return []
    return [` ${name}="${sanitize(String(value)).replace(/[^A-Za-z0-9._:-]/g, '_')}"`]
  }).join('')
  return `${HARNESS_TASK_OPEN}${attributes}>`
}

/**
 * Splits the merged sections into what the minimal harness states itself and what stays a note.
 * A malformed reserved section is skipped: a request must not fail on an extension's bad header.
 */
export function harnessSections(sections: readonly PromptSection[]): {
  entries: ContextEntry[]
  tasks: HarnessTask[]
  rest: PromptSection[]
} {
  const entries: ContextEntry[] = []
  const tasks: HarnessTask[] = []
  const rest: PromptSection[] = []
  for (const section of sections) {
    if (section.delivery !== 'live-note') {
      rest.push(section)
    } else if (section.id.startsWith(HARNESS_CONTEXT_SECTION)) {
      const name = section.id.slice(HARNESS_CONTEXT_SECTION.length)
      if (name) entries.push({ name, text: section.text })
    } else if (section.id.startsWith(HARNESS_FILE_SECTION)) {
      const parsed = readHarnessSectionText(section.text)
      const path = parsed?.header.path
      if (parsed && typeof path === 'string' && path)
        entries.push({
          name: `${FILE}${path}`,
          text: parsed.body,
          ...(parsed.header.truncated === true ? { truncated: true } : {}),
        })
    } else if (section.id.startsWith(HARNESS_TASK_SECTION)) {
      const parsed = readHarnessSectionText(section.text)
      const id = parsed?.header.id
      const started = parsed?.header.started
      if (parsed && typeof id === 'string' && id)
        tasks.push({
          id,
          open: taskOpen(parsed.header),
          body: parsed.body,
          ...(typeof started === 'number' ? { started } : {}),
        })
    } else if (!REPLACED_NOTES.has(section.id) && !section.id.startsWith(REPLACED_NOTE_FAMILY)) {
      rest.push(section)
    }
  }
  return { entries, tasks, rest }
}

/**
 * Whether the visible conversation already carries the report on this task. A session reopened in
 * a new process numbers its tasks from t1 again, so a report written before the task started is
 * about an older task with the same id.
 */
export function taskVisible(surface: readonly SurfaceNode[], id: string, started?: number): boolean {
  const start = `${taskOpen({ id }).slice(0, -1)}`
  return surface.some((node) => {
    const text = noteText(node, false)
    if (text?.startsWith(start) !== true || !/[ >]/.test(text.charAt(start.length))) return false
    return started === undefined || !(Date.parse((node as { event: { ts: string } }).event.ts) < started)
  })
}

/**
 * The last pass over a request's messages. Text the harness did not write has its harness tags
 * defused; a note that is not already a context or task block becomes a notice; a task report is
 * closed around its body; and a context message that arrived with the user's input goes before it,
 * so what the model must answer comes last. Each step is a function of the rows alone, so the next
 * request renders the same messages as its prefix.
 */
export function finishHarnessMessages(messages: RequestMessage[], surface: readonly SurfaceNode[]): void {
  const bySeq = new Map(surface.map((node) => [node.seq, node]))
  // A message with no row yet (seq 0) is always one the harness is adding to this request.
  const isNote = (message: RequestMessage) => {
    if (message.role !== 'user') return false
    if (message.seq === 0) return true
    const node = bySeq.get(message.seq)
    return node?.kind === 'user' && node.event.type === 'user/message' && node.event.origin === 'system'
  }
  const isUserInput = (message: RequestMessage) =>
    message.role === 'user' &&
    message.seq !== 0 &&
    bySeq.get(message.seq)?.kind === 'user' &&
    !isNote(message)
  const context = new Set<RequestMessage>()
  for (const message of messages) {
    const texts = message.content.filter(
      (block): block is { type: 'text'; text: string } => block.type === 'text',
    )
    if (!isNote(message)) {
      for (const block of message.content)
        if (block.type === 'text' || block.type === 'tool_result') block.text = escapeHarness(block.text)
      continue
    }
    const [first, last] = [texts[0], texts[texts.length - 1]]
    if (!first || !last) continue
    if (first.text.startsWith(CONTEXT_OPEN)) {
      context.add(message)
    } else if (first.text.startsWith(HARNESS_TASK_OPEN)) {
      // The tag is the row's first block and the enveloped body the rest: one block on the wire.
      first.text = `${texts.map((block) => block.text).join('\n')}${CLOSE}`
      message.content = message.content.filter((block) => block.type !== 'text' || block === first)
    } else {
      for (const block of texts) block.text = escapeHarness(block.text)
      first.text = `${NOTICE_OPEN}${first.text}`
      last.text = `${last.text}${CLOSE}`
    }
  }
  for (let at = 0; at < messages.length; at++) {
    const message = messages[at] as RequestMessage
    if (!context.has(message)) continue
    let to = at
    while (to > 0 && isUserInput(messages[to - 1] as RequestMessage)) to--
    if (to === at) continue
    messages.splice(at, 1)
    messages.splice(to, 0, message)
  }
}
