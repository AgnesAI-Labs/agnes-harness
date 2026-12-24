import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { macDevelopmentDial } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { Check } from '@sinclair/typebox/value'
import { expect, it, vi } from 'vitest'
import { createToolDefinition } from '../src/plugin.js'
import { macHistoryPorts, openMacHistory } from '../src/runtime/mac-history.js'
import { macNativeAction } from '../src/runtime/mac-row.js'
import { setup } from './fixtures/desktop.js'
import { mockMacConnection } from './fixtures/mac-connection.js'
import { epochFor, home, png } from './fixtures/mac-history.js'

vi.mock('@agnes/cua-macos', async (load) => ({
  ...(await load<typeof import('@agnes/cua-macos')>()),
  macDevelopmentDial: vi.fn(),
}))
const fake = vi.hoisted(() => ({ screen: false, revision: 1, confirm: vi.fn(), history: vi.fn() }))
function inspectMac() {
  return { locked: false, screen: fake.screen, accessibility: true }
}
vi.mock('../src/runtime/mac-catalog.js', async (load) => ({
  ...(await load<typeof import('../src/runtime/mac-catalog.js')>()),
  readCatalog: async () => [
    {
      name: 'Editor',
      bundle: 'org.test.editor',
      identity: 'a'.repeat(64),
      binding: 'b'.repeat(64),
      strong: true,
      running: true,
    },
  ],
}))
vi.mock('../src/runtime/mac-device.js', () => ({
  acquireMacDevice: async () => ({
    verified: { helperBuild: 'fixture', manifestDigest: 'a'.repeat(64) },
    inspect: inspectMac,
    release() {},
  }),
}))
vi.mock('../src/runtime/mac-install.js', () => ({ macArchitecture: () => 'arm64' }))
vi.mock('../src/runtime/mac-approval.js', () => ({
  macApproval: () => ({
    mode: 'app',
    preflight: async () => {},
    current: () => true,
    grantRevision: () => fake.revision,
    confirm: fake.confirm,
    history: fake.history,
    historyApp: () => 'b'.repeat(64),
    close() {},
  }),
}))

it('rejects a history receipt from another chat in the same profile', async () => {
  const dir = home()
  const owner = syntheticCall
  const other = { ...owner, session: `${owner.session}-other` }
  const step = {
    toolUseId: 'tool',
    operationId: 'op',
    actionId: 'action',
    phase: 'before',
    observation: 'obs',
    geometryRevision: 1,
    grantRevision: 1,
    controlEpoch: 0,
    appIdentity: 'fixture',
    targetDigest: 'target',
  } as const
  const id = 'a'.repeat(64)
  const epoch = epochFor(dir, owner.profile, owner)
  const app = 'b'.repeat(64)
  const scope = createHash('sha256')
    .update(JSON.stringify([epoch.owner, owner.actor, owner.session, app]))
    .digest('hex')
  writeFileSync(
    join(dir, 'desktop-history.json'),
    JSON.stringify([
      {
        ...epoch,
        id,
        app,
        scope,
        revision: 1,
        duration: 3600000,
        until: Date.now() + 3600000,
      },
    ]),
    { mode: 0o600 },
  )
  const capture = vi.fn(async (check: () => void) => {
    check()
    return png()
  })
  const signal = new AbortController().signal
  for (const p of [owner, other]) {
    const store = macHistoryPorts(
      dir,
      (x) => x.session === p.session,
      () => id,
      (x) => x === 'fixture',
      () => app,
    )
    try {
      if (!store.evidence.record) throw Error('missing history recorder')
      await store.evidence.record(p, step, capture, signal)
      const rows = await store.evidence.list(p, 'tool')
      expect.soft(rows.some((x) => x.state === 'available')).toBe(p === owner)
    } finally {
      store.close()
    }
  }
  expect(capture).toHaveBeenCalledTimes(1)
})

it('binds direct methods to the reviewed app, session, grant and one-use permit', async () => {
  const { origin, id } = setup()
  const dir = home()
  writeFileSync(join(dir, 'desktop-access.json'), '{}', { mode: 0o600 })
  const row = macNativeAction(
    { manifest: '', signature: '', archive: '', publicKey: '', contractSha256: '' },
    'local-dev',
    dir,
  )(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing row')
  const { review, lifecycle } = row
  const signal = AbortSignal.timeout(5000)
  fake.screen = true
  fake.revision = 1
  const seen: unknown[] = []
  let unavailable = false
  let metadataOnly = true
  let twins = false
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
      expect(method.stateBytes).toBe(op.method === 'getState' ? 6144 : undefined)
      if (method.destination === 'history') {
        expect(op).toEqual({ method: 'screenshot', params: { appHandle: 'a', windowId: 'w' } })
        privateFrames.push(method.operationId)
      } else seen.push(op)
      if (op.method === 'getApp') return { appHandle: 'a', name: 'Editor', running: true }
      if (op.method === 'show') {
        expect(method.toolUseId).toBe(preflight?.toolUseId)
        expect(method.operationId).not.toBe(preflight?.operationId)
        preflight = undefined
        if (remote && rotate) token = 'parked-B'
        return { dispatched: false, windowId: remote ? token : 'w', foregroundChanged: false }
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
          windowId: 'w',
          mimeType: 'image/png',
          coordinateSpace: 'screenshot-pixels',
          data: png().toString('base64'),
          pixelWidth: 1,
          pixelHeight: 1,
          bounds,
        }
      if (op.method === 'wait') return { matched: false, timedOut: true, changed: false }
      if (op.method === 'click') return { dispatched: true }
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
  const run = async (method: string, params: Record<string, string | number>, revoke = false) => {
    const call = { ...id, generation: review.generation, toolUseId: crypto.randomUUID(), imageInput: true }
    const input = { method, params }
    if (method === 'click' && !clickId && fake.history()) clickId = call.toolUseId
    if (method === 'screenshot') screenshotId = call.toolUseId
    const ready = await review.prepare(call, input, signal, { seq: 1, text: 'inspect Editor' })
    if (ready.kind === 'deny' || ready.kind === 'access') return ready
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
  await lifecycle.open(signal)
  try {
    expect(
      Check(review.textModelParameters!(), {
        method: 'getState',
        params: { appHandle: 'a', windowId: 'w', cursor: 'next' },
      }),
    ).toBe(true)
    expect(await run('getCapabilities', {})).toMatchObject({ platform: 'darwin', browser: false })
    const apps = await run('findApps', { query: 'Editor' })
    if (!Array.isArray(apps) || typeof apps[0] !== 'object' || !apps[0] || !('id' in apps[0]))
      throw Error('missing app')
    const selector = String(apps[0].id)
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'a' })
    const noWindow = { kind: 'deny', code: 'WINDOW_NOT_EXPOSED' }
    expect(await run('show', { appHandle: 'a' })).toMatchObject(noWindow)
    expect(await run('listWindows', { appHandle: 'a' })).toMatchObject([{ metadataOnly: true }])
    expect(await run('show', { appHandle: 'a', windowId: 'parked' })).toMatchObject(noWindow)
    expect(await run('getState', { appHandle: 'a', windowId: 'parked' })).toMatchObject({ snapshotId: 'new' })
    remote = true
    token = 'parked'
    expect(await run('show', { appHandle: 'a' })).toMatchObject({ dispatched: false, windowId: 'parked' })
    expect(await run('screenshot', { appHandle: 'a', windowId: 'parked' })).toMatchObject(noWindow)
    rotate = true
    token = 'parked-A'
    expect(await run('show', { appHandle: 'a' })).toEqual({
      dispatched: false,
      windowId: 'parked-B',
      foregroundChanged: false,
    })
    const at = (windowId: string) => ({ appHandle: 'a', windowId })
    expect(await run('getState', at('parked-A'))).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('screenshot', at('parked-B'))).toMatchObject(noWindow)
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
    expect(await run('screenshot', at('parked-C'))).toMatchObject(noWindow)
    remote = false
    metadataOnly = false
    expect(await run('show', { appHandle: 'a' })).toMatchObject({ dispatched: false, windowId: 'w' })
    twins = true
    expect(await run('show', { appHandle: 'a' })).toMatchObject({ dispatched: false, windowId: 'w' })
    expect(await run('getState', at('twin'))).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    twins = false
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
    expect(await run('click', point)).toEqual({ dispatched: true })
    expect(new Set(privateFrames).size).toBe(2)
    expect(stage).toHaveBeenCalledTimes(2)
    const store = openMacHistory(dir, () => true)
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
      // Three screenshots, two distinct click thumbnails, one wait with no
      // sample count in the receipt. The reused observation costs no capture.
      for (let i = 0; i < 113; i++) store.reserve({ ...principal, session: 'other' })
      expect(() => store.reserve(principal)).toThrow('RESOURCE_BUSY')
      await expect(run('wait', wait)).rejects.toThrow('RESOURCE_BUSY')
    } finally {
      store.close()
      fake.history.mockReset()
    }
    await expect(run('click', point)).rejects.toThrow()
    await expect(run('listWindows', { appHandle: 'a' }, true)).rejects.toThrow('STALE_REVIEW')
    expect(seen).toEqual([
      { method: 'getApp', params: { selector } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'getState', params: { appHandle: 'a', windowId: 'parked' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'getState', params: at('parked-B') },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
      { method: 'listWindows', params: { appHandle: 'a' } },
      { method: 'show', params: { appHandle: 'a' } },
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
    ])
  } finally {
    await lifecycle.close('exit')
    fake.screen = false
    fake.revision = 1
  }
})
