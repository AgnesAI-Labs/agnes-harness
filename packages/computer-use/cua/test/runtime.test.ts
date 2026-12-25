import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createRuntime, createRuntimeFor, interactionLimits, interactionPlan } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { describe, expect, it } from 'vitest'

const signal = new AbortController().signal
const window = { appHandle: 'app', windowId: 'window' }
const verified = {
  windowId: window.windowId,
  appName: 'Editor',
  title: '',
  isOnScreen: true,
  onCurrentSpace: true,
  bounds: { x: 0, y: 0, width: 320, height: 200 },
}
const read = { method: 'getState', params: window }
const write = { method: 'invoke', params: { ...window, snapshotId: 'obs', elementId: 'submit' } }

it.each(['darwin', 'win32'] as const)(
  'keeps pending waits and stop local to their lease on %s',
  async (platform) => {
    const backend = platform === 'darwin' ? 'macos' : 'windows'
    const { helper, ports, state } = syntheticDesktop(call, { platform, backend })
    const service = createRuntime(ports, helper, undefined, undefined, { platform, backends: [backend] })
    const other = { ...call, session: 'other' }
    ports.readGrant = async () => ({ ...state.grant, term: { lifetime: 'persistent' } })
    const entered = Promise.withResolvers<void>()
    const { operate } = helper
    const leases = new Set<string>()
    helper.operate = async (lease, method, abort) => {
      leases.add(lease.id)
      const result = await operate(lease, method, abort)
      if (JSON.parse(method.request).method !== 'wait') return result
      entered.resolve()
      return new Promise((_, reject) =>
        abort.addEventListener('abort', () => reject(Error('CANCELLED')), { once: true }),
      )
    }
    const run = async (owner: typeof call, input: unknown) => {
      const ready = await service.prepare(owner, input, signal)
      if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
      return service.invokeOnce(owner, proof(ready, owner), signal)
    }
    const wait = { method: 'wait', params: { ...window, after: 'obs', condition: 'tree', timeoutMs: 5000 } }
    await expect(run({ ...call, toolUseId: 'baseline' }, read)).resolves.toMatchObject({ snapshotId: 'obs' })
    const pending = run(call, wait)
    const stopped = pending.catch((error) => error)
    try {
      await Promise.race([entered.promise, pending])
      await expect(run(other, read)).resolves.toMatchObject({ windowId: 'window' })
      await expect(run({ ...other, toolUseId: 'write' }, write)).resolves.toEqual({ dispatched: true })
      expect(state.operations).toEqual([read, wait, read, write])
      expect(leases.size).toBe(2)
      await expect(service.control(call.session, 'stop', signal)).resolves.toMatchObject({ cleanup: 'clear' })
      expect(await stopped).toMatchObject({ code: 'CANCELLED' })
      await expect(run(other, read)).resolves.toMatchObject({ windowId: 'window' })
      expect(state.opens).toBe(2)
    } finally {
      await service.close()
    }
  },
)

it.each(['darwin', 'win32'] as const)(
  'delivers only the explicitly approved C10 branch once per request over a shared lease on %s',
  async (platform) => {
    const backend = platform === 'darwin' ? 'macos' : 'windows'
    const owner = { ...call, permissionMode: 'app' as const }
    const { ports, provider, probe, state } = syntheticDesktop(owner, { platform, backend })
    const service = createRuntime(
      ports,
      () => provider.connect(probe.peer.spec, signal),
      undefined,
      undefined,
      {
        platform,
        backends: [backend],
      },
    )
    const point = { ...window, relative: true, x: 40, y: 20 }
    const actions: [string, object][] = [
      ['click', point],
      ['mouseMove', point],
      ['pressKey', { ...window, key: 'ArrowLeft' }],
      ['drag', { ...window, relative: true, fromX: 40, fromY: 20, toX: 70, toY: 40 }],
      ['toggleMouse', { ...window, mouseButton: 'left', direction: 'down' }],
      ['sendKeyEvent', { ...window, key: 'shift', direction: 'down' }],
    ]
    if (platform === 'win32') actions.push(['scroll', { ...point, deltaLinesX: 0, deltaLinesY: 1 }])
    const expected = []
    try {
      for (const [method, input] of actions) {
        const down = { ...input, useSystemInput: true }
        const pair = 'direction' in down ? [down, { ...down, direction: 'up' }] : [down]
        for (const params of pair) {
          const request = { method, params }
          const ctx = { ...owner, toolUseId: String(expected.length + 1) }
          // Enabling an unrelated candidate must not open this branch.
          Object.assign(state.facts, {
            c10: [method === 'click' ? 'mouseMove' : 'click'],
            allowSystemInput: true,
            maxWay: 'system_input',
            way: 'system_input',
          })
          expect(await service.prepare(ctx, request, signal)).toMatchObject({
            kind: 'deny',
            code: 'UNSUPPORTED',
          })
          Object.assign(state.facts, { c10: [method], maxWay: 'background' })
          expect(await service.prepare(ctx, request, signal)).toMatchObject({ kind: 'deny', code: 'BLOCKED' })
          Object.assign(state.facts, { maxWay: 'system_input' })
          expect(state.operations).toEqual(expected)
          const ready = await service.prepare(ctx, request, signal)
          if (ready.kind !== 'write') throw Error(JSON.stringify({ method, ready }))
          if (!expected.length) expect(state.opens).toBe(0)
          expect(ready.approval).toBe('human_once')
          const permit = proof(ready, ctx)
          const result =
            method === 'mouseMove'
              ? { dispatched: true, hoverRoute: 'system-pointer', systemPointerMoved: true }
              : { dispatched: true }
          state.result = result
          expected.push(structuredClone(request))
          // Replacing the caller's route after review cannot substitute a directed action.
          params.useSystemInput = false
          await expect(service.invokeOnce(ctx, permit, signal)).resolves.toEqual(result)
          await expect(service.invokeOnce(ctx, permit, signal)).rejects.toThrow()
          expect(state.operations).toEqual(expected)
        }
      }
      expect(state.opens).toBe(1)
    } finally {
      await service.close()
    }
  },
)

it('refuses a stale cancellation acknowledgement even when the close receipt is clear', async () => {
  const { helper, service, prepare } = fixture()
  await service.invokeOnce(call, proof(await prepare(read)), signal)
  helper.interrupt = async () => ({ epoch: call.cancelEpoch, inFlight: [], cleanup: 'clear' })
  expect(await service.control(call.session, 'pause', signal)).toMatchObject({ cleanup: 'unknown' })
  await expect(service.control(call.session, 'resume', signal)).rejects.toThrow()
  await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
})

function fixture() {
  const f = syntheticDesktop()
  const service = createRuntime(f.ports, f.helper, undefined, f.clock.now)
  async function prepare(input: unknown = write, owner = call) {
    const ready = await service.prepare(owner, input, signal)
    if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
    return ready
  }
  async function run(input: unknown, owner = call) {
    return service.invokeOnce(owner, proof(await prepare(input, owner), owner), signal)
  }
  return { ...f, service, prepare, run }
}
it.each(['tree', 'focus', 'state', 'pixels', 'windows'] as const)(
  'requires a delivered %s baseline from the same source, lease and surface',
  async (condition) => {
    const { state, service, ports } = fixture()
    ports.readGrant = async () => ({ ...state.grant, term: { lifetime: 'persistent' } })
    state.facts.readModes = ['ax', 'vision', 'readPixels', 'publishModel']
    const run = async (input: unknown, toolUseId = 'next', session = call.session) => {
      const owner = { ...call, toolUseId, session }
      const ready = await service.prepare(owner, input, signal)
      if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
      return service.invokeOnce(owner, proof(ready, owner), signal)
    }
    const app = { appHandle: window.appHandle }
    const source =
      condition === 'pixels'
        ? { method: 'screenshot', params: window }
        : condition === 'windows'
          ? { method: 'listWindows', params: app }
          : read
    const after = source === read ? 'obs' : 'baseline'
    const params = { ...(condition === 'windows' ? app : window), after, condition, timeoutMs: 10 }
    const wait = { method: 'wait', params }
    const stale = { code: 'STALE_TARGET' }
    const timeout = { matched: false, timedOut: true, changed: false }
    try {
      state.result = timeout
      await expect(run(wait)).rejects.toMatchObject(stale)
      expect(state.operations).toEqual([])
      state.result =
        condition === 'pixels'
          ? {
              windowId: window.windowId,
              mimeType: 'image/png',
              data: 'AQ==',
              pixelWidth: 1,
              pixelHeight: 1,
              bounds: { x: 0, y: 0, width: 1, height: 1 },
              coordinateSpace: 'screenshot-pixels',
            }
          : condition === 'windows'
            ? []
            : undefined
      await run(source, 'baseline')
      state.result = timeout
      await expect(run(wait, 'other', 'foreign')).rejects.toMatchObject(stale)
      for (const patch of [
        { after: window.windowId },
        { appHandle: 'foreign' },
        ...(condition === 'windows'
          ? []
          : [{ windowId: 'foreign' }, { condition: condition === 'pixels' ? 'tree' : 'pixels' }]),
      ])
        await expect(run({ ...wait, params: { ...params, ...patch } })).rejects.toMatchObject(stale)
      expect(state.operations).toEqual([source])
      await expect(run(wait)).resolves.toEqual(timeout)
      state.result = { matched: true, timedOut: false, changed: true }
      await expect(run(wait)).resolves.toEqual(state.result)
      await expect(run(wait)).rejects.toMatchObject(stale)
      expect(state.operations).toEqual([source, wait, wait])
      if (condition === 'windows') {
        const cg = { ...verified, windowId: 'cg', metadataOnly: true }
        for (const rows of [[cg], [verified, cg]]) {
          state.result = rows
          await run(source, after)
          state.result = timeout
          const sent = state.operations.length
          await expect(run(wait)).rejects.toMatchObject(stale)
          for (const kind of ['state', 'focus']) {
            const scoped = { ...params, condition: kind, windowId: cg.windowId }
            await expect(run({ method: 'wait', params: scoped })).rejects.toMatchObject(stale)
          }
          expect(state.operations).toHaveLength(sent)
        }
        const focus = { method: 'wait', params: { ...params, ...window, condition: 'focus' } }
        await expect(run(focus)).resolves.toEqual(timeout)
      }
      if (condition === 'tree') {
        const limited = {
          ...window,
          snapshotId: after,
          tree: '',
          truncated: true,
          hasUnreadableElements: true,
          windows: [
            {
              windowId: 'fresh',
              appName: 'Editor',
              title: '',
              isOnScreen: false,
              onCurrentSpace: null,
              metadataOnly: true,
              bounds: { x: 0, y: 0, width: 320, height: 200 },
            },
          ],
        }
        state.result = limited
        await run(read, 'metadata')
        state.result = timeout
        await expect(run(wait)).rejects.toMatchObject(stale)
        await expect(run({ ...wait, params: { ...params, windowId: 'fresh' } })).rejects.toMatchObject(stale)
        expect(state.operations).toEqual([source, wait, wait, read])
        state.result = { ...limited, snapshotId: 'cg', nextCursor: 'forged' }
        await expect(run(read, 'forged')).rejects.toMatchObject({ code: 'INVALID_RESULT' })
        const next = { method: 'getState', params: { ...window, cursor: 'forged' } }
        await expect(run(next)).rejects.toMatchObject(stale)
        expect(state.operations).toEqual([source, wait, wait, read, read])
      }
    } finally {
      await service.close()
    }
  },
)

const waits: {
  kind: string
  n: number
  partial: boolean
  changed: boolean
  added: number
  removed: number
  updates: number
  reordered: boolean
}[] = JSON.parse(
  readFileSync(createRequire(import.meta.url).resolve('@agnes/cua-testkit/vectors/tree-wait.json'), 'utf8'),
)

it.each(waits)(
  'accepts the native $kind delta for $n controls and requires a fresh observation',
  async (sample) => {
    const { state, service, run } = fixture()
    const wait = { method: 'wait', params: { ...window, after: 's', condition: 'tree', timeoutMs: 10 } }
    const { changed, added, removed, reordered, partial, updates } = sample
    const updated = Array.from({ length: updates }, (_, i) => `old-${i}`)
    const tree = { ...window, snapshotId: 's', tree: 'initial', windows: [], truncated: false }
    try {
      state.result = tree
      await run(read)
      state.result = {
        changed,
        matched: changed,
        timedOut: !changed,
        delta: { added, removed, updated, reordered, partial },
      }
      await expect(run(wait)).resolves.toEqual(state.result)
      await expect(run(wait)).rejects.toMatchObject({ code: 'STALE_TARGET' })
      expect(state.operations).toEqual([read, wait])
      state.result = { ...tree, snapshotId: 'fresh' }
      await expect(run(read)).resolves.toEqual(state.result)
    } finally {
      await service.close()
    }
  },
)

it('does not grant a cursor from a page that only fits the native wire budget', async () => {
  const { state, ports, helper } = syntheticDesktop()
  const page = {
    ...window,
    snapshotId: 's',
    tree: '界🪶"\n\\<',
    windows: [],
    truncated: true,
    nextCursor: 'more',
  }
  const encoded = JSON.stringify(JSON.stringify(page).replaceAll('<', '\\u003c'))
  const exact = Buffer.byteLength(encoded)
  let limit = exact - 1
  const service = createRuntime(
    {
      ...ports,
      around: (_call, _op, _id, _abort, send) => send(undefined, limit),
    },
    helper,
  )
  const run = async (input: unknown) => {
    const ready = await service.prepare(call, input, signal)
    if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
    return service.invokeOnce(call, proof(ready, call), signal)
  }
  try {
    state.result = page
    await expect(run(read)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
    await expect(run({ method: 'getState', params: { ...window, cursor: 'more' } })).rejects.toMatchObject({
      code: 'STALE_TARGET',
    })
    expect(state.operations).toEqual([read])
    limit = exact
    await expect(run(read)).resolves.toEqual(page)
    const next = { method: 'getState', params: { ...window, cursor: 'more' } }
    const last = { ...window, snapshotId: 's', tree: page.tree.repeat(2), windows: [], truncated: true }
    state.result = last
    limit = Buffer.byteLength(JSON.stringify(JSON.stringify(last).replaceAll('<', '\\u003c'))) - 1
    await expect(run(next)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
    const before = state.operations.length
    limit++
    await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    await expect(
      run({ method: 'wait', params: { ...window, after: 's', timeoutMs: 10 } }),
    ).rejects.toMatchObject({
      code: 'STALE_TARGET',
    })
    expect(state.operations).toHaveLength(before)
    state.result = page
    await run(read)
    state.result = last
    await expect(run(next)).resolves.toEqual(last)
  } finally {
    await service.close()
  }
})

const comparisonFaults = [
  'truncated',
  'unqualified timeout',
  'unreadable',
  'missing-page',
  'retried-page',
  'unreadable-page',
  'lost-wait',
  'lost-page',
  'lost-windows',
] as const
it.each(comparisonFaults)('requires a new observation after a broken tree comparison (%s)', async (fault) => {
  const { state, service, run } = fixture()
  const tree = { ...window, snapshotId: 's', tree: 'first', windows: [], truncated: false }
  const wait = { method: 'wait', params: { ...window, after: 's', condition: 'tree', timeoutMs: 10 } }
  const page = { method: 'getState', params: { ...window, cursor: 'next' } }
  const list = { method: 'listWindows', params: { appHandle: window.appHandle } }
  const changed = { matched: true, changed: true, timedOut: false }
  try {
    state.result = {
      ...tree,
      truncated: fault === 'truncated' || fault === 'unqualified timeout' || fault.endsWith('-page'),
      hasUnreadableElements: fault === 'unreadable',
      ...(fault.endsWith('-page') ? { nextCursor: 'next' } : {}),
    }
    await run(read)
    if (fault === 'retried-page' || fault === 'unreadable-page') {
      state.result = {
        ...tree,
        tree: 'middle',
        truncated: true,
        hasUnreadableElements: fault === 'unreadable-page',
        nextCursor: 'last',
      }
      await run(page)
      await run(page)
      if (fault === 'unreadable-page') {
        state.result = { ...tree, tree: 'last', truncated: true }
        await run({ method: 'getState', params: { ...window, cursor: 'last' } })
      }
    }
    if (fault === 'missing-page' || fault === 'retried-page') {
      const before = state.operations.length
      state.result = { matched: false, timedOut: true, changed: false }
      for (const mode of [{}, { condition: 'tree' }, { condition: 'stable', source: 'tree', quietMs: 1 }]) {
        const params = { ...window, after: 's', timeoutMs: 10, ...mode }
        await expect(run({ method: 'wait', params })).rejects.toMatchObject({ code: 'STALE_TARGET' })
      }
      expect(state.operations).toHaveLength(before)
      // Refusing a premature comparison must not consume the next page.
      const cursor = fault === 'missing-page' ? 'next' : 'last'
      state.result = { ...tree, tree: 'end', truncated: true }
      await expect(run({ method: 'getState', params: { ...window, cursor } })).resolves.toEqual(state.result)
      return
    }
    if (fault === 'truncated' || fault === 'unreadable' || fault === 'unreadable-page') {
      const params = { ...wait.params, condition: 'stable', source: 'tree', quietMs: 1 }
      const before = state.operations.length
      state.result = { matched: true, timedOut: false, changed: false }
      await expect(run({ method: 'wait', params })).rejects.toMatchObject({ code: 'STALE_TARGET' })
      expect(state.operations).toHaveLength(before)
    }
    state.result = {
      ...changed,
      delta: { added: 0, removed: 1, updated: [], reordered: false, partial: false },
    }
    const failed = fault === 'lost-page' ? page : fault === 'lost-windows' ? list : wait
    if (fault === 'lost-wait') state.result = { matched: true }
    if (fault === 'unqualified timeout') {
      state.result = timedOut
      await expect(run(wait)).resolves.toEqual(timedOut)
    } else await expect(run(failed)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
    const before = state.operations.length
    state.result = changed
    await expect(run(wait)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    await expect(run(page)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(state.operations).toHaveLength(before)
    state.result = { ...tree, snapshotId: 'fresh' }
    await run(read)
    state.result = changed
    await expect(run({ ...wait, params: { ...wait.params, after: 'fresh' } })).resolves.toEqual(changed)
  } finally {
    await service.close()
  }
})

it.each([
  'skip',
  'duplicate',
  'early end',
  'wrong initial budget',
  'different options',
  'missing coverage',
  'limits',
  'summary',
  'complete',
])('checks native AX coverage independently of the opaque cursor (%s)', async (fault) => {
  const { state, service, run } = fixture()
  const next = { method: 'getState', params: { ...window, cursor: 'next' } }
  const wait = { method: 'wait', params: { ...window, after: 's', timeoutMs: 10 } }
  const page = { ...window, snapshotId: 's', windows: [], truncated: true }
  const limits = fault === 'limits' ? ['maxElements'] : []
  const coverage = { maxElements: 5000, maxDepth: 50, offset: 0, observed: 3, unreadable: false, limits }
  try {
    // Focus-first page order can differ from the native positions.
    const first = JSON.stringify({
      position: 2,
      coverage,
      label: '界🪶"\\\n',
      summarized: fault === 'summary',
    })
    state.result = { ...page, tree: first, nextCursor: 'next' }
    if (fault === 'wrong initial budget') {
      const smaller = { method: 'getState', params: { ...window, maxElements: 2 } }
      await expect(run(smaller)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
      await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
      expect(state.operations).toEqual([smaller])
      return
    }
    await run(read)
    const header = {
      ...coverage,
      offset: fault === 'skip' ? 2 : 1,
      maxDepth: fault === 'different options' ? 30 : 50,
    }
    const rows = [
      JSON.stringify({
        position: fault === 'duplicate' ? 2 : 0,
        coverage: fault === 'missing coverage' ? undefined : header,
      }),
    ]
    if (fault !== 'early end') rows.push(JSON.stringify({ position: 1 }))
    state.result = { ...page, tree: rows.join('\n') }
    if (['skip', 'duplicate', 'early end', 'different options', 'missing coverage'].includes(fault)) {
      await expect(run(next)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
      await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    } else {
      await expect(run(next)).resolves.toEqual(state.result)
      await expect(run(next)).resolves.toEqual(state.result)
      state.result = {
        ...timedOut,
        delta: { added: 0, removed: 0, updated: [], reordered: false, partial: false },
      }
      if (fault === 'complete') {
        await expect(run(wait)).resolves.toEqual(state.result)
        return
      }
      await expect(run(wait)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
    }
    const before = state.operations.length
    await expect(run(wait)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(state.operations).toHaveLength(before)
  } finally {
    await service.close()
  }
})

it('binds continuation pages to the original snapshot, surface and grant without advancing on retries', async () => {
  const { state, service, run } = fixture()
  const page = { ...window, snapshotId: 's', tree: 'start', windows: [], truncated: true }
  const next = { method: 'getState', params: { ...window, cursor: 'c1' } }
  try {
    state.result = { ...page, nextCursor: 'c1' }
    await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(state.operations).toEqual([])
    await run(read)
    for (const change of [{ windowId: 'other' }, { appHandle: 'other' }, { cursor: 'guess' }])
      await expect(run({ ...next, params: { ...next.params, ...change } })).rejects.toMatchObject({
        code: 'STALE_TARGET',
      })
    expect(state.operations).toEqual([read])
    const second = { ...page, tree: 'second', nextCursor: 'c2' }
    state.result = second
    await expect(run(next, { ...call, toolUseId: 'second' })).resolves.toEqual(state.result)
    await expect(run(next)).resolves.toEqual(state.result)
    state.result = { ...page, tree: 'last' }
    await expect(run({ ...next, params: { ...window, cursor: 'c2' } })).resolves.toEqual(state.result)
    state.result = second
    await expect(run(next)).resolves.toEqual(second)
    state.result = {
      matched: false,
      timedOut: true,
      changed: false,
      delta: { added: 0, removed: 0, updated: [], reordered: false, partial: false },
    }
    const wait = { method: 'wait', params: { ...window, after: 's', condition: 'tree', timeoutMs: 10 } }
    await expect(run(wait)).resolves.toEqual(state.result)
    const before = state.operations.length
    state.grant = { ...state.grant, revision: state.grant.revision + 1 }
    await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(state.operations).toHaveLength(before)
  } finally {
    await service.close()
  }
})

it.each(['view', 'grant', 'permissions', 'changed', 'unchanged'] as const)(
  'checks the original observation before resuming after %s',
  async (change) => {
    const { state, service, prepare } = fixture()
    const page = { ...window, snapshotId: 's', tree: 'first', windows: [], truncated: true }
    const run = async (input: unknown) => service.invokeOnce(call, proof(await prepare(input)), signal)
    try {
      state.result = { ...page, nextCursor: 'cursor' }
      await run(read)
      const original = { ...state.facts }
      const grant = state.grant
      if (change === 'view') Object.assign(state.facts, { view: 'text' })
      if (change === 'permissions') state.facts.readModes = ['ax', 'vision']
      if (change === 'grant') state.grant = { ...grant, revision: grant.revision + 1 }
      if (change === 'changed' || change === 'unchanged') {
        state.result =
          change === 'changed'
            ? { changed: true, timedOut: false, matched: true, snapshotId: 'other' }
            : { changed: false, timedOut: true, matched: false }
        // A window-state comparison is independent of undisclosed AX rows.
        await run({ method: 'wait', params: { ...window, after: 's', condition: 'state', timeoutMs: 5000 } })
      }
      state.result = { ...page, tree: 'second' }
      const before = state.operations.length
      const next = { method: 'getState', params: { ...window, cursor: 'cursor' } }
      if (change === 'unchanged') {
        await expect(run(next)).resolves.toEqual(state.result)
      } else {
        await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
        state.grant = grant
        Object.assign(state.facts, original)
        await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
        expect(state.operations).toHaveLength(before)
      }
    } finally {
      await service.close()
    }
  },
)

it('does not refresh a cursor lifetime or disclose it across sessions', async () => {
  const { ports, state, clock, service, prepare } = fixture()
  ports.readGrant = async () => ({ ...state.grant, term: { lifetime: 'persistent' } })
  const other = { ...call, session: 'other' }
  const next = { method: 'getState', params: { ...window, cursor: 'cursor' } }
  try {
    Object.assign(state.facts, { validUntilTick: 100 })
    state.result = {
      ...window,
      snapshotId: 'snapshot',
      tree: '',
      windows: [],
      truncated: true,
      nextCursor: 'cursor',
    }
    await service.invokeOnce(call, proof(await prepare(read)), signal)
    const ready = await service.prepare(other, next, signal)
    if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
    await expect(service.invokeOnce(other, proof(ready, other), signal)).rejects.toMatchObject({
      code: 'STALE_TARGET',
    })
    Object.assign(state.facts, { validUntilTick: 200 })
    clock.advance(100)
    await expect(service.invokeOnce(call, proof(await prepare(next)), signal)).rejects.toMatchObject({
      code: 'STALE_TARGET',
    })
    expect(state.operations).toEqual([read])
  } finally {
    await service.close()
  }
})

it.each([{ session: 'foreign' }, { lane: 'foreign' }])(
  'isolates cursor owners even if a transport aliases the lease for %o',
  async (patch) => {
    const { helper, ports, state, service, run } = fixture()
    ports.readGrant = async () => ({ ...state.grant, term: { lifetime: 'persistent' } })
    const lease = await helper.open(call, signal)
    helper.open = async () => lease
    const other = { ...call, ...patch }
    try {
      await run(read, other)
      const page = { ...window, snapshotId: 's', tree: 'first', windows: [], truncated: true }
      state.result = { ...page, nextCursor: 'private' }
      await run(read)
      state.result = { ...page, tree: 'second' }
      const next = { method: 'getState', params: { ...window, cursor: 'private' } }
      await expect(run(next, other)).rejects.toMatchObject({ code: 'STALE_TARGET' })
      expect(state.operations).toEqual([read, read])
    } finally {
      await service.close()
    }
  },
)

const deliveredFrame = {
  windowId: window.windowId,
  mimeType: 'image/png',
  data: 'AQ==',
  pixelWidth: 640,
  pixelHeight: 400,
  bounds: verified.bounds,
  coordinateSpace: 'screenshot-pixels',
}
const deliveredTree = { ...window, snapshotId: 's', tree: 'row', windows: [verified], truncated: false }
const screenshot = { method: 'screenshot', params: window }
const inventory = { method: 'listWindows', params: { appHandle: window.appHandle } }
const timedOut = { matched: false, timedOut: true, changed: false }

it.each(['tree', 'pixels'] as const)('retires a %s baseline on a replacement observation', async (source) => {
  const { state, service, run } = fixture()
  state.facts.readModes = ['ax', 'vision', 'readPixels', 'publishModel']
  const after = source === 'tree' ? 's' : 'frame'
  const params = { ...window, after, condition: source, timeoutMs: 10 }
  try {
    for (const windowId of [window.windowId, 'other']) {
      const surface = { ...window, windowId }
      state.result = source === 'tree' ? deliveredTree : deliveredFrame
      await run(source === 'tree' ? read : screenshot, { ...call, toolUseId: 'frame' })
      state.result =
        source === 'tree'
          ? { ...deliveredFrame, windowId }
          : {
              ...deliveredTree,
              ...surface,
              snapshotId: 'new',
              windows: [],
              truncated: true,
              nextCursor: 'more',
            }
      await run({ method: source === 'tree' ? 'screenshot' : 'getState', params: surface })
      state.result = timedOut
      const before = state.operations.length
      for (const mode of [params, { ...params, condition: 'stable', source, quietMs: 1 }]) {
        await expect(run({ method: 'wait', params: mode })).rejects.toMatchObject({ code: 'STALE_TARGET' })
      }
      expect(state.operations).toHaveLength(before)
    }
    state.result = source === 'tree' ? deliveredTree : deliveredFrame
    await run(source === 'tree' ? read : screenshot, { ...call, toolUseId: 'frame' })
    const grant = state.grant
    state.grant = { ...grant, revision: grant.revision + 1 }
    state.result = timedOut
    const before = state.operations.length
    await expect(run({ method: 'wait', params })).rejects.toMatchObject({ code: 'STALE_TARGET' })
    state.grant = grant
    await expect(run({ method: 'wait', params })).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(state.operations).toHaveLength(before)
    if (source === 'pixels') {
      state.result = deliveredFrame
      await run(screenshot, { ...call, toolUseId: 'frame' })
      state.result = { ...deliveredFrame, pixelWidth: 320, pixelHeight: 200 }
      await run(screenshot, { ...call, toolUseId: 'rescaled' })
      state.result = timedOut
      await expect(run({ method: 'wait', params })).rejects.toMatchObject({ code: 'STALE_TARGET' })
      const current = { ...params, after: 'rescaled' }
      await expect(run({ method: 'wait', params: current })).resolves.toEqual(timedOut)
    }
  } finally {
    await service.close()
  }
})

it.each(['tree', 'pixels'] as const)(
  'compares %s evidence with the refreshed target, not its ID alone',
  async (source) => {
    const { state, service, run } = fixture()
    state.facts.readModes = ['ax', 'vision', 'readPixels', 'publishModel']
    const after = source === 'tree' ? 's' : 'frame'
    const wait = { method: 'wait', params: { ...window, after, condition: source, timeoutMs: 10 } }
    try {
      for (const change of [
        { title: 'new document' },
        { bounds: { ...verified.bounds, width: 330 } },
        { bounds: { ...verified.bounds, x: 10 } },
        { onCurrentSpace: false },
      ]) {
        // A targeted AX read may omit the row. A frame never carries its title.
        state.result = source === 'tree' ? { ...deliveredTree, windows: [] } : deliveredFrame
        await run(source === 'tree' ? read : screenshot, { ...call, toolUseId: 'frame' })
        state.result = [verified, { ...verified, ...change, windowId: 'sibling' }]
        await run(inventory)
        state.result = timedOut
        await expect(run(wait)).resolves.toEqual(timedOut)
        state.result = [{ ...verified, ...change }]
        await run(inventory)
        state.result = [verified]
        await run(inventory)
        const before = state.operations.length
        state.result = timedOut
        await expect(run(wait)).rejects.toMatchObject({ code: 'STALE_TARGET', next: 'reobserve' })
        expect(state.operations).toHaveLength(before)
      }
    } finally {
      await service.close()
    }
  },
)

it.each(['same windows', 'other app', 'changed roots', 'other window', 'resized'] as const)(
  'rechecks the paginated surface after observing %s',
  async (event) => {
    const { state, service, run } = fixture()
    const app = { appHandle: window.appHandle }
    const surface = event === 'changed roots' ? app : window
    const page = {
      ...surface,
      windowId: event === 'changed roots' ? null : window.windowId,
      snapshotId: 's',
      windows: [verified],
      focusedWindowId: window.windowId,
      tree: 'first',
      truncated: true,
    }
    try {
      state.facts.readModes = ['ax', 'vision', 'readPixels', 'publishModel']
      state.result = { ...page, nextCursor: 'c' }
      await run({ method: 'getState', params: surface })
      if (event === 'other window') {
        state.result = {
          windowId: 'other',
          mimeType: 'image/png',
          data: 'AQ==',
          pixelWidth: 1,
          pixelHeight: 1,
          bounds: { x: 0, y: 0, width: 1, height: 1 },
          coordinateSpace: 'screenshot-pixels',
        }
        await run({ method: 'screenshot', params: { ...app, windowId: 'other' } })
      } else {
        state.result =
          event === 'changed roots'
            ? []
            : event === 'resized'
              ? [{ ...verified, bounds: { ...verified.bounds, width: 321 } }]
              : [verified]
        await run({ method: 'listWindows', params: event === 'other app' ? { appHandle: 'other' } : app })
      }
      const next = { method: 'getState', params: { ...surface, cursor: 'c' } }
      state.result = { ...page, tree: 'second' }
      if (event === 'same windows') await expect(run(next)).resolves.toEqual(state.result)
      else {
        await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET', next: 'reobserve' })
        expect(state.operations).toHaveLength(2)
      }
    } finally {
      await service.close()
    }
  },
)

it.each(['concurrent retry', 'expiry', 'revocation', 'expired wait'] as const)(
  'checks an in-flight paginated observation against its original authority after %s',
  async (event) => {
    const { helper, state, service, run, clock } = fixture()
    const page = { ...window, snapshotId: 's', tree: 'first', windows: [], truncated: true }
    const next = { method: 'getState', params: { ...window, cursor: 'c' } }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    try {
      Object.assign(state.facts, { validUntilTick: 100 })
      state.result = { ...page, nextCursor: 'c' }
      await run(read)
      Object.assign(state.facts, { validUntilTick: event === 'expired wait' ? 50 : 200 })
      const { operate } = helper
      helper.operate = async (...args) => {
        helper.operate = operate
        const value = await operate(...args)
        entered.resolve()
        await release.promise
        return value
      }
      const wait = { method: 'wait', params: { ...window, after: 's', condition: 'state', timeoutMs: 100 } }
      const operation = event === 'expired wait' ? wait : next
      state.result =
        event === 'expired wait'
          ? { matched: false, timedOut: true, changed: false }
          : { ...page, tree: 'second' }
      const pending = run(operation)
      await Promise.race([entered.promise, pending])
      if (event === 'expired wait') {
        clock.advance(50)
        Object.assign(state.facts, { validUntilTick: 200 })
      }
      if (event === 'expiry') clock.advance(100)
      if (event === 'revocation') state.grant = { ...state.grant, revision: state.grant.revision + 1 }
      if (event === 'concurrent retry')
        await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
      release.resolve()
      if (event === 'concurrent retry') {
        await expect(pending).resolves.toEqual(state.result)
        await expect(run(next)).resolves.toEqual(state.result)
        expect(state.operations).toEqual([read, next, next])
      } else {
        const failure =
          event === 'revocation'
            ? { code: 'DENIED', next: 'stop' }
            : { code: 'STALE_TARGET', next: 'reobserve' }
        await expect(pending).rejects.toMatchObject(failure)
        await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
        expect(state.operations).toEqual([read, operation])
      }
    } finally {
      release.resolve()
      await service.close()
    }
  },
)

const pageFaults = [
  'snapshot',
  'cycle',
  'modified retry',
  'repeated first page',
  'repeated middle page',
  'new window',
  'new focus',
  'changed focus',
  'scope upgrade',
  'changed retry boundary',
  'changed window geometry',
  'new observation',
  'write',
] as const
it.each(pageFaults)('retires a paginated observation after %s', async (cause) => {
  const { state, service, run } = fixture()
  const sibling = { ...verified, windowId: 'sibling' }
  const metadata = { ...verified, windowId: 'metadata', metadataOnly: true }
  const page = { ...window, snapshotId: 's', tree: 'first', windows: [], truncated: true }
  const next = { method: 'getState', params: { ...window, cursor: 'c' } }
  try {
    state.result = {
      ...page,
      windows: [verified, sibling, metadata],
      focusedWindowId: window.windowId,
      nextCursor: 'c',
    }
    await run(read)
    if (cause === 'write' || cause === 'new observation') {
      state.result = undefined
      await run(cause === 'write' ? write : read)
    } else {
      if (
        cause === 'modified retry' ||
        cause === 'changed retry boundary' ||
        cause === 'repeated middle page'
      ) {
        state.result =
          cause === 'modified retry'
            ? { ...page, tree: 'second' }
            : { ...page, tree: 'middle', nextCursor: 'last' }
        await run(next)
      }
      const second = { ...page, tree: 'second' }
      state.result = {
        snapshot: { ...second, snapshotId: 'other' },
        cycle: { ...second, nextCursor: 'c' },
        'modified retry': page,
        'changed retry boundary': { ...page, tree: 'middle' },
        'changed window geometry': {
          ...second,
          windows: [{ ...verified, bounds: { ...verified.bounds, width: 321 } }],
        },
        'repeated first page': page,
        'repeated middle page': { ...page, tree: 'middle' },
        'new focus': { ...second, focusedWindowId: 'foreign' },
        'changed focus': { ...second, focusedWindowId: sibling.windowId },
        'new window': { ...second, windows: [{ ...verified, windowId: 'foreign' }] },
        'scope upgrade': { ...second, windows: [{ ...verified, windowId: metadata.windowId }] },
      }[cause]
      const last = { method: 'getState', params: { ...window, cursor: 'last' } }
      await expect(run(cause === 'repeated middle page' ? last : next)).rejects.toMatchObject({
        code: 'INVALID_RESULT',
      })
    }
    const before = state.operations.length
    await expect(run(next)).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(state.operations).toHaveLength(before)
  } finally {
    await service.close()
  }
})

it.each(['readModes', 'destinations', 'persistent', 'invalid lifetime'] as const)(
  'rejects a narrowed grant after preparation but before send without trusting the revision alone (%s)',
  async (change) => {
    const { ports, helper, state } = syntheticDesktop()
    state.facts.mayPersist = false
    const service = createRuntime(
      {
        ...ports,
        async around(_owner, _op, _id, _signal, send) {
          const grant = state.grant
          if (grant.access !== 'granted') throw Error('fixture')
          if (change === 'readModes' || change === 'destinations')
            Object.assign(grant.scope, { [change]: [] })
          else Object.assign(grant, { term: { lifetime: change } })
          return send()
        },
      },
      helper,
    )
    try {
      const ready = await service.prepare(call, write, signal)
      if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
      await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toMatchObject({ code: 'DENIED' })
      expect(state.operations).toEqual([])
    } finally {
      await service.close()
    }
  },
)

it.each([
  ['closeWindow', 'restore', 'human_once'],
  ['closeWindow', 'background', 'deny'],
  ['moveWindow', 'background', 'deny'],
  ['resizeWindow', 'background', 'deny'],
  ['activate', 'restore', 'deny'],
  ['outward', 'focus', 'deny'],
  ['paste', 'focus', 'deny'],
  ['typeText', 'focus', 'deny'],
  ['setValue', 'focus', 'deny'],
  ['getState', 'focus', 'deny'],
  ['unverified', 'focus', 'deny'],
] as const)('applies the actual %s effect to an app-granted alias at %s', async (effect, way, expected) => {
  const owner = { ...call, permissionMode: 'app' as const }
  const { ports, helper, state } = syntheticDesktop(owner)
  Object.assign(state.facts, { way })
  state.subject.effects = [effect]
  const service = createRuntime(ports, helper)
  try {
    const alias = { method: 'performAction', params: { ...write.params, action: 'Action' } }
    const ready = await service.prepare(owner, alias, signal)
    if (expected === 'deny') {
      expect(ready).toMatchObject({ kind: 'deny' })
    } else {
      expect(ready).toMatchObject({ kind: 'write', approval: expected })
      if (ready.kind !== 'write') throw Error('missing alias review')
      const { decisionId: _, ...withoutDecision } = proof(ready, owner)
      await expect(service.invokeOnce(owner, withoutDecision, signal)).rejects.toThrow()
      await expect(service.invokeOnce(owner, proof(ready, owner), signal)).rejects.toThrow()
      expect(state.operations).toEqual([])
      const confirmed = await service.prepare(owner, alias, signal)
      if (confirmed.kind !== 'write') throw Error('missing new review')
      const commit = proof(confirmed, owner)
      await expect(service.invokeOnce(owner, commit, signal)).resolves.toEqual({ dispatched: true })
      await expect(service.invokeOnce(owner, commit, signal)).rejects.toThrow()
      expect(state.operations).toEqual([alias])
      return
    }
    expect(state.operations).toEqual([])
  } finally {
    await service.close()
  }
})

it.each(['unchanged', 'permission', 'subject', 'revoked', 'disconnected'] as const)(
  'checks the hot device at send after scoped preparation (%s)',
  async (change) => {
    const { ports, helper, probe, state, clock } = syntheticDesktop()
    let entered = false
    const service = createRuntime(
      {
        ...ports,
        async around(_owner, op, _id, _signal, send) {
          if (op.method !== 'invoke') return send()
          entered = true
          await Promise.resolve()
          clock.advance(50)
          if (change === 'permission')
            probe.change({ permissions: { accessibility: false, screenRecording: true } })
          if (change === 'subject') state.subject.scopeDigest = 'replaced'
          return send()
        },
      },
      helper,
      undefined,
      clock.now,
    )
    try {
      const first = { ...call, toolUseId: 'baseline' }
      const baseline = await service.prepare(first, read, signal)
      if (baseline.kind !== 'read') throw Error('missing baseline')
      await service.invokeOnce(first, proof(baseline, first), signal)
      const ready = await service.prepare(call, write, signal)
      if (ready.kind !== 'write') throw Error('missing write')
      await service.recheck(call, ready.reviewId, signal)
      if (change === 'revoked') state.grant = { access: 'denied', revision: 2 }
      if (change === 'disconnected') probe.disconnect()
      const { inspect } = probe.device
      const probes: number[] = []
      probe.device.inspect = (abort) => {
        probes.push(clock.now())
        return inspect(abort)
      }
      const commit = proof(ready)
      const result = service.invokeOnce(call, commit, signal)
      if (change === 'unchanged') await expect(result).resolves.toEqual({ dispatched: true })
      else {
        const errors = {
          permission: 'PERMISSION_REQUIRED',
          subject: 'STALE_REVIEW',
          revoked: 'DENIED',
          disconnected: 'CONTROL_LOST',
        }
        await expect(result).rejects.toThrow(errors[change])
      }
      await expect(service.invokeOnce(call, commit, signal)).rejects.toThrow()
      expect(entered).toBe(change !== 'revoked' && change !== 'disconnected')
      expect(state.operations).toEqual(change === 'unchanged' ? [read, write] : [read])
      expect(probes).toEqual(entered ? [50] : [])
    } finally {
      await service.close()
    }
  },
)

it.each(['target', 'effects', 'deadline', 'escaped', 'in progress'] as const)(
  'does not let scoped preparation outlive an approved write (%s)',
  async (change) => {
    const { ports, helper, state, clock } = syntheticDesktop()
    let later: (() => Promise<unknown>) | undefined
    const service = createRuntime(
      {
        ...ports,
        async around(_owner, _op, _id, _signal, send) {
          if (change === 'escaped' || change === 'in progress') {
            if (change === 'escaped') later = send
            else {
              const pending = send()
              later = () => pending
            }
            return
          }
          if (change === 'target') state.facts.targetDigest = 'other'
          if (change === 'effects') state.subject.effects.push('click')
          if (change === 'deadline') clock.advance(30001)
          return send()
        },
      },
      helper,
      undefined,
      clock.now,
    )
    try {
      const ready = await service.prepare(call, write, signal)
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      const commit = proof(ready)
      await expect(service.invokeOnce(call, commit, signal)).rejects.toMatchObject({
        code: change === 'escaped' || change === 'in progress' ? 'INVALID_RESULT' : 'STALE_REVIEW',
      })
      if (change === 'escaped' || change === 'in progress') {
        if (!later) throw Error('missing send')
        await expect(later()).rejects.toThrow('STALE_REVIEW')
      }
      await expect(service.invokeOnce(call, commit, signal)).rejects.toThrow()
      expect(state.operations).toEqual([])
    } finally {
      await service.close()
    }
  },
)

it.each([
  ['before send', 'TIMEOUT', 'stop', 0],
  ['after send', 'READBACK_FAILED', 'verify', 1],
  ['swallowed timeout', 'UNKNOWN_OUTCOME', 'verify', 1],
  ['masked partial', 'PARTIAL', 'verify', 1],
  ['forged refusal', 'DESKTOP_QUEUE_TIMEOUT', 'wait_user', 1],
  ['acknowledged no-op', 'TIMEOUT', 'stop', 1],
  ['changed receipt', 'READBACK_FAILED', 'verify', 1],
  ['cleanup after send', 'CLEANUP_FAILED', 'handoff', 1],
] as const)('retains the native send boundary on a scoped failure (%s)', async (phase, code, next, count) => {
  const { ports, helper, state } = syntheticDesktop()
  const operate = helper.operate
  helper.operate = async (...args) => {
    const value = await operate(...args)
    if (phase === 'masked partial') throw Error('PARTIAL')
    if (phase === 'forged refusal')
      throw Object.assign(Error('DESKTOP_QUEUE_TIMEOUT'), {
        details: Object.freeze({ dispatched: false }),
      })
    if (phase === 'acknowledged no-op') return { dispatched: false }
    if (phase === 'swallowed timeout') throw Error('TIMEOUT')
    return value
  }
  const service = createRuntime(
    {
      ...ports,
      async around(_owner, _op, _id, _signal, send) {
        if (phase === 'before send') throw Error('TIMEOUT')
        try {
          const value = await send()
          if (phase === 'changed receipt') Object.assign(value, { dispatched: false })
        } catch {
          if (phase === 'swallowed timeout') return
          throw Error('USER_BUSY')
        }
        if (phase === 'cleanup after send') throw Error('CLEANUP_FAILED')
        throw Error('TIMEOUT')
      },
    },
    helper,
  )
  try {
    const ready = await service.prepare(call, write, signal)
    if (ready.kind !== 'write') throw Error('missing review')
    const commit = proof(ready)
    const error = await service.invokeOnce(call, commit, signal).catch((e: unknown) => e)
    expect(error).toMatchObject({ code, next })
    if (!(error instanceof Error)) throw Error('expected write failure')
    const details = Object.getOwnPropertyDescriptor(error, 'details')?.value
    const unknown = ['swallowed timeout', 'masked partial', 'forged refusal'].includes(phase)
    expect(details).toStrictEqual({
      operationId: ready.operationId,
      connection: ports.binding.peer.connection,
      epoch: call.cancelEpoch,
      actionId: commit.actionId,
      effectId: commit.effectId,
      ...(unknown ? {} : { dispatched: count === 1 && phase !== 'acknowledged no-op' }),
    })
    expect(Object.isFrozen(details)).toBe(true)
    await expect(service.invokeOnce(call, commit, signal)).rejects.toThrow()
    expect(state.operations).toHaveLength(count)
  } finally {
    if (phase === 'cleanup after send') await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
    else await service.close()
  }
})

it.each(['accepted', 'local_echo', 'final_rejection', 'none'] as const)(
  'requires independent outward acceptance after dispatch (%s)',
  async (evidence) => {
    const { helper, ports, state } = syntheticDesktop()
    const service = createRuntime(
      {
        ...ports,
        verifySubject: async () => ({
          kind: 'matched',
          subject: {
            ...state.subject,
            risk: 'outward',
            evidence: {
              submit: 'send',
              destinationDigest: 'private-destination',
              contentDigest: 'private-content',
              fieldsDigest: 'fields',
              contentRevision: 1,
              baseline: 'before',
            },
          },
        }),
        verifySubmission: async () => ({
          sameAction: true,
          uniqueMatch: true,
          conflicting: false,
          proof: evidence,
          mayStillSend: false,
        }),
      },
      helper,
    )
    try {
      const ready = await service.prepare(call, write, signal)
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      const commit = proof(ready)
      const result = service.invokeOnce(call, commit, signal)
      if (evidence === 'accepted') await expect(result).resolves.toStrictEqual({ dispatched: true })
      else {
        const error = await result.catch((e: unknown) => e)
        expect(error).toMatchObject({ code: 'VERIFY_REQUIRED', next: 'verify' })
        if (!(error instanceof Error)) throw Error('expected unverified send')
        expect(Object.getOwnPropertyDescriptor(error, 'details')?.value).toStrictEqual({
          operationId: ready.operationId,
          connection: ports.binding.peer.connection,
          epoch: call.cancelEpoch,
          actionId: commit.actionId,
          effectId: commit.effectId,
          dispatched: true,
        })
        expect(JSON.stringify(error)).not.toContain('private-')
      }
      await expect(service.invokeOnce(call, commit, signal)).rejects.toThrow()
      expect(state.operations).toEqual([write])
    } finally {
      await service.close()
    }
  },
)

it('withholds an otherwise valid read if the model destination is removed in flight', async () => {
  const { state, helper, ports } = syntheticDesktop()
  let published = false
  const service = createRuntime(
    {
      ...ports,
      async around(_owner, _op, _id, _signal, send) {
        await send()
        published = true
      },
    },
    helper,
  )
  const operate = helper.operate
  helper.operate = async (...args) => {
    const value = await operate(...args)
    if (state.grant.access === 'granted') Object.assign(state.grant.scope, { destinations: [] })
    return value
  }
  try {
    const ready = await service.prepare(call, read, signal)
    if (!('reviewId' in ready)) throw Error(JSON.stringify(ready))
    await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toMatchObject({ code: 'DENIED' })
    expect(state.operations).toEqual([read])
    expect(published).toBe(false)
  } finally {
    await service.close()
  }
})

it.each([read, write])('dispatches the original immutable %j exactly once', async (input) => {
  const { state, service, prepare } = fixture()
  const op = structuredClone(input)
  const ready = await prepare(op)
  op.params.windowId = 'other'
  expect(await service.recheck(call, ready.reviewId, signal)).toEqual(ready)
  const execute = () => service.invokeOnce(call, proof(ready), signal)
  const both = await Promise.allSettled([execute(), execute()])
  expect(both.filter((x) => x.status === 'fulfilled')).toHaveLength(1)
  expect(state.operations).toEqual([input])
  expect(state.opens).toBe(1)
  await service.close()
  expect(state.stopped).toBe(true)
})
it.each([
  'actor',
  'session',
  'generation',
  'profile',
  'lane',
  'device',
  'desktop',
  'rootId',
  'toolUseId',
  'definitionFingerprint',
  'permissionMode',
  'cancelEpoch',
])('refuses cross-owner %s', async (key) => {
  const { state, service, prepare } = fixture()
  const ready = await prepare()
  const foreign = { ...call, [key]: 'foreign' }
  await expect(service.recheck(foreign, ready.reviewId, signal)).rejects.toThrow()
  await expect(service.invokeOnce(foreign, proof(ready), signal)).rejects.toThrow()
  expect(state.opens).toBe(0)
  await service.close()
})
it.each([
  'attempt',
  'permit',
  'intentSeq',
  'effectId',
  'actionId',
  'subjectRevision',
  'cancelEpoch',
  'generation',
  'operationId',
  'decisionId',
])('consumes invalid proof with changed %s', async (key) => {
  const { state, service, prepare } = fixture()
  const ready = await prepare()
  await expect(service.invokeOnce(call, { ...proof(ready), [key]: undefined }, signal)).rejects.toThrow()
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.opens).toBe(0)
  await service.close()
})
it.each([
  'revision',
  'session',
  'capabilityRevision',
  'helperBuild',
  'platform',
  'backend',
  'identity',
  'targetDigest',
  'locked',
  'enabled',
  'way',
  'maxWay',
  'admitted',
  'grant',
  'subject',
  'effects',
  'expiry',
  'deadline',
  'view',
])('rechecks %s immediately before dispatch', async (change) => {
  const { state, service, prepare, clock } = fixture()
  const ready = await prepare()
  await service.recheck(call, ready.reviewId, signal)
  switch (change) {
    case 'revision':
      state.grant = { ...state.grant, revision: state.grant.revision + 1 }
      break
    case 'session':
    case 'grant':
      Object.assign(
        state.grant,
        change === 'session' ? { term: { lifetime: 'session', session: 'other' } } : { access: 'denied' },
      )
      break
    case 'subject':
      state.subject.scopeDigest = 'other'
      break
    case 'effects':
      state.subject.effects.push('press')
      break
    case 'expiry':
      Object.assign(state.facts, { validUntilTick: 0 })
      break
    case 'deadline':
      clock.advance(30000)
      break
    case 'locked':
      state.facts.locked = true
      break
    case 'enabled':
      state.facts.enabled = false
      break
    case 'admitted':
      state.facts.admitted = []
      break
    case 'view':
      Object.assign(state.facts, { view: 'text' })
      break
    default:
      Object.assign(state.facts, { [change]: 'changed' })
  }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.operations).toEqual([])
  await service.close()
})
it('invalidates the review when the grant is replaced without being denied', async () => {
  const { service, prepare, state } = fixture()
  try {
    const ready = await prepare()
    state.grant = { ...state.grant, revision: state.grant.revision + 1 }
    await expect(service.recheck(call, ready.reviewId, signal)).rejects.toThrow('STALE_REVIEW')
    await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
    expect(state.opens).toBe(0)
  } finally {
    await service.close()
  }
})

it.each(['ambiguous', 'sensitive', 'unverified'])('withholds a write on %s evidence', async (kind) => {
  const { service, ports, state } = fixture()
  Object.assign(ports, { verifySubject: async () => ({ kind }) })
  expect(await service.prepare(call, write, signal)).toMatchObject({ kind: 'deny' })
  expect(state.opens).toBe(0)
  await service.close()
})
it.each(['before', 'open', 'subject', 'send', 'dispatch', 'publication'])(
  'stops on revocation during %s',
  async (phase) => {
    const { service, ports, helper, state, prepare } = fixture()
    const ready = await prepare(phase === 'publication' ? read : write)
    const revoke = () => {
      state.grant = { access: 'denied', revision: 2 }
    }
    const { operate, open } = helper
    if (phase === 'before') ports.verifyCommit = async () => revoke()
    if (phase === 'subject' || phase === 'send') {
      const { verifySubject } = ports
      ports.verifySubject = async () => {
        const result = await verifySubject()
        if (phase === 'subject' || state.opens) revoke()
        return result
      }
    }
    if (phase === 'open')
      helper.open = async (...args) => {
        revoke()
        return open(...args)
      }
    if (['dispatch', 'publication'].includes(phase))
      helper.operate = async (...args) => {
        const value = await operate(...args)
        revoke()
        return value
      }
    await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toMatchObject({ code: 'DENIED' })
    expect(state.operations).toHaveLength(['dispatch', 'publication'].includes(phase) ? 1 : 0)
    if (phase === 'subject') expect(state.opens).toBe(0)
    await service.close()
  },
)
it.each(['clear', 'failed', 'unknown'] as const)(
  'isolates unresolved cleanup on pause (%s)',
  async (cleanup) => {
    const { service, state, prepare } = fixture()
    await service.invokeOnce(call, proof(await prepare(read)), signal)
    const pending = await prepare()
    state.cleanup = cleanup
    const control = (cmd: 'pause' | 'resume' | 'stop') => service.control(call.session, cmd, signal)
    expect(await control('pause')).toMatchObject({ cleanup, epoch: 1 })
    await expect(service.invokeOnce(call, proof(pending), signal)).rejects.toThrow()
    if (cleanup === 'clear') {
      await control('resume')
      expect(await service.prepare(call, read, signal)).toMatchObject({ kind: 'deny' })
      expect(await service.prepare({ ...call, cancelEpoch: 1 }, read, signal)).toMatchObject({ kind: 'read' })
      await control('stop')
      await expect(control('resume')).rejects.toThrow()
      await service.close()
    } else {
      await expect(control('resume')).rejects.toThrow()
      await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
    }
    expect(state.stopped).toBe(true)
  },
)
it.each(['listApps', 'findApps', 'handoff'])('retains %s in the Host', async (method) => {
  const { service, state, prepare } = fixture()
  state.facts.admitted.push(method)
  const ready = await prepare({
    method,
    params:
      method === 'handoff' ? { ...window, reason: 'login' } : method === 'findApps' ? { query: null } : {},
  })
  const answer = await service.invokeOnce(call, proof(ready), signal)
  if (method === 'handoff') expect(answer).toMatchObject({ state: 'waiting_for_user' })
  else expect(answer).toEqual([])
  expect(state.opens).toBe(0)
  await service.close()
})

it('derives capabilities locally and re-evaluates the view for each call', async () => {
  const { service, prepare, state, ports, clock } = fixture()
  Object.assign(ports, {
    actionCatalog: () => ({
      platform: 'darwin',
      providerBuild: 'fixture',
      ruleVersion: 'v1',
      lookup: () => ({
        type: 'object',
        properties: { argument: { not: {} } },
        required: [],
        additionalProperties: false,
      }),
    }),
  })
  ports.catalog = async () => {
    throw Error('Unexpected catalog lookup')
  }
  state.facts.allowClipboard = true
  state.facts.readModes.push('vision', 'readPixels', 'publishModel')
  async function summary() {
    const ready = await prepare({ method: 'getCapabilities', params: {} })
    const value = await service.invokeOnce(call, proof(ready), signal)
    if (!('methods' in value)) throw Error('Expected capabilities')
    return value
  }
  const full = await summary()
  expect(full.methods).toHaveLength(32)
  expect(full.methods).toContain('screenshot')
  expect(full.systemInput).toBe(false)
  Object.assign(state.facts, { view: 'text' })
  const text = await summary()
  expect(text.methods).toEqual(full.methods.filter((method) => method !== 'screenshot'))

  // An unpaired read authorizes discovery, not a frozen permission snapshot.
  Object.assign(state.facts, { identity: undefined, view: 'vision' })
  let latest = full
  Object.assign(ports, { discovery: () => latest })
  const request = { method: 'getCapabilities', params: {} } as const
  const pending = await prepare(request)
  latest = text
  await service.recheck(call, pending.reviewId, signal)
  await expect(service.invokeOnce(call, proof(pending), signal)).resolves.toEqual(text)

  const expired = await prepare(request)
  Object.assign(ports, {
    discovery: () => {
      clock.advance(30001)
      return text
    },
  })
  await expect(service.invokeOnce(call, proof(expired), signal)).rejects.toMatchObject({
    code: 'STALE_REVIEW',
  })
  Object.assign(ports, { discovery: () => text })
  const stale = await prepare(request)
  state.facts.helperBuild = 'replacement'
  await expect(service.invokeOnce(call, proof(stale), signal)).rejects.toMatchObject({ code: 'STALE_REVIEW' })
  expect(state.opens).toBe(0)
  expect(state.operations).toEqual([])
  await service.close()
})

it('requires independent live menu evidence and one approval for a background paste', async () => {
  const { service, state, probe, helper, prepare } = fixture()
  const paste = { method: 'paste', params: { ...window, text: 'sample' } } as const
  state.facts.allowClipboard = true
  const full = probe.live.features
  const limits = interactionLimits('粘贴「sample」')
  expect(interactionPlan(paste, 'darwin', full, limits).way).toBe('background')
  expect(interactionPlan(paste, 'win32', full, limits).way).toBe('focus')
  const { operate } = helper
  const routes: unknown[] = []
  helper.operate = async (lease, request, abort) => {
    routes.push(request.menuPaste)
    return operate(lease, request, abort)
  }
  try {
    for (const denied of ['menus', 'menuPaste']) {
      probe.live.features = full.filter((name) => name !== denied)
      expect(interactionPlan(paste, 'darwin', probe.live.features, limits).way).toBe('focus')
      expect(await service.prepare(call, paste, signal)).toMatchObject({ kind: 'deny', code: 'UNSUPPORTED' })
    }
    probe.live.features = full
    const ready = await prepare(paste)
    expect(ready).toMatchObject({ kind: 'write', approval: 'human_once' })
    probe.live.features = full.filter((name) => name !== 'menuPaste')
    await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
    expect(routes).toEqual([])
    probe.live.features = full
    await service.invokeOnce(call, proof(await prepare(paste)), signal)
    Object.assign(state.facts, { way: 'focus' })
    await service.invokeOnce(call, proof(await prepare(paste)), signal)
    expect(routes).toEqual([true, undefined])
    expect(state.operations).toEqual([paste, paste])
  } finally {
    await service.close()
  }
})

it('denies a call when an admitted method lacks live support', async () => {
  const { service, state, probe } = fixture()
  state.facts.allowClipboard = true
  probe.live.features = probe.live.features.filter((feature) => feature !== 'html')
  const paste = { method: 'paste', params: { ...window, text: 'sample', format: 'html' } }
  expect(await service.prepare(call, paste, signal)).toMatchObject({ kind: 'deny', code: 'UNSUPPORTED' })
  expect(
    await service.prepare(call, { ...paste, params: { ...window, text: 'sample' } }, signal),
  ).toMatchObject({ kind: 'write', approval: 'human_once' })
  expect(state.opens).toBe(0)
  await service.close()
})

it.each([
  'disconnect',
  'connection',
  'manifest',
  'build',
  'set',
  'revision',
  'permission',
  'isolation',
  'lease',
])('invalidates a reviewed write on a live %s change during lease acquisition', async (change) => {
  const { service, prepare, probe, helper, state } = fixture()
  const ready = await prepare()
  const { open } = helper
  helper.open = async (...args) => {
    const lease = await open(...args)
    const { spec } = probe.peer
    switch (change) {
      case 'disconnect':
        probe.disconnect()
        break
      case 'connection':
        probe.change({ connection: 'other' })
        break
      case 'manifest':
        probe.change({ spec: { ...spec, manifestDigest: '1'.repeat(64) } })
        break
      case 'build':
        probe.change({ spec: { ...spec, helperBuild: 'upgrade' } })
        break
      case 'set':
        probe.live.capabilitySet = 'unknown'
        break
      case 'revision':
        probe.change({ capabilityRevision: 2 })
        state.facts.capabilityRevision = 2
        break
      case 'permission':
        probe.change({ permissions: { accessibility: false, screenRecording: true } })
        break
      case 'isolation':
        probe.change({ inputIsolated: null })
        break
      case 'lease':
        return { ...lease, connection: 'other' }
    }
    return lease
  }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.operations).toEqual([])
  await service.close()
})

it.each(['screen', 'ax', 'isolation', 'missing', 'invalid', 'pixel'] as const)(
  'binds a reviewed request to the permissions it uses across a %s change',
  async (change) => {
    const { service, state, probe, prepare } = fixture()
    Object.assign(state.facts, { capabilityRevision: 'provider' })
    state.facts.readModes.push('vision', 'readPixels', 'publishModel')
    if (change !== 'missing') probe.change({ nonPixelRevision: 1 })
    const input = change === 'pixel' ? { method: 'click', params: { ...window, x: 10, y: 10 } } : write
    try {
      const ready = await prepare(input)
      probe.live.methods = probe.live.methods.filter((name) => name !== 'screenshot')
      probe.live.features = probe.live.features.filter((name) => name !== 'backgroundScreenshot')
      probe.change({
        capabilityRevision: 2,
        ...(change !== 'missing' && { nonPixelRevision: change === 'invalid' ? 3 : change === 'ax' ? 2 : 1 }),
        permissions: { accessibility: true, screenRecording: false },
        inputIsolated: change === 'isolation',
      })
      const result = service.invokeOnce(call, proof(ready), signal)
      if (change === 'screen') {
        await expect(result).resolves.toEqual({ dispatched: true })
        expect(state.operations).toEqual([write])
      } else {
        await expect(result).rejects.toThrow()
        expect(state.operations).toEqual([])
      }
    } finally {
      await service.close()
    }
  },
)

it.each(['view', 'permissions'])('drops a frame after a late %s change', async (change) => {
  const { state, helper, service, prepare, probe } = fixture()
  state.facts.readModes.push('vision', 'readPixels', 'publishModel')
  state.result = {
    windowId: window.windowId,
    pixelWidth: 1,
    pixelHeight: 1,
    mimeType: 'image/png',
    data: 'AQ==',
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    coordinateSpace: 'screenshot-pixels',
  }
  const capture = { method: 'screenshot', params: window }
  const ready = await prepare(capture)
  const { operate } = helper
  helper.operate = async (...args) => {
    const result = await operate(...args)
    if (change === 'view') Object.assign(state.facts, { view: 'text' })
    else probe.change({ permissions: { accessibility: true, screenRecording: false } })
    return result
  }
  await expect(service.invokeOnce(call, proof(ready), signal)).rejects.toThrow()
  expect(state.operations).toEqual([capture])
  await service.close()
})

describe.each(['darwin', 'win32'] as const)('operation authority on %s', (platform) => {
  const backend = platform === 'darwin' ? 'macos' : 'windows'
  const profile = { platform, backend } as const
  const mount = createRuntimeFor({ platform, backends: [backend] })

  it.each([
    'missing',
    'weak',
    'denied',
    'wrong mode',
    'foreign session',
    'other identity',
    'persistent',
  ] as const)('scopes grants to the live identity (%s)', async (reason) => {
    const { state, ports, helper } = syntheticDesktop(call, profile)
    const grant = state.grant
    if (grant.access !== 'granted') throw Error('fixture')
    if (reason === 'missing' || reason === 'weak' || reason === 'denied')
      state.grant = { access: reason === 'denied' ? 'denied' : 'missing', revision: 1 }
    if (reason === 'wrong mode') Object.assign(grant.scope, { mode: 'app' })
    if (reason === 'foreign session') Object.assign(grant.term, { session: 'other' })
    if (reason === 'other identity') Object.assign(grant, { identity: 'other' })
    if (reason === 'persistent') Object.assign(grant, { term: { lifetime: 'persistent' } })
    if (reason === 'weak' || reason === 'persistent') state.facts.strong = false
    const runtime = mount(ports, helper)
    const result = await runtime.prepare(
      call,
      { method: 'listWindows', params: { appHandle: 'app' } },
      signal,
    )
    expect(result).toMatchObject(
      ['denied', 'persistent'].includes(reason)
        ? { kind: 'deny' }
        : { kind: 'access', options: { canPersist: reason !== 'weak' } },
    )
    expect(state.opens).toBe(0)
    await runtime.close()
  })

  it.each([
    ['pressKey', { ...window, key: 'w', modifiers: [platform === 'darwin' ? 'command' : 'control'] }],
    ['invoke', { ...window, snapshotId: 'obs', elementId: 'close' }],
    ['click', { ...window, x: 2, y: 3, relative: true }],
    [
      'performAction',
      {
        ...window,
        snapshotId: 'obs',
        elementId: 'close',
        action: platform === 'darwin' ? 'AXPress' : 'Window.Close',
      },
    ],
  ] as const)('enforces denied effects and rechecks the grant for %s', async (method, params) => {
    const owner = { ...call, permissionMode: 'app' as const }
    const { ports, helper, state } = syntheticDesktop(owner, profile)
    const runtime = mount(ports, helper)
    const deniedEffects: string[] = ['closeWindow']
    Object.assign(state.facts, { way: 'focus', deniedEffects })
    state.subject.effects = ['closeWindow']
    try {
      const input = { method, params }
      expect(await runtime.prepare(owner, input, signal)).toMatchObject({ kind: 'deny' })
      deniedEffects.length = 0
      const ready = await runtime.prepare(owner, input, signal)
      expect(ready).toMatchObject({ kind: 'write', approval: 'human_once' })
      if (ready.kind !== 'write') throw Error('missing approval')
      deniedEffects.push('closeWindow')
      await expect(runtime.recheck(owner, ready.reviewId, signal)).rejects.toThrow()
      expect(state.operations).toEqual([])
    } finally {
      await runtime.close()
      expect(state.stopped).toBe(true)
    }
  })

  it.each(['confirmed', 'disconnect', 'malformed', 'cancel', 'cleanup'])(
    'dispatches a write only once and never replays an uncertain write (%s)',
    async (mode) => {
      const { ports, helper, state } = syntheticDesktop(call, profile)
      const service = mount(ports, helper)
      const controller = new AbortController()
      const { signal } = controller
      const write = { method: 'typeText', params: { appHandle: 'app', windowId: 'window', text: 'body' } }
      const ready = await service.prepare(call, write, signal)
      if (ready.kind !== 'write') throw Error('not prepared')
      const { operate } = helper
      helper.operate = async (...args) => {
        const value = await operate(...args)
        if (mode === 'cancel') controller.abort()
        if (mode === 'cleanup') throw Error('CLEANUP_FAILED')
        if (mode === 'malformed') return { ok: true }
        if (mode === 'disconnect') throw Error('CONTROL_LOST')
        signal.throwIfAborted()
        return value
      }
      const invoke = () => service.invokeOnce(call, proof(ready), signal)
      if (mode === 'confirmed') await expect(invoke()).resolves.toEqual({ dispatched: true })
      else
        await expect(invoke()).rejects.toMatchObject(
          mode === 'cleanup' ? { code: 'CLEANUP_FAILED' } : { code: 'UNKNOWN_OUTCOME', next: 'verify' },
        )
      await expect(invoke()).rejects.toThrow()
      expect(state.operations).toEqual([write])
      if (mode === 'cleanup') await expect(service.close()).rejects.toThrow('CLEANUP_FAILED')
      else await service.close()
      expect(state.stopped).toBe(true)
    },
  )
})
