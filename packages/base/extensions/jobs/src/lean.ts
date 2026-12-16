import { defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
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

const ended = (job: Pick<ShellJobView, 'status' | 'code'>) =>
  `${job.status}${job.code === null ? '' : `, exit ${job.code}`}`

/** An ended background task as the model is told about it. */
export function taskReport(jobs: ShellJobs, owner: JobOwner, job: ShellJobView): string {
  return `Background task ${job.id} ended (${ended(job)}).\n${taskTail(jobs, owner, job.id)}`
}

/** The one control the lean tool set has over a background task: a command or a child agent. */
export function createStopTool(jobs: ShellJobs) {
  return defineTool({
    name: 'stop',
    description:
      'Stop a background task: a command or a child agent. Returns what the task had produced so far. Stopping a task that has already ended is not an error.',
    parameters: Type.Object(
      { id: Type.String({ minLength: 1, description: 'Task id, as returned when the task started.' }) },
      { additionalProperties: false },
    ),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'idempotent' as const,
      costHint: {},
      deferLoading: false as const,
      requiresApproval: 'never' as const,
    },
    async execute(args, ctx) {
      await jobs.syncChildren(ctx)
      // A child's completion notice names it by its bare key; the registry's id carries a prefix.
      const id = jobs.list(ctx).some((job) => job.id === args.id) ? args.id : `child:${args.id}`
      const known = jobs.list(ctx).find((job) => job.id === id)
      if (!known) {
        const running = jobs
          .list(ctx)
          .filter((job) => job.status === 'running')
          .map((job) => job.id)
        return {
          content: [
            {
              type: 'text' as const,
              text: `No task has the id ${JSON.stringify(args.id)}. ${running.length ? `Tasks still running: ${running.join(', ')}.` : 'No task is running.'}`,
            },
          ],
          isError: true,
          details: { code: 'TASK_NOT_FOUND' },
        }
      }
      const wasRunning = known.status === 'running'
      const job = await jobs.kill(ctx, id)
      // This result is the task's result; no completion report follows it.
      jobs.acknowledge(ctx, id)
      return {
        content: [
          {
            type: 'text' as const,
            text: `${wasRunning ? `stopped ${id}` : `${id} had already ended (${ended(job)})`}\n${taskTail(jobs, ctx, id)}`,
          },
        ],
        details: { jobId: id, status: job.status },
      }
    },
  })
}
