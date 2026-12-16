import { defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { ended, taskTail } from '../extensions/jobs/src/lean.js'
import type { ShellJobs } from '../extensions/jobs/src/registry.js'

// Defined here, beside the assembly that hands it to the subagent extension, which registers it:
// the jobs extension neither registers nor declares it.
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
