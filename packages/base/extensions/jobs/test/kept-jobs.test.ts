import type { SandboxProcess, ToolContext } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import { createJobsWebExtension } from '../../jobs-web/src/index.js'
import { createShellTool } from '../../tools-core/src/tools/shell.js'
import { jobHooks } from '../src/index.js'
import { ShellJobs } from '../src/registry.js'

/** One background job in an unattended session, on a process that records how it was let go. */
async function listedJob(release?: () => Promise<void>) {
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
  expect(await hooks.turn_stopping({ turn: 1, step: 1, proposedReason: 'completed' }, hook)).toMatchObject({
    action: 'continue',
  })
  return { calls, jobs, ctx, hooks, hook }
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
