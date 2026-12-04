import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ start: vi.fn(), sea: vi.fn(), spawn: vi.fn() }))
vi.mock('node:sea', () => ({ isSea: mocks.sea }))
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }))
vi.mock('@agnes/system-node/process-spawn', () => ({
  startWindowsJobProcess: mocks.start,
  mergeWindowsEnvironment: (...values: object[]) => Object.assign({}, ...values),
}))

import { AcpChildProcess } from '../../subagent-acp/src/client.js'
import { EngineProcess } from '../src/process.js'
import { ExternalProcess } from '../src/transport.js'

function fakePosixChild(ignoreStdin = false) {
  const child = Object.assign(new EventEmitter(), {
    stdin: ignoreStdin ? null : new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: vi.fn(),
  })
  return child
}

describe.runIf(process.platform === 'win32')('external child Windows lifecycle', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mocks.sea.mockReturnValue(false)
  })
  it('preserves cleanup failure separately from the business exit and rejects repeated cleanup', async () => {
    const error = new Error('Job cleanup failed')
    mocks.start.mockResolvedValue({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      completion: Promise.resolve({ code: 0, signal: null, error }),
      terminate() {},
    })
    const child = new ExternalProcess(
      { command: 'agent.exe', cwd: 'C:\\work' },
      () => {},
      () => {},
    )
    await child.ready
    expect(await child.exited).toMatchObject({ code: 0, error })
    await expect(child.kill()).rejects.toBe(error)
    await expect(child.kill()).rejects.toBe(error)
  })
  it('refuses using a SEA executable as Node and forwards the Host-provided runtime', async () => {
    mocks.sea.mockReturnValue(true)
    for (const launch of [undefined, { windowsNodeExecutable: process.execPath }]) {
      const child = new ExternalProcess(
        { command: 'agent.exe', cwd: 'C:\\work', ...(launch ? { launch } : {}) },
        () => {},
        () => {},
      )
      await expect(child.ready).rejects.toThrow('trusted Node runtime')
      await expect(child.kill()).rejects.toThrow('trusted Node runtime')
    }
    expect(mocks.start).not.toHaveBeenCalled()
    mocks.start.mockResolvedValue({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      completion: Promise.resolve({ code: 0, signal: null }),
      terminate() {},
    })
    const child = new ExternalProcess(
      { command: 'agent.exe', cwd: 'C:\\work', launch: { windowsNodeExecutable: 'C:\\runtime\\node.exe' } },
      () => {},
      () => {},
    )
    await child.ready
    expect(mocks.start.mock.calls[0]?.[1].nodeExecutable).toBe('C:\\runtime\\node.exe')
    await child.kill()
  })
})

describe('external child POSIX lifecycle', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('waits for close so stdout drains after exit, passes safe POSIX env, and honors stdin ignore', async () => {
    const child = fakePosixChild(true)
    mocks.spawn.mockReturnValue(child)
    const prevTmp = process.env.TMPDIR
    const prevXdg = process.env.XDG_CONFIG_HOME
    const prevProxy = process.env.HTTPS_PROXY
    const prevLowerHttp = process.env.http_proxy
    const prevAllProxy = process.env.ALL_PROXY
    const prevDbus = process.env.DBUS_SESSION_BUS_ADDRESS
    const prevRuntime = process.env.XDG_RUNTIME_DIR
    process.env.TMPDIR = '/tmp/agnes-test'
    process.env.XDG_CONFIG_HOME = '/tmp/agnes-test/.config'
    process.env.HTTPS_PROXY = 'http://127.0.0.1:7890'
    process.env.http_proxy = 'http://127.0.0.1:1111'
    process.env.ALL_PROXY = 'http://user:secret@proxy.internal:8080'
    process.env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=/run/user/1000/bus'
    process.env.XDG_RUNTIME_DIR = '/run/user/1000'
    process.env.UNLISTED_PARENT_SECRET = 'hidden'
    const chunks: string[] = []
    let exitedBeforeDrain = false
    try {
      const proc = new ExternalProcess(
        {
          command: '/usr/bin/codex',
          args: ['exec'],
          cwd: '/work',
          stdin: 'ignore',
          env: { HTTP_PROXY: 'http://override:8080' },
        },
        (text) => chunks.push(text),
        () => {},
      )
      child.emit('spawn')
      await proc.ready
      const spawnedEnv = mocks.spawn.mock.calls[0]?.[2].env as Record<string, string>
      expect(mocks.spawn).toHaveBeenCalledWith(
        '/usr/bin/codex',
        ['exec'],
        expect.objectContaining({
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: expect.objectContaining({
            TMPDIR: '/tmp/agnes-test',
            XDG_CONFIG_HOME: '/tmp/agnes-test/.config',
            HTTPS_PROXY: 'http://127.0.0.1:7890',
            HTTP_PROXY: 'http://override:8080',
          }),
        }),
      )
      expect(spawnedEnv).not.toHaveProperty('UNLISTED_PARENT_SECRET')
      expect(spawnedEnv).not.toHaveProperty('ALL_PROXY')
      expect(spawnedEnv).not.toHaveProperty('http_proxy')
      expect(spawnedEnv).not.toHaveProperty('DBUS_SESSION_BUS_ADDRESS')
      expect(spawnedEnv).not.toHaveProperty('XDG_RUNTIME_DIR')
      await expect(proc.write('x')).rejects.toThrow('child engine is closed')
      void proc.exited.then(() => {
        if (chunks.length === 0) exitedBeforeDrain = true
      })
      child.stderr.write('benign warning on success\n')
      child.stderr.end()
      child.exitCode = 0
      child.emit('exit', 0, null)
      await Promise.resolve()
      expect(exitedBeforeDrain).toBe(false)
      child.stdout.write('{"type":"turn.completed"}\n')
      child.stdout.end()
      child.emit('close', 0, null)
      await expect(proc.exited).resolves.toEqual({ code: 0, signal: null })
      expect(chunks.join('')).toBe('{"type":"turn.completed"}\n')
      expect(exitedBeforeDrain).toBe(false)
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = prevTmp
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME
      else process.env.XDG_CONFIG_HOME = prevXdg
      if (prevProxy === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = prevProxy
      if (prevLowerHttp === undefined) delete process.env.http_proxy
      else process.env.http_proxy = prevLowerHttp
      if (prevAllProxy === undefined) delete process.env.ALL_PROXY
      else process.env.ALL_PROXY = prevAllProxy
      if (prevDbus === undefined) delete process.env.DBUS_SESSION_BUS_ADDRESS
      else process.env.DBUS_SESSION_BUS_ADDRESS = prevDbus
      if (prevRuntime === undefined) delete process.env.XDG_RUNTIME_DIR
      else process.env.XDG_RUNTIME_DIR = prevRuntime
      delete process.env.UNLISTED_PARENT_SECRET
    }
  })

  it('captures a bounded, ANSI-stripped, secret-redacted stderr tail only on failure', async () => {
    const child = fakePosixChild(true)
    mocks.spawn.mockReturnValue(child)
    const proc = new ExternalProcess(
      { command: '/usr/bin/codex', args: ['exec'], cwd: '/work', stdin: 'ignore' },
      () => {},
      () => {},
    )
    child.emit('spawn')
    await proc.ready
    child.stderr.write('\u001b[31mauth failed:\u001b[0m\nAuthorization: Bearer topsecretvalue123\n')
    child.stderr.end()
    child.stdout.end()
    child.exitCode = 1
    child.emit('exit', 1, null)
    child.emit('close', 1, null)
    await expect(proc.exited).resolves.toEqual({
      code: 1,
      signal: null,
      stderr: 'auth failed: Authorization: [REDACTED] [REDACTED]',
    })
  })

  it('bounds orphan grandchildren holding stdout open after exit via the drain grace timer', async () => {
    vi.useFakeTimers()
    const child = fakePosixChild()
    mocks.spawn.mockReturnValue(child)
    const proc = new ExternalProcess(
      { command: '/usr/bin/agent', cwd: '/work' },
      () => {},
      () => {},
    )
    child.emit('spawn')
    await proc.ready
    child.exitCode = 0
    child.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(500)
    await expect(proc.exited).resolves.toEqual({ code: 0, signal: null })
    await expect(proc.closed).resolves.toBeUndefined()
    expect(child.stdout.destroyed).toBe(true)
  })

  it('flushes a trailing JSON line without newline and preserves failure diagnostics on truncated crash output', async () => {
    const engineChild = fakePosixChild(true)
    mocks.spawn.mockReturnValueOnce(engineChild)
    const engine = new EngineProcess({ command: '/usr/bin/codex', args: [], cwd: '/work', stdin: 'ignore' })
    const messages: unknown[] = []
    engine.onMessage = (msg) => messages.push(msg)
    engineChild.emit('spawn')
    await engine.ready
    engineChild.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}')
    engineChild.stdout.end()
    engineChild.exitCode = 0
    engineChild.emit('exit', 0, null)
    engineChild.emit('close', 0, null)
    await engine.exited
    expect(messages).toEqual([{ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }])

    const crashedChild = fakePosixChild(true)
    mocks.spawn.mockReturnValueOnce(crashedChild)
    const crashed = new EngineProcess({ command: '/usr/bin/codex', args: [], cwd: '/work', stdin: 'ignore' })
    const protocolErrors: Error[] = []
    crashed.onProtocolError = (error) => protocolErrors.push(error)
    crashedChild.emit('spawn')
    await crashed.ready
    crashedChild.stdout.write('{"truncated":')
    crashedChild.stderr.write('fatal crash')
    crashedChild.stdout.end()
    crashedChild.stderr.end()
    crashedChild.exitCode = 1
    crashedChild.emit('exit', 1, null)
    crashedChild.emit('close', 1, null)
    await expect(crashed.exited).resolves.toEqual({ code: 1, signal: null, stderr: 'fatal crash' })
    expect(protocolErrors).toEqual([])

    const acpChild = fakePosixChild()
    mocks.spawn.mockReturnValueOnce(acpChild)
    const acp = new AcpChildProcess({ command: '/usr/bin/acp', cwd: '/work' })
    const order: string[] = []
    acp.onExit = () => order.push('exit')
    acpChild.emit('spawn')
    await acp.ready
    const pending = acp.request('initialize', {}).then((value) => {
      order.push('resolved')
      return value
    })
    acpChild.stdout.write('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}')
    acpChild.stdout.end()
    acpChild.exitCode = 0
    acpChild.emit('exit', 0, null)
    acpChild.emit('close', 0, null)
    await expect(pending).resolves.toEqual({ ok: true })
    await acp.exited
    await Promise.resolve()
    expect(order).toEqual(['resolved', 'exit'])
  })

  it('signals the detached POSIX process group on kill and still escalates to SIGKILL when a grandchild holds stdout open', async () => {
    vi.useFakeTimers()
    const child = Object.assign(fakePosixChild(), { pid: 4242 })
    mocks.spawn.mockReturnValue(child)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const proc = new ExternalProcess(
      { command: '/usr/bin/agent', cwd: '/work' },
      () => {},
      () => {},
    )
    child.emit('spawn')
    await proc.ready
    const stopping = proc.kill()
    await vi.advanceTimersByTimeAsync(0)
    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGTERM')
    // Direct child exits immediately on SIGTERM, while a SIGTERM-ignoring grandchild still holds stdout open.
    child.emit('exit', null, 'SIGTERM')
    await vi.advanceTimersByTimeAsync(600)
    expect(killSpy).not.toHaveBeenCalledWith(-4242, 'SIGKILL')
    await vi.advanceTimersByTimeAsync(400)
    expect(killSpy).toHaveBeenCalledWith(-4242, 'SIGKILL')
    child.emit('close', null, 'SIGTERM')
    await stopping
  })

  it('waits for process exit and resolves kill() cleanly when aborted before spawn', async () => {
    const child = Object.assign(fakePosixChild(), { pid: 5151 })
    mocks.spawn.mockReturnValue(child)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const fail = vi.fn()
    const proc = new ExternalProcess({ command: '/usr/bin/agent', cwd: '/work' }, () => {}, fail)
    let killResolved = false
    const stopping = proc.kill().then(() => {
      killResolved = true
    })
    await Promise.resolve()
    expect(killSpy).toHaveBeenCalledWith(-5151, 'SIGKILL')
    expect(killResolved).toBe(false)
    child.exitCode = null
    child.signalCode = 'SIGKILL'
    child.emit('exit', null, 'SIGKILL')
    await expect(proc.ready).rejects.toThrow('child engine launch aborted')
    await stopping
    expect(killResolved).toBe(true)
    expect(fail).not.toHaveBeenCalled()
    await expect(proc.exited).resolves.toEqual({ code: null, signal: 'SIGKILL' })
  })

  it('does not signal a dead POSIX process group after ESRCH on exit', async () => {
    vi.useFakeTimers()
    const child = Object.assign(fakePosixChild(), { pid: 6262 })
    mocks.spawn.mockReturnValue(child)
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' })
    })
    const proc = new ExternalProcess(
      { command: '/usr/bin/agent', cwd: '/work' },
      () => {},
      () => {},
    )
    child.emit('spawn')
    await proc.ready
    child.exitCode = 0
    child.emit('exit', 0, null)
    await vi.advanceTimersByTimeAsync(500)
    await expect(proc.exited).resolves.toEqual({ code: 0, signal: null })
    expect(killSpy).toHaveBeenCalledWith(-6262, 0)
    expect(killSpy).not.toHaveBeenCalledWith(-6262, 'SIGTERM')
    expect(killSpy).not.toHaveBeenCalledWith(-6262, 'SIGKILL')
  })
})
