import { cpus, totalmem } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import {
  type HookContext,
  type HookPayloadMap,
  type HookReturnMap,
  redactSecrets,
} from '@agnes/extension-api'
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
import { containerLimitsLine, createOomNotice, oomFor, oomKey, withOomLines } from './oom-notice.js'
import { PROTECT_HARNESS_PRELUDE } from './persistent-shell.js'
import { createPtyTools } from './pty-tools.js'
import { type JobFacts, type ShellJobs, type ShellJobView, standaloneShellJobs } from './registry.js'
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

/** The most characters of a command one line of the job list shows. */
const LISTED_COMMAND = 120
/** How many finished jobs the list names; the rest are only counted. */
const LISTED_FINISHED = 5

/** Mask the whole command before clipping, including credentials that cross the preview boundary. */
function commandPreview(text: string): string {
  const command = [...redactSecrets(text).replace(/\s+/g, ' ').trim()]
  return command.length > LISTED_COMMAND ? `${command.slice(0, LISTED_COMMAND).join('')}…` : command.join('')
}

/** The directory a job runs in, when it is not the session's own: relative inside it, else absolute. */
function otherDirectory(dir: string, cwd: string): string | undefined {
  const path = resolve(cwd, dir)
  const inside = relative(cwd, path)
  if (!inside) return undefined
  return inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? path : inside
}

/**
 * One job on one line. A plain command shows its id, status, run time or exit code, and how it
 * starts; anything else is written only where it applies: the kind of another job (a persistent
 * shell's id is the `sessionId` that keeps using it), a command that ended before the processes it
 * backgrounded, a child that cannot be stopped from here, a job the user opened, and another directory.
 */
export function jobLine(job: JobFacts, cwd: string, now: number): string {
  const { view } = job
  const child = view.kind === 'child'
  const running = view.status === 'running'
  // A child that waits for its next turn has no exit code yet.
  const exit = running || (child && job.alive) ? null : processStatus(view.code, view.signal).exitCode
  const dir = otherDirectory(view.cwd, cwd)
  return [
    view.id,
    ...(view.kind === 'shell' ? [] : [view.kind]),
    (child && view.childStatus) || view.status,
    ...(running ? [runningFor(now - job.startedAt)] : []),
    ...(exit === null ? [] : [`exit=${exit}`]),
    ...(running && view.foregroundCode !== undefined
      ? [`(command ended exit=${view.foregroundCode}, its background processes still run)`]
      : []),
    ...(job.readOnly ? ['(view only)'] : []),
    ...(view.owner === 'human' ? ['(opened by the user)'] : []),
    ...(dir === undefined ? [] : [`in ${dir.replace(/[\r\n]+/g, ' ')}`]),
    commandPreview((child && view.childLabel) || view.command),
  ].join(' ')
}

/**
 * The job list the model reads: every job still in use, then the background jobs that finished last,
 * then how many finished jobs are left out. Every shell command is registered as a job, so a finished
 * command whose own call already returned its result is only counted unless history is requested.
 */
export function jobListText(
  jobs: readonly JobFacts[],
  cwd: string,
  now: number,
  {
    outputOffered = true,
    includeHistory = false,
  }: { outputOffered?: boolean; includeHistory?: boolean } = {},
): string {
  if (!jobs.length) return 'No jobs.'
  const finished = jobs.filter((job) => !job.alive)
  const ordered = (includeHistory ? finished : finished.filter((job) => !job.shownInline)).sort(
    (a, b) => (a.endedAt ?? now) - (b.endedAt ?? now),
  )
  const shown = includeHistory ? ordered : ordered.slice(-LISTED_FINISHED)
  const lines = [...jobs.filter((job) => job.alive), ...shown].map((job) => jobLine(job, cwd, now))
  const rest = finished.length - shown.length
  if (rest) {
    const advice = outputOffered ? `; job_output still reads ${rest === 1 ? 'it' : 'them'} by id` : ''
    lines.push(`${rest} other finished job${rest === 1 ? '' : 's'} not listed${advice}.`)
  }
  return lines.join('\n')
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
        "List this session and lane's background shell jobs, PTYs, persistent shells and child agents: everything still running, and the five that finished last. Set includeHistory:true to list all retained jobs, including finished foreground commands.",
      parameters: Type.Object(
        { includeHistory: Type.Optional(Type.Boolean()) },
        { additionalProperties: false },
      ),
      meta,
      async execute(args, ctx) {
        await jobs.syncChildren(ctx)
        const offer = ctx.tools?.availability?.('job_output').status
        const text = jobListText(jobs.listFacts(ctx), ctx.cwd, Date.now(), {
          outputOffered: !offer || offer === 'offered',
          includeHistory: args.includeHistory === true,
        })
        // A kill at the container's memory limit that no result has reported yet goes after this one.
        return withOomLines(
          await guardedResult(ctx, text, {
            jobs: jobs.list(ctx).map(jobReceipt),
          }),
          [oomFor(jobs, ctx)?.take()],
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
          const watch = (args.waitMs ?? 0) > 0 ? oomFor(jobs, ctx)?.watch() : undefined
          try {
            await jobs.wait(
              ctx,
              args.jobId,
              // The job keeps running after the wait, as a continuing shell command does, so a timed turn
              // ends this wait where it ends a shell wait: with half of the usable time still left.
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
                  ...captured(ctx, job, args.cursor !== undefined),
                },
              )),
              details: { ...receipt, code: receipt.exitCode, truncated: job.truncated },
            },
            [oomFor(jobs, ctx)?.take()],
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
            [oomFor(jobs, ctx)?.take()],
          )
        } catch (e) {
          return { content: [{ type: 'text', text: String(e) }], isError: true }
        }
      },
    }),
  ] as const
}
const ownerOf = (ctx: Pick<HookContext, 'session'>) => ({
  session: { ...ctx.session, toolUseId: '', depth: 0, generationDepth: 0 },
})

/** A job the model started itself: a command or a terminal, not a child agent or something the user opened. */
const isModelJob = (job: ShellJobView) =>
  job.owner === 'agent' && (job.kind === 'shell' || job.kind === 'pty')

const endedJobs = (jobs: readonly ShellJobView[]) =>
  jobs.map((job) => `${job.id}: ${job.status} (exit ${job.code})`).join(', ')

const endedJobsNote = (jobs: readonly ShellJobView[], outputOffered: boolean) => {
  const one = jobs.length === 1
  const advice = ` Read ${one ? 'its' : 'their'} output with job_output if your answer depends on it.`
  return `Before you finish: ${one ? 'this background job has' : 'these background jobs have'} ended since your last request: ${endedJobs(jobs)}.${outputOffered ? advice : ''}`
}

const namedJobs = (jobs: readonly ShellJobView[]) =>
  jobs.map((job) => `${job.id} (${commandPreview(job.command)})`).join(', ')

const keptJobsNote = (jobs: readonly ShellJobView[], killOffered: boolean) => {
  const note = `Before you finish: ${jobs.length === 1 ? 'this background job is' : 'these background jobs are'} still running, and nobody will stop ${jobs.length === 1 ? 'it' : 'them'} after your answer: ${namedJobs(jobs)}.`
  return killOffered
    ? `${note} Stop with job_kill each one the task does not need; leave running only what the task asks to stay up, such as a server it serves from. Then give your final answer.`
    : note
}

const boundJobsNote = (jobs: readonly ShellJobView[], outputOffered: boolean) => {
  const one = jobs.length === 1
  const note = `Before you finish: ${one ? 'this background job is' : 'these background jobs are'} still running and will be stopped when this session closes, because ${one ? 'it' : 'they'} cannot outlive this session: ${namedJobs(jobs)}.`
  const advice = ` Wait for ${one ? 'it' : 'them'} with job_output if your answer depends on ${one ? 'its result' : 'their results'}.`
  return outputOffered ? note + advice : note
}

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
 * `turn_stopping` covers an unattended turn (`agh -p`, scheduled runs). A job that ended while the
 * model wrote its last message has no next request to be announced with, so the turn goes on once to
 * say so; the `context` notice does not repeat it. Jobs the turn leaves running outlive the answer
 * with nobody to stop them, and may disturb whatever runs next. Whether one is a server the task
 * asked to keep up cannot be told from the job, so the model is shown each still-running job once
 * and decides. A job that has to end with the session (a terminal, any job on Windows) is named as
 * such, so that the model does not count on it afterwards.
 */
export function jobHooks(jobs: ShellJobs, opts: Readonly<{ limitsLine?: string | undefined }> = {}) {
  const notices = new Map<string, string>()
  // The newest kill at the memory limit that no tool result reported, kept so its text stays put.
  const oomNotices = new Map<string, string>()
  const offered = new Map<string, { output: boolean; kill: boolean }>()
  const listed = new Map<string, { turn: number; seen: Set<string> }>()
  const keyOf = oomKey
  return {
    async context(_payload: HookPayloadMap['context'], ctx: HookContext): Promise<HookReturnMap['context']> {
      const key = keyOf(ctx)
      if (ctx.offersTool)
        offered.set(key, { output: ctx.offersTool('job_output'), kill: ctx.offersTool('job_kill') })
      const ended = jobs.announceCompletions(ownerOf(ctx))
      if (ended.length) notices.set(key, `Jobs completed: ${endedJobs(ended)}`)
      const notice = notices.get(key)
      // The container's limits: one line, the same on every request, so it is sent once. A kill at
      // the memory limit that no tool result has reported reaches the model with this request.
      // A session that has run nothing here is not told of it: the kill hit somebody else's process.
      const kills = jobs.oom?.of(key)
      const ran = kills && jobs.list(ownerOf(ctx)).some((job) => job.kind !== 'child')
      const killed = ran ? kills.take() : kills?.pass()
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
      { turn }: HookPayloadMap['turn_stopping'],
      ctx: HookContext,
    ): Promise<HookReturnMap['turn_stopping']> {
      if (ctx.unattended !== true) return { action: 'stop' }
      const key = keyOf(ctx)
      const previous = listed.get(key)
      const seen = previous && previous.turn === turn ? previous.seen : new Set<string>()
      const running = jobs
        .listFacts(ownerOf(ctx))
        .filter((job) => job.startedTurn === turn && job.view.status === 'running')
        .map((job) => job.view)
        .filter((job) => isModelJob(job) && !seen.has(job.id))
      const ended = jobs.announceCompletions(ownerOf(ctx), isModelJob)
      if (!running.length && !ended.length) return { action: 'stop' }
      for (const job of running) seen.add(job.id)
      listed.set(key, { turn, seen })
      const tools = offered.get(key)
      const output = tools?.output ?? jobs.outputOffered.get(key) ?? true
      // The note says what becomes of each job once the session closes, and session close does that.
      const kept = jobs.keep(
        ownerOf(ctx),
        running.map((job) => job.id),
      )
      const staying = running.filter((job) => kept.has(job.id))
      const leaving = running.filter((job) => !kept.has(job.id))
      return {
        action: 'continue',
        note: [
          ...(ended.length ? [endedJobsNote(ended, output)] : []),
          ...(leaving.length ? [boundJobsNote(leaving, output)] : []),
          ...(staying.length ? [keptJobsNote(staying, tools?.kill ?? true)] : []),
        ].join('\n'),
      }
    },
    async shutdown(payload: HookPayloadMap['shutdown'], ctx: HookContext): Promise<void> {
      await jobs.closeSession(ctx.session.key, ctx.session.lane, payload.reason === 'close')
      notices.delete(keyOf(ctx))
      jobs.outputOffered.delete(keyOf(ctx))
      oomNotices.delete(keyOf(ctx))
      jobs.oom?.forget(keyOf(ctx))
      listed.delete(keyOf(ctx))
      offered.delete(keyOf(ctx))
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
  /** Where the container's limits and the host's figures are read; tests replace it. */
  facts: Readonly<{
    memory?: () => ContainerMemory | undefined
    host?: () => Readonly<{ memoryBytes: number; cpus: number }>
  }> = {},
  /** The Host's wish that its jobs go on without it, whether or not a turn listed them. */
  keepAll = false,
) {
  jobs.keepAll = keepAll
  // Where a cgroup memory limit can be read, three things follow from it: the model is told the
  // limits once, it is told when the kernel kills a process at the limit, and each command's shell
  // is marked to be killed before the harness. Without a readable limit none of the three happens,
  // so a machine with no limit keeps the kernel's own choice when all of its memory runs short.
  const memory = (facts.memory ?? containerMemory)()
  if (memory) {
    jobs.oom = createOomNotice(memory)
    jobs.prelude = PROTECT_HARNESS_PRELUDE
  }
  const limitsLine = memory ? containerLimitsLine(memory, (facts.host ?? hostFigures)()) : undefined
  return defineAgnesPlugin({
    inject: ['tools', 'hooks'],
    apply(plugin: Context) {
      const disposers = [...createJobTools(jobs), ...createPtyTools(jobs)].map((tool) =>
        plugin.tools.register(tool),
      )
      const hooks = jobHooks(jobs, { limitsLine })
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
