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
        const stopped = await jobs.kill(ctx, task.id, true)
        // This result is the task's result; no notice follows it.
        jobs.acknowledge(ctx, task.id)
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

/** One ended task as the model is told about it: how it ended, the end of its output, and the file with all of it. */
export function taskResult(job: ShellJobView, tailBytes = TASK_TAIL_BYTES): string {
  const { exitCode, signal } = processStatus(job.code, job.signal)
  const exit = `exit="${exitCode ?? 'unknown'}"${signal ? ` signal="${signal}"` : ''}`
  return `<harness kind="task" id="${job.taskId}" status="exited" ${exit} seconds="${ranSeconds(job)}">\n${describeTask(job)}\n${taskTail(job, tailBytes)}\n</harness>`
}

/**
 * The session's job hooks.
 *
 * `context` delivers the result of each background task that ended since the model was last told:
 * its status, the end of its output and the path of the file holding all of it. It asks to run
 * before every request, so the result arrives with the next one. A result holds command output, so
 * it is returned as untrusted context: Core writes that as an enveloped note once, when its text
 * changes, and a request with nothing newly ended adds nothing. A task whose end a tool result
 * already showed (a command that finished within its call, a stop) is left out.
 *
 * `turn_stopping` covers an unattended turn (`agh -p`, scheduled runs): tasks it leaves running
 * outlive the answer with nobody to stop them. Whether one is a server the work asked to keep up
 * cannot be told from the task, so the model is shown each still-running task once and decides;
 * nothing is stopped behind its back.
 */
export function jobHooks(jobs: ShellJobs) {
  const results = new Map<string, string>()
  const listed = new Map<string, Set<string>>()
  const keyOf = (ctx: Pick<HookContext, 'session'>) => ctx.session.key + '\0' + ctx.session.lane
  return {
    async context(_payload: HookPayloadMap['context'], ctx: HookContext): Promise<HookReturnMap['context']> {
      const key = keyOf(ctx)
      const ended = jobs.announceCompletions(ownerOf(ctx))
      // Tasks that ended together share the room one note has.
      const tail = Math.floor(TASK_TAIL_BYTES / Math.max(1, ended.length))
      if (ended.length) results.set(key, ended.map((job) => taskResult(job, tail)).join('\n'))
      const result = results.get(key)
      return { refreshOnRequest: true, ...(result ? { untrustedContext: result } : {}) }
    },
    async turn_stopping(
      _payload: HookPayloadMap['turn_stopping'],
      ctx: HookContext,
    ): Promise<HookReturnMap['turn_stopping']> {
      if (ctx.unattended !== true) return { action: 'stop' }
      const key = keyOf(ctx)
      const seen = listed.get(key) ?? new Set<string>()
      const running = runningTasks(jobs, ownerOf(ctx)).filter((job) => !seen.has(job.id))
      if (!running.length) return { action: 'stop' }
      for (const job of running) seen.add(job.id)
      listed.set(key, seen)
      const items = running.map((job) => `${job.taskId} (${describeTask(job)})`).join(', ')
      return {
        action: 'continue',
        note: `Background ${running.length === 1 ? 'task' : 'tasks'} still running: ${items}. A task keeps running after your final answer unless you end it with stop. Decide for each whether the work needs it to stay up, then give your final answer.`,
      }
    },
    async shutdown(_payload: HookPayloadMap['shutdown'], ctx: HookContext): Promise<void> {
      await jobs.closeSession(ctx.session.key, ctx.session.lane)
      results.delete(keyOf(ctx))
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
