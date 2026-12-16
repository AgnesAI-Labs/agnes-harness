import type { JobOwner, ShellJobs, ShellJobView } from './registry.js'
import { commandOutput } from './shell.js'

/**
 * How much of a task's output its result carries when it is delivered or the task is stopped: what
 * one tool result holds by default, so a command reads the same whether it was waited for or not.
 */
export const TASK_TAIL_BYTES = 32768

/** The end of a task's output, cut on a line boundary. */
export function taskTail(jobs: ShellJobs, owner: JobOwner, id: string): string {
  let text: string
  try {
    text = commandOutput(jobs.output(owner, id), false)
  } catch {
    return ''
  }
  const lines = text.replace(/\n$/, '').split('\n')
  let from = lines.length
  let bytes = 0
  while (from > 0) {
    bytes += Buffer.byteLength(lines[from - 1] ?? '') + 1
    if (bytes > TASK_TAIL_BYTES && from < lines.length) break
    from--
  }
  const tail = lines.slice(from).join('\n')
  if (!tail) return '(no output)'
  return from > 0 ? `[last ${lines.length - from} of ${lines.length} lines]\n${tail}` : tail
}

export const ended = (job: Pick<ShellJobView, 'status' | 'code'>) =>
  `${job.status}${job.code === null ? '' : `, exit ${job.code}`}`

/** An ended background task as the model is told about it. */
export function taskReport(jobs: ShellJobs, owner: JobOwner, job: ShellJobView): string {
  return `Background task ${job.id} ended (${ended(job)}).\n${taskTail(jobs, owner, job.id)}`
}
