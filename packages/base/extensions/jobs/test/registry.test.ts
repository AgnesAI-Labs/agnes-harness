import { resolve } from 'node:path'
import { ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, readTool, textTurn, toolTurn } from '@agnes/core/testkit'
import type {
  HookContext,
  ProcessExit,
  ProcessOutput,
  ServiceContext,
  ToolResult,
} from '@agnes/extension-api'
import { validateMethod } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import type { ShellJobView } from '../src/child-jobs.js'
import { createJobTools, jobHooks, jobLine, jobListText } from '../src/index.js'
import { createPtyTools } from '../src/pty-tools.js'
import { type JobFacts, SHELL_IDLE_MS, ShellJobs, TERMINAL_IDLE_MS } from '../src/registry.js'
import { createJobsServices } from '../src/services.js'
import { runShellJob } from '../src/shell.js'

function storedRef(result: ToolResult) {
  const block = result.content.find((item) => item.type === 'ref')
  if (!block) throw new Error('missing stored copy')
  return block.ref
}

it('unifies child output/cancellation with owner isolation and completion notifications', async () => {
  const jobs = new ShellJobs(),
    ctx = fakeToolContext({ sessionKey: 'parent' })
  let cancelled = false
  let idle = false
  let latest = 'child output'
  ctx.subagent.list = async () => [
    {
      id: 'child-1',
      providerId: 'acp',
      status: cancelled ? 'cancelled' : idle ? 'idle' : 'running',
      continuable: true,
    },
  ]
  ctx.subagent.collect = async (childKey) => ({
    childKey,
    status: cancelled ? 'cancelled' : 'running',
    text: latest,
  })
  ctx.subagent.cancel = async () => {
    cancelled = true
    return { childKey: 'child-1', status: 'cancelled' }
  }
  const [list, output, kill] = createJobTools(jobs)
  expect(JSON.stringify(await list!.execute({}, ctx))).toContain('child:child-1')
  const running = await output!.execute({ jobId: 'child:child-1' }, ctx)
  expect(JSON.stringify(running)).toContain('child output')
  expect(running.structured).toMatchObject({
    jobId: 'child:child-1',
    status: 'running',
    cursor: expect.any(String),
    gap: false,
  })
  // A child republishes only its newest message: the same message still growing appends its tail, and a
  // new message keeps the earlier one above it instead of replacing it.
  latest = 'child output, and more'
  expect(JSON.stringify(await output!.execute({ jobId: 'child:child-1' }, ctx))).toContain(
    'child output, and more',
  )
  const firstCursor = (running.structured as { cursor: string }).cursor
  const recovered = await output!.execute(
    {
      jobId: 'child:child-1',
      cursor: 'eyJ2IjoxLCJzIjo0MjIsImMiOjQyMn0',
    },
    ctx,
  )
  expect(recovered.isError).toBeUndefined()
  expect(recovered.structured).toMatchObject({ cursorReset: true, gap: true, nextCursor: expect.any(String) })
  expect(JSON.stringify(recovered.content)).toContain('cursor reset')
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => recovered),
    { source: 's', trust: 'builtin' },
  )
  const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
  const { session } = await openSession({ registry, provider })
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'read child output' }], actor })
  await session.run({ until: 'turn-end', signal: ctx.signal })
  const visible = provider.requests[1]?.messages.find((m) => m.role === 'tool_result')
  const first = visible?.role === 'tool_result' && visible.content[0]
  const visibleCursor = first && first.type === 'text' && /nextCursor=([A-Za-z0-9_.-]+)/.exec(first.text)?.[1]
  expect(visibleCursor).toBeTruthy()
  const incremental = await output!.execute({ jobId: 'child:child-1', cursor: firstCursor }, ctx)
  // A running job says how long it has run, so a poll with nothing new still reads as progress.
  expect(incremental.content[0]).toEqual({
    type: 'text',
    text: expect.stringMatching(/^, and more\n\[running for 0m\d\ds; exit pending\]$/),
  })
  latest += '中😀'
  const utf8 = await output!.execute({ jobId: 'child:child-1', cursor: String(visibleCursor) }, ctx)
  expect(utf8.structured).toMatchObject({ cursorReset: false, gap: false })
  expect(utf8.content[0]).toEqual({
    type: 'text',
    text: expect.stringMatching(/^中😀\n\[running for 0m\d\ds; exit pending\]$/),
  })
  const foreign = { ...fakeToolContext({ sessionKey: 'cursor-foreign' }), subagent: ctx.subagent }
  expect((await output!.execute({ jobId: 'child:child-1', cursor: firstCursor }, foreign)).isError).toBe(true)
  expect((await output!.execute({ jobId: 'child:child-1', cursor: firstCursor + 'x' }, ctx)).isError).toBe(
    true,
  )
  latest = 'second message'
  const transcript = JSON.stringify(await output!.execute({ jobId: 'child:child-1' }, ctx))
  expect(transcript).toContain('child output, and more')
  expect(transcript).toContain('second message')
  expect(
    (await output!.execute({ jobId: 'child:child-1' }, fakeToolContext({ sessionKey: 'foreign' }))).isError,
  ).toBe(true)
  idle = true
  const settled = await output!.execute({ jobId: 'child:child-1' }, ctx)
  expect(settled.structured).toMatchObject({ status: 'completed' })
  expect(jobs.list(ctx)).toMatchObject([{ status: 'completed', code: 0 }])
  expect(JSON.stringify(settled.content)).not.toContain('running for')
  expect(jobs.completions(ctx)).toEqual([])
  idle = false
  expect((await output!.execute({ jobId: 'child:child-1' }, ctx)).structured).toMatchObject({
    status: 'running',
  })
  expect((await kill!.execute({ jobId: 'child:child-1' }, ctx)).structured).toEqual({
    jobId: 'child:child-1',
    pid: null,
    workerAlive: null,
    progressSamples: [],
    exitCode: null,
    signal: null,
    terminalStatus: 'killed',
    status: 'killed',
  })
  expect(cancelled).toBe(true)
  expect(jobs.completions(ctx)).toMatchObject([{ id: 'child:child-1', kind: 'child', status: 'killed' }])
  const childTail = '中😀'.repeat(21845) // 65,535 code units after the cut bisects the preceding emoji.
  latest = 'old child text😀' + childTail
  const gap = await output!.execute({ jobId: 'child:child-1', cursor: firstCursor }, ctx)
  const capture = { kind: 'child-transcript', limitCodeUnits: 65536 }
  expect(gap.structured).toMatchObject({
    gap: true,
    cursorReset: true,
    nextCursor: expect.any(String),
    truncation: { capture, cursorSlice: { stdoutBytes: Buffer.byteLength(childTail), stderrBytes: 0 } },
  })
  expect(JSON.stringify(gap.content)).toContain('output gap')
  expect(JSON.stringify(gap.content)).toContain('child transcript tail limited to 65536 UTF-16 code units')
  const snapshot = await output!.execute({ jobId: 'child:child-1' }, ctx)
  expect(snapshot.structured).toMatchObject({ truncation: { capture } })
  expect(snapshot.structured).not.toHaveProperty('truncation.captureLimitBytes')
  expect(snapshot.structured).not.toHaveProperty('truncation.cursorSlice')
  const stored = new TextDecoder().decode(await ctx.artifacts.get(storedRef(snapshot)))
  expect(stored).toContain(childTail)
  expect(stored).not.toContain('old child text')
  const ownCursor = (gap.structured as { cursor: string }).cursor
  const another = {
    ...ctx,
    subagent: {
      ...ctx.subagent,
      list: async () => [{ id: 'child-2', providerId: 'acp', status: 'running' as const, continuable: true }],
    },
  }
  expect((await output!.execute({ jobId: 'child:child-2', cursor: ownCursor }, another)).isError).toBe(true)
  await jobs.closeSession(ctx.session.key)
  expect(
    (await output!.execute({ jobId: 'child:child-1', cursor: ownCursor }, ctx)).structured,
  ).toMatchObject({ cursorReset: true, gap: true })
  const [payload, signature] = ownCursor.split('.')
  const corrupt = payload + '.' + (signature![0] === 'A' ? 'B' : 'A') + signature!.slice(1)
  expect((await output!.execute({ jobId: 'child:child-1', cursor: corrupt }, ctx)).isError).toBe(true)
  const replacement = new ShellJobs()
  try {
    const restarted = createJobTools(replacement)[1]!
    for (const cursor of [firstCursor, firstCursor + 'x'])
      expect((await restarted.execute({ jobId: 'child:child-1', cursor }, ctx)).isError).toBe(true)
    expect((await restarted.execute({ jobId: 'child:child-1' }, ctx)).structured).toMatchObject({
      gap: false,
    })
  } finally {
    await replacement.dispose()
  }
  await jobs.dispose()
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

it('bounds an unacknowledged PTY write and preserves its input boundary through cancellation', async () => {
  const jobs = new ShellJobs(),
    ctx = fakeToolContext({ cwd: resolve('/work/proj') })
  let acknowledge!: () => void
  let finish!: (status: { code: number }) => void
  const ack = new Promise<void>((resolve) => {
    acknowledge = resolve
  })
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
      await ack
    },
    signal: async () => {},
    resize: async () => {},
    close: async () => {
      finish({ code: 0 })
    },
  })
  try {
    const { id } = await jobs.openTerminal(ctx, 'bash')
    const sent = await jobs.send(ctx, id, 'password', 0, 'input-1')
    expect(sent).toMatchObject({
      inputSeq: 1,
      delivery: 'pending',
      state: 'running',
      outputAfterInput: { stdout: '', stderr: '' },
    })
    await expect(jobs.send(ctx, id, 'duplicate', 0)).rejects.toThrow('pending')
    const cancel = new AbortController()
    const waiting = jobs.readPty({ ...ctx, signal: cancel.signal }, id, 60_000)
    cancel.abort(new Error('turn ended'))
    await expect(waiting).rejects.toThrow('turn ended')
    await expect(jobs.send(ctx, id, 'cancelled', 0, 'unused', cancel.signal)).rejects.toThrow('turn ended')
    acknowledge()
    await expect
      .poll(async () => (await jobs.readPty(ctx, id, 0)).receipt)
      .toMatchObject({ inputSeq: 1, delivery: 'written' })
    await expect(jobs.send(ctx, id, 'fail')).rejects.toThrow('closed stdin')
    expect((await jobs.readPty(ctx, id, 0)).receipt).toMatchObject({ inputSeq: 2, delivery: 'failed' })
    expect(writes).toEqual(['password', 'fail'])
  } finally {
    await jobs.dispose()
  }
})

it('reclaims a quiet PTY when the initial observation is cancelled', async () => {
  const jobs = new ShellJobs()
  const cancel = new AbortController()
  const ctx = { ...fakeToolContext({ cwd: resolve('/work/proj') }), signal: cancel.signal }
  let finish!: (exit: { code: number }) => void
  const exited = new Promise<{ code: number }>((resolve) => {
    finish = resolve
  })
  let closed = false
  ctx.sandbox.openProcess = async () => ({
    enforcement: { level: 'none', scope: [] },
    exited,
    onOutput: () => {
      queueMicrotask(() => cancel.abort())
      return () => {}
    },
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => {
      closed = true
      finish({ code: 1 })
    },
  })
  try {
    expect((await createPtyTools(jobs)[0]!.execute({}, ctx)).isError).toBe(true)
    expect(closed).toBe(true)
    expect(jobs.list(ctx).filter((j) => j.status === 'running')).toEqual([])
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
    const agent = await jobs.openTerminal(tool, 'bash')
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
    const legacy = await jobs.openTerminal(tool, 'powershell', tool.cwd, undefined, false)
    expect(legacy.shell).toBe('powershell')
    const snapshot = await read!.handler({ jobId: legacy.id }, ctx)
    expect(validateMethod('_agnes/v1/session.jobs.read', 'result', snapshot)).toMatchObject({ ok: true })
    expect(snapshot).toMatchObject({ job: { id: legacy.id, kind: 'shell-session' } })
    expect(snapshot).not.toHaveProperty('job.shell')
  } finally {
    await jobs.dispose()
  }
})

it.each(['before shutdown', 'during shutdown', 'during job_kill', 'during idle cleanup'])(
  'retains failed cleanup when a process exits %s',
  async (timing) => {
    const jobs = new ShellJobs(),
      ctx = fakeToolContext({ sessionKey: 'cleanup-retry', cwd: resolve('/work/proj') })
    let finish!: (exit: import('@agnes/extension-api').ProcessExit) => void
    let failing = true
    const failExit = () => finish({ code: 0, error: new Error('cleanup failed') })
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
        if (failing && timing !== 'before shutdown') failExit()
        if (failing) throw new Error('cleanup failed')
      },
    })
    const job =
      timing === 'during idle cleanup'
        ? await jobs.openTerminal(ctx, 'bash', ctx.cwd, undefined, false)
        : await jobs.start('server', ctx.cwd, ctx)
    if (timing === 'before shutdown') {
      failExit()
      expect((await jobs.wait(ctx, job.id, 10)).status).toBe('failed')
      // It may still hold a process, so the job list keeps naming it as a job in use.
      expect(jobs.listFacts(ctx)).toMatchObject([{ alive: true, view: { status: 'failed' } }])
    }
    if (timing === 'during idle cleanup') await jobs.closeIdle(Date.now() + SHELL_IDLE_MS + 1000)
    else if (timing === 'during job_kill')
      await expect(jobs.kill(ctx, job.id)).rejects.toThrow('cleanup failed')
    else await expect(jobs.closeSession(ctx.session.key)).rejects.toThrow('job shutdown failed')
    expect(jobs.listFacts(ctx)).toMatchObject([{ alive: true, view: { status: 'failed', code: -1 } }])
    expect(jobs.completions(ctx)).toMatchObject([{ id: job.id, status: 'failed', code: -1 }])
    failing = false
    await jobs.closeSession(ctx.session.key)
    expect(jobs.list(ctx)).toEqual([])
    await jobs.dispose()
  },
)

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
    expect(procs[0]).toMatchObject({ argv: ['bash', '-c', 'ls -la'], cwd: tool.cwd })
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

    // Human `run` jobs never reach the "Jobs completed" queue; agent terminals still do.
    expect(jobs.completions(tool)).toEqual([])
    const agent = await jobs.openTerminal(tool, 'bash')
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
    script: string
    closed: boolean
    end(code: number): Promise<void>
  }[] = []
  tool.sandbox.openProcess = async (request) => {
    let end!: (code: number) => void
    const exited = new Promise<{ code: number }>((resolve) => {
      end = (code) => resolve({ code })
    })
    const record = {
      argv: request.argv,
      script: '',
      closed: false,
      async end(code: number) {
        end(code)
        await new Promise((settled) => setTimeout(settled, 0))
      },
    }
    opened.push(record)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: () => () => {},
      write: async (script) => {
        record.script += script
      },
      resize: async () => {},
      signal: async () => {},
      close: async () => {
        record.closed = true
        end(-1)
      },
    }
  }
  return opened
}

it('closes an idle persistent shell and an idle terminal, but not a busy shell or a read terminal', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'idle-session' })
  fakeProcesses(tool)
  try {
    const shell = await jobs.openTerminal(tool, 'bash', tool.cwd, undefined, false)
    const busy = await jobs.openTerminal(tool, 'bash', tool.cwd, undefined, false)
    const terminal = await jobs.openTerminal(tool, 'bash')
    // A command that never finishes keeps its shell busy.
    await jobs.startPersistent('sleep 1000', undefined, tool, 'bash', busy.id)
    const status = (id: string) => jobs.list(tool).find((job) => job.id === id)?.status
    await jobs.closeIdle(Date.now() + SHELL_IDLE_MS - 1000)
    expect([status(shell.id), status(busy.id), status(terminal.id)]).toEqual([
      'running',
      'running',
      'running',
    ])
    await jobs.closeIdle(Date.now() + SHELL_IDLE_MS + 1000)
    expect([status(shell.id), status(busy.id), status(terminal.id)]).toEqual(['killed', 'running', 'running'])
    // Reading a terminal (the Web dock polls its output) counts as use.
    await jobs.wait({ ...tool, signal: tool.signal }, terminal.id, 0)
    await jobs.closeIdle(Date.now() + TERMINAL_IDLE_MS - 1000)
    expect(status(terminal.id)).toBe('running')
    await jobs.closeIdle(Date.now() + TERMINAL_IDLE_MS + 1000)
    expect(status(terminal.id)).toBe('killed')
  } finally {
    await jobs.dispose()
  }
})

it('runs a model command with its input at /dev/null, so a prompt fails instead of hanging', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  const opened = fakeProcesses(tool)
  try {
    await jobs.start('npm init', tool.cwd, tool)
    expect(opened.at(-1)?.argv).toEqual(['bash', '--noprofile', '--norc', '-s'])
    expect(opened.at(-1)?.script).toContain("eval 'npm init' </dev/null")
  } finally {
    await jobs.dispose()
  }
})

it('starts a command with sh only where bash is not installed, and never for a shell that was asked for', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  const opened = fakeProcesses(tool)
  const open = tool.sandbox.openProcess!
  let code = 'ENOENT'
  tool.sandbox.openProcess = async (request) => {
    if (request.argv[0] === 'bash') throw Object.assign(new Error('spawn bash'), { code })
    return open(request)
  }
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  try {
    await jobs.start('echo ok', tool.cwd, call('model'))
    await jobs.run(tool, 'echo ok', 1000)
    expect(opened.map((process) => process.argv)).toEqual([
      ['sh', '-s'],
      ['sh', '-c', 'echo ok'],
    ])
    expect(opened[0]?.script).toContain("eval 'echo ok' </dev/null")
    await expect(jobs.start('echo ok', tool.cwd, call('named'), 'bash')).rejects.toMatchObject({ code })
    // Any other failure may have started the command, so it is not started a second time.
    code = 'EACCES'
    await expect(jobs.start('echo ok', tool.cwd, call('refused'))).rejects.toMatchObject({ code })
    await expect(jobs.run(tool, 'echo ok', 1000)).rejects.toMatchObject({ code })
    expect(opened).toHaveLength(2)
  } finally {
    await jobs.dispose()
  }
})

it.each<[string, Partial<ProcessExit>, string, string | undefined, boolean]>([
  ['simply ends', {}, '', undefined, false],
  ['prints more than is captured', {}, 'x'.repeat(5 * 1024 * 1024), undefined, true],
  ['leaves its output held by another process', { detachedOutput: true }, '', undefined, true],
  ['is refused something by the sandbox', { sandboxDenial: 'permission' }, '', undefined, true],
  ['runs in PowerShell', {}, '', 'pwsh', true],
])('decides whether a query that exits 1 has failed: it %s', async (_name, exit, output, shell, failed) => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  let listener: (chunk: ProcessOutput) => void = () => {}
  tool.sandbox.openProcess = async () => ({
    enforcement: { level: 'none', scope: [] },
    exited: new Promise<ProcessExit>((done) =>
      setTimeout(() => {
        if (output) listener({ stream: 'stdout', text: output })
        done({ code: 1, ...exit })
      }, 0),
    ),
    onOutput: (fn) => {
      listener = fn
      return () => {}
    },
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => {},
  })
  try {
    const args = { command: 'diff a b', persistent: false, ...(shell ? { shell: shell as 'pwsh' } : {}) }
    const result = await runShellJob(jobs, args, tool)
    expect(result.isError === true).toBe(failed)
    expect(JSON.stringify(result.content).includes('Command failed')).toBe(failed)
    expect(result.details).toMatchObject({ exitCode: 1 })
  } finally {
    await jobs.dispose()
  }
})

const listCwd = resolve('/work/proj')
const listNow = 1_000_000
const facts = ({
  view,
  ...over
}: Partial<Omit<JobFacts, 'view'>> & { view?: Partial<ShellJobView> } = {}) => {
  const running = view?.status === 'running'
  return {
    view: {
      id: 'job-1',
      owner: 'agent',
      ownerSessionId: 's',
      kind: 'shell',
      command: 'make test',
      cwd: listCwd,
      status: 'completed',
      code: running ? null : 0,
      stdout: '',
      stderr: '',
      truncated: false,
      ...view,
    },
    alive: running,
    readOnly: false,
    shownInline: false,
    startedAt: listNow - 260_000,
    ...(running ? {} : { endedAt: listNow - 1000 }),
    ...over,
  } satisfies JobFacts
}

it.each<[string, JobFacts, string]>([
  ['a running command', facts({ view: { status: 'running' } }), 'job-1 running 4m20s make test'],
  ['a failed command', facts({ view: { status: 'failed', code: 2 } }), 'job-1 failed exit=2 make test'],
  // -1 is the registry's unknown code, so it is not shown as an exit code.
  ['a stopped command', facts({ view: { status: 'killed', code: -1 } }), 'job-1 killed make test'],
  [
    'a persistent shell',
    facts({ view: { kind: 'shell-session', status: 'running', command: 'bash' } }),
    'job-1 shell-session running 4m20s bash',
  ],
  [
    'a terminal',
    facts({ view: { kind: 'pty', status: 'running', command: 'python3' } }),
    'job-1 pty running 4m20s python3',
  ],
  [
    'a command in a subdirectory',
    facts({ view: { cwd: resolve(listCwd, 'web'), command: 'npm test' } }),
    'job-1 completed exit=0 in web npm test',
  ],
  // `shell` passes a relative cwd on as it was given.
  [
    'a command given a relative directory',
    facts({ view: { cwd: 'web', command: 'npm test' } }),
    'job-1 completed exit=0 in web npm test',
  ],
  [
    'a command outside the session directory',
    facts({ view: { cwd: resolve('/work/other'), command: 'npm test' } }),
    `job-1 completed exit=0 in ${resolve('/work/other')} npm test`,
  ],
  [
    'a command that ended before the processes it backgrounded',
    facts({ view: { status: 'running', foregroundCode: 0, command: 'sleep 30 & echo ok' } }),
    'job-1 running 4m20s (command ended exit=0, its background processes still run) sleep 30 & echo ok',
  ],
  [
    'a descendant that cannot be stopped from here',
    facts({
      view: { kind: 'child', status: 'running', command: 'agent', childLabel: 'review the  diff' },
      readOnly: true,
    }),
    'job-1 child running 4m20s (view only) review the diff',
  ],
  // Only a job the user started says so; the model's own jobs carry no mark.
  [
    'a terminal the user opened',
    facts({ view: { owner: 'human', kind: 'pty', status: 'running', command: 'bash' } }),
    'job-1 pty running 4m20s (opened by the user) bash',
  ],
  // An idle child waits for its next turn: it has neither ended nor been running since it started.
  [
    'an idle child',
    facts({ view: { kind: 'child', command: 'agent', childStatus: 'idle' }, alive: true }),
    'job-1 child idle agent',
  ],
  ['a multi-line command', facts({ view: { command: 'a\n  b\tc' } }), 'job-1 completed exit=0 a b c'],
  [
    'a user command with a credential longer than the preview',
    facts({ view: { owner: 'human', command: 'password=' + 'x'.repeat(150) + ' serve' } }),
    'job-1 completed exit=0 (opened by the user) password=[REDACTED] serve',
  ],
  [
    'a long command',
    facts({ view: { command: 'x'.repeat(121) } }),
    `job-1 completed exit=0 ${'x'.repeat(120)}…`,
  ],
  [
    'a 120-character command',
    facts({ view: { command: '😀'.repeat(120) } }),
    `job-1 completed exit=0 ${'😀'.repeat(120)}`,
  ],
])('writes %s on one line', (_name, job, line) => {
  expect(jobLine(job, listCwd, listNow)).toBe(line)
})

it('lists every job still in use and the five that finished last', () => {
  const text = (jobs: JobFacts[]) => jobListText(jobs, listCwd, listNow)
  expect(text([])).toBe('No jobs.')
  // Registered in one order, finished in another.
  const finished = [7, 2, 11, 4, 0, 9, 1, 12, 3, 10, 5, 8].map((at) =>
    facts({ view: { id: `end-${at}` }, endedAt: at }),
  )
  const server = facts({ view: { id: 'server', status: 'running', command: 'serve' } })
  // Its processes may still run although the job has an exit code; it needs another job_kill.
  const unclean = facts({ view: { id: 'unclean', status: 'failed', code: 1 }, alive: true, endedAt: 0 })
  expect(text([server, ...finished, unclean])).toBe(
    [
      'server running 4m20s serve',
      'unclean failed exit=1 make test',
      'end-8 completed exit=0 make test',
      'end-9 completed exit=0 make test',
      'end-10 completed exit=0 make test',
      'end-11 completed exit=0 make test',
      'end-12 completed exit=0 make test',
      '7 other finished jobs not listed; job_output still reads them by id.',
    ].join('\n'),
  )
})

it('lists background jobs and only counts the foreground commands whose results were returned', async () => {
  // Every reading of the clock is later than the one before, so jobs end in a known order.
  let clock = listNow
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock++)
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: listCwd, sessionKey: 'listing' })
  const opened = fakeProcesses(tool)
  const [list, output, kill] = createJobTools(jobs)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  const foreground = async (command: string) => {
    const before = opened.length
    const result = runShellJob(jobs, { command, persistent: false }, call(command))
    await vi.waitFor(() => expect(opened).toHaveLength(before + 1))
    await opened.at(-1)!.end(0)
    await result
  }
  const listed = async () => ((await list!.execute({}, tool)).content[0] as { text: string }).text
  try {
    expect(await listed()).toBe('No jobs.')
    await foreground('ls 1')
    expect(await listed()).toBe('1 other finished job not listed; job_output still reads it by id.')
    const expanded = await list!.execute({ includeHistory: true }, tool)
    expect((expanded.content[0] as { text: string }).text).toContain('completed exit=0 ls 1')
    expect(await listed()).toBe('1 other finished job not listed; job_output still reads it by id.')
    const build = await jobs.start('make build', tool.cwd, call('build'))
    const tests = await jobs.start('make check', tool.cwd, call('tests'))
    const server = await jobs.start('serve', tool.cwd, call('server'))
    await opened[2]!.end(1)
    await opened[1]!.end(0)
    // Reading a finished job or stopping one does not make it a foreground command.
    await output!.execute({ jobId: tests.id }, tool)
    await kill!.execute({ jobId: server.id }, tool)
    for (const n of [2, 3, 4, 5]) await foreground(`ls ${n}`)
    const timedOut = await runShellJob(
      jobs,
      { command: 'sleep 9', persistent: false, timeoutMs: 1 },
      call('timeout'),
    )
    expect(timedOut.details).toMatchObject({ code: 'SHELL_TIMEOUT' })
    const background = [
      `${tests.id} failed exit=1 make check`,
      `${build.id} completed exit=0 make build`,
      `${server.id} killed serve`,
    ]
    const counted = '6 other finished jobs not listed; job_output still reads them by id.'
    expect(await listed()).toBe([...background, counted].join('\n'))
    // A command moved to the background at its timeout is a background job, running or finished.
    const moved = await runShellJob(
      jobs,
      { command: 'make slow', persistent: false, timeoutMs: 1, timeoutToBackground: true },
      call('moved'),
    )
    const movedId = (moved.details as { jobId: string }).jobId
    expect((await listed()).split('\n')[0]).toMatch(new RegExp(`^${movedId} running 0m\\d\\ds make slow$`))
    await opened.at(-1)!.end(0)
    expect(await listed()).toBe([...background, `${movedId} completed exit=0 make slow`, counted].join('\n'))
    Object.assign(tool.tools, { availability: () => ({ status: 'unavailable' }) })
    expect((await listed()).split('\n').at(-1)).toBe('6 other finished jobs not listed.')
  } finally {
    now.mockRestore()
    await jobs.dispose()
  }
})

it('keeps every job and field in the structured list', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: listCwd, sessionKey: 'structured' })
  const opened = fakeProcesses(tool)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  const receipt = (job: ShellJobView, over: object) => ({
    jobId: job.id,
    pid: null,
    status: 'completed',
    terminalStatus: 'completed',
    workerAlive: false,
    exitCode: 0,
    signal: null,
    progressSamples: [],
    ...over,
  })
  try {
    const started: ShellJobView[] = []
    for (let n = 0; n < 9; n++) started.push(await jobs.start(`make ${n}`, tool.cwd, call(`${n}`)))
    for (let n = 0; n < 7; n++) await opened[n]!.end(n === 3 ? 2 : 0)
    await jobs.kill(tool, started[7]!.id)
    const [list] = createJobTools(jobs)
    const brief = await list!.execute({}, tool)
    const expanded = await list!.execute({ includeHistory: true }, tool)
    const first = started[0]!.id
    expect((brief.content[0] as { text: string }).text).not.toContain(first)
    expect((expanded.content[0] as { text: string }).text).toContain(first)
    expect((expanded.content[0] as { text: string }).text.split('\n')).toHaveLength(started.length)
    expect(expanded.structured).toEqual(brief.structured)
    expect(brief.structured).toEqual({
      jobs: started.map((job, n) =>
        receipt(
          job,
          n === 3
            ? { status: 'failed', terminalStatus: 'failed', exitCode: 2 }
            : n === 7
              ? { status: 'killed', terminalStatus: 'killed', exitCode: null }
              : n === 8
                ? { status: 'running', terminalStatus: null, workerAlive: true, exitCode: null }
                : {},
        ),
      ),
    })
  } finally {
    await jobs.dispose()
  }
})

// query-optimize: jobs an unattended run started kept running after its answer and slowed whatever
// ran next. Nobody tells a server the task needs from a leftover reliably, so the model is shown
// what is still running, once, and decides; an attended turn is left alone.
it('lists the jobs an unattended turn leaves running before it ends, once', async () => {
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
    const server = await jobs.start('python3 -m http.server 8080', tool.cwd, tool)
    expect(await hooks.turn_stopping(stopping, at(false))).toEqual({ action: 'stop' })
    const listed = await hooks.turn_stopping(stopping, at(true))
    expect(listed).toMatchObject({ action: 'continue' })
    const note = (listed as { note: string }).note
    expect(note).toContain(`${server.id} (python3 -m http.server 8080)`)
    // These processes have no way to be let go of, so the job ends with the session.
    expect(note).toContain('will be stopped when this session closes')
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
    // A job that already ended is not listed.
    Object.assign(tool.session, { toolUseId: 'second' })
    const done = await jobs.start('true', tool.cwd, tool)
    await createJobTools(jobs)[2]!.execute({ jobId: done.id }, tool)
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
  } finally {
    await jobs.dispose()
  }
})

// A long build ran in the background; its end reached the model 20 minutes late, beside ten
// commands whose end the model had already read in their own results. Now the notice is due at the
// next request, and only for a job no tool result has shown ended.
it('announces each ended job once, and never one whose end a tool result already showed', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'notices' })
  const ends: Array<(code: number) => Promise<void>> = []
  tool.sandbox.openProcess = async () => {
    let exit!: (value: import('@agnes/extension-api').ProcessExit) => void
    const exited = new Promise<import('@agnes/extension-api').ProcessExit>((done) => {
      exit = done
    })
    ends.push(async (code) => {
      exit({ code })
      await new Promise((settled) => setTimeout(settled, 0))
    })
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: () => () => {},
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close: async () => exit({ code: -1 }),
    }
  }
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  const hooks = jobHooks(jobs)
  const context = (session = tool.session) =>
    hooks.context({} as never, { session, signal: tool.signal } as unknown as HookContext)
  const notice = (text: string) => ({
    refreshOnRequest: true,
    sections: [{ id: 'jobs:completed', order: 117, content: text, delivery: 'live-note' }],
  })
  const [, output, kill] = createJobTools(jobs)
  try {
    // Asked on every request; with nothing ended it contributes nothing.
    expect(await context()).toEqual({ refreshOnRequest: true })
    const build = await jobs.start('make world', tool.cwd, call('build'))
    const tests = await jobs.start('make check', tool.cwd, call('tests'))
    const server = await jobs.start('serve', tool.cwd, call('server'))
    const lint = await jobs.start('make lint', tool.cwd, call('lint'))
    expect(await context()).toEqual({ refreshOnRequest: true })
    await ends[0]!(0)
    expect(await context()).toEqual(notice(`Jobs completed: ${build.id}: completed (exit 0)`))
    // Unchanged until another job ends, so the live note is not sent again.
    expect(await context()).toEqual(notice(`Jobs completed: ${build.id}: completed (exit 0)`))
    // The model read how these ended: job_output on a finished job, job_kill, a foreground command.
    await ends[1]!(1)
    expect(JSON.stringify(await output!.execute({ jobId: tests.id }, tool))).toContain('[failed; exit 1]')
    await kill!.execute({ jobId: server.id }, tool)
    const foreground = runShellJob(jobs, { command: 'ls', persistent: false }, call('ls'))
    await new Promise((settled) => setTimeout(settled, 0))
    await ends[4]!(0)
    expect((await foreground).details).toMatchObject({ status: 'completed', code: 0 })
    expect(await context()).toEqual(notice(`Jobs completed: ${build.id}: completed (exit 0)`))
    await ends[3]!(2)
    expect(await context()).toEqual(notice(`Jobs completed: ${lint.id}: failed (exit 2)`))
    // Another lane of the session owns none of these.
    expect(await context({ ...tool.session, lane: 'other' })).toEqual({ refreshOnRequest: true })
  } finally {
    await jobs.dispose()
  }
})

// A job that ended while the model wrote its last message had no next request to be announced in, so
// an unattended run answered without its result.
it('tells an unattended turn about to end which jobs ended since its last request, each once', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'ended' })
  const opened = fakeProcesses(tool)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  const hooks = jobHooks(jobs)
  const at = (unattended: boolean) =>
    ({
      session: tool.session,
      signal: tool.signal,
      ...(unattended ? { unattended } : {}),
    }) as unknown as HookContext
  const stop = (unattended = true) =>
    hooks.turn_stopping({ turn: 1, step: 4, proposedReason: 'completed' }, at(unattended))
  const read = createJobTools(jobs)[1]!
  try {
    const started: ShellJobView[] = []
    for (let n = 0; n < 6; n++) started.push(await jobs.start(`make ${n}`, tool.cwd, call(`${n}`)))
    const ids = started.map((job) => job.id)
    // The jobs still running are listed first, so that only ended ones are left to report.
    expect(await stop()).toMatchObject({ action: 'continue' })
    expect(await stop()).toEqual({ action: 'stop' })
    await opened[0]!.end(1)
    expect(await stop()).toEqual({
      action: 'continue',
      note: `Before you finish: this background job has ended since your last request: ${ids[0]}: failed (exit 1). Read its output with job_output if your answer depends on it.`,
    })
    expect(await stop()).toEqual({ action: 'stop' })
    // Nor does the next request repeat it.
    expect(await hooks.context({} as never, at(true))).toEqual({ refreshOnRequest: true })
    await opened[1]!.end(0)
    await opened[2]!.end(2)
    expect(await stop()).toEqual({
      action: 'continue',
      note: `Before you finish: these background jobs have ended since your last request: ${ids[1]}: completed (exit 0), ${ids[2]}: failed (exit 2). Read their output with job_output if your answer depends on it.`,
    })
    // Announced with a request, or read by the model: it knows.
    await opened[3]!.end(0)
    expect(JSON.stringify(await hooks.context({} as never, at(true)))).toContain(ids[3])
    await opened[4]!.end(0)
    await read.execute({ jobId: ids[4]! }, tool)
    expect(await stop()).toEqual({ action: 'stop' })
    // An attended turn ends as before, and the next request still announces the job.
    await opened[5]!.end(0)
    expect(await stop(false)).toEqual({ action: 'stop' })
    expect(JSON.stringify(await hooks.context({} as never, at(false)))).toContain(ids[5])
  } finally {
    await jobs.dispose()
  }
})

it('leaves a terminal the user opened to the next request when an unattended turn ends', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'human' })
  const opened = fakeProcesses(tool)
  const hooks = jobHooks(jobs)
  const at = { session: tool.session, signal: tool.signal, unattended: true } as unknown as HookContext
  try {
    const terminal = await jobs.openTerminal(tool, 'bash', tool.cwd, undefined, true, 'human')
    await opened[0]!.end(0)
    expect(await hooks.turn_stopping({ turn: 1, step: 1, proposedReason: 'completed' }, at)).toEqual({
      action: 'stop',
    })
    expect(jobs.announceCompletions(tool).map((job) => job.id)).toEqual([terminal.id])
  } finally {
    await jobs.dispose()
  }
})

it.each([
  ['offered', true],
  ['discoverable', false],
  [undefined, true],
] as const)('names job_output for an ended job when the session has it as %s: %s', async (status, named) => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'offers' })
  const opened = fakeProcesses(tool)
  if (status) Object.assign(tool.tools, { availability: () => ({ status }) })
  const at = { session: tool.session, signal: tool.signal, unattended: true } as unknown as HookContext
  try {
    const { details } = await runShellJob(
      jobs,
      { command: 'make', background: true, persistent: false },
      tool,
    )
    await opened[0]!.end(0)
    const stopped = await jobHooks(jobs).turn_stopping({ turn: 1, step: 1, proposedReason: 'completed' }, at)
    expect(stopped).toEqual({
      action: 'continue',
      note: `Before you finish: this background job has ended since your last request: ${(details as { jobId: string }).jobId}: completed (exit 0).${named ? ' Read its output with job_output if your answer depends on it.' : ''}`,
    })
  } finally {
    await jobs.dispose()
  }
})

it('job tools load eagerly while pty tools stay auto-deferred', () => {
  const jobs = new ShellJobs()
  expect(createJobTools(jobs).map((t) => [t.name, t.meta.deferLoading])).toEqual([
    ['job_list', false],
    ['job_output', false],
    ['job_kill', false],
  ])
  const pty = createPtyTools(jobs)
  expect(pty.length).toBeGreaterThan(0)
  for (const tool of pty) expect(tool.meta.deferLoading).toBe('auto')
})

it('preserves child status semantics in syncChildren without per-child collect fan-out', async () => {
  const jobs = new ShellJobs()
  const tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'children-sync' })
  const collect = vi.fn(async (id: string) => ({ status: 'running' as const, text: `body:${id}` }))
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
  const subagent = {
    list: async () => listings,
    collect,
    cancel: async () => undefined,
  } as unknown as import('@agnes/extension-api').ToolContext['subagent']
  try {
    await jobs.syncChildren({ session: tool.session, cwd: tool.cwd, subagent })
    expect(collect).not.toHaveBeenCalled()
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
    const inUse = () =>
      jobs
        .listFacts(tool)
        .filter((job) => job.alive)
        .map((job) => job.view.id)
    expect(inUse()).toEqual(['child:c-wait', 'child:c-pause', 'child:c-disc', 'child:c-stop', 'child:c-idle'])
    // Selecting a single child reads only that child's text on demand.
    await jobs.syncChildren({ session: tool.session, cwd: tool.cwd, subagent }, undefined, 'child:c-wait')
    expect(collect).toHaveBeenCalledTimes(1)
    expect(collect).toHaveBeenCalledWith('c-wait', { wait: false })
    expect(jobs.output(tool, 'child:c-wait').stdout).toContain('body:c-wait')
    // Closing an idle resident settles terminal code (-1), completions and waiters consistently without duplicates.
    listings = [
      { id: 'c-idle', providerId: 'in-process', status: 'cancelled', continuable: false },
      { id: 'c-pause', providerId: 'in-process', status: 'failed', continuable: false },
    ]
    await jobs.syncChildren({ session: tool.session, cwd: tool.cwd, subagent })
    expect(jobs.list(tool).find((row) => row.id === 'child:c-idle')).toMatchObject({
      status: 'killed',
      code: -1,
      childStatus: 'cancelled',
    })
    expect(inUse()).toEqual([])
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
    await jobs.syncChildren({ session: tool.session, cwd: tool.cwd, subagent })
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

it('keeps a caught-up cursor contiguous when its previously consumed output is evicted', async () => {
  const { OutputCapture } = await import('../src/output-capture.js')
  const { OutputCursors, outputPosition } = await import('../src/output-cursor.js')
  const window = new OutputCapture(),
    cursors = new OutputCursors(),
    position = outputPosition()
  const view = { stdout: '', stderr: '', truncated: false } as Parameters<typeof window.append>[0]
  const append = (text: string) => window.append(view, position, { stream: 'stdout', text })
  append('x'.repeat(3 * 1024 * 1024))
  const caught = cursors.read(
    'owner',
    'job',
    position,
    window.tail(view, 'stdout'),
    window.tail(view, 'stderr'),
  ).cursor
  for (const part of ['ne', 'x', 't', '🐋']) append(part)
  expect(
    cursors.read('owner', 'job', position, window.tail(view, 'stdout'), window.tail(view, 'stderr'), caught),
  ).toMatchObject({
    gap: false,
    stdout: 'next🐋',
  })
})

// The truncation notice in figures, for machine readers: the numbers the notice gives, what was
// shown, and the stored copy. A job that hit its capture limit stored only what it captured, and the
// notice no longer calls that the full output.
it.each(['fits', 'cut', 'stdout', 'stderr', 'both'])('reports shell output truncation: %s', async (name) => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: `truncation-${name}` })
  const limits = { stdout: 3 * 1024 * 1024, stderr: 1024 * 1024 }
  const clipped = (stream: 'stdout' | 'stderr') => stream === name || name === 'both'
  // The capture keeps the first half of a stream's limit, so its cut lands inside `nonce=partial-value`.
  const output = (stream: 'stdout' | 'stderr') => {
    const lines = `\nfirst=${stream}\nnonce=part`
    const kept = `${stream} HEAD${'a'.repeat(limits[stream] / 2 - `${stream} HEAD${lines}`.length)}${lines}`
    return `${kept}ial-value${stream} MIDDLE${'z'.repeat(limits[stream] / 2)}${stream} TAIL`
  }
  const stdout = name === 'cut' ? 'line of output\n'.repeat(8000) : 'hello\n'
  tool.sandbox.openProcess = async () => {
    let exit!: (value: import('@agnes/extension-api').ProcessExit) => void
    const exited = new Promise<import('@agnes/extension-api').ProcessExit>((resolve) => {
      exit = resolve
    })
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: (listener) => {
        setTimeout(() => {
          listener({ stream: 'stdout', text: clipped('stdout') ? output('stdout') : stdout })
          if (clipped('stderr')) listener({ stream: 'stderr', text: output('stderr') })
          exit({ code: 0 })
        }, 0)
        return () => {}
      },
      write: async () => {},
      resize: async () => {},
      signal: async () => {},
      close: async () => exit({ code: -1 }),
    }
  }
  try {
    const result = await runShellJob(jobs, { command: 'produce', persistent: false }, tool)
    const structured = result.structured as Record<string, unknown>
    expect(structured).toMatchObject({ jobId: expect.any(String), status: 'completed' })
    const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
    if (name === 'fits') {
      expect(structured.truncation).toBeUndefined()
      return
    }
    const note = /\n\[truncated: (\d+) bytes, (\d+) lines;[^\n]*\]\n/.exec(text)
    if (!note) throw new Error('missing truncation notice')
    const bytes = (value: string) => new TextEncoder().encode(value).length
    const lines = (value: string) => (value === '' ? 0 : value.split('\n').length)
    const head = text.slice(0, note.index),
      tail = text.slice(note.index + note[0].length)
    const ref = storedRef(result)
    expect(structured.truncation).toEqual({
      totalBytes: Number(note[1]),
      totalLines: Number(note[2]),
      shownBytes: bytes(head) + bytes(tail),
      shownLines: lines(head) + lines(tail),
      storedBytes: ref.size,
      uri: `artifact://${ref.sha256}?size=${ref.size}`,
      ...(name === 'cut'
        ? {}
        : {
            captureLimitBytes:
              (clipped('stdout') ? limits.stdout : 0) + (clipped('stderr') ? limits.stderr : 0),
            capture: {
              kind: 'prefix-tail',
              ...(clipped('stdout') ? { stdoutLimitBytes: limits.stdout } : {}),
              ...(clipped('stderr') ? { stderrLimitBytes: limits.stderr } : {}),
            },
          }),
    })
    // The stored copy is the whole result text the guard was handed.
    expect(ref.size).toBe(Number(note[1]))
    if (name === 'cut') {
      expect(note[0]).toContain('full output stored at artifact://')
      return
    }
    const stored = new TextDecoder().decode(await tool.artifacts.get(ref))
    const page = await createJobTools(jobs)[1]!.execute({ jobId: String(structured.jobId) }, tool)
    const slice = new TextDecoder().decode(await tool.artifacts.get(storedRef(page)))
    expect(page.structured).toMatchObject({
      truncation: {
        cursorSlice: {
          stdoutBytes: clipped('stdout') ? limits.stdout / 2 : Buffer.byteLength('hello\n'),
          stderrBytes: clipped('stderr') ? limits.stderr / 2 : 0,
        },
      },
    })
    expect(note[0]).toContain('prefix and rolling tail')
    for (const stream of ['stdout', 'stderr'] as const) {
      if (!clipped(stream)) continue
      expect(note[0]).toContain(`${stream} ${limits[stream]} bytes`)
      expect(stored).toContain(`${stream} HEAD`)
      expect(stored).not.toContain(`${stream} MIDDLE`)
      expect(stored).toContain(`${stream} TAIL`)
      expect(stored).toContain(
        `\nfirst=${stream}\n[Incomplete captured line] nonce=part\n[output omitted]\n[Incomplete captured line] z`,
      )
      expect(slice).not.toContain(`${stream} HEAD`)
      expect(slice).toContain(`${stream} TAIL`)
    }
    expect(stored).not.toContain('partial-value')
  } finally {
    await jobs.dispose()
  }
})

it.each([126, 127, 128])('admits both persistent shell slots atomically with %i occupied', async (count) => {
  const jobs = new ShellJobs()
  const ctx = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'admission' })
  let launches = 0
  ctx.sandbox.openProcess = async () => {
    launches++
    let finish!: (exit: { code: number }) => void
    const exited = new Promise<{ code: number }>((resolve) => {
      finish = resolve
    })
    return {
      enforcement: { level: 'none', scope: [] },
      resize: async () => {},
      signal: async () => {},
      exited,
      write: async () => {},
      onOutput: () => () => {},
      close: async () => finish({ code: 0 }),
    }
  }
  try {
    for (let i = 0; i < count; i++) {
      Object.assign(ctx.session, { toolUseId: String(i) })
      await jobs.start('fixture', ctx.cwd, ctx)
    }
    Object.assign(ctx.session, { toolUseId: 'foreground' })
    const start = jobs.startPersistent('printf done', undefined, ctx)
    if (count === 126) await expect(start).resolves.toMatchObject({ kind: 'shell' })
    else await expect(start).rejects.toThrow('session job limit')
    expect(jobs.list(ctx)).toHaveLength(count === 126 ? 128 : count)
    expect(jobs.list(ctx).filter((job) => job.kind === 'shell-session')).toHaveLength(count === 126 ? 1 : 0)
    if (count === 128) {
      Object.assign(ctx.session, { toolUseId: 'rejected-background' })
      await expect(jobs.start('unused', ctx.cwd, ctx)).rejects.toThrow('session job limit')
      expect(launches).toBe(count)
    }
  } finally {
    await jobs.dispose()
  }
})
