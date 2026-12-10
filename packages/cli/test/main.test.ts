import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createConnection, createServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { resolveDaemonScope } from '@agnes/daemon'
import {
  type ComputerUseDriverArchitecture,
  type ComputerUseDriverPlatform,
  defaultProcessIdentity,
  evaluateFixedComputerUsePlatformAdmission,
  initializeHomeLocked,
} from '@agnes/host'
import { appendRowAsOlderBuild, createTestHost } from '@agnes/host/testkit'
import { ResourceOperationFailure } from '@agnes/resource-control-cli'
import { JsonRpcError, TransportClosed } from '@agnes/sdk'
import { windowsWritePrivateFile } from '@agnes/system-node'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseArgs } from '../src/args.js'
import { agnesVersion, type MainIO, main } from '../src/bin.js'
import type { LocalBootDeps } from '../src/boot/local.js'
import { bootLocal } from '../src/boot/local.js'
import {
  reportCommandFailure,
  safeDaemonDisconnectLine,
  safeExpectedResourceRpcFailureLine,
  safeExpectedSessionRpcFailureLine,
  safeResourceFailureLine,
} from '../src/command-failure.js'
import { say, stalledProvider, TEST_LOCK, testDeps } from './boot-host.js'

// The lazy runtime reports first-use preparation only where the pinned driver is admitted for this
// platform; everywhere else (Linux today) it reports the platform as unsupported instead.
const runtimeBlocker = evaluateFixedComputerUsePlatformAdmission(
  process.platform as ComputerUseDriverPlatform,
  process.arch as ComputerUseDriverArchitecture,
).allowed
  ? 'driver-not-prepared'
  : 'platform-unsupported'

const tmp: string[] = []
const cleanupRetries = process.platform === 'win32' ? 5 : 0 // guards-allow-platform: transient Windows handle release.
afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const d of tmp.splice(0))
    rmSync(d, { recursive: true, force: true, maxRetries: cleanupRetries, retryDelay: 100 })
})

const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'agnes-main-'))
  tmp.push(d)
  return d
}

function harness(
  dir: string,
  tty: { stdin?: boolean; stdout?: boolean } = {},
  // HOME too: without it the home resolver falls back to the real os.homedir() whenever it
  // ignores AGH_HOME, which is exactly what a broken resolver does.
  env: Record<string, string> = { AGH_HOME: dir, HOME: dir },
) {
  const stdout = Object.assign(new PassThrough(), { isTTY: tty.stdout ?? false })
  const stderr = Object.assign(new PassThrough(), { isTTY: false })
  let out = ''
  let err = ''
  stdout.on('data', (b: Buffer) => {
    out += String(b)
  })
  stderr.on('data', (b: Buffer) => {
    err += String(b)
  })
  const io: MainIO = {
    env,
    stdin: Object.assign(Readable.from([]), { isTTY: tty.stdin ?? true }),
    stdout,
    stderr,
    cwd: dir,
    agnesVersion: '9.9.9',
    exit: () => undefined,
  }
  const boot: Partial<LocalBootDeps> = {
    lock: TEST_LOCK,
    createHostImpl: async () => (await createTestHost({ dataDir: dir, script: [say('main says hi')] })).host,
  }
  return { io, boot, out: () => out, err: () => err }
}

describe('main', () => {
  it('renders expected resource failures without a bundle stack or absolute path', () => {
    const failure = new ResourceOperationFailure('skill-op-1', 'failed', {
      code: 'RESOURCE_RECONCILE_FAILED',
      message: 'Skill refresh was rejected safely',
    })
    expect(safeResourceFailureLine(failure)).toBe(
      'RESOURCE_RECONCILE_FAILED: Skill refresh was rejected safely operation skill-op-1',
    )
    expect(safeResourceFailureLine(new Error('/private/bundle/index.js'))).toBeUndefined()
  })

  it('keeps a rendered terminal resource failure safe without requiring another stderr line', () => {
    const failure = new ResourceOperationFailure(
      'mcp-op-1',
      'failed',
      { code: 'MCP_RECONCILE_FAILED', message: 'MCP lifecycle adapter failed safely' },
      true,
    )
    expect(safeResourceFailureLine(failure)).toBe(
      'MCP_RECONCILE_FAILED: MCP lifecycle adapter failed safely operation mcp-op-1',
    )
  })

  it('maps only expected resource JSON-RPC outcomes without trusting their message or data', () => {
    const shuttingDown = new JsonRpcError({
      code: -32600,
      message: 'INVALID_REQUEST /private/daemon.mjs secret=not-safe',
      data: { code: 'SHUTTING_DOWN', diagnostic: '/private/daemon.mjs secret=not-safe' },
    })
    expect(safeExpectedResourceRpcFailureLine(shuttingDown)).toBe(
      'DAEMON_SHUTTING_DOWN: local Daemon is shutting down; retry the command.',
    )
    expect(
      safeExpectedResourceRpcFailureLine({
        kind: 'json-rpc',
        code: -32011,
        data: { code: 'RESOURCE_OPERATION_TERMINAL', diagnostic: '/private/worker secret=not-safe' },
      }),
    ).toBe('RESOURCE_OPERATION_TERMINAL: resource operation has already reached a terminal state.')
    expect(
      safeExpectedResourceRpcFailureLine(
        new JsonRpcError({
          code: -32011,
          message: 'SEMANTIC_REJECTED /private/unknown.mjs',
          data: { code: 'MCP_NOT_FOUND' },
        }),
      ),
    ).toBeUndefined()
    expect(
      safeExpectedResourceRpcFailureLine({
        kind: 'json-rpc',
        code: -32600,
        data: { code: 'SHUTTING_DOWN' },
      }),
    ).toBe('DAEMON_SHUTTING_DOWN: local Daemon is shutting down; retry the command.')
  })

  // `-p --model <route>/<typo>` and a home with no account used to print the JSON-RPC name plus a
  // client-side stack, with nothing saying what to fix. Each now gets one fixed line; the server's
  // message and data are still never echoed.
  it('maps expected session refusals to one fixed line without trusting their message or data', () => {
    expect(
      safeExpectedSessionRpcFailureLine(
        new JsonRpcError({
          code: -32008,
          message: 'PRESET_SWITCH_REJECTED /private/daemon.mjs',
          data: { code: 'PRESET_SWITCH_REJECTED', reason: 'secret=not-safe' },
        }),
      ),
    ).toBe(
      'PRESET_SWITCH_REJECTED: the requested preset or model is not available in this profile; `agh doctor provider` lists the configured routes.',
    )
    expect(
      safeExpectedSessionRpcFailureLine({
        kind: 'json-rpc',
        code: -32011,
        data: { code: 'PROVIDER_UNCONFIGURED', reason: '/private/worker secret=not-safe' },
      }),
    ).toBe(
      'PROVIDER_UNCONFIGURED: no model provider is configured for this profile; run `agh config` to add one.',
    )
    expect(
      safeExpectedSessionRpcFailureLine({
        kind: 'json-rpc',
        code: -32011,
        data: { code: 'LEGACY_LEDGER_FORMAT', reason: 'legacy-ledger-format' },
      }),
    ).toBe(
      'LEGACY_LEDGER_FORMAT: this session was created by an older version and cannot be opened by this one; start a new session.',
    )
    expect(
      safeExpectedSessionRpcFailureLine({
        kind: 'json-rpc',
        code: -32011,
        data: { code: 'WORKSPACE_INVALID' },
      }),
    ).toBeUndefined()
    expect(
      safeExpectedSessionRpcFailureLine({ code: -32008, data: { code: 'PRESET_SWITCH_REJECTED' } }),
    ).toBeUndefined()
    expect(safeExpectedSessionRpcFailureLine(new Error('PRESET_SWITCH_REJECTED'))).toBeUndefined()
  })

  it('prints the public preset refusal when the daemon classified the allow-list or the route table', () => {
    const lines = (error: JsonRpcError, json = false): string => {
      let stderr = ''
      const sink = new PassThrough()
      sink.on('data', (chunk: Buffer | string) => {
        stderr += String(chunk)
      })
      expect(reportCommandFailure(error, undefined, { env: {}, stderr: sink }, json)).toBe(1)
      return stderr
    }
    const disallowed = new JsonRpcError({
      code: -32008,
      message: 'PRESET_SWITCH_REJECTED',
      data: { code: 'E_PRESET_UNSUPPORTED', reason: 'preset-not-allowed' },
    })
    expect(lines(disallowed)).toBe(
      'E_PRESET_UNSUPPORTED: The preset or permission selection was refused. Choose a supported preset and a compatible permission level.\n',
    )
    expect(JSON.parse(lines(disallowed, true))).toEqual({
      error: {
        code: 'E_PRESET_UNSUPPORTED',
        reason: 'The preset or permission selection was refused.',
        action: 'Choose a supported preset and a compatible permission level.',
      },
    })
    const unassembled = new JsonRpcError({
      code: -32008,
      message: 'PRESET_SWITCH_REJECTED private slot',
      data: { code: 'E_PRESET_UNRESOLVED', reason: 'route-not-assembled' },
    })
    expect(lines(unassembled)).toBe(
      'E_PRESET_UNRESOLVED: This preset asks for model slots this process did not assemble. Set that preset as the profile default and start again, or choose a preset that uses the assembled routes.\n',
    )
    expect(JSON.parse(lines(unassembled, true))).toEqual({
      error: {
        code: 'E_PRESET_UNRESOLVED',
        reason: 'This preset asks for model slots this process did not assemble.',
        action:
          'Set that preset as the profile default and start again, or choose a preset that uses the assembled routes.',
      },
    })
  })

  it('renders a daemon disconnect as one safe retry line without transport diagnostics', () => {
    const closed = new TransportClosed({ reason: 'error', stderrTail: 'secret=/private/worker.log' })
    expect(safeDaemonDisconnectLine(closed)).toBe(
      'DAEMON_CONNECTION_CLOSED: local Daemon connection closed; retry the command.',
    )
    expect(safeDaemonDisconnectLine({ kind: 'transport-closed' })).toBe(
      'DAEMON_CONNECTION_CLOSED: local Daemon connection closed; retry the command.',
    )
    expect(safeDaemonDisconnectLine(new Error('/private/bundle/index.js'))).toBeUndefined()
    // The daemon's own reason for ending the connection is named by its fixed code alone.
    const overloaded = new TransportClosed({
      reason: 'eof',
      error: new JsonRpcError({
        code: -32001,
        message: 'OVERLOADED secret=/private/worker.log',
        data: { code: 'OVERLOADED' },
      }),
    })
    expect(safeDaemonDisconnectLine(overloaded)).toBe(
      'DAEMON_OVERLOADED: local Daemon closed the connection because this command fell behind reading it; retry the command, and report it if it persists.',
    )
  })

  it('answers --version and --help without booting anything', async () => {
    const h = harness(scratch())
    // Embedded hosts can supply inherited configuration alongside their own streams.
    expect(await main(['--version'], Object.create(h.io) as MainIO, h.boot)).toBe(0)
    expect(h.out()).toMatch(/^agh 9\.9\.9 node \S+ protocol _agnes\/v1\n$/)
    class EmbeddedIO {
      #version = 'host-version'
      get agnesVersion() {
        return this.#version
      }
    }
    Object.setPrototypeOf(EmbeddedIO.prototype, h.io)
    const inherited = new EmbeddedIO() as EmbeddedIO & MainIO
    expect(await main(['--version'], inherited, h.boot)).toBe(0)
    expect(h.out()).toContain('agh host-version node ')
    const server = createServer()
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const connected = once(server, 'connection')
    const output = createConnection((server.address() as AddressInfo).port, '127.0.0.1')
    const [peer] = (await connected) as [Socket]
    try {
      const data = once(peer, 'data')
      inherited.stdout = output
      expect(await main(['--version'], Object.freeze(inherited), h.boot)).toBe(0)
      expect(String((await data)[0])).toMatch(/^agh host-version node /)
    } finally {
      peer.destroy()
      output.destroy()
      server.close()
    }
    const g = harness(scratch())
    expect(await main(['--help'], g.io, g.boot)).toBe(0)
    expect(g.out()).toContain('agh -p [prompt]')
    for (const command of [
      'serve',
      'web',
      'start',
      'mcp',
      'skills',
      'resources',
      'daemon',
      'ext',
      'plugins',
      'dev',
      'run',
      'batch',
      'tools',
      'package',
      'install',
      'doctor',
      'config',
    ]) {
      const item = harness(scratch())
      const createHostImpl = vi.fn(() => {
        throw new Error('help must not boot')
      })
      expect(await main([command, '--help'], item.io, { ...item.boot, createHostImpl })).toBe(0)
      expect(item.out()).toContain('agh')
      expect(item.err()).toBe('')
      expect(createHostImpl).not.toHaveBeenCalled()
    }
  })

  it('dispatches doctor through the real command entry and writes its JSON once', async () => {
    const h = harness(scratch())
    expect(await main(['doctor', 'storage', '--json'], h.io, h.boot)).toBe(0)
    expect(JSON.parse(h.out())).toEqual([expect.objectContaining({ name: 'storage', status: 'ok' })])
    expect(h.err()).toBe('')
  })

  it('routes both computer-use read-only entry points through the authenticated daemon RPC', async () => {
    const lockedPackageMutations = {
      activationReady: false,
      recoveryReady: false,
      blockers: [
        'store-directory-unavailable',
        'mutation-engine-unavailable',
        'environment-unavailable',
        'publisher-keyring-unavailable',
        'safe-extraction-unavailable',
        'trusted-directory-handle-unavailable',
      ],
    }
    for (const argv of [
      ['computer-use', 'status', '--json'],
      ['doctor', 'computer-use', '--json'],
    ]) {
      const h = harness(scratch())
      expect(await main(argv, h.io, h.boot)).toBe(1)
      expect(JSON.parse(h.out())).toEqual(
        argv[0] === 'doctor'
          ? {
              schemaVersion: 1,
              status: 'blocked',
              admission: { state: 'blocked', reason: 'p0-evidence-incomplete' },
              checks: { state: 'not-run', reason: 'production-driver-admission-disabled' },
              lockedPackageMutations,
            }
          : {
              // The lazy computer-use runtime now reports its own not-yet-prepared availability
              // before falling back to the fixed P0 driver-lock admission the doctor path still uses.
              schemaVersion: 1,
              status: 'blocked',
              admission: { state: 'blocked', reason: 'runtime-unavailable' },
              runtime: { state: 'not-started', startAttempted: false },
              blockers: [runtimeBlocker],
              lockedPackageMutations,
            },
      )
      expect(h.err()).toBe('')
    }
  }, 30_000)

  it('rejects malformed lifecycle arguments before booting a daemon', async () => {
    for (const argv of [
      ['batch', 'start'],
      ['batch', 'status', 'invalid'],
      ['computer-use', 'status', '--continue'],
      ['computer-use', 'status', '--profile', 'other'],
      ['computer-use', 'status', '--raw'],
      ['computer-use', 'permissions', 'status', 'probe'],
      ['computer-use', 'permissions', 'status', '--include', 'binary'],
      ['doctor', 'computer-use', '--continue'],
      ['doctor', 'computer-use', '--profile', 'other'],
      ['doctor', 'computer-use', '--raw'],
    ]) {
      const h = harness(scratch())
      const createHostImpl = vi.fn(h.boot.createHostImpl)
      expect(await main(argv, h.io, { ...h.boot, createHostImpl })).toBe(2)
      expect(createHostImpl).not.toHaveBeenCalled()
    }
  })

  it.each([
    // A real install intentionally polls an asynchronous native operation; its start/poll
    // contract is tested in computer-use.test.ts. This integration test checks authenticated boot.
    ['computer-use', 'operation'],
    ['computer-use', 'permissions', 'grant'],
  ])(
    'boots authenticated local control for %s %s %s',
    async (...argv) => {
      const h = harness(scratch())
      const createHostImpl = vi.fn(h.boot.createHostImpl)
      const code = await main(
        argv.filter((arg): arg is string => arg !== undefined),
        h.io,
        {
          ...h.boot,
          createHostImpl,
        },
      )
      expect([1, 2]).toContain(code)
      expect(createHostImpl).toHaveBeenCalledOnce()
    },
    30_000,
  )

  it('routes permissions and filtered doctor through authenticated blocked RPCs', async () => {
    for (const argv of [
      ['computer-use', 'permissions', 'status', '--json'],
      ['doctor', 'computer-use', '--include', 'binary', '--skip', 'display', '--json'],
    ]) {
      const h = harness(scratch())
      const createHostImpl = vi.fn(h.boot.createHostImpl)
      expect(await main(argv, h.io, { ...h.boot, createHostImpl })).toBe(1)
      expect(JSON.parse(h.out())).toMatchObject({ admission: { state: 'blocked' } })
      expect(h.err()).toBe('')
      expect(createHostImpl).toHaveBeenCalledOnce()
    }
  })

  it('a flag the grammar does not know exits 2 and prints a help hint', async () => {
    const h = harness(scratch())
    expect(await main(['--nope'], h.io, h.boot)).toBe(2)
    expect(h.err()).toContain('unknown flag --nope')
    expect(h.err()).toContain('run agh --help for usage')
    expect(h.err().trim().split('\n')).toHaveLength(1)
    expect(h.out()).toBe('')
  })

  it('does not echo a credential embedded in an unknown Computer Use flag', async () => {
    const h = harness(scratch())
    const secret = 'S3CR3T_MARKER'
    const createHostImpl = vi.fn(h.boot.createHostImpl)
    expect(
      await main(['doctor', 'computer-use', `--token=${secret}`], h.io, { ...h.boot, createHostImpl }),
    ).toBe(2)
    expect(h.err()).toContain('unknown flag --token')
    expect(h.err()).not.toContain(secret)
    expect(createHostImpl).not.toHaveBeenCalled()
  })

  it.each([false, true, 'throws'])(
    'runs a whole one-shot turn and returns its exit code (timing=%s)',
    async (timing) => {
      const dir = scratch()
      const h = harness(dir)
      if (timing) h.io.env.AGH_TIMING = '1'
      let hostClosed = false
      const createHost = h.boot.createHostImpl
      if (!createHost) throw new Error('missing fixture host factory')
      h.boot.createHostImpl = async (...args) => {
        const host = await createHost(...args)
        const close = host.close.bind(host)
        vi.spyOn(host, 'close').mockImplementation(async () => {
          await close()
          hostClosed = true
        })
        return host
      }
      if (timing === 'throws') {
        const write = h.io.stderr.write
        vi.spyOn(h.io.stderr, 'write').mockImplementation((...args) => {
          if (String(args[0]).startsWith('agh-timing ')) throw new Error('synthetic diagnostic write failure')
          return write.apply(h.io.stderr, args)
        })
      }
      expect(await main(['-p', 'hello'], h.io, h.boot)).toBe(0)
      expect(h.out()).toBe('main says hi\n')
      expect(hostClosed).toBe(true)
      const marks = [...h.err().matchAll(/^agh-timing (\S+) (\d+\.\d)$/gm)]
      expect(marks.map((mark) => mark[1])).toEqual(
        timing === true ? ['boot-close-enter', 'boot-close-leave'] : [],
      )
      const times = marks.map((mark) => Number(mark[2]))
      expect([...times].sort((a, b) => a - b)).toEqual(times)
    },
  )

  it.each(['text', 'json', 'stream-json'])(
    'reports an unsupported model in %s mode without a stack',
    async (mode) => {
      const h = harness(scratch())
      expect(
        await main(['-p', '--mode', mode, '--model', 'primary=no-such-route/foo', 'hello'], h.io, h.boot),
      ).toBe(1)
      if (mode === 'text') {
        expect(h.err()).toContain(
          'E_MODEL_UNSUPPORTED: The requested model is not available in this profile.',
        )
      } else {
        const errorLine = h.err().trimEnd().split('\n').at(-1) ?? ''
        expect(JSON.parse(errorLine)).toMatchObject({ error: { code: 'E_MODEL_UNSUPPORTED' } })
      }
      expect(h.err()).not.toMatch(/^\s+at /m)
      expect(h.out()).toBe('')
    },
  )

  it('forwards a fallback Web startup error to the desktop and stderr', async () => {
    const h = harness(scratch())
    const failures: string[] = []
    const reportReady = vi.fn(() => {
      throw new Error('an invalid port cannot start the workbench')
    })
    h.io.desktop = {
      shutdown: new AbortController().signal,
      reportReady,
      reportFailure: (message) => failures.push(message),
    }

    expect(await main(['serve', '--port', '0'], h.io, h.boot)).toBe(1)
    expect(reportReady).not.toHaveBeenCalled()
    expect(failures).toEqual(['agh: The request failed. Inspect its status with agh doctor.'])
    expect(h.err()).toBe(`${failures[0]}\n`)
  })

  // Design §8.3: nothing names a home, so the run must land under <HOME>/.agh and never create
  // <HOME>/.agnes, which may belong to another product. process.env is stubbed too, so a value the
  // developer's shell exports cannot stand in for the one the test withholds.
  it('a fresh environment with neither home variable boots under <HOME>/.agh and leaves .agnes alone', async () => {
    const dir = scratch()
    vi.stubEnv('AGH_HOME', undefined)
    vi.stubEnv('AGNES_HOME', undefined)
    vi.stubEnv('HOME', dir)
    const h = harness(dir, {}, { HOME: dir })
    const dataDirs: string[] = []
    const code = await main(['-p', 'hello'], h.io, {
      ...h.boot,
      createHostImpl: async (profile) => {
        dataDirs.push(profile.dataDir)
        return (await createTestHost({ dataDir: dir, script: [say('main says hi')] })).host
      },
    })
    expect(code, h.err()).toBe(0)
    expect(h.out()).toBe('main says hi\n')
    expect(dataDirs).toEqual([join(dir, '.agh', 'data')])
    expect(existsSync(join(dir, '.agh'))).toBe(true)
    expect(existsSync(join(dir, '.agnes'))).toBe(false)
  })

  it('refuses AGNES_HOME before booting or creating a home', async () => {
    const dir = scratch()
    const legacy = join(dir, 'legacy')
    const h = harness(dir, {}, { AGNES_HOME: legacy, HOME: dir })
    await expect(main(['-p', 'hello'], h.io, h.boot)).rejects.toThrow(/AGNES_HOME.*AGH_HOME.*clean home/)
    expect(existsSync(legacy)).toBe(false)
  })

  // Not a TTY on either end is what makes the default form print rather than draw.
  it('a redirected stdout picks the print form even without -p', async () => {
    const dir = scratch()
    const h = harness(dir, { stdin: true, stdout: false })
    expect(await main(['hello'], h.io, h.boot)).toBe(0)
    expect(h.out()).toBe('main says hi\n')
  }, 30_000)

  // Explicit connection failures remain named refusals rather than falling back to a local daemon.
  it.each([[['-p', 'x', '--connect', 'unix:/tmp/s'], 'connect', 'connect handshake failed']])(
    '%j is refused or fails by name, with exit 2',
    async (argv, word, detail) => {
      const h = harness(scratch())
      expect(await main(argv as string[], h.io, h.boot)).toBe(2)
      expect(h.err()).toContain(word)
      expect(h.err()).toContain(detail)
    },
  )

  it('lists sessions through the SDK command surface', async () => {
    const h = harness(scratch())
    expect(await main(['sessions'], h.io, h.boot)).toBe(0)
    expect(h.out()).toBe('no sessions\n')
  })

  it('the default TTY form boots the real app, accepts keyboard input and restores raw mode', async () => {
    const h = harness(scratch(), { stdin: true, stdout: true })
    let raw = false
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(value: boolean) {
        raw = value
      },
    })
    h.io.stdin = input
    const signals = new EventEmitter()
    h.io.signals = signals
    const running = main([], h.io, h.boot)
    try {
      // Booting the test Host takes over a second on the Windows runner.
      await vi.waitFor(() => expect(raw).toBe(true), { timeout: 10_000 })
      // Enter before the session is ready only keeps the draft, so wait for the real app's welcome.
      await vi.waitFor(() => expect(h.out()).toContain('Agnes AI'), { timeout: 10_000 })
      input.write('keyboard from main')
      // Text and Enter in one instant would read as a paste on a terminal without bracketed paste.
      await new Promise((resolve) => setTimeout(resolve, 40))
      input.write('\r')
      await vi.waitFor(() => expect(h.out()).toContain('main says hi'), { timeout: 10_000 })
      // Wait for the persisted terminal turn to reach the projected idle state before quitting.
      await new Promise((resolve) => setTimeout(resolve, 100))
      input.write('\x04')
      expect(await running, h.err()).toBe(0)
      expect(raw).toBe(false)
    } finally {
      signals.emit('SIGTERM')
      await running
      input.destroy()
    }
  })

  it('an OS signal ends idle TUI waiting and restores the terminal', async () => {
    const h = harness(scratch(), { stdin: true, stdout: true })
    let raw = false
    const input = Object.assign(new PassThrough(), {
      isTTY: true,
      setRawMode(value: boolean) {
        raw = value
      },
    })
    h.io.stdin = input
    const signals = new EventEmitter()
    h.io.signals = signals
    const running = main([], h.io, h.boot)
    // Booting the test Host takes over a second on the Windows runner.
    await vi.waitFor(() => expect(raw).toBe(true), { timeout: 10_000 })
    signals.emit('SIGTERM')
    expect(await running, h.err()).toBe(143)
    expect(raw).toBe(false)
    input.destroy()
  })

  it('a boot that fails comes back as its own exit code, not as a stack trace', async () => {
    const h = harness(scratch())
    const code = await main(['-p', 'x'], h.io, {
      ...h.boot,
      createHostImpl: async () => {
        throw new Error('assembly exploded')
      },
    })
    expect(code).toBe(2)
    expect(h.err()).toBe('host: assembly exploded; run agh --help for usage\n')
  })

  // Proven by making the configured home unusable: a run that read it would fail, so a run that
  // succeeds read something else. Asserting on a temp directory's absence instead would race every
  // other test that makes one.
  it('--ephemeral runs in a home of its own rather than the configured one', async () => {
    const dir = scratch()
    mkdirSync(join(dir, 'profiles', 'local-dev'), { recursive: true })
    writeFileSync(join(dir, 'profiles', 'local-dev', 'profile.yaml'), '  : not: yaml :\n', 'utf8')

    const configured = harness(dir)
    expect(await main(['-p', 'x'], configured.io, configured.boot)).toBe(2)
    expect(configured.err()).toContain('is not valid yaml')

    const ephemeral = harness(dir)
    expect(await main(['-p', 'x', '--ephemeral'], ephemeral.io, ephemeral.boot)).toBe(0)
    expect(ephemeral.out()).toBe('main says hi\n')
  })

  it('--safe-mode and --ignore-rules never reach a shared daemon, and say what they do not skip', async () => {
    const shared = harness(scratch())
    expect(await main(['-p', 'x', '--safe-mode'], shared.io, shared.boot)).toBe(2)
    expect(shared.err()).toContain('needs a private host')
    expect(shared.out()).toBe('')

    const private_ = harness(scratch())
    expect(await main(['-p', 'x', '--ephemeral', '--ignore-rules'], private_.io, private_.boot)).toBe(0)
    expect(private_.out()).toBe('main says hi\n')
    expect(private_.err()).toContain('instruction files (AGENTS.md, CLAUDE.md) are still loaded')
  })

  /**
   * `agnes resume <id>` end to end, over a ledger a dead process left mid-answer.
   *
   * This is the run the whole change is for. cli does not depend on core and never calls `resume()`;
   * it gets a sound session because `session/load` opens one, which is the only reason the turn
   * below runs at all. Without that wiring the transcript comes back and the next turn is refused
   * with `step already open`.
   */
  it('resumes a session a dead process left mid-inference and carries the conversation on', async () => {
    const dir = scratch()
    // Seal the exact damaged ledger before cancellation. An ignored abort would only exercise
    // Host's forced-close deadline, leaving test resources live rather than simulating a crash.
    const dying = await createTestHost({ dataDir: dir, provider: stalledProvider() })
    let kernelSession: Awaited<ReturnType<typeof dying.host.createSession>> | undefined
    const dead = await bootLocal(
      parseArgs([]),
      testDeps(dir, {
        createHostImpl: async () => ({
          ...dying.host,
          createSession: async (options) => {
            kernelSession = await dying.host.createSession(options)
            return kernelSession
          },
        }),
      }),
    )
    const killed = await dead.client.session.new({ cwd: dir })
    void killed.prompt([{ type: 'text', text: 'what is the launch code' }]).catch(() => undefined)
    await vi.waitFor(async () => {
      expect(await kernelSession?.scan({ type: 'request/sent', limit: 1 })).toHaveLength(1)
    })
    if (!kernelSession) throw new Error('crash fixture did not create a session')
    await kernelSession.d.log.close()
    const sessionId = killed.id
    await dead.close()

    // A fresh process, reaching that ledger by the id a person would type.
    const h = harness(dir)
    expect(await main(['--resume', sessionId, '-p', 'go on then'], h.io, h.boot)).toBe(0)
    expect(h.out()).toBe('main says hi\n')
    expect(h.err()).toBe(`Session: ${sessionId}\n`)
  })

  it.each(['--resume', 'resume'])(
    'refuses %s of a session an older build wrote with one plain line',
    async (form) => {
      const dir = scratch()
      const first = await bootLocal(parseArgs([]), testDeps(dir))
      const made = await first.client.session.new({ cwd: dir })
      const sessionId = made.id
      await first.close()
      await appendRowAsOlderBuild(dir, sessionId, (last) => ({
        ...last,
        type: 'op.state',
        register: 'op.state',
        lane: 'main',
        data: null,
      }))
      const h = harness(dir)
      const argv =
        form === 'resume' ? ['resume', sessionId, '-p', 'go on'] : ['--resume', sessionId, '-p', 'go on']
      expect(await main(argv, h.io, h.boot)).not.toBe(0)
      expect(h.err()).toBe(
        'LEGACY_LEDGER_FORMAT: this session was created by an older version and cannot be opened by this one; start a new session.\n',
      )
    },
  )

  // `agnes daemon status` no longer reads a home variable itself; the daemon scope resolves it the
  // same way every other process does. Proven with a live owner record planted in one home only: the
  // status comes back running exactly when that home is the one addressed.
  describe('daemon status addresses the home the environment names', () => {
    async function plantLiveOwner(home: string, pid = process.pid): Promise<void> {
      const scope = await resolveDaemonScope({ home, env: { HOME: home }, allowMissingProfile: true })
      const identity = await defaultProcessIdentity(pid)
      if (identity.state !== 'alive')
        throw new Error(`cannot identify this process: ${JSON.stringify(identity)}`)
      const bytes = Buffer.from(
        JSON.stringify({
          pid,
          processStartId: identity.startId,
          generation: randomUUID(),
          startedAt: new Date().toISOString(),
          socketPath: join(home, 'absent.sock'),
        }),
      )
      if (process.platform === 'win32') {
        // guards-allow-platform: Windows discovery requires a private directory and file DACL.
        await windowsWritePrivateFile(scope.ownerPath, bytes)
      } else {
        mkdirSync(dirname(scope.ownerPath), { recursive: true })
        writeFileSync(scope.ownerPath, bytes)
      }
    }

    function createLegacyDefaultHome(osHome: string): { legacyHome: string; markerFile: string } {
      const legacyHome = join(osHome, '.agh')
      mkdirSync(legacyHome, { recursive: true })
      const markerFile = join(legacyHome, 'legacy-state.txt')
      writeFileSync(markerFile, 'legacy layout')
      return { legacyHome, markerFile }
    }

    it.each([['only AGH_HOME', (planted: string, _other: string) => ({ AGH_HOME: planted })]])(
      'with %s set',
      async (_name, envFor) => {
        const dir = scratch()
        const planted = join(dir, 'planted')
        const other = join(dir, 'other')
        await plantLiveOwner(planted)
        vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined)
        const h = harness(dir, {}, { ...envFor(planted, other), HOME: join(dir, 'os-home') })
        expect(await main(['daemon', 'status'], h.io, h.boot), h.err()).toBe(0)
        expect(JSON.parse(h.out())).toMatchObject({ running: true, owner: { pid: process.pid } })
      },
    )

    it('reports not running for a home that holds no owner record', async () => {
      const dir = scratch()
      await plantLiveOwner(join(dir, 'planted'))
      const h = harness(dir, {}, { AGH_HOME: join(dir, 'other'), HOME: join(dir, 'os-home') })
      expect(await main(['daemon', 'status'], h.io, h.boot), h.err()).toBe(1)
      expect(JSON.parse(h.out())).toEqual({ running: false })
    })

    it('uses explicit --home for startup preflight, diagnostics and daemon status without touching a legacy default home', async () => {
      const dir = scratch()
      const osHome = join(dir, 'os-home')
      const { legacyHome, markerFile } = createLegacyDefaultHome(osHome)
      const targetHome = join(dir, 'target-home')
      await initializeHomeLocked(targetHome, 'local-dev')
      await plantLiveOwner(targetHome)
      const h = harness(dir, {}, { HOME: osHome, AGH_HOME: 'relative/ignored' })
      expect(await main(['daemon', 'status', '--home', 'target-home'], h.io), h.err()).toBe(0)
      expect(JSON.parse(h.out())).toMatchObject({ running: true, owner: { pid: process.pid } })
      expect(existsSync(join(targetHome, 'diagnostics', 'errors.jsonl'))).toBe(true)
      expect(readdirSync(legacyHome)).toEqual(['legacy-state.txt'])
      expect(readFileSync(markerFile, 'utf8')).toBe('legacy layout')
    })

    // guards-allow-platform: POSIX SIGTERM stops the sacrificial owner child directly.
    it.skipIf(process.platform === 'win32')(
      'stops a live daemon via --home when default ~/.agh uses an unsupported legacy layout',
      async () => {
        const dir = scratch()
        const osHome = join(dir, 'os-home')
        const { legacyHome, markerFile } = createLegacyDefaultHome(osHome)
        const targetHome = join(dir, 'desktop-home')
        await initializeHomeLocked(targetHome, 'local-dev')
        const child = spawn(
          process.execPath,
          [
            '-e',
            "process.on('SIGTERM', () => process.exit(0)); process.send('ready'); setInterval(() => {}, 1000)",
          ],
          { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
        )
        try {
          await new Promise<void>((resolveReady, rejectReady) => {
            const onReady = () => {
              child.off('error', onError)
              child.off('exit', onExit)
              resolveReady()
            }
            const onError = (error: Error) => {
              child.off('message', onReady)
              child.off('exit', onExit)
              rejectReady(error)
            }
            const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
              child.off('message', onReady)
              child.off('error', onError)
              rejectReady(new Error(`child exited before ready (${code}/${signal})`))
            }
            child.once('message', onReady)
            child.once('error', onError)
            child.once('exit', onExit)
          })
          if (child.pid === undefined) throw new Error('child pid unavailable')
          await plantLiveOwner(targetHome, child.pid)
          const h = harness(dir, {}, { HOME: osHome })
          expect(await main(['daemon', 'stop', '--home', targetHome], h.io), h.err()).toBe(0)
          expect(h.out()).toBe('stopped\n')
          expect(existsSync(join(targetHome, 'diagnostics', 'errors.jsonl'))).toBe(true)
          expect(readdirSync(legacyHome)).toEqual(['legacy-state.txt'])
          expect(readFileSync(markerFile, 'utf8')).toBe('legacy layout')
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }
      },
    )

    it('rejects an unsupported legacy --home with E_HOME_VERSION and leaves it unmodified', async () => {
      const dir = scratch()
      const osHome = join(dir, 'os-home')
      const legacyTarget = join(dir, 'legacy-target')
      mkdirSync(legacyTarget, { recursive: true })
      writeFileSync(join(legacyTarget, 'old.txt'), 'keep me')
      const h = harness(dir, {}, { HOME: osHome })
      expect(await main(['daemon', 'stop', '--home', legacyTarget], h.io)).toBe(1)
      expect(h.err()).toContain('E_HOME_VERSION')
      expect(h.err()).toContain(legacyTarget)
      expect(readdirSync(legacyTarget)).toEqual(['old.txt'])
      expect(existsSync(join(osHome, '.agh'))).toBe(false)
    })

    it.each([
      ['missing --home value', ['daemon', 'stop', '--home'], {}, '--home needs a value'],
      ['empty --home value', ['daemon', 'stop', '--home', ''], {}, '--home needs a value'],
      ['whitespace --home value', ['daemon', 'stop', '--home', '   '], {}, '--home needs a value'],
      ['invalid --profile', ['daemon', 'stop', '--profile', '../bad'], {}, 'invalid profile name'],
      ['invalid AGNES_PROFILE', ['daemon', 'stop'], { AGNES_PROFILE: '../bad' }, 'invalid profile name'],
    ])(
      'returns usage error for %s without touching a legacy default home',
      async (_label, argv, extraEnv, expectedError) => {
        const dir = scratch()
        const osHome = join(dir, 'os-home')
        const { legacyHome } = createLegacyDefaultHome(osHome)
        const h = harness(dir, {}, { HOME: osHome, ...extraEnv })
        expect(await main(argv, h.io)).toBe(2)
        expect(h.err()).toContain(expectedError)
        expect(readdirSync(legacyHome)).toEqual(['legacy-state.txt'])
      },
    )
  })

  it('reports the version off the manifest rather than a literal', () => {
    expect(agnesVersion()).toBe('0.0.0')
  })
})

it('lists the fresh session tool catalog through SDK and owner-checked daemon RPC', async () => {
  const h = harness(scratch())
  expect(await main(['tools', '--json'], h.io, h.boot)).toBe(0)
  const catalog = JSON.parse(h.out())
  expect(catalog.sessionId).toMatch(/^agnes:local:local-dev:cli:tools:/)
  expect(catalog.tools).toEqual(expect.any(Array))
  expect(catalog.resources).toEqual(expect.any(Array))
  expect(catalog.tools.some((tool: { name: string }) => tool.name === 'computer_use')).toBe(false)
})
