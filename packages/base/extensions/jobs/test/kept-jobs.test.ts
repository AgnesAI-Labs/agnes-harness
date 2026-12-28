import type { SandboxProcess, ToolContext } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import { createJobsWebExtension } from '../../jobs-web/src/index.js'
import { createShellTool } from '../../tools-core/src/tools/shell.js'
import { jobHooks } from '../src/index.js'
import { ShellJobs } from '../src/registry.js'

/** One background job in an unattended session, on a process that records how it was let go. */
async function backgroundJob(release?: () => Promise<void>) {
  const calls: string[] = []
  let exit!: (value: { code: number | null; signal: null }) => void
  const exited = new Promise<{ code: number | null; signal: null }>((done) => {
    exit = done
  })
  const handle: SandboxProcess = {
    pid: 4242,
    exited,
    onOutput: () => () => undefined,
    write: async () => undefined,
    resize: async () => undefined,
    signal: async () => undefined,
    close: async () => {
      calls.push('close')
      exit({ code: -1, signal: null })
    },
    ...(release
      ? {
          release: async () => {
            calls.push('release')
            await release()
          },
        }
      : {}),
  }
  const session = {
    key: 'kept',
    lane: 'main',
    toolUseId: 'a',
    turn: 1,
    step: 1,
    depth: 0,
    generationDepth: 0,
  }
  const signal = new AbortController().signal
  const ctx = {
    session,
    cwd: '/w',
    signal,
    platform: { os: 'linux', shell: 'posix' },
    fs: { stat: async () => ({ kind: 'dir' }) },
    sandbox: { openProcess: async () => handle },
  } as unknown as ToolContext
  const jobs = new ShellJobs()
  const hooks = jobHooks(jobs)
  const hook = { session, signal, unattended: true } as never
  await createShellTool(jobs).execute({ command: 'serve', background: true, persistent: false }, ctx)
  return { calls, jobs, ctx, hooks, hook }
}

/** The same job once the turn has listed it to the model as left running. */
async function listedJob(release?: () => Promise<void>) {
  const { hooks, hook, ...job } = await backgroundJob(release)
  const stopping = await hooks.turn_stopping({ turn: 1, step: 1, proposedReason: 'completed' }, hook)
  expect(stopping).toMatchObject({ action: 'continue' })
  return { ...job, hooks, hook, note: (stopping as { note: string }).note }
}

describe('jobs an unattended turn left running', () => {
  it.each([
    ['lets go of the job when the session closes', 'close', async () => undefined, ['release']],
    ['stops the job when its extension is revoked', 'revoke', async () => undefined, ['close']],
    ['stops the job when its extension is reloaded', 'reload', async () => undefined, ['close']],
    [
      'stops a job it could not let go of',
      'close',
      async () => {
        throw new Error('no drain')
      },
      ['release', 'close'],
    ],
    ['stops a job whose process cannot be let go of', 'close', undefined, ['close']],
  ] as const)('%s', async (_name, reason, release, expected) => {
    const { calls, jobs, ctx, hooks, hook } = await listedJob(release)
    await hooks.shutdown({ reason }, hook)
    expect(calls).toEqual(expected)
    expect(jobs.list(ctx)).toEqual([])
  })

  // A turn that a limit ended never listed its jobs, so nothing but the Host's own wish keeps them.
  it.each([
    ['lets go of a job no turn listed when the Host keeps its jobs', true, 'close', ['release']],
    ['stops it without that wish', false, 'close', ['close']],
    ['stops it when its extension is revoked', true, 'revoke', ['close']],
    ['stops one that cannot outlive the Host', true, 'close', ['close'], false],
  ] as const)('%s', async (_name, keepAll, reason, expected, releasable = true) => {
    const { calls, jobs, ctx, hooks, hook } = await backgroundJob(
      releasable ? async () => undefined : undefined,
    )
    jobs.keepAll = keepAll
    await hooks.shutdown({ reason }, hook)
    expect(calls).toEqual(expected)
    expect(jobs.list(ctx)).toEqual([])
  })

  it('says a job that can outlive the session is not stopped, and one that cannot is', async () => {
    const kept = await listedJob(async () => undefined)
    const [id] = kept.jobs.list(kept.ctx).map((job) => job.id)
    expect(kept.note).toBe(
      `Before you finish: this background job is still running, and nobody will stop it after your answer: ${id} (serve). Stop with job_kill each one the task does not need; leave running only what the task asks to stay up, such as a server it serves from. Then give your final answer.`,
    )
    const bound = await listedJob()
    const [other] = bound.jobs.list(bound.ctx).map((job) => job.id)
    expect(bound.note).toBe(
      `Before you finish: this background job is still running and will be stopped when this session closes, because it cannot outlive this session: ${other} (serve). Wait for it with job_output if your answer depends on its result.`,
    )
  })

  it('tells the two apart when both kinds are running, and keeps only the first', async () => {
    const calls: string[] = []
    const { jobs, ctx, hooks, hook } = await listedJob(async () => undefined)
    const process = (name: string, release: boolean): SandboxProcess => ({
      pid: 4243,
      exited: new Promise(() => undefined),
      onOutput: () => () => undefined,
      write: async () => undefined,
      resize: async () => undefined,
      signal: async () => undefined,
      close: async () => {
        calls.push(`close ${name}`)
      },
      ...(release
        ? {
            release: async () => {
              calls.push(`release ${name}`)
            },
          }
        : {}),
    })
    const ids: string[] = []
    for (const [name, release] of [
      ['x', true],
      ['y', false],
      ['z', false],
    ] as const) {
      const known = new Set(jobs.list(ctx).map((job) => job.id))
      await createShellTool(jobs).execute({ command: name, background: true, persistent: false }, {
        ...ctx,
        session: { ...ctx.session, toolUseId: name },
        sandbox: { openProcess: async () => process(name, release) },
      } as unknown as ToolContext)
      ids.push(jobs.list(ctx).find((job) => !known.has(job.id))!.id)
    }
    const stopping = await hooks.turn_stopping({ turn: 1, step: 2, proposedReason: 'completed' }, hook)
    const lines = (stopping as { note: string }).note.split('\n')
    expect(lines).toEqual([
      `Before you finish: these background jobs are still running and will be stopped when this session closes, because they cannot outlive this session: ${ids[1]} (y), ${ids[2]} (z). Wait for them with job_output if your answer depends on their results.`,
      expect.stringContaining(`nobody will stop it after your answer: ${ids[0]} (x). Stop with job_kill`),
    ])
    await hooks.shutdown({ reason: 'close' }, hook)
    expect(calls.sort()).toEqual(['close y', 'close z', 'release x'])
  })

  it('says in one note which job ended and which still runs', async () => {
    const { jobs, ctx, hooks, hook } = await listedJob(async () => undefined)
    let end!: (value: { code: number; signal: null }) => void
    const run = async (name: string, exited: SandboxProcess['exited']) => {
      const known = new Set(jobs.list(ctx).map((job) => job.id))
      await createShellTool(jobs).execute({ command: name, background: true, persistent: false }, {
        ...ctx,
        session: { ...ctx.session, toolUseId: name },
        sandbox: {
          openProcess: async () => ({
            pid: 4244,
            exited,
            onOutput: () => () => undefined,
            write: async () => undefined,
            resize: async () => undefined,
            signal: async () => undefined,
            close: async () => undefined,
            release: async () => undefined,
          }),
        },
      } as unknown as ToolContext)
      return jobs.list(ctx).find((job) => !known.has(job.id))!.id
    }
    const build = await run(
      'build',
      new Promise((done) => {
        end = done
      }),
    )
    const server = await run('server', new Promise(() => undefined))
    end({ code: 2, signal: null })
    await new Promise((settled) => setTimeout(settled, 0))
    const stop = () => hooks.turn_stopping({ turn: 1, step: 2, proposedReason: 'completed' }, hook)
    const both = await stop()
    expect(both).toMatchObject({ action: 'continue' })
    expect((both as { note: string }).note.split('\n')).toEqual([
      `Before you finish: this background job has ended since your last request: ${build}: failed (exit 2). Read its output with job_output if your answer depends on it.`,
      expect.stringContaining(
        `nobody will stop it after your answer: ${server} (server). Stop with job_kill`,
      ),
    ])
    expect(await stop()).toEqual({ action: 'stop' })
  })

  it('stops a job the model killed after it was listed', async () => {
    const { calls, jobs, ctx, hooks, hook } = await listedJob(async () => undefined)
    await jobs.kill(ctx, jobs.list(ctx)[0]!.id)
    await hooks.shutdown({ reason: 'close' }, hook)
    expect(calls).toEqual(['close'])
  })

  // Several extensions close the same session's jobs, and the first one decides what is stopped.
  it('lets go of the job when the web extension closes the session first', async () => {
    const { calls, jobs, hook } = await listedJob(async () => undefined)
    let shutdown: ((payload: { reason: string }, ctx: unknown) => Promise<void>) | undefined
    const plugin = {
      services: { register: () => () => undefined },
      hooks: {
        register: (_name: string, handler: typeof shutdown) => {
          shutdown = handler
          return () => undefined
        },
      },
    }
    createJobsWebExtension(jobs).apply(plugin as never, undefined as never)
    await shutdown!({ reason: 'close' }, hook)
    expect(calls).toEqual(['release'])
  })
})
