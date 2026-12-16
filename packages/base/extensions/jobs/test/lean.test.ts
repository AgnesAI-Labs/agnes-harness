import { resolve } from 'node:path'
import type { HookContext, ProcessExit } from '@agnes/extension-api'
import { expect, it, vi } from 'vitest'
import { createStopTool } from '../../../src/stop-tool.js'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createLeanShellTool } from '../../tools-core/src/lean/shell.js'
import { jobHooks } from '../src/index.js'
import { TASK_TAIL_BYTES, taskTail } from '../src/lean.js'
import { ShellJobs } from '../src/registry.js'

/** A session whose processes are driven by the test: each one emits and exits on request. */
function leanSession(sessionKey: string, limits: Parameters<typeof fakeToolContext>[0] = {}) {
  const tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey, ...limits })
  // The lean preset offers stop and no job_* tool; the hints read that from the request.
  tool.tools.availability = (name: string) => ({ status: name === 'stop' ? 'offered' : 'absent' }) as never
  const processes: { emit(text: string): void; exit(code: number): Promise<void> }[] = []
  tool.sandbox.openProcess = async () => {
    let listener: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void = () => {}
    let exit!: (value: ProcessExit) => void
    const exited = new Promise<ProcessExit>((done) => {
      exit = done
    })
    processes.push({
      emit: (text) => listener({ stream: 'stdout', text }),
      async exit(code) {
        exit({ code })
        await new Promise((settled) => setTimeout(settled, 0))
      },
    })
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput(fn) {
        listener = fn as typeof listener
        return () => {
          listener = () => {}
        }
      },
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close: async () => exit({ code: -1 }),
    }
  }
  return { tool, processes }
}

const text = (result: { content: readonly { type: string; text?: string }[] }) =>
  result.content.map((block) => block.text ?? '').join('\n')

it('shows the model three parameters and starts every command as a fresh process', async () => {
  const jobs = new ShellJobs()
  const { tool, processes } = leanSession('lean-shape')
  const shell = createLeanShellTool(jobs)
  try {
    expect(Object.keys((shell.modelParameters as unknown as { properties: object }).properties)).toEqual([
      'command',
      'timeout',
      'background',
    ])
    // One tool call is one job, so each call carries its own id as a real request does.
    const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
    const first = shell.execute({ command: 'echo one' }, call('one'))
    await new Promise((settled) => setTimeout(settled, 0))
    processes[0]!.emit('one\n')
    await processes[0]!.exit(0)
    expect(text(await first)).toContain('one')
    expect((await first).details).toMatchObject({ status: 'completed', code: 0 })
    const second = shell.execute({ command: 'echo two' }, call('two'))
    await new Promise((settled) => setTimeout(settled, 0))
    // A second process, not a second line into a persistent interpreter.
    expect(processes).toHaveLength(2)
    await processes[1]!.exit(0)
    await second
  } finally {
    await jobs.dispose()
  }
})

it('reports an ended background task with the end of its output, once, and lets stop end one', async () => {
  const jobs = new ShellJobs()
  const { tool, processes } = leanSession('lean-background')
  const shell = createLeanShellTool(jobs)
  const stop = createStopTool(jobs)
  const hooks = jobHooks(jobs, true)
  const context = () =>
    hooks.context({} as never, { session: tool.session, signal: tool.signal } as unknown as HookContext)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  try {
    const started = await shell.execute({ command: 'make world', background: true }, call('build'))
    const build = String((started.details as { jobId: string }).jobId)
    // The start result names the one control the lean set has, and no job_* tool.
    expect(text(started)).toContain(`stop with id ${build}`)
    expect(text(started)).not.toMatch(/job_(output|list|kill)/)
    expect(await context()).toEqual({ refreshOnRequest: true })

    processes[0]!.emit('compiling\nlinked ok\n')
    await processes[0]!.exit(0)
    const report = await context()
    const content = (report as { sections: { content: string }[] }).sections[0]!.content
    expect(content).toContain(`Background task ${build} ended (completed, exit 0).`)
    expect(content).toContain('linked ok')
    // Unchanged until another task ends, so the live note is not sent again.
    expect(await context()).toEqual(report)

    const server = await shell.execute({ command: 'serve', background: 'true' }, call('server'))
    const id = String((server.details as { jobId: string }).jobId)
    processes[1]!.emit('listening on 8080\n')
    await new Promise((settled) => setTimeout(settled, 0))
    const stopped = await stop.execute({ id }, tool)
    expect(text(stopped)).toContain(`stopped ${id}`)
    expect(text(stopped)).toContain('listening on 8080')
    // Stop showed how it ended, so no report follows; a second stop is not an error.
    expect(await context()).toEqual(report)
    const again = await stop.execute({ id }, tool)
    expect(again.isError).toBeUndefined()
    expect(text(again)).toContain('had already ended')

    const missing = await stop.execute({ id: 'job-404' }, tool)
    expect(missing).toMatchObject({ isError: true, details: { code: 'TASK_NOT_FOUND' } })
  } finally {
    await jobs.dispose()
  }
})

it('lists a running background task once before an unattended run ends, naming stop', async () => {
  const jobs = new ShellJobs()
  const { tool } = leanSession('lean-ending')
  const shell = createLeanShellTool(jobs)
  const hooks = jobHooks(jobs, true)
  const stopping = () =>
    hooks.turn_stopping(
      {} as never,
      { session: tool.session, signal: tool.signal, unattended: true } as unknown as HookContext,
    )
  try {
    await shell.execute({ command: 'serve', background: true }, tool)
    const first = await stopping()
    expect(first).toMatchObject({ action: 'continue' })
    expect(JSON.stringify(first)).toContain('Use stop')
    expect(JSON.stringify(first)).not.toContain('job_kill')
    expect(await stopping()).toEqual({ action: 'stop' })
  } finally {
    await jobs.dispose()
  }
})

it('reports the end of a long output whole lines at a time, and a short output unmarked', () => {
  const line = 'x'.repeat(99)
  const output = (count: number) =>
    ({
      output: () => ({ stdout: `${Array.from({ length: count }, () => line).join('\n')}\n`, stderr: '' }),
    }) as never
  const owner = {} as never
  expect(taskTail(output(3), owner, 'sh-1')).toBe([line, line, line].join('\n'))
  const kept = Math.floor(TASK_TAIL_BYTES / 100)
  const tail = taskTail(output(1000), owner, 'sh-1')
  expect(tail.startsWith(`[last ${kept} of 1000 lines]\n${line}\n`)).toBe(true)
  expect(tail.split('\n')).toHaveLength(kept + 1)
})

it('holds the turn open for a task that ended while the model was writing, attended or not', async () => {
  const jobs = new ShellJobs()
  const { tool, processes } = leanSession('lean-late')
  const shell = createLeanShellTool(jobs)
  const hooks = jobHooks(jobs, true)
  const hookContext = { session: tool.session, signal: tool.signal } as unknown as HookContext
  try {
    const started = await shell.execute({ command: 'make', background: true }, tool)
    const id = String((started.details as { jobId: string }).jobId)
    processes[0]!.emit('built\n')
    await processes[0]!.exit(0)
    const held = await hooks.turn_stopping({} as never, hookContext)
    expect(held).toMatchObject({ action: 'continue' })
    expect(JSON.stringify(held)).toContain(id)
    // The report itself goes out as the live note of the request that follows.
    const next = await hooks.context({ sections: [] } as never, hookContext)
    expect(next?.sections?.[0]?.content).toContain(`Background task ${id} ended (completed, exit 0).\nbuilt`)
    expect(await hooks.turn_stopping({} as never, hookContext)).toEqual({ action: 'stop' })
  } finally {
    await jobs.dispose()
  }
})

it('reports a failing command by its output and exit status alone, and allows an hour of waiting', async () => {
  const jobs = new ShellJobs()
  const { tool, processes } = leanSession('lean-failing')
  const shell = createLeanShellTool(jobs)
  try {
    const pending = shell.execute({ command: 'grep -c absent file' }, tool)
    await new Promise((settled) => setTimeout(settled, 0))
    processes[0]!.emit('0\n')
    await processes[0]!.exit(1)
    const result = text(await pending)
    expect(result).toContain('0\n')
    expect(result).toContain('[exit 1]')
    expect(result).not.toContain('Command failed')
    const timeout = (shell.modelParameters as unknown as { properties: { timeout: { description: string } } })
      .properties.timeout.description
    expect(timeout).toContain('maximum 3600')
  } finally {
    await jobs.dispose()
  }
})

// A lean run given the task's time limit (`agh -p --timeout`). The lean shell may wait an hour, which
// is longer than many limits, so the wait has to end early enough for the model to act on the result.
// With `model.limit_note: plain` the result states what happened, and advises wrapping up only once
// three quarters of the limit are used.
it('ends a wait that asks for more than a timed turn has left, keeps the command running and says what is left', async () => {
  const START = 1_757_203_200_000 // 2025-09-07 00:00:00 UTC
  const LIMIT = 900_000
  let now = START
  vi.spyOn(Date, 'now').mockImplementation(() => now)
  const jobs = new ShellJobs()
  const waits: number[] = []
  const wait = jobs.wait.bind(jobs)
  vi.spyOn(jobs, 'wait').mockImplementation((ctx, id, ms, opts) => {
    waits.push(ms)
    return wait(ctx, id, 0, opts)
  })
  /** A call made `usedMs` into the 15-minute limit. Core hands it the time left less 5 s as its timeout. */
  const at = (usedMs: number, sessionKey: string) => {
    now = START + usedMs
    return leanSession(sessionKey, {
      timeoutMs: LIMIT - usedMs - 5_000,
      turnTimeLimit: { timeLimitMs: LIMIT, deadlineAt: START + LIMIT },
    })
  }
  const hint = (id: string) =>
    `its result is delivered to you when it ends, so do not wait or poll for it; to end it early use stop with id ${id}`
  const shell = createLeanShellTool(jobs, 'plain')
  try {
    // A third of the limit used: 600 s left less the 45 s margin (5% of the limit), halved because
    // the process continues. The result names the 1800 s the model asked for, in its own unit.
    const early = at(300_000, 'lean-deadline-early')
    const result = await shell.execute({ command: 'make test', timeout: 1800 }, early.tool)
    const id = String((result.details as { jobId: string }).jobId)
    expect(waits).toEqual([277_500])
    expect(result.isError).toBeUndefined()
    expect(result.details).toMatchObject({ status: 'running' })
    expect(text(result)).toBe(
      `background job ${id} started (foreground wait stopped after 277s (requested 1800s) because of this turn's time limit: about 10m00s of the turn remains (deadline 00:15:00 UTC); the same process continues); ${hint(id)}`,
    )
    // The same process, still running: nothing was killed and nothing was started twice.
    expect(early.processes).toHaveLength(1)
    expect(jobs.list(early.tool).map((job) => job.status)).toEqual(['running'])

    // A wait that fits in the time left is not cut and says nothing about the limit.
    const short = await shell.execute({ command: 'make lint', timeout: 60 }, early.tool)
    expect(waits).toEqual([277_500, 60_000])
    expect(text(short)).toContain('(foreground wait reached 60000ms; the same process continues)')
    expect(text(short)).not.toContain('this turn')

    // Just short of three quarters used, still facts only; from three quarters on, the wrap-up advice.
    const before = at(674_000, 'lean-deadline-before')
    expect(text(await shell.execute({ command: 'make test', timeout: 1800 }, before.tool))).not.toContain(
      'Use the time left',
    )
    const late = at(675_000, 'lean-deadline-late')
    const last = await shell.execute({ command: 'make test', timeout: 1800 }, late.tool)
    const lastId = String((last.details as { jobId: string }).jobId)
    expect(waits.at(-1)).toBe(90_000)
    expect(text(last)).toBe(
      `background job ${lastId} started (foreground wait stopped after 90s (requested 1800s) because of this turn's time limit: about 3m45s of the turn remains (deadline 00:15:00 UTC); the same process continues); ${hint(lastId)}. Use the time left for short steps: leave the work in its best checked state and end with a short summary.`,
    )

    // Without the preset key the lean shell keeps the default wording.
    const standard = at(300_000, 'lean-deadline-default')
    const kept = await createLeanShellTool(jobs).execute(
      { command: 'make test', timeout: 1800 },
      standard.tool,
    )
    const keptId = String((kept.details as { jobId: string }).jobId)
    expect(text(kept)).toBe(
      `background job ${keptId} started (foreground wait stopped after 277500ms (requested 594975ms) to leave time in this turn: about 10m00s of the turn remains (deadline 00:15:00 UTC); the same process continues); ${hint(keptId)}. Use the time left for short steps: leave the work in its best checked state and end with a short summary.`,
    )
  } finally {
    vi.restoreAllMocks()
    await jobs.dispose()
  }
})
