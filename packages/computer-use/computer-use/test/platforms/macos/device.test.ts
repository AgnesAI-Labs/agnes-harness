import { createCuaApi, localMethods } from '@agnes/cua'
import { operationKind, Request } from '@agnes/cua/protocol'
import { macActionCatalog, macCapabilities } from '@agnes/cua-macos'
import { probe } from '@agnes/cua-macos/device'
import { Check } from '@sinclair/typebox/value'
import { beforeEach, expect, it, vi } from 'vitest'
import { acquireMacPlatform } from '../../../src/platforms/macos/device.js'
import { createToolDefinition } from '../../../src/plugin.js'
import { readOptions } from '../../../src/read-options.js'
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
const worker = { accessibility: true, screen: false, locked: false, inputMonitoring: true }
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
        if (state.guide === 'timeout') throw Object.assign(Error(), { code: 'ETIMEDOUT' })
        if (state.guide === 'exit') throw Object.assign(Error(), { status: 77 })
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
  Object.assign(worker, { accessibility: true, screen: false, locked: false, inputMonitoring: true })
  Object.assign(state, { peer: 'verified', guide: 'agh-cu-guide-v1', catalog: 'agh-cu-catalog-v2' })
})

const operation = { method: 'getApp', params: { selector: 'app' } } as const

// The fixture acquires the Mac device through its POSIX user identity check.
const mac = it.skipIf(typeof process.getuid !== 'function')

it.runIf(typeof process.getuid !== 'function')(
  'rejects Mac device acquisition without a user ID',
  async () => {
    await expect(connectDesktop(platform, scope(operation), signal)).rejects.toThrow('UNVERIFIED_HELPER')
    expect(state.leases).toBe(0)
  },
)

mac('blocks signed diagnostics from execution even with AX and screen permissions', async () => {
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

mac('admits an authenticated AX session while management still requires both grants', async () => {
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

mac('projects AX reads and writes independently of screen capture in the unpaired summary', async () => {
  const session = await connectDesktop(platform, scope({ method: 'getCapabilities', params: {} }), signal)
  try {
    const { discovery } = session.methods
    if (!discovery) throw Error('Missing summary')
    const methods = Request.anyOf.map((branch) => branch.properties.method.const)
    expect(new Set([...localMethods, ...macCapabilities.methods])).toEqual(new Set(methods))
    const ax = discovery(true)
    expect(ax.methods).toEqual(methods.filter((name) => name !== 'screenshot'))
    worker.screen = true
    const full = discovery(true)
    expect(full.methods).toEqual(methods)
    expect(discovery(false).methods).toEqual(ax.methods)
    for (const fault of ['unavailable', 'timeout', 'exit']) {
      state.guide = fault
      expect(() => discovery(true)).toThrow(fault === 'timeout' ? 'TIMEOUT' : 'DESKTOP_UNAVAILABLE')
      state.guide = 'agh-cu-guide-v1'
      expect(discovery(true)).toEqual(full)
    }
    state.guide = 'input-isolated'
    const isolated = discovery(true)
    expect(isolated.methods).toEqual(methods.filter((name) => operationKind(name) !== 'write'))
    expect(isolated.keyboard).toEqual([])
    state.guide = 'agh-cu-guide-v1'
    worker.inputMonitoring = false
    expect(discovery(true).methods).toEqual(methods)
    worker.inputMonitoring = true
    for (const fault of ['accessibility', 'locked'] as const) {
      worker[fault] = fault === 'locked'
      expect(discovery(true).methods).toEqual(['getCapabilities', 'getActionSchema'])
      worker[fault] = fault !== 'locked'
      expect(discovery(true)).toEqual(full)
    }
  } finally {
    await session.close()
  }
})

mac.each(['listApps', 'findApps'] as const)(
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

mac.each([
  ['denied', 'PERMISSION_REQUIRED'],
  ['locked', 'SESSION_LOCKED'],
  ['mismatch', 'DESKTOP_PEER_MISMATCH'],
  ['offline', 'DESKTOP_UNAVAILABLE'],
  ['isolated', 'INPUT_ISOLATED'],
  ['unavailable', 'DESKTOP_UNAVAILABLE'],
  ['timeout', 'TIMEOUT'],
] as const)('refuses %s AX acquisition and releases its lease', async (fault, error) => {
  if (fault === 'timeout') state.guide = 'timeout'
  if (fault === 'denied') worker.accessibility = false
  if (fault === 'locked') worker.locked = true
  if (fault === 'mismatch' || fault === 'offline') state.peer = fault
  if (fault === 'isolated' || fault === 'unavailable')
    state.guide = fault === 'isolated' ? 'input-isolated' : ''
  await expect(platform.acquire(scope(operation), signal)).rejects.toThrow(error)
  expect(state.leases).toBe(0)
})

it('shares the Mac provider variants with both model schemas and the object API', async () => {
  const options = readOptions('darwin')
  for (const feature of ['html', 'expandedState', 'statePages'] as const)
    expect(options?.[feature]).toBe(macCapabilities.features.includes(feature))
  const window = { appHandle: 'a', windowId: 'w' }
  const invoke = vi.fn(async () => ({ dispatched: true }))
  for (const view of ['text', 'vision'] as const) {
    const tool = createToolDefinition(view, '2020-12', options)
    if (!tool.modelParameters) throw Error('missing model schema')
    const expected = Request.anyOf
      .map((branch) => branch.properties.method.const)
      .filter((method) => view === 'vision' || method !== 'screenshot')
    const api = createCuaApi(invoke, view, options)
    const html = { ...window, text: 'body', format: 'html' } as const
    for (const schema of [tool.parameters, tool.modelParameters]) {
      expect(
        schema.anyOf.map(
          (branch: { properties: { method: { const: string } } }) => branch.properties.method.const,
        ),
      ).toEqual(expected)
      expect(Check(schema, { method: 'paste', params: html })).toBe(false)
      expect(Check(schema, { method: 'paste', params: { ...html, format: 'text' } })).toBe(true)
      const point = { ...window, x: 0, y: 1 }
      expect(Check(schema, { method: 'click', params: point })).toBe(view === 'vision')
      expect(Check(schema, { method: 'click', params: { ...point, relative: true } })).toBe(true)
    }
    await expect(api.paste(html)).rejects.toThrow('INVALID_REQUEST')
    expect(invoke).not.toHaveBeenCalled()
  }
})
