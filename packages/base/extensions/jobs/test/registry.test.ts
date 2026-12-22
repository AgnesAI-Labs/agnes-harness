import { resolve } from 'node:path'
import { ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, readTool, textTurn, toolTurn } from '@agnes/core/testkit'
import type { HookContext, ServiceContext, ToolResult } from '@agnes/extension-api'
import { validateMethod } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createJobTools, jobHooks } from '../src/index.js'
import * as pressure from '../src/memory-pressure.js'
import { createPtyTools } from '../src/pty-tools.js'
import { SHELL_IDLE_MS, ShellJobs, TERMINAL_IDLE_MS } from '../src/registry.js'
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
  const job = await jobs.start('server', ctx.cwd, ctx)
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
    expect(procs[0]).toMatchObject({ argv: ['sh', '-c', 'ls -la'], cwd: tool.cwd })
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
  const opened: { argv: readonly string[]; script: string; closed: boolean; released: boolean }[] = []
  tool.sandbox.openProcess = async (request) => {
    let end!: () => void
    const exited = new Promise<{ code: number }>((resolve) => {
      end = () => resolve({ code: 0 })
    })
    const record = { argv: request.argv, script: '', closed: false, released: false }
    opened.push(record)
    return {
      enforcement: { level: 'none', scope: [] },
      exited,
      onOutput: () => () => {},
      write: async (script) => {
        record.script += script
      },
      release: async () => {
        record.released = true
        end()
      },
      resize: async () => {},
      signal: async () => {},
      close: async () => {
        record.closed = true
        end()
      },
    }
  }
  return opened
}

it('reads memory events only for the current finite v2 cgroup', () => {
  const sample = (path: string, events: string, max = '134217728') =>
    pressure.memorySource((file) => {
      if (file === '/proc/self/cgroup') return path
      if (file === '/sys/fs/cgroup/scope/memory.max') return max
      if (file === '/sys/fs/cgroup/scope/memory.events') return events
      if (file === '/sys/fs/cgroup/memory.max') return '1024'
      if (file === '/sys/fs/cgroup/memory.events') return 'oom_kill 91'
    })
  expect(sample('0::/', '')?.read()).toBe(91)
  expect(sample('4:cpu:/x\n0::/scope', 'oom 5\noom_kill 3\noom_group_kill 1')?.read()).toBe(3)
  expect(sample('0::/scope', 'oom_kill 1', 'max')).toBeUndefined()
  expect(sample('0::/scope', 'oom_kill 4x')?.read()).toBeUndefined()
  expect(sample('0::/../scope', 'oom_kill 1')).toBeUndefined()
  expect(sample('0::/scope/child', 'oom_kill 1')).toBeUndefined()
  expect(sample('1:memory:/scope', 'oom_kill 1')).toBeUndefined()
})

it('ignores historical kills, handles counter resets and reports each new increase once', () => {
  let count: number | undefined = 7
  const tracker = new pressure.MemoryPressure(1, { limit: 1024 ** 3, read: () => count })
  expect(tracker.notice()).toBeUndefined()
  count = 9
  expect(tracker.notice()).toContain('2 new OOM')
  expect(tracker.notice()).toBeUndefined()
  count = undefined
  expect(tracker.notice()).toBeUndefined()
  count = 0
  expect(tracker.notice()).toBeUndefined()
  count = 1
  expect(tracker.notice()).toContain('1 new OOM')
})

it('keeps pending memory events within the running turn and lane', async () => {
  const jobs = new ShellJobs()
  const hooks = jobHooks(jobs)
  let count = 0
  const source = vi.spyOn(pressure, 'memorySource').mockReturnValue({ limit: 1024 ** 3, read: () => count })
  const ctx = {
    ...fakeToolContext(),
    replayed: false,
    unattended: true,
    [Symbol.for('agnes.context.observeMemory.v1')]: true,
  }
  const payload = { sections: [], surfaceDigest: { nodes: 0, tokensEstimate: 0 }, getSurface: () => [] }
  try {
    jobs.monitorMemory(ctx)
    count++
    expect(await hooks.context(payload, { ...ctx, session: { ...ctx.session, lane: 'other' } })).toEqual({
      refreshOnRequest: true,
    })
    expect(await hooks.context(payload, { ...ctx, unattended: false })).toEqual({ refreshOnRequest: true })
    expect(JSON.stringify(await hooks.context(payload, ctx))).toContain('1 new OOM')
    await hooks.turn_end({ turn: 1, endSeq: 10, reason: 'completed' }, ctx)
    count++
    expect(await hooks.context(payload, ctx)).toEqual({ refreshOnRequest: true })
  } finally {
    source.mockRestore()
    await jobs.dispose()
  }
})

it.each(['deadline', 'close', 'cancel', 'ordinary', 'persistent'])(
  'observes memory pressure without losing shell ownership: %s',
  async (scenario) => {
    vi.useFakeTimers()
    const jobs = new ShellJobs()
    const tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'memory' })
    const controller = new AbortController()
    const opened = fakeProcesses(tool)
    const ctx = {
      ...tool,
      signal: controller.signal,
      [Symbol.for('agnes.context.observeMemory.v1')]: scenario !== 'ordinary',
    }
    let count = 4
    const source = vi.spyOn(pressure, 'memorySource').mockReturnValue({ limit: 134217728, read: () => count })
    try {
      const promise = runShellJob(
        jobs,
        { command: 'compute', persistent: scenario === 'persistent', timeoutMs: 20000 },
        ctx,
      )
      let settled = false
      void promise.then(() => {
        settled = true
      })
      await vi.advanceTimersByTimeAsync(2000)
      count++
      await vi.advanceTimersByTimeAsync(5000)
      expect(settled).toBe(false)
      if (scenario === 'cancel') {
        controller.abort()
        await vi.advanceTimersByTimeAsync(0)
        expect(opened[0]?.closed).toBe(true)
        await promise
        return
      }
      await vi.advanceTimersByTimeAsync(1000)
      if (scenario === 'ordinary') {
        expect(settled).toBe(false)
        await vi.advanceTimersByTimeAsync(12000)
        expect(await promise).toMatchObject({ timedOut: true, exitCode: 124 })
        return
      }
      expect(settled).toBe(true)
      const result = await promise
      expect(JSON.stringify(result.content)).toContain('OOM')
      expect(result).toMatchObject({ exitCode: null, timedOut: false })
      const running = jobs.list(ctx).find((j) => j.kind === 'shell')
      expect(running?.status).toBe('running')
      expect(opened[0]?.closed).toBe(false)
      if (scenario === 'close') {
        await jobHooks(jobs).turn_stopping(
          { turn: 1, step: 1, proposedReason: 'completed' },
          { ...ctx, replayed: false, unattended: true },
        )
        await jobs.closeSession(ctx.session.key, ctx.session.lane, { releaseKept: true })
        expect(opened[0]?.released).toBe(false)
      } else {
        if (scenario === 'persistent') {
          const next = { ...ctx, session: { ...ctx.session, toolUseId: 'next' } }
          const status = await jobs.startPersistent('check progress', undefined, next)
          expect(status.sessionId).not.toBe(running?.sessionId)
        }
        await vi.advanceTimersByTimeAsync(11999)
        expect(opened[0]?.closed).toBe(false)
        await vi.advanceTimersByTimeAsync(1)
        expect(jobs.list(ctx).find((j) => j.id === running?.id)?.status).toBe('killed')
        if (scenario === 'persistent') expect(opened[1]?.closed).toBe(false)
      }
      expect(opened[0]?.closed).toBe(true)
    } finally {
      await jobs.dispose()
      source.mockRestore()
      vi.useRealTimers()
    }
  },
)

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
    expect(opened.at(-1)?.argv).toEqual(['sh', '-s'])
    expect(opened.at(-1)?.script).toContain("eval 'npm init' </dev/null")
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
    expect(note).toContain('job_kill')
    expect(note).toContain('leave running')
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
    // A job that already ended is not listed.
    Object.assign(tool.session, { toolUseId: 'second' })
    const done = await jobs.start('true', tool.cwd, tool)
    await jobs.kill(tool, done.id)
    expect(await hooks.turn_stopping(stopping, at(true))).toEqual({ action: 'stop' })
    await hooks.context(
      {
        sections: [
          { id: 'shell-foreground', order: 125, source: '@agnes/code', content: 'Foreground only.' },
        ],
        surfaceDigest: { nodes: 0, tokensEstimate: 0 },
        getSurface: () => [],
      },
      at(true),
    )
    Object.assign(tool.session, { toolUseId: 'third' })
    const pending = await jobs.start('long-command', tool.cwd, tool)
    const reminder = await hooks.turn_stopping(stopping, at(true))
    expect(reminder).toMatchObject({ action: 'continue', note: expect.stringContaining(pending.id) })
    expect(JSON.stringify(reminder)).not.toContain('job_kill')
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
