/**
 * Bench switch `minimal-harness` (`tools.eval_tweaks`): how a built-in extension hands Core what it
 * states to the model as `<harness kind="…">` messages. The existing `context` and `turn_stopping`
 * returns carry it, so no hook contract changes: an extension returns ordinary live-note sections
 * with a reserved id, and Core renders them instead of sending them as live-context notes.
 *
 * A reserved section is honoured only with the switch on; without it no extension emits one.
 */

/** `harness-context:<name>`: one session-context entry; the section text is the entry's value. */
export const HARNESS_CONTEXT_SECTION = 'harness-context:'
/**
 * `harness-file:<key>`: one instruction file. The text is a JSON header line
 * (`{"path": string, "truncated"?: true}`), a newline, then the file's content.
 */
export const HARNESS_FILE_SECTION = 'harness-file:'
/**
 * `harness-task:<task id>`: the report on one ended background task, delivered once. The text is a
 * JSON header line (`HarnessTaskHeader`), a newline, then the report body. The extension keeps
 * returning the section after the task ends; Core writes it when the visible conversation lacks it.
 */
export const HARNESS_TASK_SECTION = 'harness-task:'
export type HarnessTaskHeader = {
  id: string
  status: string
  exit?: number | string
  signal?: string
  seconds?: number
  /**
   * When the task started, in epoch milliseconds. It is not sent to the model: it tells this
   * task's report from an older one with the same id, written before a reopened session numbered
   * its tasks from t1 again.
   */
  started?: number
}

/** `<header JSON>\n<body>`, the text of a `harness-file:` or `harness-task:` section. */
export function harnessSectionText(header: Record<string, unknown>, body: string): string {
  return `${JSON.stringify(header)}\n${body}`
}

/** Reads `harnessSectionText` back. Undefined when the first line is not a JSON object. */
export function readHarnessSectionText(
  text: string,
): { header: Record<string, unknown>; body: string } | undefined {
  const cut = text.indexOf('\n')
  const first = cut < 0 ? text : text.slice(0, cut)
  try {
    const header: unknown = JSON.parse(first)
    if (!header || typeof header !== 'object' || Array.isArray(header)) return undefined
    return { header: header as Record<string, unknown>, body: cut < 0 ? '' : text.slice(cut + 1) }
  } catch {
    return undefined
  }
}

/**
 * Reserved `turn_stopping` notes, returned with `action: 'continue'`. `WAIT`: a command the model is
 * waiting on still runs, so hold the turn and ask again shortly. `RESUME`: such a command has ended
 * and its report is not yet in the conversation, so go back to the model without writing a note.
 */
export const HARNESS_TURN_WAIT = '[[minimal-harness:wait]]'
export const HARNESS_TURN_RESUME = '[[minimal-harness:resume]]'
/**
 * A `turn_stopping` `continue` note that starts with this line lists the tasks still running. The
 * rest of the note, after the newline, is sent as a `<harness kind="task">` message whose text is
 * untrusted content, in place of a notice.
 */
export const HARNESS_TURN_TASKS = '[[minimal-harness:tasks]]'
