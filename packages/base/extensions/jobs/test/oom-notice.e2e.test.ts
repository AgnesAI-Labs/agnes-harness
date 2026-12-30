import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { openLocalProcess } from '@agnes/host-infrastructure/adapters/process'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createShellTool } from '../../tools-core/src/tools/shell.js'
import type { ContainerMemory } from '../src/container-memory.js'
import { createJobsExtension, createJobTools, jobHooks } from '../src/index.js'
import { createOomNotice } from '../src/oom-notice.js'
import { ShellJobs } from '../src/registry.js'

// The kill notice, the shell prelude and the container limits, with real
// processes. The kernel's kill count is a number the test raises; everything else is the real path:
// a command that does not end after a kill is handed back a grace period later and left running.

const GB = 2 ** 30
const LIMIT =
  "The container's memory limit is 8.0 GB (cgroup); free and /proc/meminfo show the host's memory instead.]"
const texts = (result: { content: unknown[] }) =>
  result.content.map((block) => (block as { text: string }).text)
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function setup(key: string, graceMs = 250) {
  const state = { kills: 0 }
  const memory: ContainerMemory = { limitBytes: 8 * GB, cpus: 4, oomKills: () => state.kills }
  const jobs = new ShellJobs()
  jobs.oom = createOomNotice(memory, { pollMs: 20, graceMs })
  const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey: key, timeoutMs: 20_000 })
  ctx.sandbox.confine = async (argv) => argv
  ctx.sandbox.openProcess = (request) => openLocalProcess({ ...request, cwd: request.cwd ?? ctx.cwd })
  let call = 0
  const shell = createShellTool(jobs)
  const run = (args: Record<string, unknown>) => {
    Object.assign(ctx.session, { toolUseId: `${key}-${++call}` })
    return shell.execute(args as never, ctx)
  }
  const tool = (name: string) => {
    const found = createJobTools(jobs).find((t) => t.name === name)
    if (!found) throw new Error(`no job tool named ${name}`)
    return found
  }
  const call2 = (name: string, args: Record<string, unknown>) => {
    Object.assign(ctx.session, { toolUseId: `${key}-${++call}` })
    return tool(name).execute(args as never, ctx)
  }
  return { state, memory, jobs, ctx, run, job: call2 }
}

const dirs: string[] = []
const pids: number[] = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-oom-'))
  dirs.push(dir)
  return dir
}
const pidFrom = async (file: string) => {
  let pid = 0
  await vi.waitFor(() => {
    pid = Number(readFileSync(file, 'utf8'))
    expect(pid).toBeGreaterThan(0)
  })
  pids.push(pid)
  return pid
}
afterEach(() => {
  for (const pid of pids.splice(0))
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('oom notice with real commands', () => {
  it('hands back a foreground command that does not end after a kill, and leaves it running', async () => {
    const { state, jobs, ctx, run } = setup('yield')
    const dir = scratch()
    try {
      setTimeout(() => {
        state.kills = 1
      }, 300)
      const started = Date.now()
      const r = await run({
        command: `sh -c 'echo $$ > ${dir}/pid; echo began; exec sleep 30'`,
        timeoutMs: 15_000,
      })
      const took = Date.now() - started
      // Kill seen at about 0.3 s, grace 0.25 s: back well before the 15 s the call asked for.
      expect(took).toBeGreaterThanOrEqual(500)
      expect(took).toBeLessThan(3000)
      expect(r.isError).toBeUndefined()
      const [text, note] = texts(r)
      const id = (r.details as { jobId: string }).jobId
      expect(text).toContain('began')
      expect(text).toMatch(
        new RegExp(
          `background job ${id} started \\(foreground wait stopped after \\d+s; what is left of the command keeps running\\); `,
        ),
      )
      expect(note).toBe(
        `\n[container memory limit reached: the kernel killed 1 process in this container 0s after this command started. ${LIMIT}`,
      )
      expect(texts(r)).toHaveLength(2)
      expect(r.details).toMatchObject({ status: 'running' })
      // Nothing was stopped: the command's own process is still there.
      const pid = await pidFrom(join(dir, 'pid'))
      expect(alive(pid)).toBe(true)
      // The session shell stays with that command; the next one runs in a fresh shell and says so.
      const next = await run({ command: 'echo next' })
      expect(next.isError).toBeUndefined()
      expect(texts(next)[0]).toContain('next')
      expect(texts(next)[0]).toContain(
        '[shell state reset: previous interpreter is supervising a background job]',
      )
      expect(texts(next)).toHaveLength(1)
      expect((await jobs.kill(ctx, id)).status).toBe('killed')
      await vi.waitFor(() => expect(alive(pid)).toBe(false))
    } finally {
      await jobs.dispose()
    }
  })

  it('returns a command that ends by itself inside the grace period as usual, with the line after it', async () => {
    const { state, jobs, run } = setup('grace', 2000)
    try {
      setTimeout(() => {
        state.kills = 2
      }, 150)
      const r = await run({ command: 'sleep 0.6; echo done; exit 7', timeoutMs: 15_000 })
      const [text, note] = texts(r)
      expect(text).toContain('done')
      expect(text).toContain('[exit 7]')
      expect(text).not.toContain('background job')
      expect(note).toBe(
        `\n[container memory limit reached: the kernel killed 2 processes in this container 0s after this command started. ${LIMIT}`,
      )
      expect(r.isError).toBe(true)
      // Told once: the next result carries nothing more.
      expect(texts(await run({ command: 'echo again' }))).toHaveLength(1)
    } finally {
      await jobs.dispose()
    }
  })

  it('reports kills from before a command on that command, as earlier ones', async () => {
    const { state, jobs, run } = setup('earlier')
    try {
      state.kills = 1
      const r = await run({ command: 'echo hi' })
      expect(texts(r)[0]).toContain('hi')
      expect(texts(r)[1]).toMatch(
        /^\n\[container memory limit reached: the kernel killed 1 process in this container within the last \d+s \(1 so far\)\. /,
      )
    } finally {
      await jobs.dispose()
    }
  })

  it('also hands back a command that asked to continue in the background at its timeout', async () => {
    const { state, jobs, ctx, run } = setup('continues')
    try {
      setTimeout(() => {
        state.kills = 1
      }, 300)
      const started = Date.now()
      const r = await run({ command: 'echo began; sleep 30', timeoutToBackground: true, timeoutMs: 15_000 })
      expect(Date.now() - started).toBeLessThan(3000)
      const id = (r.details as { jobId: string }).jobId
      expect(texts(r)[0]).toContain(`background job ${id} started (foreground wait stopped after`)
      expect(texts(r)[1]).toContain('0s after this command started')
      expect(jobs.findLocalJob(ctx, id)).toMatchObject({ status: 'running' })
    } finally {
      await jobs.dispose()
    }
  })

  it('changes nothing for a registry without the notice', async () => {
    const jobs = new ShellJobs()
    const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey: 'plain', timeoutMs: 20_000 })
    ctx.sandbox.confine = async (argv) => argv
    ctx.sandbox.openProcess = (request) => openLocalProcess({ ...request, cwd: request.cwd ?? ctx.cwd })
    try {
      const r = await createShellTool(jobs).execute({ command: 'echo plain' }, ctx)
      expect(texts(r)).toHaveLength(1)
      expect(texts(r)[0]).toMatch(/^plain\n+\[exit 0\]$/)
    } finally {
      await jobs.dispose()
    }
  })
})

describe.skipIf(process.platform === 'win32')('oom notice on the job tools', () => {
  it('ends a job_output wait a grace period after a kill and reports it', async () => {
    const { state, jobs, run, job } = setup('job-output')
    try {
      const started = await run({ command: 'sleep 30', background: true })
      const id = (started.details as { jobId: string }).jobId
      setTimeout(() => {
        state.kills = 1
      }, 300)
      const at = Date.now()
      const r = await job('job_output', { jobId: id, waitMs: 15_000 })
      expect(Date.now() - at).toBeGreaterThanOrEqual(500)
      expect(Date.now() - at).toBeLessThan(3000)
      const all = texts(r)
      expect(all.at(-1)).toMatch(
        /^\n\[container memory limit reached: the kernel killed 1 process in this container within the last \d+s \(1 so far\)\. /,
      )
      expect(all[0]).toContain('running for')
      // Told once; a later read of the same job waits as usual and carries nothing.
      const again = texts(await job('job_output', { jobId: id }))
      expect(again.some((text) => text.includes('container memory limit reached'))).toBe(false)
    } finally {
      await jobs.dispose()
    }
  })

  it('carries an unreported kill on job_list and job_kill results', async () => {
    const { state, jobs, run, job } = setup('job-list')
    try {
      const started = await run({ command: 'sleep 30', background: true })
      const id = (started.details as { jobId: string }).jobId
      state.kills = 1
      expect(texts(await job('job_list', {})).at(-1)).toContain('the kernel killed 1 process')
      expect(texts(await job('job_list', {}))).toHaveLength(1)
      state.kills = 3
      const killed = texts(await job('job_kill', { jobId: id }))
      expect(killed[0]).toContain(`${id}: killed`)
      expect(killed.at(-1)).toContain('the kernel killed 2 processes in this container within the last')
      expect(killed.at(-1)).toContain('(3 so far)')
    } finally {
      await jobs.dispose()
    }
  })

  // The memory limit read here is this machine's. A command that runs elsewhere (a remote workspace
  // has no process port to open) says nothing about it, and does not use up a notice meant for later.
  it('says nothing about the limit to a session whose commands do not run through this machine', async () => {
    const { state, jobs, ctx, run, job } = setup('remote-like')
    try {
      state.kills = 1
      const sandbox = ctx.sandbox as { openProcess?: unknown }
      const withPort = sandbox.openProcess
      delete sandbox.openProcess
      expect(texts(await job('job_list', {}))).toHaveLength(1)
      const ran = await run({ command: 'echo local-only' })
      expect(texts(ran).join('\n')).not.toContain('the kernel killed')
      sandbox.openProcess = withPort
      expect(texts(await job('job_list', {})).at(-1)).toContain('the kernel killed 1 process')
    } finally {
      await jobs.dispose()
    }
  })

  it('sends a kill no tool result reported with the next request, once', async () => {
    const { state, jobs, ctx, run } = setup('hook')
    const hooks = jobHooks(jobs)
    const hook = { session: ctx.session, signal: new AbortController().signal }
    const payload = { sections: [], surfaceDigest: { nodes: 0, tokensEstimate: 0 }, getSurface: () => [] }
    const oom = async () =>
      ((await hooks.context(payload, hook as never))?.sections ?? []).find((s) => s.id === 'jobs:oom')
    try {
      expect(await oom()).toBeUndefined()
      // One foreground command is enough for a later kill to be this session's.
      await run({ command: 'true' })
      expect(await oom()).toBeUndefined()
      state.kills = 1
      const first = await oom()
      expect(first).toMatchObject({ delivery: 'live-note', order: 127 })
      expect(first?.content).toMatch(
        /the kernel killed 1 process in this container within the last \d+s \(1 so far\)/,
      )
      // Same text on later requests, so it is sent once; a new kill changes the text.
      expect((await oom())?.content).toBe(first?.content)
      state.kills = 2
      const second = await oom()
      expect(second?.content).toContain('(2 so far)')
      expect(second?.content).not.toBe(first?.content)
    } finally {
      await jobs.dispose()
    }
  })
})

describe.skipIf(process.platform === 'win32')('container memory, wired from what the machine reads', () => {
  const memory: ContainerMemory = { limitBytes: 2 * GB, cpus: 1, oomKills: () => 0 }
  const host = { memoryBytes: 31294 * 2 ** 20, cpus: 8 }
  // The hooks the extension registers, as the Host would call them.
  const wire = async (
    jobs: ShellJobs,
    facts: { memory?: ContainerMemory | undefined; host?: typeof host } = { memory, host },
  ) => {
    const registered = new Map<string, (payload: unknown, ctx: unknown) => Promise<unknown>>()
    const api = {
      registerHook: (name: string, fn: (payload: unknown, ctx: unknown) => Promise<unknown>) => {
        registered.set(name, fn)
        return () => {}
      },
      registerTool: () => () => {},
    } as unknown as ExtensionAPI
    await extensionFactoryOf(
      createJobsExtension(jobs, {
        memory: () => facts.memory,
        host: () => facts.host ?? host,
      }),
    )(api)
    const ctx = fakeToolContext({ cwd: tmpdir(), sessionKey: 'wired' })
    const payload = { sections: [], surfaceDigest: { nodes: 0, tokensEstimate: 0 }, getSurface: () => [] }
    const sections = async () =>
      (
        (await registered.get('context')?.(payload, {
          session: ctx.session,
          signal: new AbortController().signal,
        })) as { sections?: Array<{ id: string; content: string; delivery?: string; order: number }> }
      )?.sections ?? []
    return { sections }
  }

  it('with a readable limit states it once, reports kills and has commands killed before the harness', async () => {
    const jobs = new ShellJobs()
    try {
      const { sections } = await wire(jobs)
      const line = (await sections()).find((s) => s.id === 'jobs:container-limits')
      expect(line).toEqual({
        id: 'jobs:container-limits',
        order: 126,
        delivery: 'live-note',
        content:
          'Container limits (cgroup): memory 2.0 GB, 1 CPU. free and nproc report the host (30.6 GB, 8 CPUs), not these limits.',
      })
      // Unchanged text on the next request, so the note is not sent again.
      expect((await sections()).find((s) => s.id === 'jobs:container-limits')).toEqual(line)
      expect(jobs.oom).toBeDefined()
      expect(jobs.prelude).toBe('{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null\n')
    } finally {
      await jobs.dispose()
    }
  })

  // A laptop, Windows, cgroup v1 or a container without a memory limit: nothing changes, and a
  // service the person started is not marked to be killed first when the whole machine runs short.
  it('without a readable limit states nothing, watches nothing and leaves the shell as it is', async () => {
    const jobs = new ShellJobs()
    try {
      expect(await (await wire(jobs, { memory: undefined })).sections()).toEqual([])
      expect(jobs.oom).toBeUndefined()
      expect(jobs.prelude).toBeUndefined()
    } finally {
      await jobs.dispose()
    }
  })
})

describe.skipIf(process.platform === 'win32')('oom_score_adj prelude', () => {
  const PRELUDE = '{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null\n'
  const linux = process.platform === 'linux'

  it('runs commands as before where the file does not exist, with nothing extra in the output', async () => {
    const { jobs, ctx, run } = setup('prelude')
    jobs.prelude = PRELUDE
    try {
      const first = await run({ command: 'echo one; echo err >&2' })
      expect(texts(first)[0]).toMatch(/^one\n\n\[stderr\]\nerr\n+\[exit 0\]$/)
      // Shell state still carries over between foreground commands.
      await run({ command: 'export KEPT=yes' })
      expect(texts(await run({ command: 'echo "$KEPT"' }))[0]).toMatch(/^yes\n+\[exit 0\]$/)
      const background = await run({ command: 'echo two', background: true })
      const id = (background.details as { jobId: string }).jobId
      await vi.waitFor(() => expect(jobs.findLocalJob(ctx, id)?.status).toBe('completed'))
    } finally {
      await jobs.dispose()
    }
  })

  it('runs the line first in the session shell and in a background command', async () => {
    const { jobs, ctx, run } = setup('prelude-wired')
    // Any line shows the wiring; the real one only has an effect on Linux.
    jobs.prelude = 'PRELUDE_RAN=yes\n'
    try {
      expect(texts(await run({ command: 'echo "session:$PRELUDE_RAN"' }))[0]).toMatch(/^session:yes\n/)
      const background = await run({ command: 'echo "background:$PRELUDE_RAN"', background: true })
      const id = (background.details as { jobId: string }).jobId
      expect((await jobs.wait(ctx, id, 5000)).stdout).toBe('background:yes\n')
    } finally {
      await jobs.dispose()
    }
  })

  it.skipIf(!linux)(
    'raises the score of the session shell and of a background command on Linux',
    async () => {
      const { jobs, ctx, run } = setup('prelude-linux')
      jobs.prelude = PRELUDE
      try {
        expect(texts(await run({ command: 'cat /proc/self/oom_score_adj' }))[0]).toMatch(/^1000\n/)
        const background = await run({ command: 'cat /proc/self/oom_score_adj', background: true })
        const id = (background.details as { jobId: string }).jobId
        expect((await jobs.wait(ctx, id, 5000)).stdout).toBe('1000\n')
        // This process is not touched.
        expect(readFileSync('/proc/self/oom_score_adj', 'utf8').trim()).not.toBe('1000')
      } finally {
        await jobs.dispose()
      }
    },
  )

  it.skipIf(!linux)('leaves the score alone without the prelude on Linux', async () => {
    const { jobs, run } = setup('no-prelude-linux')
    try {
      expect(texts(await run({ command: 'cat /proc/self/oom_score_adj' }))[0]).not.toMatch(/^1000\n/)
    } finally {
      await jobs.dispose()
    }
  })
})
