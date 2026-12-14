/**
 * The kinds of message the harness writes into a conversation, each a `user/message` whose `kind`
 * names it. `context` states session facts, `task` reports on a background task, `notice` reports a
 * problem with the run. A summary is the fourth kind the model reads; it is a replacement row, not a
 * user message, so it has no entry here.
 */
export const HARNESS_NOTE_KINDS = ['context', 'notice'] as const
export type HarnessNoteKind = (typeof HARNESS_NOTE_KINDS)[number]

/**
 * True for a message that is the harness's own words about the session or the run. A `task` message
 * is not one: it arrives through the inbox like other input and carries a task's output.
 */
export function isHarnessNote(kind: unknown): kind is HarnessNoteKind {
  return kind === 'context' || kind === 'notice'
}
