import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectUI, ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, textTurn, toolTurn } from '@agnes/core/testkit'
import { localMethods } from '@agnes/cua'
import { operationKind, Request } from '@agnes/cua/protocol'
import { macCapabilities, macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { Check } from '@sinclair/typebox/value'
import { expect, it, vi } from 'vitest'
import { actionConsole } from '../../../src/diagnostics/actions.js'
import { macNativeAction } from '../../../src/platforms/macos/index.js'
import { createToolDefinition } from '../../../src/plugin.js'
import { openDesktopHistory } from '../../../src/runtime/history-store.js'
import { setup } from '../../fixtures/desktop.js'
import { epochFor, home, png } from '../../fixtures/history.js'
import { mockMacConnection } from './fixtures/connection.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ screen: false, revision: 1, fault: '', confirm: vi.fn(), history: vi.fn() }))
function inspectMac() {
  return { locked: false, screen: fake.screen, accessibility: true, inputMonitoring: true }
}
vi.mock('@agnes/cua-macos/catalog', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos/catalog')>()),
  readCatalog: async () => [
    {
      name: 'Editor',
      bundle: 'org.test.editor',
      identity: 'a'.repeat(64),
      binding: 'b'.repeat(64),
      strong: true,
      running: true,
    },
    {
      name: 'Viewer',
      bundle: 'org.test.viewer',
      identity: 'c'.repeat(64),
      binding: 'd'.repeat(64),
      strong: true,
      running: true,
    },
  ],
}))
// Keep installation verification, TCC and the native transport outside the
// test. Run the actual acquisition, catalog, binding and summary adapters.
vi.mock('@agnes/cua-macos/lock', () => ({ acquire: () => () => {} }))
vi.mock('@agnes/cua-macos/install', () => ({
  macArchitecture: () => 'arm64',
  macInstaller: () => ({
    verify: () => ({
      app: '/fixture',
      executableSha256: 'test',
      capabilitySet: 'macos-ax-v1',
      helperBuild: 'fixture',
      manifestDigest: 'a'.repeat(64),
    }),
  }),
}))
vi.mock('node:child_process', async (load) => ({
  ...(await load<typeof import('node:child_process')>()),
  execFileSync(_path: string, args: string[]) {
    switch (args.join(' ')) {
      case '--control-epoch':
        return Buffer.from(JSON.stringify({ instance: '1.2.3.4', controlEpoch: 0 }))
      case '--desktop-peer-status /fixture/socket':
        return Buffer.from('verified')
      case '--catalog-check':
        return Buffer.from('agh-cu-catalog-v2')
      case '--launch --capability-status test':
        if (fake.fault === 'exit') throw Object.assign(Error(), { status: 77 })
        return Buffer.from(JSON.stringify(inspectMac()))
      case '--guide-check':
        if (fake.fault === 'version') throw Object.assign(Error(), { status: 78 })
        if (fake.fault === 'timeout') throw Object.assign(Error(), { status: 75 })
        return Buffer.from(fake.fault || 'agh-cu-guide-v1')
      default:
        throw Error('unexpected command')
    }
  },
}))
vi.mock('../../../src/platforms/macos/approval.js', () => ({
  macApproval: () => ({
    mode: 'app',
    desktopSocket: '/fixture/socket',
    preflight: async () => {},
    current: () => true,
    grantRevision: () => fake.revision,
    confirm: fake.confirm,
    history: fake.history,
    historyApp: () => 'b'.repeat(64),
    close() {},
  }),
}))

// The Mac provider opens the owner-only POSIX handoff store before dispatch.
const mac = it.skipIf(typeof process.getuid !== 'function')

mac('binds direct methods to the reviewed app, session, grant and one-use permit', async () => {
  const { origin, id } = setup()
  const dir = home()
  writeFileSync(join(dir, 'desktop-access.json'), '{}', { mode: 0o600 })
  const mount = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'local-dev',
    dir,
  )
  const row = mount(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing row')
  const { review, lifecycle } = row
  const signal = AbortSignal.timeout(5000)
  fake.screen = true
  fake.revision = 1
  const seen: unknown[] = []
  let fieldWrite = ''
  let viewer = ''
  let unavailable = false
  let metadataOnly = true
  let twins = false
  let empty = false
  let preflight: { toolUseId: string; operationId: string } | undefined
  let remote = false
  let token = 'parked'
  let rotate = false
  const privateFrames: string[] = []
  let clickId = ''
  let screenshotId = ''
  const bounds = { x: 0, y: 1, width: 30, height: 40 }
  const windows = [
    {
      windowId: 'w',
      appName: 'Editor',
      title: 'Draft',
      bounds,
      isOnScreen: true,
      onCurrentSpace: null,
    },
  ]
  vi.mocked(macDevelopmentDial).mockImplementation((install, target) => async (spec) => {
    const { helper, probe } = syntheticDesktop()
    helper.operate = async (lease, method) => {
      expect(install.consumeMethod?.(lease, method)).toBe(true)
      expect(install.consumeMethod?.(lease, method)).toBe(false)
      const op = JSON.parse(method.request)
      expect(method.stateBytes).toBeUndefined()
      if (method.destination === 'history') {
        expect(op).toEqual({ method: 'screenshot', params: { appHandle: 'a', windowId: 'w' } })
        privateFrames.push(method.operationId)
      } else seen.push(op)
      if (op.method === 'getApp' && op.params.selector === viewer)
        return { appHandle: 'v', name: 'Viewer', running: true }
      if (op.method === 'getApp') return { appHandle: 'a', name: 'Editor', running: true }
      if (op.method === 'activate') {
        expect(method.allowReopen).toBeUndefined()
        return { dispatched: true, foregroundChanged: true }
      }
      if (op.method === 'show') {
        expect(method.allowReopen).toBe(empty ? true : undefined)
        if (empty) {
          expect(method).toMatchObject({ reopenFocus: true })
          return { dispatched: true, windowId: null, foregroundChanged: true }
        }
        expect(method.toolUseId).toBe(preflight?.toolUseId)
        expect(method.operationId).not.toBe(preflight?.operationId)
        preflight = undefined
        if (remote && rotate) token = 'parked-B'
        return { dispatched: false, windowId: metadataOnly ? token : 'w', foregroundChanged: false }
      }
      const metadata = () =>
        windows.map((row) => ({
          ...row,
          windowId: token,
          metadataOnly: true,
          ...(remote ? { displayedOnSpace: true, onCurrentSpace: false, isOnScreen: false } : {}),
        }))
      if (op.method === 'listWindows') {
        if (unavailable) throw Error('UNAVAILABLE')
        preflight = method
        if (empty) return []
        if (twins) return [{ ...windows[0], windowId: 'twin' }, ...windows]
        return metadataOnly ? metadata() : windows
      }
      if (op.method === 'getState' && metadataOnly) {
        expect(op.params.windowId).toBe(token)
        token = rotate ? 'parked-C' : 'parked-A'
        return {
          ...op.params,
          snapshotId: 'new',
          tree: '',
          truncated: true,
          hasUnreadableElements: true,
          windows: metadata(),
        }
      }
      if (op.method === 'getState' && ('cursor' in op.params || 'maxElements' in op.params)) {
        const next = 'cursor' in op.params
        expect(op.params).toEqual({
          appHandle: 'a',
          windowId: 'w',
          ...(next ? { cursor: 'second' } : { maxElements: 100000, maxDepth: 512 }),
        })
        return {
          appHandle: 'a',
          windowId: 'w',
          snapshotId: 'paged',
          tree: next ? 'second row' : 'first row',
          windows,
          truncated: true,
          ...(next ? {} : { nextCursor: 'second' }),
        }
      }
      if (op.method === 'getState')
        return { ...op.params, snapshotId: 'new', tree: '', truncated: false, windows: [] }
      if (op.method === 'screenshot')
        return {
          windowId: op.params.windowId,
          mimeType: 'image/png',
          coordinateSpace: 'screenshot-pixels',
          data: png().toString('base64'),
          pixelWidth: 1,
          pixelHeight: 1,
          bounds,
        }
      if (op.method === 'wait') return { matched: false, timedOut: true, changed: false }
      if (op.method === 'setValue') {
        fieldWrite = method.operationId
        return { dispatched: true }
      }
      if (op.method === 'pressKey' && op.params.key === 'Enter') expect(method.fieldWrite).toBeUndefined()
      if (['click', 'pressKey', 'scroll'].includes(op.method)) return { dispatched: true }
      throw Error('unexpected operation')
    }
    helper.dispose = async () => {
      target?.onExit?.()
    }
    return mockMacConnection(spec, helper, probe.peer.connection, inspectMac)
  })
  const stage = Object.assign(
    vi.fn(async (frame) => {
      expect(frame.bytes).toEqual(png())
      expect(frame.current()).toBe(true)
      frame.settle(true)
    }),
    { maxEdge: 1024, maxBytes: 65536 },
  )
  const run = async (
    method: string,
    params: Record<string, string | number | boolean>,
    revoke = false,
    session = id.session,
  ) => {
    const call = {
      ...id,
      session,
      generation: review.generation,
      toolUseId: crypto.randomUUID(),
      imageInput: true,
    }
    const input = { method, params }
    if (method === 'click' && !clickId && fake.history()) clickId = call.toolUseId
    if (method === 'screenshot') screenshotId = call.toolUseId
    const ready = await review.prepare(call, input, signal, { seq: 1, text: 'inspect Editor' })
    if (ready.kind === 'deny' || ready.kind === 'access') return ready
    if (empty && method === 'show')
      expect(ready).toMatchObject({
        approval: 'covered',
        summary: expect.stringMatching(/L2.*重新打开.*仅本次允许目标应用自行切换到前台/),
      })
    const proof = {
      ...ready,
      authorizationId: 'allowed',
      decisionId: 'human',
      effectId: 'effect',
      intentSeq: '1',
      attempt: 1 as const,
      generation: call.generation,
    }
    const token = await review.issuePermit(call, proof, signal)
    const permit = review.invocation(token)
    expect(() => review.invocation(token)).toThrow('STALE_REVIEW')
    if (revoke) fake.revision++
    return permit.invoke(call.toolUseId, input, signal, stage, undefined, 6144)
  }
  empty = true
  metadataOnly = false
  const output: unknown[] = []
  const enter = () => ({ method: 'pressKey', params: { appHandle: 'a', key: 'Enter' } })
  const commands = [
    () => ({ method: 'findApps', params: { query: 'Editor' } }),
    () => ({ method: 'getApp', params: { selector: (output[0] as { id: string }[])[0]?.id } }),
    () => ({ method: 'listWindows', params: { appHandle: 'a' } }),
    () => ({ method: 'show', params: { appHandle: 'a' } }),
    () => ({ method: 'show', params: { appHandle: 'a' } }),
    () => ({ method: 'listWindows', params: { appHandle: 'a' } }),
    () => ({ method: 'getState', params: { appHandle: 'a', windowId: 'w' } }),
    enter,
    () => ({
      method: 'setValue',
      params: {
        appHandle: 'a',
        windowId: 'w',
        snapshotId: 'new',
        elementId: 'field',
        value: 'https://example.org/#',
      },
    }),
    () => ({ method: 'getState', params: { appHandle: 'a', windowId: 'w' } }),
    enter,
    enter,
  ]
  await actionConsole(
    mount,
    'trusted',
    id.session,
    signal,
    async (prompt) => {
      expect(prompt).toBe('action> ')
      return JSON.stringify(commands.shift()?.()) ?? 'exit'
    },
    (line) => {
      output.push(JSON.parse(line))
      if (output.length === 5) empty = false
    },
  )
  expect(output.slice(1)).toMatchObject([
    { appHandle: 'a' },
    [],
    { dispatched: true, foregroundChanged: true },
    { dispatched: true, foregroundChanged: true },
    windows,
    { snapshotId: 'new' },
    { dispatched: true },
    { dispatched: true },
    { snapshotId: 'new' },
    { dispatched: true },
    { dispatched: true },
  ])
  expect(seen.filter((op) => (op as { method: string }).method === 'show')).toHaveLength(2)
  expect(macDevelopmentDial).toHaveBeenCalledTimes(1)
  vi.mocked(macDevelopmentDial).mockClear()
  seen.length = 0
  metadataOnly = true
  await lifecycle.open(signal)
  try {
    if (!review.textModelParameters) throw Error('Missing text model schema')
    expect(
      Check(review.textModelParameters(), {
        method: 'getState',
        params: { appHandle: 'a', windowId: 'w', cursor: 'next' },
      }),
    ).toBe(true)
    const methods = Request.anyOf.map((branch) => branch.properties.method.const)
    expect(new Set(methods)).toEqual(new Set([...localMethods, ...macCapabilities.methods]))
    const summary = () => run('getCapabilities', {})
    const cold = await summary()
    expect(cold).toMatchObject({ platform: 'darwin', browser: false, methods })
    const running = await run('listApps', {})
    if (!Array.isArray(running)) throw Error('missing catalog')
    const second = running.find(
      (app) => app && typeof app === 'object' && 'displayName' in app && app.displayName === 'Viewer',
    )
    if (!second || typeof second !== 'object' || !('id' in second)) throw Error('missing viewer')
    viewer = String(second.id)
    const apps = await run('findApps', { query: 'Editor' })
    if (!Array.isArray(apps) || typeof apps[0] !== 'object' || !apps[0] || !('id' in apps[0]))
      throw Error('missing app')
    const selector = String(apps[0].id)
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'a' })
    expect(await summary()).toEqual(cold)
    expect(await run('getApp', { selector: viewer })).toMatchObject({ appHandle: 'v' })
    expect(await summary()).toEqual(cold)
    // This is the historical read-only subset. Require positive isolation
    // evidence for it, never infer it merely from a second live binding.
    fake.fault = 'input-isolated'
    expect(await summary()).toEqual({
      ...cold,
      keyboard: [],
      methods: methods.filter((method) => operationKind(method) !== 'write'),
    })
    fake.fault = ''
    expect(await summary()).toEqual(cold)
    const noWindow = { kind: 'deny', code: 'WINDOW_NOT_EXPOSED' }
    // An app-level show can restore a metadata-only window without foreground focus.
    expect(await run('show', { appHandle: 'a' })).toMatchObject({
      dispatched: false,
      windowId: 'parked',
      foregroundChanged: false,
    })
    expect(await run('listWindows', { appHandle: 'a' })).toMatchObject([{ metadataOnly: true }])
    expect(await run('show', { appHandle: 'a', windowId: 'parked' })).toMatchObject(noWindow)
    expect(await run('getState', { appHandle: 'a', windowId: 'parked' })).toMatchObject({ snapshotId: 'new' })
    remote = true
    token = '42'
    expect(await run('show', { appHandle: 'a' })).toMatchObject({ dispatched: false, windowId: '42' })
    // An app activation may return no window. Only the same observed
    // WindowServer number can be recovered, via a new signed list.
    expect(await run('activate', { appHandle: 'a' })).toMatchObject({ dispatched: true })
    expect(await run('screenshot', { appHandle: 'a', windowId: '43' })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    fake.confirm.mockResolvedValue(true)
    expect(await run('screenshot', { appHandle: 'a', windowId: '42' })).toMatchObject({
      windowId: '42',
      pixelWidth: 1,
      pixelHeight: 1,
    })
    expect(fake.confirm.mock.calls.map(([reason]) => reason)).toEqual(['readPixels', 'pixels'])
    fake.confirm.mockReset()
    stage.mockClear()
    rotate = true
    token = 'parked-A'
    expect(await run('show', { appHandle: 'a' })).toEqual({
      dispatched: false,
      windowId: 'parked-B',
      foregroundChanged: false,
    })
    const at = (windowId: string) => ({ appHandle: 'a', windowId })
    expect(await run('getState', at('parked-A'))).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('show', at('parked-B'))).toMatchObject(noWindow)
    expect(await run('getState', at('parked-B'))).toMatchObject({
      windowId: 'parked-B',
      tree: '',
      truncated: true,
      hasUnreadableElements: true,
      windows: [{ windowId: 'parked-C', metadataOnly: true }],
    })
    expect(await run('getState', at('parked-B'))).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('click', { ...at('parked-C'), x: 1, y: 2 })).toMatchObject(noWindow)
    expect(await run('screenshot', at('parked-C'))).toMatchObject({
      kind: 'deny',
      code: 'ACCESS_CANCELLED',
    })
    fake.confirm.mockReset()
    remote = false
    metadataOnly = false
    expect(await run('show', { appHandle: 'a' })).toMatchObject({ dispatched: false, windowId: 'w' })
    twins = true
    expect(await run('show', { appHandle: 'a' })).toMatchObject({ dispatched: false, windowId: 'w' })
    expect(await run('getState', at('twin'))).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('activate', { appHandle: 'wrong' })).toMatchObject({ kind: 'deny' })
    expect(await run('activate', { appHandle: 'a' })).toMatchObject({ dispatched: true })
    twins = false
    empty = true
    expect(await run('show', { appHandle: 'a' })).toEqual({
      dispatched: true,
      windowId: null,
      foregroundChanged: true,
    })
    empty = false
    expect(await run('getState', at('w'))).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('listWindows', { appHandle: 'a' })).toEqual(windows)
    const window = { appHandle: 'a', windowId: 'w' }
    expect(await run('getState', { ...window, maxElements: 100000, maxDepth: 512 })).toMatchObject({
      snapshotId: 'paged',
      nextCursor: 'second',
    })
    expect(await run('getState', { ...window, cursor: 'second' })).toMatchObject({
      snapshotId: 'paged',
      tree: 'second row',
      truncated: true,
    })
    expect(await run('getState', window)).toMatchObject({ snapshotId: 'new' })
    expect(await run('getState', { ...window, windowId: 'other' })).toMatchObject({ kind: 'deny' })
    expect(await run('listWindows', { appHandle: 'other' })).toMatchObject({ kind: 'deny' })
    expect(await run('listWindows', { appHandle: 'a' })).toEqual(windows)
    unavailable = true
    await expect(run('listWindows', { appHandle: 'a' })).rejects.toThrow('UNAVAILABLE')
    unavailable = false
    expect(await run('getState', window)).toMatchObject({ snapshotId: 'new' })
    const point = { ...window, x: 0, y: 0 }
    await expect(run('click', point)).rejects.toThrow()
    fake.confirm.mockResolvedValue(true)
    const result = await createToolDefinition('vision').execute({ method: 'screenshot', params: window }, {
      session: { toolUseId: 'capture' },
      signal,
      nativeActionInvocation: { invoke: () => run('screenshot', window) },
    } as never)
    expect(JSON.stringify(result)).not.toContain(png().toString('base64'))
    expect(fake.confirm.mock.calls.map(([reason]) => reason)).toEqual(['readPixels', 'pixels'])
    expect(stage).toHaveBeenCalledOnce()
    expect(privateFrames).toEqual([])
    const consent = 'f'.repeat(64)
    const epoch = epochFor(dir, 'local-dev', id)
    writeFileSync(
      join(dir, 'desktop-history.json'),
      JSON.stringify([
        { ...epoch, id: consent, revision: 1, duration: 3600000, until: Date.now() + 3600000 },
      ]),
      { mode: 0o600 },
    )
    // History approval arriving during model delivery cannot cover pixels
    // that were already captured without it.
    stage.mockImplementationOnce(async (frame) => {
      frame.settle(true)
      fake.history.mockReturnValue(consent)
    })
    await run('screenshot', window)
    const late = screenshotId
    // A failed summary cannot consume the previously authorized frame,
    // disturb the paired input channel or publish a false read-only subset.
    for (const [fault, code] of [
      ['version', 'DESKTOP_UPDATE_REQUIRED'],
      ['timeout', 'TIMEOUT'],
      ['exit', 'DESKTOP_UNAVAILABLE'],
    ] as const) {
      fake.fault = fault
      await expect(run('getCapabilities', {}, false, 'other')).rejects.toThrow(code)
      await expect(summary()).rejects.toThrow(code)
      fake.fault = ''
      expect(await summary()).toEqual(cold)
      expect(lifecycle.snapshot()).toMatchObject({ paired: true, cleanup: 'clear' })
    }
    expect(await run('click', point)).toEqual({ dispatched: true })
    expect(new Set(privateFrames).size).toBe(2)
    expect(stage).toHaveBeenCalledTimes(2)
    const store = openDesktopHistory(dir, () => true)
    try {
      const rows = await store.list(
        { ...syntheticCall, profile: 'local-dev', generation: review.generation },
        clickId,
      )
      expect(rows.map((r) => r.phase).sort()).toEqual(['after', 'before'])
      expect(rows.every((r) => r.state === 'available')).toBe(true)
      await run('screenshot', window)
      const principal = { ...syntheticCall, profile: 'local-dev', generation: review.generation }
      expect(await store.list(principal, late)).toEqual([])
      expect(await store.list(principal, screenshotId)).toMatchObject([
        { phase: 'observation', state: 'available' },
      ])
      expect(privateFrames).toHaveLength(2)
      expect(stage).toHaveBeenCalledTimes(3)
      const wait = { ...window, condition: 'pixels', after: screenshotId, timeoutMs: 100 }
      expect(await run('wait', wait)).toMatchObject({ matched: false, timedOut: true })
      // One metadata screenshot plus the final capture leave room for the
      // remaining rolling-hour entries. The reused observation costs no capture.
      for (let i = 0; i < 112; i++) store.reserve({ ...principal, session: 'other' })
      expect(() => store.reserve(principal)).toThrow('CAPTURE_LIMIT')
      await expect(run('wait', wait)).rejects.toThrow('CAPTURE_LIMIT')
    } finally {
      store.close()
      fake.history.mockReset()
    }
    await expect(run('click', point)).rejects.toThrow()
    const key = { appHandle: 'a', key: 'ArrowRight' }
    const scroll = { ...window, x: 50, y: 50, relative: true, deltaLinesX: 0, deltaLinesY: 1 }
    for (const [method, params] of [
      ['pressKey', key],
      ['scroll', scroll],
    ] as const) {
      expect(await run('getState', window)).toMatchObject({ snapshotId: 'new' })
      expect(await run(method, params)).toMatchObject({ dispatched: true })
      expect(await summary()).toEqual(cold)
    }
    expect(macDevelopmentDial).toHaveBeenCalledTimes(2)
    expect(await Promise.all([summary(), summary(), summary()])).toEqual([cold, cold, cold])
    fake.screen = false
    expect((await summary()).methods).toEqual(methods.filter((method) => method !== 'screenshot'))
    expect(await run('getState', window)).toMatchObject({ snapshotId: 'new' })
    fake.screen = true
    expect(await summary()).toEqual(cold)
    await expect(run('listWindows', { appHandle: 'a' }, true)).rejects.toThrow('STALE_REVIEW')
    expect(seen).toEqual([
      { method: 'getApp', params: { selector } },
      { method: 'getApp', params: { selector: viewer } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'getState', params: { appHandle: 'a', windowId: 'parked' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'activate', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'screenshot', params: at('42') },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'getState', params: at('parked-B') },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'activate', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'getState', params: { ...window, maxElements: 100000, maxDepth: 512 } },
      { method: 'getState', params: { ...window, cursor: 'second' } },
      { method: 'getState', params: window },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'getState', params: window },
      { method: 'screenshot', params: window },
      { method: 'screenshot', params: window },
      { method: 'click', params: point },
      { method: 'screenshot', params: window },
      { method: 'wait', params: { ...window, condition: 'pixels', after: screenshotId, timeoutMs: 100 } },
      { method: 'getState', params: window },
      { method: 'pressKey', params: key },
      { method: 'getState', params: window },
      { method: 'scroll', params: scroll },
      { method: 'getState', params: window },
    ])
  } finally {
    await lifecycle.close('exit')
    fake.screen = false
    fake.revision = 1
  }
})

mac.each([
  ['version', 'DESKTOP_UPDATE_REQUIRED'],
  ['timeout', 'TIMEOUT'],
  ['exit', 'DESKTOP_UNAVAILABLE'],
] as const)('keeps a %s probe failure through Core, the next model call and UI', async (fault, code) => {
  const { origin } = setup()
  const row = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'local-dev',
    home(),
  )(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing mount')
  const registry = new ToolRegistry()
  registry.add(createToolDefinition('vision'), {
    source: 'test/official',
    trust: 'trusted',
    packageIdentity: '@agnes/computer-use',
    packageVersion: '1',
    executionDomain: 'host-native-action',
    actionReview: row.review,
  })
  const provider = fakeProvider([
    toolTurn('computer_use', { method: 'getCapabilities', params: {} }),
    textTurn('done'),
  ])
  const { session, log } = await openSession({
    clock: Date.now,
    registry,
    provider,
    hostToolDispatch: { dispatch: async ({ invoke }) => ({ phase: 'responded', result: await invoke() }) },
  })
  await row.lifecycle.open(AbortSignal.timeout(5000))
  try {
    fake.fault = fault
    await session.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'Check available actions' }],
    })
    await session.acceptInput()
    await session.runInference()
    await session.runToolsPhase()
    const rows = await log.scan({ fromSeq: 1, toSeq: log.lastSeq })
    const result = rows.find((e) => e.type === 'tool/result')?.data
    expect(result).toMatchObject({ isError: true, code })
    const node = (await projectUI(rows, { sessionKey: session.key })).nodes.find((n) => n.kind === 'tool')
    expect(node).toMatchObject({
      computerAction: {
        outcome: 'failed',
        phase: 'settled',
        errorCode: code === 'TIMEOUT' ? 'READ_TIMEOUT' : code,
      },
    })
    await session.runInference()
    expect(JSON.stringify(provider.requests[1])).toContain(code)
    expect(await session.decisions.list()).toEqual([])
    expect(row.lifecycle.snapshot()).toMatchObject({ paired: false, cleanup: 'clear' })
  } finally {
    fake.fault = ''
    await session.close()
    await row.lifecycle.close('exit')
  }
})
