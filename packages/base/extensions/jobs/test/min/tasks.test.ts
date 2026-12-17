import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { checkToolDef } from '@agnes/extension-api'
import { afterEach, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../../testkit/tool-context.js'
import { createStopTool, type StopChild } from '../../src/min/index.js'
import { runShellJob } from '../../src/min/shell.js'
import { minTasksFor, STOP_GRACE_MS } from '../../src/min/tasks.js'
import { ShellJobs } from '../../src/registry.js'
import { drivenProcesses, fakeProcesses, textOf } from './processes.js'

// The minimal-harness commands, background tasks and `stop`, over processes the test drives. The
// cases are the reference harness's own, read through this branch's task bookkeeping.

afterEach(() => vi.useRealTimers())

it('shows the model the reference stop tool: one id parameter and its description', () => {
  const stop = createStopTool(new ShellJobs())
  expect(checkToolDef(stop)).toEqual({ ok: true })
  expect(stop.name).toBe('stop')
  expect(stop.description).toBe(
    'Stop a background task: a command or a child agent. Returns what the task had produced so far. Stopping a task that has already ended is not an error.',
  )
  expect(stop.modelParameters).toBeUndefined()
  expect(JSON.stringify(stop.parameters)).toBe(
    '{"additionalProperties":false,"type":"object","properties":{"id":{"minLength":1,"description":"Task id, as returned when the task started.","type":"string"}},"required":["id"]}',
  )
  expect(stop.meta).toEqual({
    isReadOnly: false,
    isDestructive: true,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'idempotent',
    costHint: {},
    deferLoading: false,
    requiresApproval: 'never',
  })
})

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
    await runShellJob(minTasksFor(jobs), { command: 'serve', background: true }, ctx)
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
    await minTasksFor(jobs).dispose()
  }
})

it('falls back to sh for a model command where bash is not installed', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  const tasks = minTasksFor(jobs)
  const opened = fakeProcesses(tool)
  const open = tool.sandbox.openProcess!
  tool.sandbox.openProcess = async (request) => {
    if (request.argv[0] === 'bash') throw Object.assign(new Error('spawn bash ENOENT'), { code: 'ENOENT' })
    return open(request)
  }
  try {
    expect(tasks.shellName(tool, 'posix')).toBe('bash')
    await tasks.start('echo ok', tool)
    expect(opened.map((entry) => entry.argv)).toEqual([['sh', '-s']])
    expect(opened.at(-1)?.script).toContain("eval 'echo ok' </dev/null")
    // The session's later commands start under sh at once, and the model is told so.
    expect(tasks.shellName(tool, 'posix')).toBe('sh')
    Object.assign(tool.session, { toolUseId: 'second' })
    await tasks.start('echo again', tool)
    expect(opened.map((entry) => entry.argv)).toEqual([
      ['sh', '-s'],
      ['sh', '-s'],
    ])
  } finally {
    await tasks.dispose()
  }
})

it('runs a model command in bash from the workspace, input closed, one output stream, nothing that pages or prompts', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj') })
  const tasks = minTasksFor(jobs)
  const opened = fakeProcesses(tool)
  try {
    await tasks.start('npm init', tool)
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
    await tasks.dispose()
  }
})

it('adopts a repeated call instead of starting the command twice', async () => {
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'repeat' })
  const tasks = minTasksFor(jobs)
  const opened = fakeProcesses(tool)
  try {
    const first = await runShellJob(tasks, { command: 'sleep 30', background: true }, tool)
    expect(first.details).toMatchObject({ jobId: jobs.list(tool)[0]?.id, taskId: 't1', status: 'running' })
    const again = await runShellJob(tasks, { command: 'sleep 30', background: true }, tool)
    expect(again.details).toEqual(first.details)
    expect(opened).toHaveLength(1)
    await tasks.closeSession(tool.session.key)
    expect(jobs.list(tool)).toEqual([])
    expect(opened[0]?.closed).toBe(true)
  } finally {
    await tasks.dispose()
  }
})

it('writes each command its own output file, renames it for a task, and removes the files with the session', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agh-min-tasks-test-'))
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'logs' })
  const tasks = minTasksFor(jobs)
  tasks.logRoot = root
  const procs = drivenProcesses(tool)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  try {
    const started = await runShellJob(tasks, { command: 'make world', background: true }, call('build'))
    const log = tasks.findTask(tool, 't1')?.logPath as string
    expect(log.startsWith(root)).toBe(true)
    expect(log).toMatch(/tasks[\\/]t1\.log$/)
    expect(textOf(started)).toBe(
      `[background task t1 started. Its result will be delivered when it ends; do not wait or poll. Log: ${log}. To end it early: stop t1]`,
    )
    procs[0]!.emit('compiling\n')
    procs[0]!.emit('warning: unused\n', 'stderr')
    procs[0]!.emit('built\n')
    // The log can be read while the task runs, both streams in the order they arrived.
    expect(readFileSync(log, 'utf8')).toBe('compiling\nwarning: unused\nbuilt\n')
    // A command that is not a task keeps its numbered file.
    const foreground = runShellJob(tasks, { command: 'ls' }, call('ls'))
    await new Promise((settled) => setTimeout(settled, 0))
    procs[1]!.emit('a.txt\n')
    await procs[1]!.end(0)
    expect((await foreground).details).toMatchObject({ status: 'completed', exitCode: 0 })
    expect(readFileSync(join(dirname(log), 'c0002.log'), 'utf8')).toBe('a.txt\n')
    // The session's output files go with the session.
    await tasks.closeSession(tool.session.key)
    expect(existsSync(log)).toBe(false)
  } finally {
    await tasks.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

it('stop asks the process group to end, kills it after a grace period, and answers a second stop with the final state', async () => {
  vi.useFakeTimers()
  const jobs = new ShellJobs(),
    tool = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'stopping' })
  const tasks = minTasksFor(jobs)
  const procs = drivenProcesses(tool)
  const stop = createStopTool(jobs)
  const call = (toolUseId: string) => ({ ...tool, session: { ...tool.session, toolUseId } })
  try {
    await runShellJob(tasks, { command: 'pnpm dev', background: true }, call('a'))
    await runShellJob(tasks, { command: 'stubborn', background: true }, call('b'))
    await runShellJob(tasks, { command: 'true', background: true }, call('c'))
    // An unknown id lists what is still running.
    const unknown = await stop.execute({ id: 't9' }, tool)
    expect(unknown.isError).toBe(true)
    expect(unknown.details).toEqual({ code: 'TASK_NOT_FOUND' })
    expect(textOf(unknown)).toBe(
      'No task has the id "t9". Tasks still running: t1 (command: pnpm dev), t2 (command: stubborn), t3 (command: true).',
    )
    // A process that exits on the termination signal is not killed.
    procs[0]!.emit('ready on :3000\n')
    const first = await stop.execute({ id: 't1' }, tool)
    expect(first.isError).toBeUndefined()
    expect(textOf(first)).toMatch(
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
    // Stopping again, or stopping a task that ended by itself, reports the final state and is no error.
    const again = await stop.execute({ id: 't1' }, tool)
    expect(again.isError).toBeUndefined()
    expect(textOf(again)).toBe('t1 had already been stopped')
    void procs[2]!.end(0)
    await vi.advanceTimersByTimeAsync(0)
    const ended = await stop.execute({ id: 't3' }, tool)
    expect(ended.isError).toBeUndefined()
    expect(textOf(ended)).toBe('t3 had already exited with status 0')
    expect(textOf(await stop.execute({ id: 't9' }, tool))).toBe(
      'No task has the id "t9". No task is running.',
    )
    // A stopped task is not reported a second time; one that ended by itself still is.
    expect(tasks.reports(tool).map((task) => task.taskId)).toEqual(['t3'])
  } finally {
    vi.useRealTimers()
    await tasks.dispose()
  }
})

it('refuses a command once every job slot of the session holds a running one', async () => {
  const jobs = new ShellJobs()
  const tasks = minTasksFor(jobs)
  const ctx = fakeToolContext({ cwd: resolve('/work/proj'), sessionKey: 'admission' })
  const opened = fakeProcesses(ctx)
  try {
    for (let i = 0; i < 128; i++) {
      Object.assign(ctx.session, { toolUseId: String(i) })
      await tasks.start('fixture', ctx)
    }
    Object.assign(ctx.session, { toolUseId: 'rejected' })
    const refused = await runShellJob(tasks, { command: 'unused' }, ctx)
    expect(refused).toMatchObject({ isError: true, details: { code: 'SHELL_JOB_LIMIT' } })
    expect(textOf(refused)).toBe(
      'too many commands are running in this session, so the command did not start; stop a background task that is no longer needed, then run it again.',
    )
    expect(opened).toHaveLength(128)
  } finally {
    await tasks.dispose()
  }
})
