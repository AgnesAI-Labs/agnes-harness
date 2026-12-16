import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { SHELL_STDIN_SENTINEL } from '@agnes/extension-api'
import { beforeEach, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ start: vi.fn(), dispose: vi.fn() }))
vi.mock('@agnes/system-node/process-spawn', () => ({
  startWindowsJobProcess: mocks.start,
  mergeWindowsEnvironment: (...layers: object[]) => Object.assign({}, ...layers),
}))
vi.mock('../../src/adapters/powershell-file.js', () => ({
  preparePowerShellFile: (_: unknown, argv: string[]) => ({ argv, dispose: mocks.dispose }),
}))

import { createExec } from '../../src/adapters/exec.js'
import { openWindowsProcess } from '../../src/adapters/process-win32.js'

const options = { nodeExecutable: 'C:\\node.exe', baseEnv: {} }
beforeEach(() => {
  vi.resetAllMocks()
})
it('reports cleanup failure at natural exit and every subsequent close', async () => {
  const error = new Error('Job cleanup failed')
  mocks.start.mockResolvedValue({
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    completion: Promise.resolve({ code: 0, signal: null, error }),
    terminate() {},
  })
  const handle = await openWindowsProcess({ argv: ['node'], cwd: 'C:\\work' }, options)
  expect(await handle.exited).toMatchObject({ code: 0, error })
  await expect(handle.close()).rejects.toBe(error)
  await expect(handle.close()).rejects.toBe(error)
})
it('keeps startup and temporary-file cleanup errors together', async () => {
  mocks.start.mockRejectedValue(new Error('start failed'))
  mocks.dispose.mockImplementation(() => {
    throw new Error('dispose failed')
  })
  await expect(openWindowsProcess({ argv: ['node'], cwd: 'C:\\work' }, options)).rejects.toMatchObject({
    errors: [
      expect.objectContaining({ message: 'start failed' }),
      expect.objectContaining({ message: 'dispose failed' }),
    ],
  })
})
it('still stops ordinary commands when an interactive process reports cleanup failure', async () => {
  const error = new Error('interactive cleanup failed')
  let finish!: (result: { code: number; signal: null; cancelled: boolean }) => void
  const completion = new Promise<{ code: number; signal: null; cancelled: boolean }>((resolve) => {
    finish = resolve
  })
  let cancelled = false
  const pipes = () => ({ stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() })
  mocks.start.mockResolvedValueOnce({
    ...pipes(),
    completion: Promise.resolve({ code: 0, signal: null, error }),
    terminate() {},
  })
  mocks.start.mockImplementationOnce((_, options) => {
    options.signal.addEventListener('abort', () => {
      cancelled = true
    })
    return Promise.resolve({ ...pipes(), completion, terminate() {} })
  })
  const exec = createExec({ windowsNodeExecutable: 'C:\\node.exe' })
  const interactive = await exec.openProcess!(['agent'], { cwd: 'C:\\work' })
  expect((await interactive.exited).error).toBe(error)
  const running = exec.run(['agent'], { cwd: 'C:\\work' })
  let settled = false
  const closing = exec.killAll().then(
    () => {
      settled = true
      return undefined
    },
    (failure: unknown) => {
      settled = true
      return failure
    },
  )
  try {
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(cancelled).toBe(true)
    expect(settled).toBe(false)
    finish({ code: 0, signal: null, cancelled: true })
    expect(await closing).toMatchObject({ errors: [error] })
    expect(await running).toMatchObject({ signal: 'SIGKILL' })
    await expect(exec.killAll()).rejects.toMatchObject({ errors: [error] })
  } finally {
    finish({ code: 0, signal: null, cancelled: false })
    await running
    await closing
  }
})
it.each([
  { argv: [SHELL_STDIN_SENTINEL], cwd: 'C:\\work' },
  { argv: [SHELL_STDIN_SENTINEL, 'ignored'], cwd: 'C:\\work' },
  { argv: [SHELL_STDIN_SENTINEL], cwd: 'C:\\work', pty: { columns: 80, rows: 24 } },
  { argv: ['pwsh', '-NoLogo', '-NoProfile'], cwd: 'C:\\work', pty: { columns: 80, rows: 24 } },
])('refuses unsupported intent before starting a process', async (request) => {
  await expect(openWindowsProcess(request, options)).rejects.toThrow(/unavailable|PTY/)
  expect(mocks.start).not.toHaveBeenCalled()
})

it('uses the selected PowerShell, preserves UTF-8 and interrupts without terminating the terminal', async () => {
  const powerShell = {
    path: 'C:\\Windows\\powershell.exe',
    edition: 'Desktop',
    version: '5.1.0',
    nativeArguments: 'Legacy',
    codePage: 936,
  } as const
  const pty = { columns: 100, rows: 30 }
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough()
  let finish!: () => void
  const completion = new Promise((resolve) => {
    finish = () => resolve({ code: 7, signal: null, cancelled: false })
  })
  const resize = vi.fn(async () => {})
  const terminate = vi.fn(finish)
  mocks.start.mockResolvedValue({ pid: 42, stdin, stdout, stderr, completion, resize, terminate })
  const call = new AbortController()
  const handle = await openWindowsProcess(
    { argv: ['pwsh', '-NoLogo', '-NoProfile'], cwd: 'C:\\work', pty, signal: call.signal },
    { ...options, powerShell },
  )
  call.abort()
  expect(mocks.start).toHaveBeenCalledWith(
    [powerShell.path, '-NoLogo', '-NoProfile'],
    expect.objectContaining({ pty }),
  )
  expect(handle.pid).toBe(42)
  const received: string[] = []
  const bytes = Buffer.from('中文😀')
  stdout.write(bytes.subarray(0, 4))
  handle.onOutput((chunk) => received.push(chunk.text))
  stderr.write('private broker error')
  await handle.resize(110, 42)
  expect(resize).toHaveBeenCalledWith(110, 42)
  await handle.signal('SIGINT')
  await handle.write('next\r')
  expect(stdin.read().toString()).toBe('\x03next\r')
  expect(terminate).not.toHaveBeenCalled()
  stdout.end(bytes.subarray(4))
  expect(handle.ptyOutputEnded).toBeDefined()
  await handle.ptyOutputEnded
  expect(received.join('')).toBe('中文😀')
  await handle.signal('SIGTERM')
  expect(terminate).toHaveBeenCalled()
  expect(await handle.exited).toMatchObject({ code: 7 })
})

it('keeps an explicit shell and reports an unavailable broker without a pipe retry', async () => {
  const argv = ['bash', '--noprofile', '--norc', '-i']
  mocks.start.mockRejectedValue(
    Object.assign(new Error('missing binding'), { code: 'E_SYSTEM_NATIVE_UNAVAILABLE' }),
  )
  await expect(
    openWindowsProcess({ argv, cwd: 'C:\\work', pty: { columns: 100, rows: 30 } }, options),
  ).rejects.toMatchObject({
    code: 'SANDBOX_UNAVAILABLE',
    reason: 'windows-conpty-unavailable',
  })
  expect(mocks.start).toHaveBeenCalledWith(argv, expect.objectContaining({ pty: { columns: 100, rows: 30 } }))
  expect(mocks.start).toHaveBeenCalledTimes(1)
})

it('delivers actual stdin EOF for finite commands and keeps interactive input open', async () => {
  const children: ReturnType<typeof spawn>[] = []
  const completions: Promise<{ code: number | null; signal: NodeJS.Signals | null }>[] = []
  mocks.start.mockImplementation(async () => {
    const child = spawn(
      process.execPath,
      ['-e', "process.stdin.resume(); process.stdin.once('end',()=>{console.log('EOF');process.exit(7)})"],
      { stdio: 'pipe' },
    )
    children.push(child)
    const completion = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    )
    completions.push(completion)
    return {
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      completion,
      terminate: () => child.kill('SIGKILL'),
    }
  })
  try {
    const finite = await openWindowsProcess({ argv: ['command'], cwd: 'C:\\work', stdin: '' }, options)
    expect(children[0]?.stdin?.writableEnded).toBe(true)
    await expect(finite.exited).resolves.toMatchObject({ code: 7 })
    const interactive = await openWindowsProcess({ argv: ['interactive'], cwd: 'C:\\work' }, options)
    expect(children[1]?.stdin?.writableEnded).toBe(false)
    children[1]?.stdin?.end()
    await expect(interactive.exited).resolves.toMatchObject({ code: 7 })
  } finally {
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await Promise.all(completions)
  }
})
