import { cpus, totalmem } from 'node:os'
import type { HookContext, HookPayloadMap, HookReturnMap } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import {
  guardedCommandResult,
  guardedResult,
  processStatus,
  typedGuard,
} from '../../tools-core/src/guards/output.js'
import { DETACHED_OUTPUT_NOTE, deadlineWait } from '../../tools-core/src/shell-guidance.js'
import { type ContainerMemory, containerMemory } from './container-memory.js'
import { applyMinJobs } from './min/index.js'
import { minTasksFor } from './min/tasks.js'
import { containerLimitsLine, createOomNotice, withOomLines } from './oom-notice.js'
import { PROTECT_HARNESS_PRELUDE } from './persistent-shell.js'
import { startedAt } from './job-record.js'
import { createPtyTools } from './pty-tools.js'
import { type ShellJobs, type ShellJobView, standaloneShellJobs } from './registry.js'
import { captured, capturedStream, commandOutput } from './shell.js'

/** The longest one job_output call waits for its job; a wait still ends as soon as the job does. */
export const JOB_OUTPUT_WAIT_MAX_MS = 300_000

/**
 * How long a job has run, always with its minutes (`0m05s`, `4m20s`, `1h02m03s`). Core's repeat
 * reminder blanks a bare `45s` as timing noise but keeps a figure written with minutes, so two polls
 * of a job that is still running never read as the same result.
 */
export function runningFor(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const [h, m, sec] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60]
  const tail = `${String(sec).padStart(2, '0')}s`
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m${tail}` : `${m}m${tail}`
}

function jobReceipt(
  job: Pick<ShellJobView, 'id' | 'pid' | 'kind' | 'status' | 'code' | 'signal' | 'progressSamples'>,
) {
  return {
    jobId: job.id,
    pid: job.pid ?? null,
    status: job.status,
    terminalStatus: job.status === 'running' ? null : job.status,
    workerAlive: job.kind === 'child' ? null : job.status === 'running',
    ...processStatus(job.code, job.signal),
    progressSamples: job.progressSamples ?? [],
  }
}

/**
 * A job as the model reads it in a list: id, kind, status, exit code, how long a running job has
 * run, and the start of its command. A child agent is named by its task and keeps its own, finer
 * status. A finished job carries no time: the registry keeps when a job started, not when it ended.
 */
export function jobLine(view: ShellJobView, startedAt: number | undefined, now: number): string {
  const child = view.kind === 'child'
  const status = (child && view.childStatus) || view.status
  const time =
    view.status === 'running' && startedAt !== undefined ? ` for ${runningFor(now - startedAt)}` : ''
  const what = ((child && view.childLabel) || view.command).replace(/\s+/g, ' ').slice(0, 120)
  return `${view.id} ${view.kind} ${status} exit=${view.code ?? '-'}${time} ${what}`
}

export function createJobTools(jobs: ShellJobs) {
  const meta = {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe' as const,
    costHint: {},
    // The model reaches for these as soon as it runs a background command; loading them through
    // tool_describe mid-session would change the tool list and force the whole context to be recomputed.
    deferLoading: false as const,
    requiresApproval: 'never' as const,
  }
  return [
    defineTool({
      name: 'job_list',
      description:
        "List this session and lane's background shell jobs, PTYs, persistent shells and child agents, including completed jobs.",
      parameters: Type.Object({}, { additionalProperties: false }),
      meta,
      async execute(_args, ctx) {
        await jobs.syncChildren(ctx)
        const views = jobs.list(ctx)
        const now = Date.now()
        // A kill at the container's memory limit that no result has reported yet goes after this one.
        return withOomLines(
          await guardedResult(
            ctx,
            views.map((view) => jobLine(view, startedAt(view), now)).join('\n') || 'No jobs.',
            { jobs: views.map(jobReceipt) },
          ),
          [jobs.oom?.take()],
        )
      },
    }),
    defineTool({
      name: 'job_output',
      description:
        'Read captured output and status of a background shell job. Long output spills to a readable artifact. waitMs optionally waits up to 5 minutes, without stopping the job, and returns as soon as the job ends. Pass the returned cursor to read only new output; gaps are reported. Cursors are session/lane/job scoped and invalid after restart.',
      parameters: Type.Object(
        {
          jobId: Type.String(),
          cursor: Type.Optional(Type.String({ maxLength: 4096 })),
          waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: JOB_OUTPUT_WAIT_MAX_MS })),
        },
        { additionalProperties: false },
      ),
      meta,
      async execute(args, ctx) {
        try {
          await jobs.syncChildren(ctx, undefined, args.jobId)
          // A wait ends a grace period after the kernel kills a process at the container's memory
          // limit, with the job as it then is.
          const watch = (args.waitMs ?? 0) > 0 ? jobs.oom?.watch() : undefined
          try {
            await jobs.wait(
              ctx,
              args.jobId,
              // The job keeps running after the wait, as a continuing shell command does, so a timed
              // turn ends this wait where it ends a shell wait: with half of the usable time still left.
              deadlineWait(ctx, Math.min(args.waitMs ?? 0, ctx.timeoutMs), { continues: true }).waitMs,
              watch ? { interrupt: watch.hit } : {},
            )
          } finally {
            watch?.stop()
          }
          const job = jobs.output(ctx, args.jobId, args.cursor)
          // The model now knows how a finished job ended; a completion notice would only repeat it.
          if (job.status !== 'running') jobs.acknowledge(ctx, job.id)
          const receipt = jobReceipt(job)
          const processInfo =
            job.kind === 'child'
              ? ''
              : `\n[job]\n${JSON.stringify({ ...receipt, nextCursor: job.nextCursor })}`
          const status =
            job.status === 'running' ? `running for ${runningFor(Date.now() - job.startedAt)}` : job.status
          const marked = !!typedGuard(ctx)
          return withOomLines(
            {
              ...(await guardedCommandResult(
                ctx,
                `${job.gap ? '[output gap: cursor reset to retained output; continue with nextCursor]\n' : ''}${job.kind === 'child' && job.cursorReset ? `nextCursor=${job.nextCursor}\n` : ''}${commandOutput(job, marked)}${job.detachedOutput ? `\n${DETACHED_OUTPUT_NOTE}` : ''}${processInfo}\n[${status}; exit ${receipt.exitCode ?? (job.status === 'running' ? 'pending' : 'unknown')}]${job.truncated ? ' [capture limit reached]' : ''}`,
                {
                  stderr: capturedStream(job, 'stderr', marked),
                  structured: {
                    ...receipt,
                    cursor: job.cursor,
                    nextCursor: job.nextCursor,
                    cursorReset: job.cursorReset,
                    gap: job.gap,
                  },
                  capture: job.capture,
                  cursorSlice: job.cursorSlice,
                  ...captured(job),
                },
              )),
              details: { ...receipt, code: receipt.exitCode, truncated: job.truncated },
            },
            [jobs.oom?.take()],
          )
        } catch (e) {
          return { content: [{ type: 'text', text: String(e) }], isError: true }
        }
      },
    }),
    defineTool({
      name: 'job_kill',
      description: 'Stop a background shell job and its process group owned by this session/lane.',
      parameters: Type.Object({ jobId: Type.String() }, { additionalProperties: false }),
      meta: { ...meta, isReadOnly: false, isDestructive: true, replay: 'idempotent' as const },
      async execute(args, ctx) {
        try {
          await jobs.syncChildren(ctx)
          const job = await jobs.kill(ctx, args.jobId)
          const receipt = jobReceipt(job)
          jobs.acknowledge(ctx, job.id)
          return withOomLines(
            {
              content: [
                {
                  type: 'text' as const,
                  text: `${job.id}: ${job.status}\n${JSON.stringify(receipt)}${job.detachedOutput ? `\n${DETACHED_OUTPUT_NOTE}` : ''}`,
                },
              ],
              structured: receipt,
            },
            [jobs.oom?.take()],
          )
        } catch (e) {
          return { content: [{ type: 'text', text: String(e) }], isError: true }
        }
      },
    }),
  ]
}
const ownerOf = (ctx: Pick<HookContext, 'session'>) => ({
  session: { ...ctx.session, toolUseId: '', depth: 0, generationDepth: 0 },
})

/**
 * The session's job hooks.
 *
 * `context` tells the model about jobs that ended since it was last told, on the next request rather
 * than whenever the turn's other context changes: it asks to run before every request. The notice is
 * a live note (`jobs:completed`) holding the newest batch. Core sends a live note only when its text
 * changes, so the batch reaches the model once, and a request with nothing newly ended carries
 * nothing new; a note in the shared hook-context message would instead be sent again, or cleared,
 * whenever another contributor's line changed. Jobs whose end a tool result already showed (a
 * foreground command, a read of a finished job, a kill) are left out.
 *
 * `turn_stopping` covers an unattended turn (`agh -p`, scheduled runs): jobs it leaves running
 * outlive the answer with nobody to stop them, and may disturb whatever runs next. Whether one is a
 * server the task asked to keep up cannot be told from the job, so the model is shown each
 * still-running job once and decides; nothing is stopped behind its back.
 */
export function jobHooks(
  jobs: ShellJobs,
  opts: Readonly<{ leaveRunning?: boolean; limitsLine?: string | undefined }> = {},
) {
  const notices = new Map<string, string>()
  // The newest kill at the memory limit that no tool result reported, kept so its text stays put.
  const oomNotices = new Map<string, string>()
  const listed = new Map<string, Set<string>>()
  const foreground = new Set<string>()
  const keyOf = (ctx: Pick<HookContext, 'session'>) => ctx.session.key + '\0' + ctx.session.lane
  return {
    async context(payload: HookPayloadMap['context'], ctx: HookContext): Promise<HookReturnMap['context']> {
      const key = keyOf(ctx)
      // turn_stopping has no ToolContext. Reuse this request's foreground guidance
      // for its reminder only. It never controls whether a job runs or stops.
      if (payload.sections?.some((s) => s.id === 'shell-foreground' && s.source === '@agnes/code'))
        foreground.add(key)
      else foreground.delete(key)
      const ended = jobs.announceCompletions(ownerOf(ctx))
      if (ended.length)
        notices.set(
          key,
          `Jobs completed: ${ended.map((job) => `${job.id}: ${job.status} (exit ${job.code})`).join(', ')}`,
        )
      const notice = notices.get(key)
      // The container's limits: one line, the same on every request, so it is sent once. A kill at
      // the memory limit that no tool result has reported reaches the model with this request.
      const killed = jobs.oom?.take()
      if (killed) oomNotices.set(key, killed)
      const oom = oomNotices.get(key)
      const delivery = 'live-note' as const
      const sections = [
        ...(notice ? [{ id: 'jobs:completed', order: 117, content: notice, delivery }] : []),
        ...(opts.limitsLine
          ? [{ id: 'jobs:container-limits', order: 126, content: opts.limitsLine, delivery }]
          : []),
        ...(oom ? [{ id: 'jobs:oom', order: 127, content: oom, delivery }] : []),
      ]
      return { refreshOnRequest: true, ...(sections.length ? { sections } : {}) }
    },
    async turn_stopping(
      _payload: HookPayloadMap['turn_stopping'],
      ctx: HookContext,
    ): Promise<HookReturnMap['turn_stopping']> {
      if (ctx.unattended !== true) return { action: 'stop' }
      const key = keyOf(ctx)
      // Bench build only (`tools.eval_tweaks` leave-background-running): no note at the end of an
      // unattended run. What the model left running in the background stays up after its answer,
      // as the shell result that started it said, and session close lets all of it go.
      if (opts.leaveRunning) {
        jobs.kept.addAll(key)
        return { action: 'stop' }
      }
      const seen = listed.get(key) ?? new Set<string>()
      const running = jobs
        .list(ownerOf(ctx))
        .filter(
          (job) =>
            job.status === 'running' &&
            job.owner === 'agent' &&
            (job.kind === 'shell' || job.kind === 'pty') &&
            !seen.has(job.id),
        )
      if (!running.length) return { action: 'stop' }
      for (const job of running) seen.add(job.id)
      listed.set(key, seen)
      // The note says nobody will stop these after the answer; session close keeps that promise.
      jobs.kept.add(
        key,
        running.map((job) => job.id),
      )
      const items = running.map((job) => `${job.id} (${job.command.slice(0, 120)})`).join(', ')
      if (foreground.has(key))
        return {
          action: 'continue',
          note: `Before you finish, check the work still running (${items}). Keep required services running. Stop only unneeded work you can identify and control safely. Report any unresolved work.`,
        }
      return {
        action: 'continue',
        note: `Before you finish: ${running.length === 1 ? 'this background job is' : 'these background jobs are'} still running, and nobody will stop ${running.length === 1 ? 'it' : 'them'} after your answer: ${items}. Stop with job_kill each one the task does not need; leave running only what the task asks to stay up, such as a server it serves from. Then give your final answer.`,
      }
    },
    async shutdown(_payload: HookPayloadMap['shutdown'], ctx: HookContext): Promise<void> {
      await jobs.closeSession(ctx.session.key, ctx.session.lane)
      notices.delete(keyOf(ctx))
      oomNotices.delete(keyOf(ctx))
      listed.delete(keyOf(ctx))
      foreground.delete(keyOf(ctx))
    },
  }
}

/**
 * What `free` and `nproc` print inside a container: the host's memory and CPUs. Not
 * `availableParallelism()`, which already follows the container's CPU quota.
 */
const hostFigures = () => ({ memoryBytes: totalmem(), cpus: cpus().length })

export function createJobsExtension(
  jobs: ShellJobs,
  preset: Record<string, unknown> = {},
  taskLogRoot?: string,
  /** Where the container's limits and the host's figures are read; tests replace it. */
  facts: Readonly<{
    memory?: () => ContainerMemory | undefined
    host?: () => Readonly<{ memoryBytes: number; cpus: number }>
  }> = {},
) {
  const tweaks = (preset.tools as { eval_tweaks?: readonly string[] } | undefined)?.eval_tweaks
  const leaveRunning = tweaks?.includes('leave-background-running') === true
  // Where a cgroup v2 memory limit can be read, three things follow from it: the model is told the
  // limits once, it is told when the kernel kills a process at the limit, and each command's shell
  // is marked to be killed before the harness. Without a readable limit none of the three happens,
  // so a machine with no limit keeps the kernel's own choice when all of its memory runs short.
  const memory = (facts.memory ?? containerMemory)()
  if (memory) {
    jobs.oom = createOomNotice(memory)
    jobs.prelude = PROTECT_HARNESS_PRELUDE
  }
  const limitsLine = memory ? containerLimitsLine(memory, (facts.host ?? hostFigures)()) : undefined
  // `minimal-harness`: the reference harness's `stop` and task reports replace the job tools.
  const minimal = tweaks?.includes('minimal-harness') === true
  // The host names where task output files live, so they sit with the session's other data.
  if (minimal && taskLogRoot) minTasksFor(jobs).logRoot = taskLogRoot
  return defineAgnesPlugin({
    inject: ['tools', 'hooks'],
    apply(plugin: Context) {
      if (minimal) return applyMinJobs(plugin, jobs)
      const disposers = [...createJobTools(jobs), ...createPtyTools(jobs)].map((tool) =>
        plugin.tools.register(tool),
      )
      const hooks = jobHooks(jobs, { leaveRunning, limitsLine })
      disposers.push(plugin.hooks.register('context', hooks.context))
      disposers.push(plugin.hooks.register('turn_stopping', hooks.turn_stopping))
      disposers.push(plugin.hooks.register('shutdown', hooks.shutdown))
      return async () => {
        for (const dispose of disposers) dispose()
        await jobs.dispose()
      }
    },
  })
}
export default createJobsExtension(standaloneShellJobs)
