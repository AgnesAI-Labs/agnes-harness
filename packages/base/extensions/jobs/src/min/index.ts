import type {
  HookContext,
  HookPayloadMap,
  HookReturnMap,
  PromptSection,
  ToolContext,
} from '@agnes/extension-api'
import { type Context, defineTool } from '@agnes/plugin-runtime'
import {
  HARNESS_CONTEXT_SECTION,
  HARNESS_TASK_SECTION,
  HARNESS_TURN_RESUME,
  HARNESS_TURN_TASKS,
  HARNESS_TURN_WAIT,
  type HarnessTaskHeader,
  harnessSectionText,
} from '@agnes/protocol/minimal-harness'
import { Type } from '@sinclair/typebox'
import { processStatus } from '../../../tools-core/src/guards/output.js'
import { createPtyTools } from '../pty-tools.js'
import type { JobOwner, ShellJobs } from '../registry.js'
import { ranSeconds, TASK_TAIL_BYTES, taskTail } from './shell.js'
import { minTasksFor, type TaskView } from './tasks.js'

// The jobs extension under the `minimal-harness` bench switch: `stop` in place of the job tools, the
// session's shell and the reports of ended background tasks as reserved live-note sections, and
// what a turn does when the model ends its message while tasks still run.

/** What a task is, as a stop result and a task list name it. */
const describeTask = (job: Pick<TaskView, 'command'>) => `command: ${job.command.slice(0, 120)}`

const runningTasks = (jobs: ShellJobs, owner: JobOwner) =>
  minTasksFor(jobs)
    .list(owner)
    .filter((job) => job.status === 'running' && job.taskId !== undefined)

/** How a task that is no longer running ended, for a second stop. */
function endedLine(job: TaskView): string {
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
  const tasks = minTasksFor(jobs)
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
      const task = tasks.findTask(ctx, args.id)
      if (task) {
        if (task.status !== 'running') return { content: [{ type: 'text', text: endedLine(task) }] }
        // This result is the task's result; no report follows it.
        tasks.acknowledge(ctx, task.id)
        const stopped = await tasks.kill(ctx, task.id, true)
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
  /** When it started, in epoch milliseconds; see `HarnessTaskHeader.started`. */
  started: number
  /** What the task was, the end of its output and the file with all of it. */
  text: string
}

export function taskReport(job: TaskView, tailBytes = TASK_TAIL_BYTES): TaskReport {
  const { exitCode, signal } = processStatus(job.code, job.signal)
  return {
    id: job.taskId as string,
    status: 'exited',
    exit: exitCode ?? 'unknown',
    ...(signal ? { signal } : {}),
    seconds: ranSeconds(job),
    started: job.startedAt,
    text: `${describeTask(job)}\n${taskTail(job, tailBytes)}`,
  }
}

const SH_NOTE = 'sh (no bash here: no [[ ]], arrays, ${var//a/b} or `time`)'

/** The longest note a `turn_stopping` hook may return. */
const NOTE_MAX = 2048
const LIST_HEAD = `${HARNESS_TURN_TASKS}\nStill running:\n`
const LIST_TAIL =
  '\nThis run ends with your final message. Use stop on a task that should not outlive it or that will never end, then give your final message.'

type Seen = {
  /** The report sections built so far, by job id: a task in here has been handed to Core. */
  sections: Map<string, PromptSection>
  delivered: Set<string>
  resumed: Set<string>
  listed: Set<string>
}

/**
 * The session's job hooks under the switch.
 *
 * `context` runs before every request. It states the `shell` entry: the interpreter the session's
 * commands start under, asked of the task bookkeeping that starts them. It also returns one section
 * per ended background task whose end no tool result showed (a stop, a cancelled call, a command
 * that finished within its own call), and keeps returning it; Core writes each into the
 * conversation once.
 *
 * `turn_stopping` runs when the model ends its message, and answers at once. A report `context` has
 * not returned yet sends the turn back to the model, so it reads the result in this turn. The rest
 * covers a turn nobody attends (`agh -p`, scheduled runs), which ends with the model's message: the
 * model is shown each still-running task once, with what ending the message means for it. After
 * that, a command the model was waiting on when its call ran out of time is waited for: Core holds
 * the turn and asks again. A command started in the background is left running, since whether it is
 * a server the work asked to keep up cannot be told from the task, and closing the session lets it
 * go instead of stopping it.
 */
export function minJobHooks(jobs: ShellJobs) {
  const tasks = minTasksFor(jobs)
  const state = new Map<string, Seen>()
  const keyOf = (ctx: Pick<HookContext, 'session'>) => ctx.session.key + '\0' + ctx.session.lane
  const seenBy = (ctx: Pick<HookContext, 'session'>): Seen => {
    let seen = state.get(keyOf(ctx))
    if (!seen) {
      seen = { sections: new Map(), delivered: new Set(), resumed: new Set(), listed: new Set() }
      state.set(keyOf(ctx), seen)
    }
    return seen
  }
  return {
    async context(_payload: HookPayloadMap['context'], ctx: HookContext): Promise<HookReturnMap['context']> {
      const owner = ownerOf(ctx)
      const seen = seenBy(ctx)
      const shell = tasks.shellName(owner, ctx.platform.shell)
      const ended = tasks.reports(owner)
      const reports = ended.map((task): PromptSection => {
        const built = seen.sections.get(task.id)
        if (built) return built
        const { text, ...header } = taskReport(tasks.find(owner, task.id) ?? task)
        const section: PromptSection = {
          id: HARNESS_TASK_SECTION + header.id,
          order: 0,
          content: harnessSectionText(header satisfies HarnessTaskHeader, text),
          delivery: 'live-note',
        }
        seen.sections.set(task.id, section)
        seen.delivered.add(task.id)
        return section
      })
      // A task that is no longer reported needs its text no more.
      for (const id of seen.sections.keys())
        if (!ended.some((task) => task.id === id)) seen.sections.delete(id)
      return {
        refreshOnRequest: true,
        sections: [
          {
            id: `${HARNESS_CONTEXT_SECTION}shell`,
            order: 0,
            content: shell === 'sh' ? SH_NOTE : shell,
            delivery: 'live-note',
          },
          ...reports,
        ],
      }
    },
    async turn_stopping(
      _payload: HookPayloadMap['turn_stopping'],
      ctx: HookContext,
    ): Promise<HookReturnMap['turn_stopping']> {
      const owner = ownerOf(ctx)
      const seen = seenBy(ctx)
      // Asked again before a request was built, the same report does not hold the turn twice.
      const unread = tasks
        .reports(owner)
        .filter((job) => !seen.delivered.has(job.id) && !seen.resumed.has(job.id))
      if (unread.length) {
        for (const job of unread) seen.resumed.add(job.id)
        return { action: 'continue', note: HARNESS_TURN_RESUME }
      }
      if (ctx.unattended !== true) return { action: 'stop' }
      const running = runningTasks(jobs, owner)
      // As many of the tasks not yet listed as one note holds; the rest are listed at the next ask.
      const lines: string[] = []
      const listed: TaskView[] = []
      let length = LIST_HEAD.length + LIST_TAIL.length
      for (const job of running.filter((job) => !seen.listed.has(job.id))) {
        const line = `- ${job.taskId} (${describeTask(job)}), running for ${ranSeconds(job)} s: ${
          job.awaited
            ? 'you were waiting for it. When you end your message the run waits for it and you get its result.'
            : 'started in the background. It keeps running after your final message, and its result will not reach you.'
        }`
        if (lines.length && length + line.length + 1 > NOTE_MAX) break
        length += line.length + 1
        lines.push(line)
        listed.push(job)
      }
      if (lines.length) {
        for (const job of listed) seen.listed.add(job.id)
        // The note says a background task keeps running after the final message; session close
        // keeps that promise.
        jobs.kept.add(
          keyOf(ctx),
          listed.filter((job) => !job.awaited).map((job) => job.id),
        )
        return { action: 'continue', note: `${LIST_HEAD}${lines.join('\n')}${LIST_TAIL}` }
      }
      return running.some((job) => job.awaited)
        ? { action: 'continue', note: HARNESS_TURN_WAIT }
        : { action: 'stop' }
    },
    async shutdown(_payload: HookPayloadMap['shutdown'], ctx: HookContext): Promise<void> {
      await tasks.closeSession(ctx.session.key, ctx.session.lane)
      state.delete(keyOf(ctx))
    },
  }
}

/** What the jobs extension registers under the switch; returns its disposer. */
export function applyMinJobs(plugin: Context, jobs: ShellJobs) {
  const hooks = minJobHooks(jobs)
  const disposers = [createStopTool(jobs), ...createPtyTools(jobs)].map((tool) => plugin.tools.register(tool))
  disposers.push(plugin.hooks.register('context', hooks.context))
  disposers.push(plugin.hooks.register('turn_stopping', hooks.turn_stopping))
  disposers.push(plugin.hooks.register('shutdown', hooks.shutdown))
  return async () => {
    for (const dispose of disposers) dispose()
    await minTasksFor(jobs).dispose()
  }
}
