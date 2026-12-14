import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { checkToolDef, type HookContext, type ProcessExit, type ServiceContext } from '@agnes/extension-api'
import { validateMethod } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createStopTool, jobHooks, type StopChild, taskReport } from '../src/index.js'
import { ShellJobs, STOP_GRACE_MS, TERMINAL_IDLE_MS } from '../src/registry.js'
import { createJobsServices } from '../src/services.js'
import { runShellJob } from '../src/shell.js'

const textOf = (result: { content: { type: string }[] }) =>
  (result.content[0] as { type: 'text'; text: string }).text

it('hands an id that is not one of its commands to the child-agent stop, and reports an id nobody owns', async () => {
  const jobs = new ShellJobs(),
    ctx = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'parent' }),
    foreign = fakeToolContext({ sessionKey: 'foreign' })
  fakeProcesses(ctx)
  // The child-agent extension owns child ids: it answers for the caller's own children only.
  const stopChild = vi.fn<StopChild>(async (caller, id) =>
    caller.session.key === 'parent' && id === 't2' ? 'stopped t2 (child agent)\nchild output' : undefined,
  )
  const stop = createStopTool(jobs, stopChild)
  try {
    await runShellJob(jobs, { command: 'serve', background: true }, ctx)
    // A command of the session is stopped here and never offered to the child-agent stop.
    expect(textOf(await stop.execute({ id: 't1' }, ctx))).toMatch(/^stopped t1 \(command: serve\) /)
    expect(stopChild).not.toHaveBeenCalled()
    // Another session reaches neither this session's command nor its child.
    for (const id of ['t1', 't2'])
      expect(await stop.execute({ id }, foreign)).toMatchObject({
        isError: true,
        details: { code: 'TASK_NOT_FOUND' },
      })
    expect(stopChild.mock.calls.map(([caller, id]) => [caller.session.key, id])).toEqual([
      ['foreign', 't1'],
      ['foreign', 't2'],
    ])
    const stopped = await stop.execute({ id: 't2' }, ctx)
    expect(stopped.isError).toBeUndefined()
    expect(textOf(stopped)).toBe('stopped t2 (child agent)\nchild output')
    // Without a child-agent extension an unknown id is simply not found.
    expect(await createStopTool(jobs).execute({ id: 't2' }, ctx)).toMatchObject({ isError: true })
  } finally {
    await jobs.dispose()
  }
})

it('refuses a query-side launch or a service without Host session identity', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext()
  const [read, control] = createJobsServices(jobs)
  const context: ServiceContext = {
    actor: tool.actor,
    source: 'test',
    requestId: 'r',
    cwd: tool.cwd,
    exec: tool.exec,
    fs: tool.fs,
    net: tool.net,
    artifacts: tool.artifacts,
    authorize: tool.authorize,
    platform: tool.platform,
    signal: tool.signal,
    timeoutMs: 1000,
    log: tool.log,
  }
  await expect(read!.handler({}, context)).rejects.toThrow('session-bound')
  await expect(
    control!.handler({ operation: 'open' }, { ...context, session: tool.session }),
  ).resolves.toEqual({ openRefused: 'sandbox-unavailable' })
  expect(jobs.list(tool)).toEqual([])
})

it('bounds an unacknowledged terminal write and refuses more input until it is delivered', async () => {
  const jobs = new ShellJobs(),
    ctx = fakeToolContext({ cwd: resolve('/work/proj') })
  let finish!: (status: { code: number }) => void
  const exited = new Promise<{ code: number }>((resolve) => {
    finish = resolve
  })
  const writes: string[] = []
  ctx.sandbox.openProcess = async () => ({
    enforcement: { level: 'none', scope: [] },
    exited,
    onOutput: () => () => {},
    async write(text) {
      writes.push(text)
      if (text === 'fail') throw new Error('closed stdin')
      await new Promise(() => {})
    },
    signal: async () => {},
    resize: async () => {},
    close: async () => {
      finish({ code: 0 })
    },
  })
  try {
    const { id } = await jobs.openTerminal(ctx, 'bash')
    expect(await jobs.send(ctx, id, 'password', 0, 'input-1')).toMatchObject({
      inputSeq: 1,
      delivery: 'pending',
      state: 'running',
      outputAfterInput: { stdout: '', stderr: '' },
    })
    await expect(jobs.send(ctx, id, 'duplicate', 0)).rejects.toThrow('pending')
    expect(writes).toEqual(['password'])
  } finally {
    await jobs.dispose()
  }
})

it('joins a launch racing session shutdown and never republishes its process', async () => {
  const jobs = new ShellJobs(),
    ctx = fakeToolContext({ cwd: resolve('/work/proj') })
  let release!: (handle: import('@agnes/extension-api').SandboxProcess) => void
  const opened = new Promise<import('@agnes/extension-api').SandboxProcess>((resolve) => {
    release = resolve
  })
  ctx.sandbox.openProcess = () => opened
  let closed = false
  const launching = jobs.openTerminal(ctx, 'bash')
  await Promise.resolve()
  const shutdown = jobs.closeSession(ctx.session.key)
  release({
    enforcement: { level: 'none', scope: [] },
    exited: Promise.resolve({ code: 0 }),
    onOutput: () => () => {},
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => {
      closed = true
    },
  })
  await expect(launching).rejects.toThrow('closed during launch')
  await shutdown
  expect(closed).toBe(true)
  expect(jobs.list(ctx)).toEqual([])
})

it('keeps backend origin, isolates controls and reports slow or capped output without closing jobs on reads', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'terminal-session' })
  const processes: { emit(text: string): void; end(): void; input: string; closed: boolean }[] = []
  tool.sandbox.openProcess = async () => {
    let listener: (chunk: { stream: 'stdout'; text: string }) => void = () => {}
    let end!: () => void
    const exited = new Promise<{ code: number }>((resolve) => {
      end = () => resolve({ code: 0 })
    })
    const process = {
      emit(text: string) {
        listener({ stream: 'stdout', text })
      },
      end,
      input: '',
      closed: false,
    }
    processes.push(process)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput(fn) {
        listener = fn
        return () => {
          listener = () => {}
        }
      },
      write: async (text) => {
        process.input += text
      },
      resize: async () => {},
      signal: async () => {},
      close: async () => {
        process.closed = true
        end()
      },
    }
  }
  const ctx = { ...tool, source: 'test', requestId: 'r', timeoutMs: 1000 } as ServiceContext
  const [read, control] = createJobsServices(jobs)
  try {
    const agent = await jobs.start('serve', tool)
    const opened = (await control!.handler({ operation: 'open' }, ctx)) as { id: string }
    expect(jobs.list(tool)).toMatchObject([
      { id: agent.id, owner: 'agent', ownerSessionId: tool.session.key, status: 'running' },
      { id: opened.id, owner: 'human', ownerSessionId: tool.session.key, status: 'running' },
    ])
    for (const input of [
      { operation: 'send', text: 'no' },
      { operation: 'resize', columns: 80, rows: 24 },
      { operation: 'signal', signal: 'SIGINT' },
    ])
      await expect(control!.handler({ ...input, jobId: agent.id }, ctx)).rejects.toThrow('CAPABILITY_DENIED')
    await expect(
      read!.handler({ jobId: opened.id }, { ...ctx, session: { ...tool.session, key: 'foreign' } }),
    ).rejects.toThrow('JOB_NOT_FOUND')
    await control!.handler({ operation: 'send', jobId: opened.id, text: 'hello' }, ctx)
    expect(processes[1]!.input).toBe('hello')
    processes[1]!.emit('BEGIN')
    expect(await read!.handler({ jobId: opened.id }, ctx)).toMatchObject({
      job: { stdout: 'BEGIN', status: 'running', truncated: false },
    })
    processes[1]!.emit('x'.repeat(70000))
    expect(await read!.handler({ jobId: opened.id }, ctx)).toMatchObject({
      job: { truncated: true, stdout: 'x'.repeat(65536), status: 'running' },
    })
    processes[1]!.emit('x'.repeat(4 * 1024 * 1024))
    expect(jobs.list(tool).find((job) => job.id === opened.id)?.truncated).toBe(true)
    expect(processes.every((process) => !process.closed)).toBe(true)
    processes[1]!.end()
    await Promise.resolve()
    expect(await read!.handler({ jobId: opened.id }, ctx)).toMatchObject({
      job: { status: 'completed', code: 0 },
    })
    expect(jobs.list(tool).find((job) => job.id === agent.id)?.status).toBe('running')
  } finally {
    await jobs.dispose()
  }
})

it('retains failed cleanup for explicit retry instead of discarding the owned handle', async () => {
  const jobs = new ShellJobs(),
    ctx = fakeToolContext({ sessionKey: 'cleanup-retry', cwd: resolve('/work/proj') })
  let finish!: (exit: import('@agnes/extension-api').ProcessExit) => void
  let failing = true
  ctx.sandbox.openProcess = async () => ({
    enforcement: { level: 'none', scope: [] },
    exited: new Promise((resolve) => {
      finish = resolve
    }),
    onOutput: () => () => {},
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => {
      if (failing) throw new Error('cleanup failed')
    },
  })
  const job = await jobs.start('server', ctx)
  finish({ code: 0, error: new Error('cleanup failed') })
  expect((await jobs.wait(ctx, job.id, 10)).status).toBe('failed')
  await expect(jobs.closeSession(ctx.session.key)).rejects.toThrow('job shutdown failed')
  expect(jobs.list(ctx)).toHaveLength(1)
  failing = false
  await jobs.closeSession(ctx.session.key)
  expect(jobs.list(ctx)).toEqual([])
})

it('runs a human one-shot command with output, exit codes, a timeout kill and no model-context completion', async () => {
  vi.useFakeTimers()
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'run-session' })
  const procs: {
    argv: readonly string[]
    cwd: string | undefined
    signals: string[]
    closed: boolean
    emit(stream: 'stdout' | 'stderr', text: string): void
    end(code: number): void
  }[] = []
  tool.sandbox.openProcess = async (request) => {
    let listener: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void = () => {}
    let end!: (code: number) => void
    const exited = new Promise<{ code: number }>((done) => {
      end = (code) => done({ code })
    })
    const proc = {
      argv: request.argv,
      cwd: request.cwd,
      signals: [] as string[],
      closed: false,
      emit: (stream: 'stdout' | 'stderr', text: string) => listener({ stream, text }),
      end,
    }
    procs.push(proc)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput(fn) {
        listener = fn
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async (signal) => {
        proc.signals.push(signal)
      },
      close: async () => {
        proc.closed = true
        end(137)
      },
    }
  }
  const ctx = { ...tool, source: 'test', requestId: 'r', timeoutMs: 1000 } as ServiceContext
  const [read, control] = createJobsServices(jobs)
  const run = async (input: Record<string, unknown>) =>
    (await control!.handler({ operation: 'run', ...input } as never, ctx)) as { id: string }
  try {
    const ok = await run({ command: 'ls -la' })
    // The Host expands the placeholder to bash, or sh without it.
    expect(procs[0]).toMatchObject({ argv: ['$SHELL', 'ls -la'], cwd: tool.cwd })
    expect(ok).toMatchObject({ owner: 'human', kind: 'shell', status: 'running', command: 'ls -la' })
    procs[0]!.emit('stdout', 'hello\n')
    procs[0]!.emit('stderr', 'warn\n')
    procs[0]!.end(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(await read!.handler({ jobId: ok.id }, ctx)).toMatchObject({
      job: { status: 'completed', code: 0, stdout: 'hello\n', stderr: 'warn\n' },
    })
    expect(validateMethod('_agnes/v1/session.jobs.control', 'result', { output: ok })).toMatchObject({
      ok: true,
    })

    const bad = await run({ command: 'false' })
    procs[1]!.end(3)
    await vi.advanceTimersByTimeAsync(0)
    expect(await read!.handler({ jobId: bad.id }, ctx)).toMatchObject({
      job: { status: 'failed', code: 3 },
    })

    // Output beyond the 64 KiB read window is reported as truncated.
    const big = await run({ command: 'yes' })
    procs[2]!.emit('stdout', 'x'.repeat(70000))
    expect(await read!.handler({ jobId: big.id }, ctx)).toMatchObject({
      job: { truncated: true, stdout: 'x'.repeat(65536) },
    })
    // A human can interrupt it through the existing signal control.
    await control!.handler({ operation: 'signal', jobId: big.id, signal: 'SIGINT' }, ctx)
    expect(procs[2]!.signals).toEqual(['SIGINT'])
    procs[2]!.end(130)
    await vi.advanceTimersByTimeAsync(0)

    // The timeout sends SIGTERM, then closes the process after 2 s and reports `killed`.
    const slow = await run({ command: 'sleep 999', timeoutMs: 1000 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(procs[3]!.signals).toEqual(['SIGTERM'])
    expect(procs[3]!.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(procs[3]!.closed).toBe(true)
    expect(await read!.handler({ jobId: slow.id }, ctx)).toMatchObject({ job: { status: 'killed' } })

    // Human `run` jobs never reach the completion queue; the agent's commands do.
    expect(jobs.completions(tool)).toEqual([])
    const agent = await jobs.start('make', tool)
    procs[4]!.end(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(jobs.completions(tool)).toMatchObject([{ id: agent.id, status: 'completed' }])

    for (const input of [
      { command: '' },
      { command: 'a\0b' },
      { command: 'x'.repeat(8193) },
      { command: 'ls', timeoutMs: 999 },
      { command: 'ls', timeoutMs: 600001 },
    ])
      await expect(run(input)).rejects.toThrow(/invalid/)
    expect(procs).toHaveLength(5)
    const noSandbox = { ...ctx } as { sandbox?: unknown }
    delete noSandbox.sandbox
    await expect(
      control!.handler({ operation: 'run', command: 'ls' }, noSandbox as ServiceContext),
    ).rejects.toThrow('SANDBOX_UNAVAILABLE')
  } finally {
    vi.useRealTimers()
    await jobs.dispose()
  }
})

function fakeProcesses(tool: ReturnType<typeof fakeToolContext>) {
  const opened: {
    argv: readonly string[]
    cwd: string | undefined
    env: Readonly<Record<string, string>> | undefined
    script: string
    closed: boolean
  }[] = []
  tool.sandbox.openProcess = async (request) => {
    let end!: () => void
    const exited = new Promise<{ code: number }>((resolve) => {
      end = () => resolve({ code: 0 })
    })
    const record = { argv: request.argv, cwd: request.cwd, env: request.env, script: '', closed: false }
    opened.push(record)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: () => () => {},
      write: async (script) => {
        record.script += script
      },
      resize: async () => {},
      signal: async () => end(),
      close: async () => {
        record.closed = true
        end()
      },
    }
  }
  return opened
}

it('closes a terminal nobody has used for its idle limit, and leaves a command alone', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'idle-session' })
  fakeProcesses(tool)
  try {
    const command = await jobs.start('sleep 100000', tool)
    const terminal = await jobs.openTerminal(tool, 'bash')
    const status = (id: string) => jobs.list(tool).find((job) => job.id === id)?.status
    await jobs.closeIdle(Date.now() + TERMINAL_IDLE_MS - 1000)
    expect([status(command.id), status(terminal.id)]).toEqual(['running', 'running'])
    await jobs.closeIdle(Date.now() + TERMINAL_IDLE_MS + 1000)
    expect([status(command.id), status(terminal.id)]).toEqual(['running', 'killed'])
  } finally {
    await jobs.dispose()
  }
})

it('falls back to sh for a model command where bash is not installed', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  const opened = fakeProcesses(tool)
  const open = tool.sandbox.openProcess!
  tool.sandbox.openProcess = async (request) => {
    if (request.argv[0] === 'bash') throw Object.assign(new Error('spawn bash ENOENT'), { code: 'ENOENT' })
    return open(request)
  }
  try {
    await jobs.start('echo ok', tool)
    expect(opened.map((entry) => entry.argv)).toEqual([['sh', '-s']])
    expect(opened.at(-1)?.script).toContain("eval 'echo ok' </dev/null")
  } finally {
    await jobs.dispose()
  }
})

it('runs a model command in bash from the workspace, input closed, one output stream, nothing that pages or prompts', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  const opened = fakeProcesses(tool)
  try {
    await jobs.start('npm init', tool)
    expect(opened.at(-1)).toMatchObject({
      argv: ['bash', '--noprofile', '--norc', '-s'],
      cwd: tool.cwd,
      env: {
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        GH_PAGER: 'cat',
        GIT_EDITOR: 'true',
        GIT_TERMINAL_PROMPT: '0',
        NO_COLOR: '1',
        TERM: 'dumb',
        WORKSPACE: tool.cwd,
      },
    })
    const script = opened.at(-1)?.script ?? ''
    // Standard error joins standard output before the command runs; the bundled rg is found last.
    expect(script.startsWith('exec 9>&2 2>&1\nPATH="${PATH:+$PATH:}"\'')).toBe(true)
    expect(script).toContain("eval 'npm init' </dev/null")
  } finally {
    await jobs.dispose()
  }
})

it('lists the tasks an unattended turn leaves running before it ends, once, without leaning either way', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'stray' })
  fakeProcesses(tool)
  const hooks = jobHooks(jobs)
  const at = (unattended: boolean) =>
    ({
      session: tool.session,
      signal: new AbortController().signal,
      ...(unattended ? { unattended: true } : {}),
    }) as unknown as HookContext
  const stopping = { turn: 1, step: 4, proposedReason: 'completed' as const }
  try {
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
    const server = await runShellJob(jobs, { command: 'python3 -m http.server 8080', background: true }, tool)
    expect(server.details).toMatchObject({ taskId: 't1' })
    expect(await hooks.turn_stopping(stopping, at(false))).toEqual({ action: 'stop' })
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({
      action: 'continue',
      kind: 'task',
      note: 'Still running:\n- t1 (command: python3 -m http.server 8080), running for 0 s: started in the background. It keeps running after your final message, and its result will not reach you.\nThis run ends with your final message. Use stop on a task that should not outlive it or that will never end, then give your final message.',
    })
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
    // A task that was stopped is not listed.
    Object.assign(tool.session, { toolUseId: 'second' })
    await runShellJob(jobs, { command: 'sleep 100', background: true }, tool)
    await createStopTool(jobs).execute({ id: 't2' }, tool)
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
  } finally {
    await jobs.dispose()
  }
})

/** Processes the test drives: what each printed and how it ended. */
function drivenProcesses(tool: ReturnType<typeof fakeToolContext>) {
  const procs: {
    emit(text: string, stream?: 'stdout' | 'stderr'): void
    end(code: number): Promise<void>
    signals: string[]
    /** Ignores the termination signal. */
    stubborn: boolean
    closed: boolean
  }[] = []
  tool.sandbox.openProcess = async () => {
    let listener: (chunk: { stream: 'stdout' | 'stderr'; text: string }) => void = () => {}
    let exit!: (value: ProcessExit) => void
    const exited = new Promise<ProcessExit>((done) => {
      exit = done
    })
    const proc = {
      emit: (text: string, stream: 'stdout' | 'stderr' = 'stdout') => listener({ stream, text }),
      async end(code: number) {
        exit({ code })
        await new Promise((settled) => setTimeout(settled, 0))
      },
      signals: [] as string[],
      stubborn: false,
      closed: false,
    }
    procs.push(proc)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: (fn) => {
        listener = fn
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async (signal) => {
        proc.signals.push(signal)
        if (!proc.stubborn) exit({ code: 143 })
      },
      close: async () => {
        proc.closed = true
        exit({ code: -1 })
      },
    }
  }
  return procs
}

// A long build ran in the background and the model was told only that it had ended; it had to ask
// for the output. Now the registry reports each end once: status, the end of the output and the file
// with all of it, and not for a task whose end a tool result already showed.
it('reports each ended background task once, with its output, and never one a tool result showed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-jobs-test-'))
  const jobs = new ShellJobs(root),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'notices' })
  const procs = drivenProcesses(tool)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  const reports: Array<ReturnType<typeof taskReport> & { lane: string }> = []
  jobs.onTaskEnd = async (session, job) => {
    reports.push({ ...taskReport(job), lane: session.lane })
    return true
  }
  const background = async (command: string) =>
    (await runShellJob(jobs, { command, background: true }, call(command))).details as { taskId: string }
  try {
    const started = await runShellJob(jobs, { command: 'make world', background: true }, call('build'))
    const log = join(dirname(jobs.findTask(tool, 't1')?.logPath as string), 't1.log')
    expect(textOf(started)).toBe(
      `[background task t1 started. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`,
    )
    expect((await background('make check')).taskId).toBe('t2')
    expect((await background('serve')).taskId).toBe('t3')
    expect(reports).toEqual([])
    procs[0]!.emit('compiling\n')
    procs[0]!.emit('warning: unused\n', 'stderr')
    procs[0]!.emit('built\n')
    // The log can be read while the task runs.
    expect(readFileSync(log, 'utf8')).toBe('compiling\nwarning: unused\nbuilt\n')
    await procs[0]!.end(0)
    const first = {
      id: 't1',
      status: 'exited',
      exit: 0,
      seconds: expect.any(Number),
      text: `command: make world\ncompiling\nwarning: unused\nbuilt\n[full output: ${log}]`,
      lane: tool.session.lane,
    }
    expect(reports).toEqual([first])
    // The model read how these ended: a stop, and a command that finished within its own call.
    expect(textOf(await createStopTool(jobs).execute({ id: 't3' }, tool))).toMatch(
      /^stopped t3 \(command: serve\) after \d+s\n\[full output: .*t3\.log\]$/,
    )
    const foreground = runShellJob(jobs, { command: 'ls' }, call('ls'))
    await new Promise((settled) => setTimeout(settled, 0))
    await procs[3]!.end(0)
    expect((await foreground).details).toMatchObject({ status: 'completed', exitCode: 0 })
    expect(reports).toEqual([first])
    await procs[1]!.end(2)
    expect(reports).toEqual([first, expect.objectContaining({ id: 't2', status: 'exited', exit: 2 })])
    // The session's output files go with the session.
    await jobs.closeSession(tool.session.key)
    expect(existsSync(log)).toBe(false)
  } finally {
    await jobs.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

it("states the interpreter the session's commands run under", async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'shell' })
  const at = (shell: 'posix' | 'powershell') =>
    ({ session: tool.session, signal: tool.signal, platform: { shell } }) as unknown as HookContext
  try {
    const hooks = jobHooks(jobs)
    expect(await hooks.context({} as never, at('posix'))).toEqual({
      entries: [{ name: 'shell', text: 'bash' }],
    })
    expect(await hooks.context({} as never, at('powershell'))).toEqual({
      entries: [{ name: 'shell', text: 'pwsh' }],
    })
  } finally {
    await jobs.dispose()
  }
})

it('stop asks the process group to end, kills it after a grace period, and answers a second stop with the final state', async () => {
  vi.useFakeTimers()
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'stopping' })
  const procs = drivenProcesses(tool)
  const stop = createStopTool(jobs)
  const ended: Array<string | undefined> = []
  jobs.onTaskEnd = async (_session, job) => {
    ended.push(job.taskId)
    return true
  }
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  try {
    expect(checkToolDef(stop).ok).toBe(true)
    expect(Object.keys(stop.parameters.properties)).toEqual(['id'])
    await runShellJob(jobs, { command: 'pnpm dev', background: true }, call('a'))
    await runShellJob(jobs, { command: 'stubborn', background: true }, call('b'))
    await runShellJob(jobs, { command: 'true', background: true }, call('c'))
    // An unknown id lists what is still running.
    const unknown = await stop.execute({ id: 't9' }, tool)
    expect(unknown.isError).toBe(true)
    expect(textOf(unknown)).toBe(
      'No task has the id "t9". Tasks still running: t1 (command: pnpm dev), t2 (command: stubborn), t3 (command: true).',
    )
    // A process that exits on the termination signal is not killed.
    procs[0]!.emit('ready on :3000\n')
    expect(textOf(await stop.execute({ id: 't1' }, tool))).toMatch(
      /^stopped t1 \(command: pnpm dev\) after \d+s\nready on :3000\n\[full output: /,
    )
    expect(procs[0]).toMatchObject({ signals: ['SIGTERM'], closed: true })
    // One that ignores it is killed when the grace period is over.
    procs[1]!.stubborn = true
    const second = stop.execute({ id: 't2' }, tool)
    await vi.advanceTimersByTimeAsync(STOP_GRACE_MS - 1)
    expect(procs[1]!.closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(textOf(await second)).toMatch(/^stopped t2 /)
    expect(procs[1]!.closed).toBe(true)
    // Stopping again, or stopping a task that ended by itself, reports the final state.
    expect(textOf(await stop.execute({ id: 't1' }, tool))).toBe('t1 had already been stopped')
    void procs[2]!.end(0)
    await vi.advanceTimersByTimeAsync(0)
    expect(textOf(await stop.execute({ id: 't3' }, tool))).toBe('t3 had already exited with status 0')
    // A stopped task is not reported a second time; one that ended by itself still is.
    expect(ended).toEqual(['t3'])
  } finally {
    vi.useRealTimers()
    await jobs.dispose()
  }
})

it('preserves child status semantics in syncChildren and reads one child in detail only when it is selected', async () => {
  const jobs = new ShellJobs()
  const tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'children-sync' })
  let listings: Array<{
    id: string
    providerId: string
    status: import('@agnes/extension-api').ChildAgentStatus
    continuable: boolean
    label?: string
    text?: string
  }> = [
    { id: 'c-wait', providerId: 'in-process', status: 'waiting_approval', continuable: true, label: 'Wait' },
    { id: 'c-pause', providerId: 'in-process', status: 'paused', continuable: true },
    { id: 'c-disc', providerId: 'in-process', status: 'disconnected', continuable: true },
    { id: 'c-stop', providerId: 'in-process', status: 'interrupted', continuable: true },
    { id: 'c-idle', providerId: 'in-process', status: 'idle', continuable: true },
  ]
  const readDetail = vi.fn(async (id: string) => {
    const row = listings.find((child) => child.id === id)
    return row && { ...row, text: `body:${id}` }
  })
  const port = { list: async () => listings, readDetail }
  const scope = { session: tool.session, cwd: tool.cwd }
  try {
    await jobs.syncChildren(scope, port)
    expect(readDetail).not.toHaveBeenCalled()
    const byId = new Map(jobs.list(tool).map((row) => [row.id, row]))
    expect(byId.get('child:c-wait')).toMatchObject({
      status: 'running',
      childStatus: 'waiting_approval',
      childLabel: 'Wait',
    })
    expect(byId.get('child:c-pause')).toMatchObject({ status: 'running', childStatus: 'paused' })
    expect(byId.get('child:c-disc')).toMatchObject({ status: 'running', childStatus: 'disconnected' })
    expect(byId.get('child:c-stop')).toMatchObject({
      status: 'killed',
      code: null,
      childStatus: 'interrupted',
    })
    expect(byId.get('child:c-idle')).toMatchObject({ status: 'completed', code: 0, childStatus: 'idle' })
    // Selecting a single child reads only that child's text on demand.
    await jobs.syncChildren(scope, port, 'child:c-wait')
    expect(readDetail.mock.calls).toEqual([['c-wait']])
    expect((await jobs.wait(tool, 'child:c-wait', 0)).stdout).toContain('body:c-wait')
    // Closing an idle resident settles terminal code (-1), completions and waiters consistently without duplicates.
    listings = [
      { id: 'c-idle', providerId: 'in-process', status: 'cancelled', continuable: false },
      { id: 'c-pause', providerId: 'in-process', status: 'failed', continuable: false },
    ]
    await jobs.syncChildren(scope, port)
    expect(jobs.list(tool).find((row) => row.id === 'child:c-idle')).toMatchObject({
      status: 'killed',
      code: -1,
      childStatus: 'cancelled',
    })
    expect(jobs.completions(tool)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'child:c-idle',
          status: 'killed',
          code: -1,
          childStatus: 'cancelled',
        }),
        expect.objectContaining({
          id: 'child:c-pause',
          status: 'failed',
          code: -1,
          childStatus: 'failed',
        }),
      ]),
    )
    const completionsCount = jobs.completions(tool).length
    await jobs.syncChildren(scope, port)
    expect(jobs.completions(tool)).toHaveLength(completionsCount)
    expect(await jobs.wait({ session: tool.session, signal: tool.signal }, 'child:c-idle', 10)).toMatchObject(
      {
        status: 'killed',
        code: -1,
        childStatus: 'cancelled',
      },
    )
  } finally {
    await jobs.dispose()
  }
})

it('refuses a command once every job slot of the session holds a running one', async () => {
  const jobs = new ShellJobs()
  const ctx = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'admission' })
  const opened = fakeProcesses(ctx)
  try {
    for (let i = 0; i < 128; i++) {
      Object.assign(ctx.session, { toolUseId: String(i) })
      await jobs.start('fixture', ctx)
    }
    Object.assign(ctx.session, { toolUseId: 'rejected' })
    const refused = await runShellJob(jobs, { command: 'unused' }, ctx)
    expect(refused).toMatchObject({ isError: true, details: { code: 'SHELL_JOB_LIMIT' } })
    expect(opened).toHaveLength(128)
  } finally {
    await jobs.dispose()
  }
})
