import type { HookContext, HookPayloadMap, HookReturnMap, ToolContext } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { processStatus } from '../../tools-core/src/guards/output.js'
import { type JobOwner, type ShellJobs, type ShellJobView, standaloneShellJobs } from './registry.js'
import { ranSeconds, TASK_TAIL_BYTES, taskTail } from './shell.js'

/** What a task is, as a stop result and a task list name it. */
const describeTask = (job: Pick<ShellJobView, 'command'>) => `command: ${job.command.slice(0, 120)}`

const runningTasks = (jobs: ShellJobs, owner: JobOwner) =>
  jobs.list(owner).filter((job) => job.status === 'running' && job.taskId !== undefined)

/** How a task that is no longer running ended, for a second stop. */
function endedLine(job: ShellJobView): string {
  if (job.status === 'killed') return `${job.taskId} had already been stopped`
  const { exitCode, signal } = processStatus(job.code, job.signal)
  return `${job.taskId} had already exited with status ${exitCode ?? 'unknown'}${signal ? ` (${signal})` : ''}`
}

/**
 * Stops a child agent for `stop` and returns its result text; undefined when the id is not a child
 * agent of the session. The host passes the child-agent extension's implementation.
 */
export type StopChild = (ctx: ToolContext, id: string) => Promise<string | undefined>

export function createStopTool(jobs: ShellJobs, stopChild?: StopChild) {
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
      const task = jobs.findTask(ctx, args.id)
      if (task) {
        if (task.status !== 'running') return { content: [{ type: 'text', text: endedLine(task) }] }
        // This result is the task's result; no report follows it.
        jobs.acknowledge(ctx, task.id)
        const stopped = await jobs.kill(ctx, task.id, true)
        return {
          content: [
            {
              type: 'text',
              text: `stopped ${args.id} (${describeTask(stopped)}) after ${ranSeconds(stopped)}s\n${taskTail(stopped)}`,
            },
          ],
          details: { jobId: stopped.id, taskId: args.id, status: stopped.status },
        }
      }
      const child = await stopChild?.(ctx, args.id)
      if (child !== undefined) return { content: [{ type: 'text', text: child }] }
      const running = runningTasks(jobs, ctx).map((job) => `${job.taskId} (${describeTask(job)})`)
      return {
        content: [
          {
            type: 'text',
            text: `No task has the id ${JSON.stringify(args.id)}. ${running.length ? `Tasks still running: ${running.join(', ')}.` : 'No task is running.'}`,
          },
        ],
        isError: true,
        details: { code: 'TASK_NOT_FOUND' },
      }
    },
  })
}

const ownerOf = (ctx: Pick<HookContext, 'session'>) => ({
  session: { ...ctx.session, toolUseId: '', depth: 0, generationDepth: 0 },
})

/** An ended background task as the harness reports it to the model. */
export type TaskReport = {
  id: string
  status: 'exited'
  exit: number | 'unknown'
  signal?: string
  seconds: number
  /** What the task was, the end of its output and the file with all of it. */
  text: string
}

export function taskReport(job: ShellJobView, tailBytes = TASK_TAIL_BYTES): TaskReport {
  const { exitCode, signal } = processStatus(job.code, job.signal)
  return {
    id: job.taskId as string,
    status: 'exited',
    exit: exitCode ?? 'unknown',
    ...(signal ? { signal } : {}),
    seconds: ranSeconds(job),
    text: `${describeTask(job)}\n${taskTail(job, tailBytes)}`,
  }
}

const SH_NOTE = 'sh (no bash here: no [[ ]], arrays, ${var//a/b} or `time`)'

/**
 * The session's job hooks.
 *
 * `context` states the `shell` entry: the interpreter the registry starts the session's commands
 * under, asked of the registry itself.
 *
 * `turn_stopping` runs when the model ends its message. A report still on its way is waited for, so
 * the model reads it in this turn. The rest covers a turn nobody attends (`agh -p`, scheduled runs),
 * which ends with the model's message: the model is shown each still-running task once, with what
 * ending the message means for it. After that, a command the model was waiting on when its call ran
 * out of time is waited for and its result delivered; a command started in the background is left
 * running, since whether it is a server the work asked to keep up cannot be told from the task.
 */
export function jobHooks(jobs: ShellJobs) {
  const listed = new Map<string, Set<string>>()
  const keyOf = (ctx: Pick<HookContext, 'session'>) => ctx.session.key + '\0' + ctx.session.lane
  return {
    async context(_payload: HookPayloadMap['context'], ctx: HookContext): Promise<HookReturnMap['context']> {
      const shell = jobs.shellName(ownerOf(ctx), ctx.platform.shell)
      return { entries: [{ name: 'shell', text: shell === 'sh' ? SH_NOTE : shell }] }
    },
    async turn_stopping(
      _payload: HookPayloadMap['turn_stopping'],
      ctx: HookContext,
    ): Promise<HookReturnMap['turn_stopping']> {
      const owner = ownerOf(ctx)
      if (await jobs.reportsDelivered(owner)) return { action: 'wait' }
      if (ctx.unattended !== true) return { action: 'stop' }
      const key = keyOf(ctx)
      const seen = listed.get(key) ?? new Set<string>()
      const running = runningTasks(jobs, owner)
      const unlisted = running.filter((job) => !seen.has(job.id))
      if (unlisted.length) {
        for (const job of unlisted) seen.add(job.id)
        listed.set(key, seen)
        const lines = unlisted.map(
          (job) =>
            `- ${job.taskId} (${describeTask(job)}), running for ${ranSeconds(job)} s: ${
              job.awaited
                ? 'you were waiting for it. When you end your message the run waits for it and you get its result.'
                : 'started in the background. It keeps running after your final message, and its result will not reach you.'
            }`,
        )
        return {
          action: 'continue',
          kind: 'task',
          note: `Still running:\n${lines.join('\n')}\nThis run ends with your final message. Use stop on a task that should not outlive it or that will never end, then give your final message.`,
        }
      }
      return running.some((job) => job.awaited) ? { action: 'wait' } : { action: 'stop' }
    },
    async shutdown(_payload: HookPayloadMap['shutdown'], ctx: HookContext): Promise<void> {
      await jobs.closeSession(ctx.session.key, ctx.session.lane)
      listed.delete(keyOf(ctx))
    },
  }
}

export function createJobsExtension(jobs: ShellJobs, stopChild?: StopChild) {
  return defineAgnesPlugin({
    inject: ['tools', 'hooks'],
    apply(plugin: Context) {
      const hooks = jobHooks(jobs)
      const disposers = [
        plugin.tools.register(createStopTool(jobs, stopChild)),
        plugin.hooks.register('context', hooks.context),
        plugin.hooks.register('turn_stopping', hooks.turn_stopping),
        plugin.hooks.register('shutdown', hooks.shutdown),
      ]
      return async () => {
        for (const dispose of disposers) dispose()
        await jobs.dispose()
      }
    },
  })
}
export default createJobsExtension(standaloneShellJobs)
