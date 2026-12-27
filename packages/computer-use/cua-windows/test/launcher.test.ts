import { createHash, createHmac } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { LaunchSpec, MethodCall } from '@agnes/cua-contract'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import {
  type DevelopmentTarget,
  executable,
  type WindowsInstallation,
  windowsDevelopmentDial,
  windowsExecutionCapabilities,
  windowsLaunchSpec,
} from '../src/index.js'

type FakeServer = {
  closed: boolean
  accept?: ((socket: unknown) => void) | undefined
}
type MockOptions = {
  role: string
  verifiedPeer: unknown
  pairingKey: Buffer
  contractSha256: string
  work: { incoming: unknown; send: (data: Buffer) => void }
  control: { incoming: unknown; send: (data: Buffer) => void }
  grantCurrent: (lease: unknown, revision: number) => boolean
  close: () => void
}
type MockConnection = {
  options: MockOptions
  operations: Array<Record<string, unknown>>
  disposed: boolean
  peer: unknown
  dispose(): Promise<void>
  operate(lease: unknown, input: Record<string, unknown>): Promise<unknown>
}

const native = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileSync: vi.fn(),
  createNativeDial:
    vi.fn<
      (
        factory: () => Promise<MockOptions>,
      ) => (spec: LaunchSpec, signal: AbortSignal) => Promise<MockConnection>
    >(),
  servers: [] as FakeServer[],
  children: [] as FakeChild[],
  connections: [] as MockConnection[],
}))
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: native.spawn,
  execFileSync: native.execFileSync,
}))
vi.mock('node:net', () => ({
  createServer(accept?: (socket: unknown) => void) {
    const server = {
      closed: false,
      accept,
      once() {},
      on() {},
      off() {},
      listen(_path: string, ready: () => void) {
        ready()
      },
      close() {
        server.closed = true
      },
    }
    native.servers.push(server)
    return server
  },
}))
vi.mock('@agnes/cua/native-client', () => ({
  createNativeDial: native.createNativeDial,
}))

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null
  kill = vi.fn()
}

beforeEach(() => {
  native.servers.length = 0
  native.children.length = 0
  native.connections.length = 0
  native.spawn.mockReset()
  native.spawn.mockImplementation(() => {
    throw new Error('SPAWN_CALLED')
  })
  native.execFileSync.mockReset()
  native.execFileSync.mockImplementation(() =>
    Buffer.from(JSON.stringify({ instance: 'a'.repeat(32), controlEpoch: 1 })),
  )
  native.createNativeDial.mockReset()
  native.createNativeDial.mockImplementation((factory) => async (spec, signal) => {
    const options = await factory()
    const operations: Array<Record<string, unknown>> = []
    const connection: MockConnection = {
      options,
      operations,
      disposed: false,
      peer: { spec, connection: 'test-connection', closed: signal },
      async dispose() {
        connection.disposed = true
      },
      async operate(_lease, input) {
        operations.push(input)
        return { result: { dispatched: true } }
      },
    }
    native.connections.push(connection)
    return connection
  })
})

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

function temporaryApp(write = true) {
  const app = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'agh-win-helper-')))
  if (write) writeFileSync(join(app, executable), 'helper-bytes')
  onTestFinished(() => rmSync(app, { recursive: true, force: true }))
  return app
}

type InstallPatch = {
  channel?: 'release'
  capabilitySet?: string
  debugIdentity?: string | null
  helperBuild?: string
  manifestDigest?: string
  executableSha256?: string
  desktopControl?: { instance: string; controlEpoch: number } | null
  grantCurrent?: WindowsInstallation['grantCurrent']
  consumeMethod?: WindowsInstallation['consumeMethod']
}

function installation(app: string, patch: InstallPatch = {}): WindowsInstallation {
  const file = join(app, executable)
  const bytes = existsSync(file) ? readFileSync(file) : Buffer.alloc(0)
  return {
    ...(patch.channel === undefined ? {} : { channel: patch.channel }),
    ...(patch.desktopControl === null
      ? {}
      : {
          desktopControl: patch.desktopControl ?? {
            instance: 'a'.repeat(32),
            controlEpoch: 1,
          },
        }),
    capabilitySet: patch.capabilitySet ?? windowsExecutionCapabilities.capabilitySet,
    ...(patch.debugIdentity === null ? {} : { debugIdentity: patch.debugIdentity ?? 'debug-identity' }),
    app,
    executableSha256: patch.executableSha256 ?? sha(bytes),
    contractSha256: 'c'.repeat(64),
    manifestDigest: patch.manifestDigest ?? 'd'.repeat(64),
    helperBuild: patch.helperBuild ?? '1.2.0+debug',
    grantCurrent: patch.grantCurrent ?? (() => false),
    consumeMethod: patch.consumeMethod ?? (() => false),
  }
}

const seat = { device: 'pc', desktop: 'seat' } as const

it('rejects an aborted dial or a release helper without Desktop approval before touching the installation', async () => {
  const app = temporaryApp()
  const install = installation(app)
  const spec = windowsLaunchSpec(install, 'x64', seat)
  const aborted = new AbortController()
  aborted.abort()
  await expect(windowsDevelopmentDial(install)(spec, aborted.signal)).rejects.toMatchObject({
    name: 'AbortError',
  })
  const release = installation(app, {
    channel: 'release',
    helperBuild: '1.2.0+release',
    debugIdentity: null,
  })
  const releaseSpec = windowsLaunchSpec(release, 'x64', seat)
  const targets: DevelopmentTarget[] = [
    { kind: 'sample' },
    { kind: 'model', onExit() {} },
    { kind: 'local-user' },
  ]
  for (const target of targets)
    await expect(
      windowsDevelopmentDial(release, target)(releaseSpec, new AbortController().signal),
    ).rejects.toThrow('DESKTOP_REQUIRED')
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.execFileSync).not.toHaveBeenCalled()
  expect(native.servers).toEqual([])
})

it('refuses an installation, executable or target that does not verify', async () => {
  const app = temporaryApp()
  const base = installation(app)
  const spec = windowsLaunchSpec(base, 'x64', seat)
  const signal = new AbortController().signal
  const cases: Array<[WindowsInstallation, LaunchSpec]> = [
    [installation(app, { capabilitySet: 'diagnostics-v1' }), spec],
    [installation(app, { debugIdentity: null }), spec],
    [installation(app, { debugIdentity: '   ' }), spec],
    [installation(app, { manifestDigest: 'e'.repeat(64) }), spec],
    [installation(app, { executableSha256: 'f'.repeat(64) }), spec],
    [installation(app, { helperBuild: '1.2.0+release' }), spec],
    [installation(app, { helperBuild: '1.2.1+debug' }), spec],
    (() => {
      const install = installation(app, { helperBuild: '1.2.0' })
      return [install, windowsLaunchSpec(install, 'x64', seat)]
    })(),
    [base, { ...spec, platform: 'darwin' } as LaunchSpec],
    [base, { ...spec, arch: 'arm64' } as LaunchSpec],
    [base, { ...spec, protocol: 1 } as unknown as LaunchSpec],
    [base, { ...spec, manifestDigest: 'f'.repeat(64) }],
    [base, { ...spec, helperBuild: '1.2.1+debug' }],
  ]
  for (const [install, launch] of cases)
    await expect(windowsDevelopmentDial(install)(launch, signal)).rejects.toThrow('UNVERIFIED_HELPER')

  const empty = temporaryApp(false)
  const missing = installation(empty)
  await expect(
    windowsDevelopmentDial(missing)(windowsLaunchSpec(missing, 'x64', seat), signal),
  ).rejects.toThrow('UNVERIFIED_HELPER')
  expect(native.spawn).not.toHaveBeenCalled()
  expect(native.execFileSync).not.toHaveBeenCalled()
  expect(native.servers).toEqual([])
})

it('reads the desktop control stamp when the installation does not pin one', async () => {
  const app = temporaryApp()
  const install = installation(app, { desktopControl: null })
  const spec = windowsLaunchSpec(install, 'x64', seat)
  const signal = new AbortController().signal
  native.execFileSync.mockReturnValueOnce(Buffer.from('{}'))
  await expect(windowsDevelopmentDial(install)(spec, signal)).rejects.toThrow('DESKTOP_UNAVAILABLE')
  expect(native.execFileSync).toHaveBeenCalledWith(
    join(app, executable),
    ['--control-epoch'],
    expect.objectContaining({ env: {} }),
  )
  expect(native.spawn).not.toHaveBeenCalled()
  native.execFileSync.mockReturnValueOnce(
    Buffer.from(JSON.stringify({ instance: 'b'.repeat(32), controlEpoch: 3 })),
  )
  await expect(windowsDevelopmentDial(install)(spec, signal)).rejects.toThrow('SPAWN_CALLED')
  expect(native.spawn).toHaveBeenCalledOnce()
})

it('accepts a matching debug or release installation and rejects a debug identity on release', async () => {
  const app = temporaryApp()
  const debug = installation(app)
  await expect(
    windowsDevelopmentDial(debug)(windowsLaunchSpec(debug, 'x64', seat), new AbortController().signal),
  ).rejects.toThrow('SPAWN_CALLED')
  expect(native.spawn).toHaveBeenCalledWith(
    join(app, executable),
    ['--launch', debug.executableSha256, expect.stringMatching(/^agh-cua-[0-9a-f]{32}$/)],
    { stdio: ['pipe', 'pipe', 'ignore'], env: {} },
  )
  expect(native.execFileSync).not.toHaveBeenCalled()

  native.spawn.mockClear()
  const release = installation(app, {
    channel: 'release',
    helperBuild: '1.2.0+release',
    debugIdentity: null,
  })
  await expect(
    windowsDevelopmentDial(release, { kind: 'desktop', onExit() {} })(
      windowsLaunchSpec(release, 'x64', seat),
      new AbortController().signal,
    ),
  ).rejects.toThrow('SPAWN_CALLED')
  expect(native.spawn).toHaveBeenCalledOnce()

  const mixed = installation(app, { channel: 'release', helperBuild: '1.2.0+release' })
  await expect(
    windowsDevelopmentDial(mixed, { kind: 'desktop', onExit() {} })(
      windowsLaunchSpec(mixed, 'x64', seat),
      new AbortController().signal,
    ),
  ).rejects.toThrow('UNVERIFIED_HELPER')
})

it('bootstraps the helper over the named pipe and signs each operation with the pairing secret', async () => {
  const app = temporaryApp()
  const grantCurrent = vi.fn(() => true)
  const consumeMethod = vi
    .fn()
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(true)
    .mockReturnValueOnce(false)
    .mockReturnValue(true)
  const install = installation(app, { grantCurrent, consumeMethod })
  const spec = windowsLaunchSpec(install, 'x64', seat)
  let child: FakeChild | undefined
  native.spawn.mockImplementationOnce(() => {
    child = new FakeChild()
    native.children.push(child)
    return child
  })
  const abort = new AbortController()
  const pending = windowsDevelopmentDial(install)(spec, abort.signal)
  await new Promise((resolve) => setImmediate(resolve))
  expect(native.spawn).toHaveBeenCalledOnce()
  const server = native.servers.at(-1)
  expect(server).toBeDefined()
  const socket = new PassThrough()
  const bootstrap = new Promise<Buffer>((resolve) => socket.once('data', (chunk: Buffer) => resolve(chunk)))
  server?.accept?.(socket)
  const bytes = await bootstrap
  const size = bytes.readUInt32BE(0)
  expect(size).toBe(bytes.length - 4)
  const payload = JSON.parse(bytes.subarray(4, 4 + size).toString('utf8')) as Record<string, unknown>
  expect(Object.keys(payload).sort()).toEqual([
    'arch',
    'contractSha256',
    'desktop',
    'desktopControl',
    'device',
    'helperBuild',
    'manifestDigest',
    'platform',
    'protocol',
    'secret',
  ])
  expect(payload).toMatchObject({
    platform: 'win32',
    arch: 'x64',
    protocol: 2,
    device: 'pc',
    desktop: 'seat',
    helperBuild: install.helperBuild,
    manifestDigest: install.manifestDigest,
    contractSha256: install.contractSha256,
    desktopControl: install.desktopControl,
  })
  const connection = await pending
  const dialed = native.connections.at(-1)
  if (!dialed) throw Error('missing connection')
  const secret = dialed.options.pairingKey
  expect(payload.secret).toBe(secret.toString('base64'))
  expect(secret.length).toBe(32)
  expect(dialed.options.role).toBe('execution')
  expect(dialed.options.verifiedPeer).toBe(spec)
  expect(dialed.options.contractSha256).toBe(install.contractSha256)
  expect(dialed.options.work.incoming).toBe(child?.stdout)
  expect(dialed.options.control.incoming).toBe(socket)
  const lease = { id: 'lease-1', connection: 'test-connection', epoch: 1, ttlMs: 15000 }
  expect(dialed.options.grantCurrent(lease, 4)).toBe(true)
  expect(grantCurrent).toHaveBeenCalledWith(lease, 4)
  expect(server?.closed).toBe(true)

  const base = {
    operationId: 'op-1',
    toolUseId: 'tool-1',
    grantRevision: 3,
    cancelEpoch: 2,
    request: '{"method":"getApp","params":{"selector":"app"}}',
    permit: 'unsigned',
  }
  const permitFor = (input: { destination?: 'history' | 'sample' }) =>
    createHmac('sha256', secret)
      .update(
        [
          'agh-method-v2',
          input.destination ?? 'client',
          lease.connection,
          lease.id,
          base.operationId,
          base.toolUseId,
          String(base.grantRevision),
          String(base.cancelEpoch),
          sha(base.request),
        ].join('\0'),
      )
      .digest('base64')

  const first = base as MethodCall
  await expect(connection.operate(lease, first, abort.signal)).resolves.toEqual({
    result: { dispatched: true },
  })
  expect(dialed.operations[0]).toEqual({ ...base, permit: permitFor({}) })
  expect(consumeMethod).toHaveBeenCalledTimes(1)

  const second = { ...base, destination: 'history' } as MethodCall
  await connection.operate(lease, second, abort.signal)
  expect(dialed.operations[1]).toEqual({
    ...base,
    destination: 'history',
    permit: permitFor({ destination: 'history' }),
  })

  const third = { ...base, operationId: 'op-3' } as MethodCall
  await expect(connection.operate(lease, third, abort.signal)).rejects.toThrow('DENIED')
  expect(dialed.operations).toHaveLength(2)

  if (!child) throw Error('missing child')
  child.exitCode = 0
  child.emit('exit')
  await expect(connection.operate(lease, third, abort.signal)).rejects.toThrow('DENIED')
  expect(consumeMethod).toHaveBeenCalledTimes(3)
})
