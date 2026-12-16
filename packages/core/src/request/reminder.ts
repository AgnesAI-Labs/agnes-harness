import type { SurfaceNode } from '@agnes/core-ledger/project/surface'
import type { RequestMessage } from './mint.js'

/**
 * `model.context: reminder` in a preset: the harness's own notes reach the model as
 * `<system-reminder>` blocks with a plain first line, in place of the bracketed note headers.
 *
 * Only how a note is shown changes. The ledger row keeps the text Core reads it back by, so what is
 * written, deduplicated and compacted is the same in both modes, and a row renders to the same bytes
 * on every later request.
 */
/** Whether a session's preset selects the reminder presentation. */
export const usesReminders = (preset: { model: { context?: string } }): boolean =>
  preset.model.context === 'reminder'

export const REMINDER_OPEN = '<system-reminder>\n'
export const REMINDER_CLOSE = '\n</system-reminder>'

/** Session facts worth stating to the model, in the order they are stated, and what each is called. */
const SESSION_FACTS: readonly (readonly [key: string, label: string])[] = [
  ['cwd', 'workspace'],
  ['extraDirectories', 'additional directories'],
  ['date', 'date (UTC)'],
  ['model', 'model'],
  ['enforcement', 'sandbox enforcement'],
  ['commandIsolation', 'command isolation'],
]

function sessionContext(json: string): string | undefined {
  let facts: Record<string, unknown>
  try {
    facts = (JSON.parse(json) as { environment?: Record<string, unknown> }).environment ?? {}
  } catch {
    return undefined
  }
  const lines = SESSION_FACTS.flatMap(([key, label]) => {
    const value = facts[key]
    if (value === undefined || value === null || value === '') return []
    return [`${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`]
  })
  return lines.length ? `Session context:\n${lines.join('\n')}` : undefined
}

/** The body the model reads for one stored note: its bracketed header becomes a plain first line. */
export function reminderBody(text: string): string {
  if (text.startsWith('[runtime context]\n'))
    return sessionContext(text.slice('[runtime context]\n'.length)) ?? text
  if (text.startsWith('[hook context]\n')) return text.slice('[hook context]\n'.length)
  // `[live context <hash>]`, then the item's id, then what it says.
  const live = /^\[live context [a-f0-9]{64}\]\n[^\n]*\n/.exec(text)
  if (live) return text.slice(live[0].length)
  return text
}

/** A note Core or an extension wrote in the harness's own words, as opposed to an input. */
export function isHarnessNote(node: SurfaceNode): boolean {
  if (node.kind !== 'user' || node.event.type !== 'user/message') return false
  if (node.event.origin !== 'system' || node.event.trust !== 'trusted') return false
  const data = node.event.data as { kind?: unknown; system?: unknown }
  return data.kind === 'runtime_context' && data.system === undefined
}

/**
 * Frames a rendered note. A note that carries a data block beside its header is left as it is: the
 * envelope around the data already says what it is.
 */
export function asReminder(message: RequestMessage): RequestMessage {
  const [block] = message.content
  if (message.content.length !== 1 || block?.type !== 'text') return message
  if (block.text.startsWith(REMINDER_OPEN)) return message
  return {
    ...message,
    content: [{ ...block, text: `${REMINDER_OPEN}${reminderBody(block.text)}${REMINDER_CLOSE}` }],
  }
}
