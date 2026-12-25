import { macActionCatalog } from '@agnes/cua-macos'
import { probe } from '@agnes/cua-macos/device'
import { beforeEach, expect, it, vi } from 'vitest'
import { acquireMacPlatform } from '../../../src/platforms/macos/device.js'
import { applicationCatalog } from '../../../src/runtime/catalog.js'
import { connectDesktop } from '../../../src/runtime/connection.js'
import { ReviewScope } from '../../../src/runtime/method-review.js'
import type { DesktopPlatform, SessionScope } from '../../../src/runtime/platform.js'
import { setup } from '../../fixtures/desktop.js'

const install = {
  app: '/fixture/mac.app',
  capabilitySet: 'macos-ax-v1',
  helperBuild: 'fixture',
  manifestDigest: 'a'.repeat(64),
  executableSha256: 'test',
  contractSha256: 'test',
}
const worker = { accessibility: true, screen: false, locked: false, inputMonitoring: false }
const state = { peer: 'verified', guide: 'agh-cu-guide-v1', catalog: 'agh-cu-catalog-v2', leases: 0 }

vi.mock('@agnes/cua-macos/install', () => ({
  macArchitecture: () => 'arm64',
  macInstaller: () => ({ verify: () => install }),
}))
vi.mock('@agnes/cua-macos/lock', () => ({
  acquire() {
    state.leases++
    return () => state.leases--
  },
}))
vi.mock('../../../src/platforms/macos/approval.js', () => ({
  macApproval: () => ({ desktopSocket: '/fixture/socket', close() {} }),
}))
vi.mock('node:child_process', () => ({
  execFile() {
    throw Error('Unexpected native command')
  },
  execFileSync(_bin: string, args: string[]) {
    switch (args.join(' ')) {
      case '--launch --capability-status test':
        return Buffer.from(JSON.stringify(worker))
      case '--control-epoch':
        return Buffer.from(JSON.stringify({ instance: '1.2.3.4', controlEpoch: 7 }))
      case '--desktop-peer-status /fixture/socket':
        return Buffer.from(state.peer)
      case '--guide-check':
        return Buffer.from(state.guide)
      case '--catalog-check':
        return Buffer.from(state.catalog)
      default:
        throw Error('Unexpected native command')
    }
  },
}))

const signal = new AbortController().signal
const platform: DesktopPlatform = {
  platform: 'darwin',
  actionCatalog: macActionCatalog,
  afterHandoff: () => true,
  acquire: (scope, abort) =>
    acquireMacPlatform(
      { archive: '', manifest: '', signature: '', contractSha256: '', publicKey: '' },
      '/fixture',
      undefined,
      scope,
      abort,
    ),
}
function scope(op: SessionScope['op']): SessionScope {
  const { id } = setup()
  return {
    id,
    op,
    profile: 'fixture',
    report: undefined,
    identity: { generation: id.generation, instanceId: 'test', integrity: 'test' },
    options: {
      instanceId: 'test',
      reviewScope: new ReviewScope(),
      drained() {},
      ...(op.method === 'listApps' || op.method === 'findApps' ? { catalog: applicationCatalog() } : {}),
    },
    current: () => true,
    stop() {},
  }
}

beforeEach(() => {
  Object.assign(worker, { accessibility: true, screen: false, locked: false })
  Object.assign(state, { peer: 'verified', guide: 'agh-cu-guide-v1', catalog: 'agh-cu-catalog-v2' })
})

const operation = { method: 'getApp', params: { selector: 'app' } } as const

it('keeps signed diagnostic builds out of the execution path even with AX and screen permissions', async () => {
  install.capabilitySet = 'diagnostics-v1'
  worker.screen = true
  try {
    const session = await connectDesktop(platform, scope({ method: 'getCapabilities', params: {} }), signal)
    try {
      const summary = session.methods.discovery?.(true)
      expect(summary?.methods).toEqual(['getCapabilities', 'getActionSchema'])
      expect(summary?.keyboard).toEqual([])
      expect(summary?.permissions).toEqual({ accessibility: true, screenRecording: true })
    } finally {
      await session.close()
    }
    await expect(platform.acquire(scope(operation), signal)).rejects.toThrow('DEVICE_UNAVAILABLE')
    expect(state.leases).toBe(0)
  } finally {
    install.capabilitySet = 'macos-ax-v1'
  }
})

it('admits an authenticated AX session while management still requires both grants', async () => {
  expect((await probe(install, '/fixture/socket')).ready).toBe(false)
  const device = await platform.acquire(scope(operation), signal)
  try {
    expect(device.epoch).toBe(7)
    expect(device.inspect()).toMatchObject({
      ready: true,
      permissions: { accessibility: true, screenRecording: false },
    })
    worker.screen = true
    expect((await probe(install, '/fixture/socket')).ready).toBe(true)
    worker.screen = false
    expect(device.inspect().ready).toBe(true)
    worker.accessibility = false
    expect(device.inspect().ready).toBe(false)
  } finally {
    device.release()
  }
  expect(state.leases).toBe(0)
})

it('projects AX reads and writes independently of screen capture in the unpaired summary', async () => {
  const session = await connectDesktop(platform, scope({ method: 'getCapabilities', params: {} }), signal)
  try {
    const { discovery } = session.methods
    if (!discovery) throw Error('Missing summary')
    const ax = discovery(true)
    expect(ax.methods).toEqual(expect.arrayContaining(['findApps', 'listWindows', 'getState', 'invoke']))
    expect(ax.methods).not.toContain('screenshot')
    worker.screen = true
    expect(discovery(true).methods).toHaveLength(32)
    expect(discovery(false).methods).not.toContain('screenshot')
    // Permission facts survive an unverifiable endpoint, but they cannot
    // establish that the device currently supports even a read.
    state.guide = 'unavailable'
    for (const screen of [false, true]) {
      worker.screen = screen
      const unknown = discovery(true)
      expect(unknown.permissions).toEqual({ accessibility: true, screenRecording: screen })
      expect(new Set(unknown.methods)).toEqual(new Set(['getCapabilities', 'getActionSchema']))
      expect(unknown.keyboard).toEqual([])
    }
    worker.screen = false
    state.guide = 'input-isolated'
    const isolated = discovery(true)
    expect(isolated.methods).toContain('getState')
    expect(isolated.methods).not.toContain('invoke')
    state.guide = 'agh-cu-guide-v1'
    expect(discovery(true)).toEqual(ax)
    worker.locked = true
    expect(discovery(true).methods).not.toContain('getState')
  } finally {
    await session.close()
  }
})

it.each(['listApps', 'findApps'] as const)(
  'checks the dedicated catalog route for AX-only %s',
  async (method) => {
    state.guide = 'input-isolated'
    const request = scope(
      method === 'findApps' ? { method, params: { query: 'Editor' } } : { method, params: {} },
    )
    const session = await connectDesktop(platform, request, signal)
    try {
      expect(session.methods.discovery?.(true).methods).toContain(method)
      await session.methods.authorize(request.op, request.id, signal)
    } finally {
      await session.close()
    }
    state.catalog = 'unavailable'
    await expect(platform.acquire(request, signal)).rejects.toThrow('DESKTOP_UNAVAILABLE')
    expect(state.leases).toBe(0)
  },
)

it.each([
  ['denied', 'PERMISSION_REQUIRED'],
  ['locked', 'SESSION_LOCKED'],
  ['mismatch', 'DESKTOP_PEER_MISMATCH'],
  ['offline', 'DESKTOP_UNAVAILABLE'],
  ['isolated', 'INPUT_ISOLATED'],
  ['unavailable', 'DESKTOP_UNAVAILABLE'],
] as const)('refuses %s AX acquisition and releases its lease', async (fault, error) => {
  if (fault === 'denied') worker.accessibility = false
  if (fault === 'locked') worker.locked = true
  if (fault === 'mismatch' || fault === 'offline') state.peer = fault
  if (fault === 'isolated' || fault === 'unavailable')
    state.guide = fault === 'isolated' ? 'input-isolated' : ''
  await expect(platform.acquire(scope(operation), signal)).rejects.toThrow(error)
  expect(state.leases).toBe(0)
})
