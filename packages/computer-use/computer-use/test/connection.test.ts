import { randomUUID } from 'node:crypto'
import { createNativeProvider, type InteractionConstraints } from '@agnes/cua'
import { macActionCatalog } from '@agnes/cua-macos'
import { syntheticCall, syntheticDesktop, virtualClock } from '@agnes/cua-testkit'
import { windowsCapabilities } from '@agnes/cua-windows'
import type { ProfileManagedInit, ToolDef } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { main } from '../src/plugin.js'
import type { DesktopPlatform } from '../src/runtime/platform.js'
import { createDesktopMount } from '../src/runtime/session.js'
import { setup } from './fixtures/desktop.js'

const platforms = [
  { platform: 'darwin', backend: 'macos' },
  { platform: 'win32', backend: 'windows' },
] as const

// Each bound editor has its own document. Neither a successful transport
// reply nor the provider's dispatch log advances the document.
function editor(state: ReturnType<typeof syntheticDesktop>['state'], windowId: string) {
  const window = { appHandle: 'app', windowId }
  const row = {
    windowId,
    title: 'Draft',
    appName: 'Editor',
    isOnScreen: true,
    onCurrentSpace: true,
    bounds: { x: 1, y: 1, width: 20, height: 20 },
  }
  const document = { original: 'untouched', copies: 0, focus: windowId }
  let due: number | undefined
  return {
    state,
    window,
    row,
    document,
    reads: 0,
    received: 0,
    truncated: false,
    outcome: 'immediate' as 'immediate' | 'ignored' | 'delayed' | 'lost receipt',
    press() {
      this.received++
      if (this.outcome === 'delayed') due = performance.now() + 50
      else if (this.outcome !== 'ignored') document.copies++
      if (this.outcome === 'lost receipt') throw Error('TIMEOUT')
    },
    flush() {
      if (due !== undefined && performance.now() >= due) {
        due = undefined
        document.copies++
      }
    },
    read() {
      this.reads++
      return {
        ...window,
        snapshotId: `obs-${this.reads}`,
        tree: this.truncated
          ? 'Draft'
          : `button: Copy; original=${document.original}; copies=${document.copies}`,
        focusedWindowId: document.focus,
        windows: [row],
        truncated: this.truncated,
      }
    },
  }
}

function mount(profile: (typeof platforms)[number]) {
  const { origin, id } = setup()
  const primary = syntheticDesktop(syntheticCall, profile)
  type Approval = { session: string; operationId: string; params: Record<string, JsonValue> }
  const approvals = new Map<string, Approval>()
  const live = {
    editors: new Map<string, ReturnType<typeof editor>>(),
    queue: async (_session: string, _signal: AbortSignal) => {},
    isolated: false as boolean | null,
    locked: false,
    accessibility: true,
    vision: false,
    instruction: 'Inspect Editor and copy the draft',
    restrictions: {} as InteractionConstraints,
    resources: 0,
    lost: new Map<string, () => void>(),
    exited: new Map<string, () => void>(),
    interactive: true,
    diagnostics: false,
    screen: true,
    confirmations: 0,
    inspections: 0,
    signingProbes: 0,
    stale: false,
    rev: 1,
    replaced: false,
    independent: false,
    preflight: async () => {},
    beforePermit: async () => {},
    afterPermit: async () => {},
    beforeInvoke: () => {},
    duringWrite: async () => {},
  }
  const unsupported = (): never => {
    throw Error('Unexpected interaction')
  }
  const platform: DesktopPlatform = {
    platform: profile.platform,
    ...(profile.platform === 'darwin' && { actionCatalog: macActionCatalog }),
    afterHandoff: () => true,
    async acquire({ options, id: call }) {
      const { state, probe, connection } =
        call.session === id.session && !primary.probe.peer.closed.aborted
          ? primary
          : syntheticDesktop({ ...syntheticCall, session: call.session }, profile)
      live.resources++
      return {
        target: probe.peer.spec,
        epoch: 0,
        capabilities: live.diagnostics ? windowsCapabilities : probe.device.capabilities,
        approval: options.candidate
          ? {
              mode: 'step',
              current: () => true,
              preflight: () => live.preflight(),
              grantRevision: () => live.rev,
              clipboard: () => false,
              launch: unsupported,
              async confirm() {
                live.confirmations++
                return false
              },
              handoffViewer: unsupported,
              releasePresenter: unsupported,
            }
          : undefined,
        inspect: () => {
          live.inspections++
          const status = {
            permissions: { accessibility: live.accessibility, screenRecording: live.screen },
            sessionLocked: live.locked,
            inputIsolated: live.isolated,
          }
          probe.change(status)
          return {
            capabilities: probe.live,
            ready: true,
            ...status,
            ...(profile.platform === 'win32' && {
              windows: { integrity: true, interactiveDesktop: live.interactive },
            }),
          }
        },
        async catalog(op) {
          const editor = {
            name: live.independent ? 'Notes' : 'Editor',
            bundle: live.independent ? 'example.notes' : 'example.editor',
            identity: (live.independent ? '1' : live.replaced ? 'e' : 'a').repeat(64),
            binding: (live.independent ? '2' : live.replaced ? 'f' : 'b').repeat(64),
            running: true,
            strong: true,
          }
          if (op.method === 'listApps') return [editor]
          return [
            editor,
            {
              name: 'Reader',
              bundle: 'example.reader',
              identity: 'c'.repeat(64),
              binding: 'd'.repeat(64),
              running: false,
              strong: true,
            },
          ]
        },
        provider(authority, onExit, onTargetLost) {
          const original = call.session === id.session && !live.replaced
          const target = editor(state, original ? 'window' : randomUUID())
          live.editors.set(call.session, target)
          live.exited.set(call.session, onExit)
          live.lost.set(call.session, onTargetLost)
          return createNativeProvider(profile.platform, probe.device.capabilities, async () => ({
            ...connection,
            async open(owner, abort) {
              await live.queue(owner.session, abort)
              return connection.open(owner, abort)
            },
            async operate(lease, signed, abort) {
              // Signing and the transport both check the same lease, without
              // starting a fresh desktop status process inside either check.
              const before = live.inspections
              if (!authority.consumeMethod(lease, signed)) throw Error('STALE_REVIEW')
              if (!authority.grantCurrent(lease, signed.grantRevision)) throw Error('STALE_REVIEW')
              live.signingProbes += live.inspections - before
              const result = await connection.operate(lease, signed, abort)
              if (live.stale) live.rev++
              const op = JSON.parse(signed.request)
              if (op.method === 'invoke') {
                expect(approvals.get(signed.toolUseId)).toEqual({
                  session: call.session,
                  operationId: signed.operationId,
                  params: op.params,
                })
                approvals.delete(signed.toolUseId)
                expect(op.params.elementId).toBe('button')
                expect(op.params.windowId).toBe(target.window.windowId)
                await live.duringWrite()
                target.press()
              }
              if (op.method === 'getState' && op.params.windowId === target.window.windowId)
                return target.read()
              return result
            },
          }))
        },
        history: () => ({
          current: () => undefined,
          record: unsupported,
          reserve: unsupported,
          settle() {},
          close() {},
        }),
        feedback: () => ({ begin: async () => {}, end() {} }),
        handoffs: unsupported,
        control: unsupported,
        release() {
          live.resources--
        },
      }
    },
  }
  const row = createDesktopMount('test', platform)(origin, {
    integrity: 'trusted',
    current: () => true,
    constraints: (call) => (call.session === id.session ? live.restrictions : {}),
  })
  if (!row) throw Error('missing mount')
  // The host owns review and issues a one-shot invocation. Exercise the
  // registered plugin and its managed resource, including result validation.
  const { review } = row
  let tool!: ToolDef
  let start!: (init: ProfileManagedInit) => Promise<unknown>
  let resource: unknown
  let shutdown!: Parameters<ProfileManagedInit['onShutdown']>[0]
  main.apply({
    tools: {
      register(value: ToolDef) {
        tool = value
      },
    },
    profileRuntime: {
      register(definition: { start: typeof start }) {
        start = definition.start
        return { get: async () => resource }
      },
    },
  } as never)
  const lifecycle = {
    snapshot: () => row.lifecycle.snapshot(),
    async open(signal: AbortSignal) {
      resource = await start({
        nativeActionLifecycle: row.lifecycle,
        signal,
        assertCurrent: () => signal.throwIfAborted(),
        ready() {},
        onShutdown(stop: typeof shutdown) {
          shutdown = stop
        },
      } as ProfileManagedInit)
    },
    close: (reason: Parameters<typeof shutdown>[0]) => shutdown(reason),
  }
  const signal = AbortSignal.timeout(5000)
  async function run(
    method: string,
    params: Record<string, JsonValue>,
    session = id.session,
    abort = signal,
  ) {
    const input = { method, params }
    const call = {
      ...id,
      session,
      toolUseId: randomUUID(),
      generation: review.generation,
      imageInput: method === 'screenshot' || live.vision || id.imageInput,
    }
    const ready = await review.prepare(call, input, abort, {
      seq: 1,
      text: live.instruction,
    })
    if (!('reviewId' in ready)) return ready
    if (method === 'invoke') expect(ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    if (method === 'getApp') await live.beforePermit()
    const permit = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
        decisionId: randomUUID(),
      },
      abort,
    )
    if (method === 'getApp') await live.afterPermit()
    if (method === 'invoke') {
      approvals.set(call.toolUseId, {
        session,
        operationId: ready.operationId,
        params: structuredClone(params),
      })
      live.beforeInvoke()
    }
    let result: Awaited<ReturnType<ToolDef['execute']>>
    try {
      result = await tool.execute(input, {
        session: { toolUseId: call.toolUseId },
        nativeActionInvocation: review.invocation(permit),
        signal: abort,
      } as never)
    } finally {
      expect(() => review.invocation(permit)).toThrow('STALE_REVIEW')
    }
    const block = result.content[0]
    if (result.isError || block?.type !== 'text') throw Error('Invalid tool output')
    return JSON.parse(block.text)
  }
  async function discover(session = id.session) {
    const apps = await run('listApps', {}, session)
    const first = Array.isArray(apps) ? apps[0] : undefined
    if (!first || typeof first !== 'object') throw Error('missing discovery')
    const selector =
      'id' in first && typeof first.id === 'string'
        ? first.id
        : 'bundleId' in first && typeof first.bundleId === 'string'
          ? first.bundleId
          : 'name' in first && typeof first.name === 'string'
            ? first.name
            : undefined
    if (!selector) throw Error('missing discovery')
    return selector
  }
  async function bind(session = id.session) {
    expect(await run('getApp', { selector: await discover(session) }, session)).toMatchObject({
      appHandle: 'app',
    })
    const target = live.editors.get(session)
    if (!target) throw Error('missing editor')
    target.state.result = [target.row]
    expect(await run('listWindows', { appHandle: 'app' }, session)).toEqual([target.row])
    target.state.result = undefined
    return target
  }
  return { lifecycle, run, discover, bind, signal, state: primary.state, live }
}

it('keeps schema lookups independent of interleaved native lists and the active lease', async () => {
  const { lifecycle, run, discover, signal, state, live } = mount(platforms[0])
  const schema = () => run('getActionSchema', { action: 'VendorPreview' })
  await lifecycle.open(signal)
  try {
    const before = await schema()
    expect(before).toEqual({
      type: 'object',
      additionalProperties: false,
      required: [],
      properties: { argument: { not: {} } },
    })
    expect(live.resources).toBe(0)
    expect(state.opens).toBe(0)
    const app = { appHandle: 'app' }
    await run('getApp', { selector: await discover() })
    state.result = ['left', 'right'].map((windowId) => ({
      windowId,
      appName: 'Editor',
      title: 'Draft',
      isOnScreen: true,
      bounds: { x: 0, y: 0, width: 200, height: 200 },
      onCurrentSpace: true,
    }))
    await run('listWindows', app)
    for (const windowId of ['left', 'right']) {
      state.result = windowId === 'left' ? ['VendorPreview'] : ['AXPress']
      await run('listActions', { ...app, windowId, snapshotId: windowId, elementId: 'menu' })
      expect(await schema()).toEqual(before)
    }
    expect(await run('getActionSchema', { action: 'AXVendorPanel.AXExpanded.Set' })).toMatchObject({
      kind: 'deny',
      code: 'UNSUPPORTED',
    })
    expect(state.opens).toBe(1)
    expect(state.operations.map((op) => op.method)).toEqual([
      'getApp',
      'listWindows',
      'listActions',
      'listActions',
    ])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it.each(platforms)('binds discovery, target scope and one native lease on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    expect(await run('getCapabilities', {})).toMatchObject({ platform: profile.platform })
    const selector = await discover()
    const running = { id: selector, displayName: 'Editor', isRunning: true }
    const installed = { displayName: 'Reader', isRunning: false }
    for (const query of [null, '']) {
      expect(await run('findApps', { query })).toMatchObject([running, installed])
    }
    expect(await run('findApps', { query: 'Reader' })).toMatchObject([installed])
    expect(await run('listApps', {})).toMatchObject([
      { bundleId: 'example.editor', identity: 'example.editor', isRunning: true, name: 'Editor' },
    ])
    await expect(run('findApps', { query: ' \t ' })).rejects.toThrow('INVALID_REQUEST')
    expect(state.operations).toEqual([])
    expect(state.opens).toBe(0)
    expect(live.resources).toBe(0)
    expect(await run('getApp', { selector }, 'other')).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    const app = { appHandle: 'app' }
    expect(await run('listWindows', { appHandle: selector })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    const window = { ...app, windowId: 'window' }
    expect(await run('getState', window)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    const rows = [
      {
        windowId: window.windowId,
        title: 'Test',
        appName: 'Editor',
        isOnScreen: true,
        onCurrentSpace: true,
        bounds: { x: 1, y: 1, width: 20, height: 20 },
      },
    ]
    state.result = rows
    live.screen = false
    expect(await run('listWindows', app)).toEqual(rows)
    expect(await run('screenshot', window)).toMatchObject({ kind: 'deny', code: 'PERMISSION_REQUIRED' })
    expect(live.confirmations).toBe(0)
    expect(live.signingProbes).toBe(0)
    state.result = undefined
    const { snapshotId } = await run('getState', window)
    expect(snapshotId).toBe('obs-1')
    expect(await run('invoke', { ...window, snapshotId, elementId: 'button' })).toMatchObject({
      dispatched: true,
    })
    expect(await run('getState', window)).toMatchObject({
      snapshotId: 'obs-2',
      tree: 'button: Copy; original=untouched; copies=1',
    })
    expect(state.opens).toBe(1)
    expect(state.operations.map((op) => op.method)).toEqual([
      'getApp',
      'listWindows',
      'getState',
      'invoke',
      'getState',
    ])
  } finally {
    await lifecycle.close('disable')
  }
  expect(state.stopped).toBe(true)
  expect(live.resources).toBe(0)
  expect(await run('listApps', {})).toEqual({ kind: 'deny', code: 'NOT_CURRENT' })
  expect(state.opens).toBe(1)
})

it.each([true, false])('keeps hot AX after queued cancellation (screen %s)', async (screen) => {
  const { lifecycle, run, bind, discover, signal, live } = mount(platforms[0])
  live.screen = screen
  live.vision = true
  await lifecycle.open(signal)
  const cancel = new AbortController()
  try {
    const cold = await run('getCapabilities', {})
    expect(cold.permissions).toEqual({ accessibility: true, screenRecording: screen })
    expect(cold.methods).toContain('invoke')
    expect(cold.methods.includes('screenshot')).toBe(screen)
    const first = await bind()
    const queued = Promise.withResolvers<void>()
    live.queue = async (session, abort) => {
      if (session !== 'other') throw Error('unexpected lease')
      queued.resolve()
      await new Promise<void>((_, reject) => {
        abort.addEventListener('abort', () => reject(abort.reason), { once: true })
      })
    }
    const second = run('getApp', { selector: await discover('other') }, 'other', cancel.signal)
    await queued.promise
    const waiting = live.editors.get('other')
    expect(await run('getCapabilities', {})).toEqual(cold)
    const before = await run('getState', first.window)
    cancel.abort(Error('cancel queued binding'))
    await expect(second).rejects.toThrow('cancel queued binding')
    expect(waiting?.state).toMatchObject({ stopped: true, opens: 0, operations: [] })
    expect(live.resources).toBe(1)
    live.queue = async () => {}
    expect(await run('getCapabilities', {}, 'other')).toEqual(cold)
    const other = await bind('other')
    const button = { ...first.window, snapshotId: before.snapshotId, elementId: 'button' }
    expect(await run('invoke', button, 'other')).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    live.duringWrite = async () => {
      expect(await run('getCapabilities', {})).toEqual(cold)
      expect(await run('getCapabilities', {}, 'other')).toEqual(cold)
      expect(live.resources).toBe(2)
    }
    expect(await run('invoke', button)).toMatchObject({ dispatched: true })
    expect(await run('getState', first.window)).toMatchObject({ tree: expect.stringContaining('copies=1') })
    expect(await run('getState', other.window, 'other')).toMatchObject({
      tree: expect.stringContaining('copies=0'),
    })
    expect(first).toMatchObject({ reads: 2, received: 1, state: { opens: 1 } })
    expect(other).toMatchObject({ reads: 1, received: 0, state: { opens: 1 } })
    expect(first.state.operations.map((op) => op.method)).toEqual([
      'getApp',
      'listWindows',
      'getState',
      'invoke',
      'getState',
    ])
    expect(other.state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows', 'getState'])
    expect(live.confirmations).toBe(0)
    expect(live.signingProbes).toBe(0)
  } finally {
    cancel.abort()
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it('withdraws hot input on isolation, AX revocation and lock with no extra dispatch', async () => {
  const { lifecycle, run, bind, signal, live } = mount(platforms[0])
  await lifecycle.open(signal)
  try {
    const first = await bind()
    live.isolated = true
    const isolated = await run('getCapabilities', {})
    expect(isolated.methods).toContain('getState')
    expect(isolated.methods).not.toContain('invoke')
    const { snapshotId } = await run('getState', first.window)
    const button = { ...first.window, snapshotId, elementId: 'button' }
    expect(await run('invoke', button)).toMatchObject({ kind: 'deny', code: 'INPUT_ISOLATED' })
    live.isolated = null
    await expect(run('getCapabilities', {})).rejects.toThrow('DESKTOP_UNAVAILABLE')
    expect(await run('invoke', button)).toEqual({ kind: 'deny', code: 'DESKTOP_UNAVAILABLE' })
    live.isolated = false
    for (const fault of ['locked', 'accessibility'] as const) {
      live[fault] = fault === 'locked'
      expect((await run('getCapabilities', {})).methods).not.toContain('invoke')
      expect(await run('invoke', button)).toEqual({
        kind: 'deny',
        code: fault === 'locked' ? 'SESSION_LOCKED' : 'PERMISSION_REQUIRED',
      })
      live[fault] = fault !== 'locked'
    }
    expect(first).toMatchObject({ received: 0, reads: 1, document: { copies: 0 } })
    expect(first.state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows', 'getState'])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it.each(['immediate', 'ignored', 'delayed', 'lost receipt'] as const)(
  'checks the original editor independently of dispatch, then retires its references (%s)',
  async (outcome) => {
    const { lifecycle, run, bind, discover, signal, live } = mount(platforms[0])
    const clock = virtualClock()
    const tick = vi.spyOn(performance, 'now').mockImplementation(clock.now)
    try {
      await lifecycle.open(signal)
      const first = await bind()
      first.outcome = outcome
      first.truncated = true
      expect(await run('getState', first.window)).toMatchObject({ truncated: true, tree: 'Draft' })
      first.truncated = false
      const before = await run('getState', first.window)
      expect(before).toMatchObject({ truncated: false, tree: 'button: Copy; original=untouched; copies=0' })
      const button = { ...first.window, snapshotId: before.snapshotId, elementId: 'button' }
      const attempt = run('invoke', button)
      const unresolved = outcome === 'lost receipt'
      if (unresolved) {
        const error = await attempt.catch((e) => e)
        expect(error).toMatchObject({ code: 'UNKNOWN_OUTCOME', next: 'verify' })
        expect(Object.isFrozen(error.details)).toBe(true)
        expect(error.details).toStrictEqual({
          connection: expect.any(String),
          operationId: expect.any(String),
          epoch: 0,
          actionId: expect.any(String),
          effectId: expect.any(String),
        })
      } else expect(await attempt).toMatchObject({ dispatched: true })
      const copies = outcome === 'ignored' ? 0 : 1
      if (outcome === 'delayed') {
        expect((await run('getState', first.window)).tree).toContain('copies=0')
        clock.advance(50)
        first.flush()
      }
      const after = await run('getState', first.window)
      expect(after).toMatchObject({
        tree: `button: Copy; original=untouched; copies=${copies}`,
        focusedWindowId: first.window.windowId,
        truncated: false,
      })
      expect(first.document).toEqual({ original: 'untouched', copies, focus: first.window.windowId })
      expect(first.received).toBe(1)
      expect(first.reads).toBe(outcome === 'delayed' ? 4 : 3)
      const denied = { kind: 'deny', code: 'VERIFY_REQUIRED' }
      if (unresolved) {
        expect(await run('invoke', { ...button, snapshotId: after.snapshotId })).toMatchObject(denied)
        expect(await run('pressKey', { ...first.window, key: 'Enter' })).toMatchObject(denied)
      }
      const other = await bind('other')
      const lost = live.lost.get(syntheticCall.session)
      if (!lost) throw Error('missing editor lifecycle')
      lost()
      await vi.waitFor(() => expect(live.resources).toBe(1))
      expect(first.state.stopped).toBe(true)
      expect(await run('invoke', button)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
      expect(first.state.operations.map((op) => op.method)).toEqual([
        'getApp',
        'listWindows',
        'getState',
        'getState',
        'invoke',
        'getState',
        ...(outcome === 'delayed' ? ['getState'] : []),
      ])
      live.replaced = true
      if (unresolved) {
        clock.advance(120001)
        const selector = await discover()
        expect(await run('getApp', { selector })).toMatchObject(denied)
        expect(live.resources).toBe(1)
        live.independent = true
        const notes = await bind()
        const state = await run('getState', notes.window)
        const copy = { ...notes.window, snapshotId: state.snapshotId, elementId: 'button' }
        expect(await run('invoke', copy)).toEqual({ dispatched: true })
        expect(notes).toMatchObject({ received: 1, document: { copies: 1 } })
        live.independent = false
        expect(await run('getApp', { selector: await discover() })).toEqual(denied)
      } else {
        const next = await bind()
        expect(await run('invoke', button)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
        expect((await run('getState', next.window)).tree).toContain('copies=0')
        expect(next).toMatchObject({ reads: 1, received: 0, state: { opens: 1 } })
      }
      const observed = await run('getState', other.window, 'other')
      expect(observed.tree).toContain('copies=0')
      expect(other).toMatchObject({ received: 0, reads: 1, state: { opens: 1, stopped: false } })
      if (unresolved) {
        const own = { ...other.window, snapshotId: observed.snapshotId, elementId: 'button' }
        expect(await run('invoke', own, 'other')).toMatchObject({ dispatched: true })
        expect((await run('getState', other.window, 'other')).tree).toContain('copies=1')
        expect(other).toMatchObject({ received: 1, reads: 2, document: { copies: 1 } })
        expect(first).toMatchObject({ received: 1, reads: 3, document: { copies: 1 } })
      }
    } finally {
      tick.mockRestore()
      await lifecycle.close('exit')
    }
    expect(live.resources).toBe(0)
  },
)

it('retires only the lost target and rebinds after cleanup without an idle timeout', async () => {
  const { lifecycle, run, discover, bind, signal, state, live } = mount(platforms[0])
  await lifecycle.open(signal)
  try {
    const cold = await run('getCapabilities', {})
    const selector = await discover()
    const first = await bind()
    const { snapshotId } = await run('getState', first.window)
    const [lost] = live.lost.values()
    await run('getApp', { selector: await discover('other') }, 'other')
    expect(live.resources).toBe(2)
    if (!lost) throw Error('Missing target lifecycle')
    expect(await run('getCapabilities', {})).toEqual(cold)
    live.beforeInvoke = lost
    await expect(run('invoke', { ...first.window, snapshotId, elementId: 'button' })).rejects.toThrow(
      'STALE_REVIEW',
    )
    expect(first).toMatchObject({ received: 0, reads: 1, document: { copies: 0 } })
    await vi.waitFor(() => expect(live.resources).toBe(1))
    expect(state.stopped).toBe(true)
    expect(await run('listWindows', { appHandle: 'app' })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    expect(await run('getApp', { selector })).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    live.replaced = true
    expect(await run('getApp', { selector: await discover() })).toMatchObject({ appHandle: 'app' })
    lost()
    expect(await run('getCapabilities', {})).toEqual(cold)
    expect(live.resources).toBe(2)
    expect(state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows', 'getState'])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it('keeps an unconfirmed target release isolated even when its broker exits', async () => {
  const { lifecycle, run, bind, signal, state, live } = mount(platforms[0])
  await lifecycle.open(signal)
  try {
    const first = await bind()
    const { snapshotId } = await run('getState', first.window)
    state.cleanup = 'unknown'
    for (const lost of live.lost.values()) lost()
    for (const exited of live.exited.values()) exited()
    await vi.waitFor(() => expect(lifecycle.snapshot()).toMatchObject({ cleanup: 'unknown' }))
    expect(await run('listApps', {})).toMatchObject({ kind: 'deny', code: 'NOT_CURRENT' })
    expect(await run('invoke', { ...first.window, snapshotId, elementId: 'button' })).toMatchObject({
      kind: 'deny',
      code: 'NOT_CURRENT',
    })
    expect(first).toMatchObject({ reads: 1, received: 0, document: { copies: 0 } })
    expect(state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows', 'getState'])
  } finally {
    expect(await lifecycle.close('exit')).toMatchObject({ state: 'unknown' })
  }
  expect(live.resources).toBe(0)
})

it('keeps the shipped Windows diagnostics declaration and an untrusted desktop out of execution', async () => {
  const { lifecycle, run, discover, signal, state, live } = mount(platforms[1])
  await lifecycle.open(signal)
  try {
    live.diagnostics = true
    expect(await run('listApps', {})).toMatchObject({ kind: 'deny', code: 'DEVICE_UNAVAILABLE' })
    live.diagnostics = false
    const selector = await discover()
    live.interactive = false
    expect(await run('getApp', { selector })).toMatchObject({ kind: 'deny', code: 'DEVICE_UNAVAILABLE' })
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
    expect(live.resources).toBe(0)
  } finally {
    await lifecycle.close('exit')
  }
})

it.each(platforms)('never publishes a late target after revocation on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    const other = await discover('other')
    live.stale = true
    await expect(run('getApp', { selector: other }, 'other')).rejects.toThrow()
    expect(live.resources).toBe(0)
    live.stale = false
    expect(await run('listWindows', { appHandle: 'app' }, 'other')).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    const selector = await discover()
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    state.result = [
      {
        windowId: 'late',
        title: 'Late',
        appName: 'Editor',
        isOnScreen: true,
        onCurrentSpace: true,
        bounds: { x: 1, y: 1, width: 20, height: 20 },
      },
    ]
    live.stale = true
    await expect(run('listWindows', { appHandle: 'app' })).rejects.toThrow()
    live.stale = false
    expect(await run('getState', { appHandle: 'app', windowId: 'late' })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    expect(state.operations.map((op) => op.method)).toEqual(['getApp', 'listWindows'])
  } finally {
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

it.each(['locked', 'accessibility'] as const)(
  'retains the %s failure when desktop access changes during pairing',
  async (fault) => {
    const { lifecycle, run, discover, signal, state, live } = mount(platforms[0])
    await lifecycle.open(signal)
    try {
      const selector = await discover()
      live.preflight = async () => {
        live[fault] = fault === 'locked'
      }
      expect(await run('getApp', { selector })).toEqual({
        kind: 'deny',
        code: fault === 'locked' ? 'SESSION_LOCKED' : 'PERMISSION_REQUIRED',
      })
      expect(state.opens).toBe(0)
      expect(state.operations).toEqual([])
      expect(live.resources).toBe(0)
    } finally {
      await lifecycle.close('exit')
    }
  },
)

it.each(platforms)('rejects a selection replaced during approval on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  try {
    const selector = await discover()
    live.preflight = async () => {
      live.replaced = true
      await discover()
    }
    expect(await run('getApp', { selector })).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    expect(state.opens).toBe(0)
    expect(state.operations).toEqual([])
    expect(live.resources).toBe(0)
    live.preflight = async () => {}
    const fresh = await discover()
    live.afterPermit = async () => {
      live.replaced = false
      await discover()
    }
    await expect(run('getApp', { selector: fresh })).rejects.toThrow('STALE_TARGET')
    expect(state.operations).toEqual([])
    expect(live.resources).toBe(0)
  } finally {
    await lifecycle.close('exit')
  }
})

it.each(platforms)('keeps a newer selection after a stale permit on $platform', async (profile) => {
  const { lifecycle, run, discover, signal, state, live } = mount(profile)
  await lifecycle.open(signal)
  const resume = Promise.withResolvers<void>()
  try {
    const selector = await discover()
    const prepared = Promise.withResolvers<void>()
    live.beforePermit = async () => {
      prepared.resolve()
      await resume.promise
    }
    const older = run('getApp', { selector })
    await prepared.promise
    live.beforePermit = async () => {
      resume.resolve()
      await expect(older).rejects.toThrow('STALE_REVIEW')
    }
    expect(await run('getApp', { selector })).toMatchObject({ appHandle: 'app' })
    expect(state.operations.map((op) => op.method)).toEqual(['getApp'])
  } finally {
    resume.resolve()
    await lifecycle.close('exit')
  }
  expect(live.resources).toBe(0)
})

for (const phase of ['beforePermit', 'afterPermit'] as const) {
  it.each(platforms)(`releases only unbound selections at ${phase} on $platform`, async (profile) => {
    const { lifecycle, run, discover, signal, state, live } = mount(profile)
    await lifecycle.open(signal)
    try {
      const selector = await discover()
      const app = { appHandle: 'app' }
      expect(await run('getApp', { selector })).toMatchObject(app)
      const other = await discover('other')
      live[phase] = async () => {
        live.rev++
      }
      await expect(run('getApp', { selector: other }, 'other')).rejects.toThrow('STALE_REVIEW')
      expect(live.resources).toBe(1)
      await expect(run('getApp', { selector })).rejects.toThrow('STALE_REVIEW')
      expect(await run('listWindows', app)).toEqual([])
      expect(live.resources).toBe(1)
      live[phase] = async () => {}
      expect(state.opens).toBe(1)
      expect(await run('getApp', { selector: other }, 'other')).toMatchObject(app)
      expect(live.resources).toBe(2)
    } finally {
      await lifecycle.close('exit')
    }
    expect(live.resources).toBe(0)
  })
}

it('applies the active task limits to discovery without carrying them across sessions', async () => {
  const { lifecycle, run, signal, live } = mount(platforms[0])
  await lifecycle.open(signal)
  try {
    const cold = await run('getCapabilities', {})
    for (const instruction of [
      '打开 Chrome，不要关闭窗口。',
      '打开浏览器，保留现有窗口。',
      'Open Chrome without closing existing windows.',
      '请在备忘录中写一段文字。',
      '帮我记录以下内容。',
      '将指定内容填入当前编辑区域。',
      '正文包含“不要关闭窗口”“删除”“发送”以及 "do not disturb".',
    ]) {
      live.instruction = instruction
      expect(await run('getCapabilities', {})).toEqual(cold)
    }
    live.restrictions = { deniedEffects: ['paste', 'closeWindow', 'outward'] }
    const limited = await run('getCapabilities', {})
    expect(limited.methods).toEqual(
      cold.methods.filter((name: string) => !['paste', 'closeWindow'].includes(name)),
    )
    live.instruction = 'Inspect Editor'
    expect(await run('getCapabilities', {}, 'other')).toEqual(cold)
    expect(await run('getCapabilities', {})).toEqual(limited)
    live.restrictions = { maxWay: 'background' }
    const quiet = await run('getCapabilities', {})
    expect(quiet.methods).toEqual(
      limited.methods.filter(
        (method: string) =>
          ![
            'activate',
            'show',
            'toggleMouse',
            'drag',
            'moveWindow',
            'resizeWindow',
            'minimizeWindow',
            'restoreWindow',
          ].includes(method),
      ),
    )
    expect(live.resources).toBe(0)
  } finally {
    await lifecycle.close('exit')
  }
})

it('does not extend the lifetime of an idle binding by reading capabilities', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { lifecycle, run, bind, signal, live } = mount(platforms[0])
  try {
    await lifecycle.open(signal)
    const cold = await run('getCapabilities', {})
    const first = await bind()
    await vi.advanceTimersByTimeAsync(90000)
    expect(await run('getCapabilities', {})).toEqual(cold)
    await vi.advanceTimersByTimeAsync(30001)
    expect(live.resources).toBe(0)
    expect(first.state.stopped).toBe(true)
    expect(await run('getState', first.window)).toEqual({ kind: 'deny', code: 'STALE_TARGET' })
    expect(await run('getCapabilities', {})).toEqual(cold)
    await bind()
    expect(await run('getCapabilities', {})).toEqual(cold)
  } finally {
    vi.useRealTimers()
    await lifecycle.close('exit')
  }
})
