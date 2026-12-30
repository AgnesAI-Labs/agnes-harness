import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { proof, syntheticCall, syntheticDesktop } from '@agnes/cua-testkit'
import { describe, expect, it } from 'vitest'
import { createRuntimeFor, createWindowTargets } from '../src/index.js'
import { type CuaOperation, type CuaResult, parseResult, StateResult } from '../src/protocol.js'

const app = { appHandle: 'a' }
const list = { method: 'listWindows', params: app } as const
const target = { ...app, windowId: 'w' }
const state = { method: 'getState', params: target } as const
const show = { method: 'show', params: target } as const
const appShow = { method: 'show', params: app } as const
const shown = { windowId: 'w', dispatched: false, foregroundChanged: false }

function row(windowId: string): CuaResult<'listWindows'>[number] {
  return {
    windowId,
    appName: 'Editor',
    title: 'Draft',
    bounds: { x: 1, y: 2, width: 30, height: 40 },
    isOnScreen: true,
    onCurrentSpace: null,
  }
}
const metadata = { ...row('m'), metadataOnly: true } as const
const displayed = { ...metadata, windowId: 'd', displayedOnSpace: true, isOnScreen: false } as const
function screenshot(windowId: string) {
  return {
    windowId,
    pixelWidth: 1,
    pixelHeight: 1,
    bounds: { x: 1, y: 2, width: 30, height: 40 },
    coordinateSpace: 'screenshot-pixels',
    mimeType: 'image/png',
    data: 'AAAA',
  } as const
}
function observed(windowId: string | null, windows: CuaResult<'listWindows'>, appHandle = app.appHandle) {
  return parseResult(StateResult, {
    appHandle,
    windowId,
    windows,
    snapshotId: 's',
    tree: '',
    truncated: false,
  })
}
function fixture() {
  const remembered: string[] = []
  const refs = createWindowTargets((id) => remembered.push(id))
  return { refs, remembered }
}

describe('connection window targets', () => {
  const scenarios: {
    name: string
    current: boolean | null
    explicit: boolean
    metadata: boolean
    allowed: boolean
  }[] = JSON.parse(
    readFileSync(
      createRequire(import.meta.url).resolve('@agnes/cua-testkit/vectors/window-show.json'),
      'utf8',
    ),
  )

  it.each(scenarios)('reviews show against the original reference for $name', async (scenario) => {
    const { refs } = fixture()
    const { connection, state, ports } = syntheticDesktop()
    const signal = new AbortController().signal
    let reviewing = true
    const service = createRuntimeFor({ platform: 'darwin', backends: ['macos'] })(
      {
        ...ports,
        async resolveTarget(call, op) {
          // Application authorization precedes the single send. Rechecks must
          // not republish preflight rows after begin() has retired them.
          if (reviewing && op.method === 'show') {
            if (op.params.windowId) refs.require(op.params.windowId, op.method)
            else refs.resolve(op.method, windows)
          }
          return ports.resolveTarget(call, op)
        },
        async around(_call, op, _id, _signal, send) {
          const publish = refs.begin(op)
          publish(await send())
        },
      },
      connection,
    )
    const windows = [
      {
        ...row('w'),
        isOnScreen: scenario.current === true,
        onCurrentSpace: scenario.current,
        ...(scenario.metadata && { metadataOnly: true as const }),
        ...(scenario.current !== null && { displayedOnSpace: true as const }),
      },
    ]
    const request = scenario.explicit ? show : ({ method: 'show', params: app } as const)
    state.subject.effects = ['show']
    state.result = { ...shown, windowId: scenario.metadata ? 'rotated' : 'w' }
    try {
      refs.begin(list)(windows)
      const ready = await service.prepare(syntheticCall, request, signal)
      reviewing = false
      if (!scenario.allowed) {
        expect(ready).toMatchObject({ kind: 'deny', code: 'WINDOW_NOT_EXPOSED' })
        expect(state.operations).toEqual([])
        expect(ready).not.toHaveProperty('reviewId')
        refs.require('w', 'getState')
        return
      }
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      const commit = proof(ready)
      await expect(service.invokeOnce(syntheticCall, commit, signal)).resolves.toEqual(state.result)
      await expect(service.invokeOnce(syntheticCall, commit, signal)).rejects.toThrow()
      expect(state.operations).toEqual([request])
      expect(state.result).toMatchObject({ dispatched: false })
      if (scenario.metadata) {
        expect(refs.has('w')).toBe(false)
        refs.require('rotated', 'getState')
        expect(() => refs.require('rotated', 'show')).toThrow('WINDOW_NOT_EXPOSED')
        expect(() => refs.require('rotated', 'invoke')).toThrow('WINDOW_NOT_EXPOSED')
      } else refs.require('w', 'show')
    } finally {
      await service.close()
      expect(state.stopped).toBe(true)
    }
  })

  it('rotates displayed metadata on an app-only no-op and again on a limited state read', () => {
    const { refs, remembered } = fixture()
    refs.resolve('show', [displayed])
    const complete = refs.begin(appShow)
    complete({ ...shown, windowId: 'fresh' })
    expect(() => complete({ ...shown, windowId: 'other' })).toThrow('STALE_TARGET')
    expect(refs.has('d')).toBe(false)
    expect(remembered).toEqual(['fresh'])
    refs.require('fresh', 'getState')
    expect(() => refs.require('fresh', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.require('fresh', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    const read = { method: 'getState', params: { ...app, windowId: 'fresh' } } as const
    refs.begin(read)({
      ...observed('fresh', [{ ...displayed, windowId: 'new' }]),
      truncated: true,
      hasUnreadableElements: true,
    })
    expect(remembered).toEqual(['fresh', 'new'])
    expect(() => refs.require('fresh', 'getState')).toThrow('STALE_TARGET')
    expect(() => refs.begin(read)).toThrow('STALE_TARGET')
    refs.require('new', 'getState')
    expect(() => refs.require('new', 'screenshot')).not.toThrow()
    for (const method of ['show', 'invoke', 'click', 'pressKey', 'closeWindow', 'typeText'] as const)
      expect(() => refs.require('new', method)).toThrow('WINDOW_NOT_EXPOSED')
    const shot = refs.begin({ method: 'screenshot', params: { ...app, windowId: 'new' } })
    shot(screenshot('new'))
    for (const method of ['click', 'mouseMove', 'drag', 'scroll', 'getState'] as const)
      expect(() => refs.require('new', method)).not.toThrow()
    for (const method of ['show', 'invoke', 'pressKey', 'closeWindow', 'typeText', 'handoff'] as const)
      expect(() => refs.require('new', method)).toThrow('WINDOW_NOT_EXPOSED')
  })

  it('requires a new listing after a failed explicit show among offscreen metadata siblings', () => {
    const { refs } = fixture()
    const listed = (id: string) => {
      const siblings = Array.from({ length: 8 }, (_, i) => ({
        ...metadata,
        windowId: id + i,
        isOnScreen: false,
      }))
      return [...siblings.slice(0, 4), { ...row(id), isOnScreen: false }, ...siblings.slice(4)]
    }
    refs.begin(list)(listed('w'))
    refs.require('w', 'getState')
    refs.begin(show) // No valid result was returned.
    expect(() => refs.begin(state)).toThrow('STALE_TARGET')
    refs.begin(list)(listed('new'))
    expect(() => refs.begin(state)).toThrow('STALE_TARGET')
    expect(() => refs.require('new0', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    refs.begin({ method: 'getState', params: { ...app, windowId: 'new' } })(observed('new', listed('new')))
  })

  it('never grants an unknown show result the authority of an existing window', () => {
    const { refs, remembered } = fixture()
    const changed = { ...shown, windowId: 'fresh' }
    for (const dispatched of [false, true]) {
      for (const result of [
        changed,
        { ...shown, windowId: null },
        { ...shown, foregroundChanged: true },
        { ...shown, foregroundChanged: null },
      ]) {
        refs.resolve('show', [row('w')])
        const finish = refs.begin(appShow)
        expect(() => finish({ ...result, dispatched })).toThrow('STALE_TARGET')
        expect(() => finish(shown)).toThrow('STALE_TARGET')
        expect(refs.has('w')).toBe(false)
      }
    }
    expect(() => refs.resolve('show', [row('w'), displayed])).toThrow('AMBIGUOUS')
    for (const rows of [
      [displayed, metadata],
      [displayed, { ...displayed, windowId: 'x' }],
    ])
      expect(() => refs.resolve('show', rows)).toThrow('AMBIGUOUS')
    for (const foregroundChanged of [true, null]) {
      refs.resolve('show', [displayed])
      expect(() => refs.begin(appShow)({ ...changed, foregroundChanged })).toThrow()
    }
    for (const impossible of [
      { ...changed, dispatched: true },
      { ...changed, windowId: null },
    ]) {
      refs.resolve('show', [displayed])
      expect(() => refs.begin(appShow)(impossible)).toThrow('STALE_TARGET')
    }
    refs.begin(list)([displayed])
    expect(() => refs.begin(appShow)(changed)).toThrow('STALE_TARGET')
    refs.resolve('show', [displayed])
    expect(() => refs.begin({ method: 'show', params: { ...app, windowId: 'd' } })(changed)).toThrow()
    expect(remembered).toEqual(['d'])
    expect(refs.has('fresh')).toBe(false)
  })

  it('keeps a private show preflight separate from public write authority', () => {
    const { refs, remembered } = fixture()
    const candidate = row('w')
    refs.resolve('show', [candidate])
    expect(refs.has('w')).toBe(false)
    expect(() => refs.require('w', 'click')).toThrow('STALE_TARGET')
    expect(() => refs.begin(show)).toThrow('STALE_TARGET')
    expect(remembered).toEqual([])
    refs.resolve('show', [candidate])
    candidate.windowId = 'forged'
    refs.begin(appShow)(shown)
    refs.require('w', 'getState')
    for (const method of ['show', 'click', 'pressKey', 'handoff'] as const)
      expect(() => refs.require('w', method)).toThrow('WINDOW_NOT_EXPOSED')
    expect(refs.has('forged')).toBe(false)
    refs.begin(state)(observed('w', [row('w')]))
    refs.require('w', 'click')
    refs.resolve('show', [row('w')])
    refs.begin(appShow)({ ...shown, dispatched: true })
    expect(refs.has('w')).toBe(false)
    expect(() => refs.begin(appShow)).toThrow('STALE_TARGET')
  })

  it('correlates a private multi-window sample to one reviewed app show', () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin' })
    const twins = [row('twin'), row('w')]
    const review = { appHandle: 'a', toolUseId: 'review' }
    const request = { ...appShow, params: { appHandle: 'other' } }
    for (const stale of [undefined, 'other']) {
      refs.resolve('show', twins, review)
      expect(() => refs.begin(appShow, stale)).toThrow('STALE_TARGET')
      expect(() => refs.begin(appShow, 'review')).toThrow('STALE_TARGET')
    }
    refs.resolve('show', twins, review)
    expect(() => refs.begin(request, 'review')).toThrow('STALE_TARGET')
    refs.resolve('show', twins, review)
    expect(() => refs.begin(appShow, 'review')({ ...shown, windowId: 'third' })).toThrow('STALE_TARGET')
    refs.resolve('show', twins, review)
    refs.begin(appShow, 'review')(shown)
    expect(refs.has('twin')).toBe(false)
    refs.require('w', 'getState')
    expect(() => refs.require('w', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.resolve('show', [row('w'), row('twin'), displayed], review)).toThrow(
      'WINDOW_NOT_EXPOSED',
    )
    expect(() => refs.resolve('activate', twins, review)).toThrow('AMBIGUOUS')
    expect(() => fixture().refs.resolve('show', twins, review)).toThrow('AMBIGUOUS')
  })

  it('retires a private show on replacement, failed preflight, or loss of its scope', () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin', statePages: true })
    const twins = [row('w'), row('twin')]
    refs.resolve('show', [row('w')])
    expect(() => refs.resolve('show', twins)).toThrow('AMBIGUOUS')
    expect(() => refs.begin(appShow)).toThrow('STALE_TARGET')
    for (const method of ['activate', 'show'] as const)
      expect(() => refs.resolve(method, twins)).toThrow('AMBIGUOUS')
    expect(() => refs.resolve('activate', [row('w'), displayed])).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.resolve('show', [row('w'), displayed])).toThrow('AMBIGUOUS')
    for (const dispatched of [false, true]) {
      refs.resolve('show', [row('w')])
      const late = refs.begin(appShow)
      refs.resolve('show', [row('other')])
      expect(() => late({ ...shown, dispatched })).toThrow('STALE_TARGET')
      const superseded = refs.begin(appShow)
      expect(() => refs.resolve('show', twins)).toThrow('AMBIGUOUS')
      expect(() => superseded({ ...shown, windowId: 'other', dispatched })).toThrow('STALE_TARGET')
      refs.clear()
      expect(() => refs.begin(appShow)).toThrow('STALE_TARGET')
    }
    refs.resolve('show', [])
    expect(() => refs.begin(appShow)({ ...shown, dispatched: true })).toThrow('STALE_TARGET')
    refs.resolve('show', [])
    expect(() => refs.begin(appShow)({ ...shown, windowId: null })).toThrow('STALE_TARGET')
    refs.resolve('show', [])
    refs.begin(appShow)({ ...shown, dispatched: true, windowId: null })
    expect(refs.has('w')).toBe(false)
  })

  it('rejects a Mac reopen receipt for an existing-window-only review without losing the send', async () => {
    const { connection, state, ports } = syntheticDesktop()
    const service = createRuntimeFor({ platform: 'darwin', backends: ['macos'] })(ports, connection)
    const signal = new AbortController().signal
    state.subject.effects = ['show']
    state.result = { ...shown, dispatched: true, windowId: null }
    try {
      const ready = await service.prepare(syntheticCall, appShow, signal)
      if (ready.kind !== 'write') throw Error(JSON.stringify(ready))
      const commit = proof(ready)
      await expect(service.invokeOnce(syntheticCall, commit, signal)).rejects.toMatchObject({
        code: 'READBACK_FAILED',
        details: { operationId: ready.operationId, dispatched: true },
      })
      await expect(service.invokeOnce(syntheticCall, commit, signal)).rejects.toThrow()
      expect(state.operations).toEqual([appShow])
    } finally {
      await service.close()
    }
  })

  it('rejects an actionable state, alias or reused writable token for a metadata target', () => {
    const { refs } = fixture()
    const read = { method: 'getState', params: { ...app, windowId: 'm' } } as const
    const limited = observed('m', [displayed])
    for (const reply of [
      { ...limited, focusedWindowId: 'm' },
      { ...limited, windows: [row('m')] },
      { ...limited, windowId: 'd' },
      { ...limited, tree: 'button' },
      { ...limited, windows: [row('fresh')] },
    ]) {
      refs.begin(list)([metadata])
      expect(() => refs.begin(read)(reply)).toThrow()
      expect(() => refs.require('m', 'click')).toThrow()
      expect(refs.has('fresh')).toBe(false)
    }
    refs.begin(list)([metadata])
    expect(() => refs.begin(read)({ ...limited, windows: [metadata, displayed] })).not.toThrow()
    expect(() => refs.require('m', 'click')).toThrow()
    expect(refs.has('fresh')).toBe(false)
    refs.begin(list)([row('w'), row('sibling'), metadata, { ...metadata, windowId: 'lost' }])
    refs.begin(read)({ ...limited, windows: [row('w'), displayed, row('unseen')] })
    refs.require('w', 'click')
    refs.require('sibling', 'getState')
    refs.require('d', 'getState')
    for (const id of ['m', 'lost', 'unseen']) expect(refs.has(id)).toBe(false)
    for (const retired of ['m', 'lost']) {
      expect(() => refs.begin(list)([row(retired)])).toThrow('INVALID_RESULT')
      expect(() => refs.begin(state)(observed('w', [row(retired)]))).toThrow('INVALID_RESULT')
      expect(() => refs.resolve('activate', [row(retired)])).toThrow('INVALID_RESULT')
      expect(refs.has(retired)).toBe(false)
    }
    expect(() => refs.begin(state)(observed('w', [row('d')]))).toThrow('INVALID_RESULT')
    expect(() => refs.begin(list)([row('d')])).toThrow('INVALID_RESULT')
    expect(() => refs.require('d', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    const interrupted = refs.begin({ method: 'getState', params: { ...app, windowId: 'd' } })
    expect(() => refs.require('d', 'getState')).toThrow('STALE_TARGET')
    refs.require('w', 'click')
    expect(() => interrupted(observed('d', [row('d')]))).toThrow('INVALID_RESULT')
    expect(refs.has('d')).toBe(false)
    refs.clear()
    expect(() => refs.begin(list)([row('d')])).toThrow('INVALID_RESULT')
    refs.begin(list)([row('new-ax')])
    refs.require('new-ax', 'invoke')
  })

  it('carries approved menu reads through a window cursor and denies a missing live capability', async () => {
    const request = { method: 'getState', params: { ...target, includeMenus: true, maxElements: 8 } } as const
    const next = { method: 'getState', params: { ...target, cursor: 'page-2' } } as const
    for (const menus of [false, true]) {
      const { connection, state, ports, probe } = syntheticDesktop()
      if (!menus) probe.live.features = probe.live.features.filter((feature) => feature !== 'menus')
      const service = createRuntimeFor({ platform: 'darwin', backends: ['macos'] })(ports, connection)
      const signal = new AbortController().signal
      try {
        const first = await service.prepare(syntheticCall, request, signal)
        if (!menus) {
          expect(first.kind).toBe('deny')
          expect(state.operations).toEqual([])
          continue
        }
        if (first.kind !== 'read') throw Error(JSON.stringify(first))
        const reply = { ...observed('w', [row('w')]), truncated: true }
        state.result = { ...reply, tree: 'AXWindow', nextCursor: 'page-2' }
        await expect(service.invokeOnce(syntheticCall, proof(first), signal)).resolves.toEqual(state.result)
        state.result = { ...reply, tree: 'AXMenuItem' }
        const more = await service.prepare(syntheticCall, next, signal)
        if (more.kind !== 'read') throw Error(JSON.stringify(more))
        await expect(service.invokeOnce(syntheticCall, proof(more), signal)).resolves.toEqual(state.result)
        expect(state.operations).toEqual([request, next])
      } finally {
        await service.close()
      }
    }
  })

  it('does not let a continuation grant window access or discard a sibling', () => {
    const remembered: string[] = []
    const refs = createWindowTargets((id) => remembered.push(id), { platform: 'darwin', statePages: true })
    const next = { method: 'getState', params: { ...target, cursor: 'next' } } as const
    refs.begin(list)([row('w'), metadata])
    const first = { ...observed('w', []), truncated: true, nextCursor: 'next' }
    expect(() => refs.begin(state)({ ...first, focusedWindowId: 'unexpected' })).toThrow('INVALID_RESULT')
    expect(() => refs.begin(state)({ ...first, windows: [{ ...metadata, windowId: 'w' }] })).toThrow(
      'INVALID_RESULT',
    )
    refs.begin(state)(first)
    for (const extra of [row('m'), row('unexpected')]) {
      expect(() => refs.begin(next)({ ...observed('w', [extra]), truncated: true })).toThrow('STALE_TARGET')
    }
    const page = { ...observed('w', []), truncated: true }
    expect(() => refs.begin(next)({ ...page, focusedWindowId: 'unexpected' })).toThrow('STALE_TARGET')
    refs.begin(next)({ ...observed('w', []), truncated: true })
    expect(() => refs.require('m', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    expect(refs.has('unexpected')).toBe(false)
    refs.require('w', 'getState')
    expect(remembered).toEqual(['w', 'm'])
  })

  it('rejects a cursor on a metadata target before it can retire any read references', () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin', statePages: true })
    refs.begin(list)([row('w'), metadata, displayed])
    for (const windowId of ['m', 'd']) {
      const params = { ...app, windowId, cursor: 'guess' }
      expect(() => refs.begin({ method: 'getState', params })).toThrow('STALE_TARGET')
    }
    refs.require('m', 'getState')
    expect(() => refs.require('d', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    refs.require('w', 'click')
  })

  it('keeps displayed and metadata-only references restricted to their original scopes', () => {
    const { refs, remembered } = fixture()
    refs.begin(list)([row('w'), metadata, displayed])
    expect(remembered).toEqual(['w', 'm', 'd'])
    expect(() => refs.require('absent', 'getState')).toThrow('STALE_TARGET')
    for (const id of ['m', 'd']) {
      expect(refs.has(id)).toBe(true)
      refs.require(id, 'getState')
      for (const method of ['typeText', 'handoff', 'activate', 'click', 'invoke'] as const)
        expect(() => refs.require(id, method)).toThrow('WINDOW_NOT_EXPOSED')
      expect(() => refs.require(id, 'screenshot')).not.toThrow()
    }
    const shot = refs.begin({ method: 'screenshot', params: { ...app, windowId: 'm' } })
    shot(screenshot('m'))
    expect(() => refs.require('m', 'click')).not.toThrow()
    expect(() => refs.require('m', 'invoke')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.require('m', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    refs.require('w', 'typeText')
    expect(() => refs.require('d', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.begin({ method: 'show', params: { ...app, windowId: 'd' } })).toThrow(
      'WINDOW_NOT_EXPOSED',
    )
    expect(() => refs.require('m', 'show')).toThrow('WINDOW_NOT_EXPOSED')
  })

  it('retains omitted siblings for a targeted refresh and replaces scope on full enumerations', () => {
    const { refs, remembered } = fixture()
    refs.begin(list)([row('w'), row('other')])
    refs.begin(state)(observed('w', []))
    refs.require('w', 'click')
    refs.begin(state)(observed('w', [{ ...metadata, windowId: 'w' }]))
    expect(() => refs.require('w', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    refs.require('other', 'click')
    refs.begin({ method: 'getState', params: app })(observed(null, [row('fresh')]))
    expect(refs.has('other')).toBe(false)
    expect(refs.has('w')).toBe(false)
    refs.require('fresh', 'show')
    expect(remembered).toEqual(['w', 'other', 'w', 'fresh'])
    refs.begin(list)([])
    expect(refs.has('fresh')).toBe(false)
  })

  it('resolves app-only targets without publishing discovery reads or weakening ambiguity checks', () => {
    const { refs, remembered } = fixture()
    refs.resolve('activate', [row('w')])
    for (const method of ['show', 'activate'] as const)
      expect(() => refs.resolve(method, [row('x'), row('y')])).toThrow('AMBIGUOUS')
    expect(() => refs.resolve('activate', [row('x'), metadata])).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.resolve('show', [row('x'), metadata])).toThrow('AMBIGUOUS')
    expect(() => refs.resolve('activate', [])).toThrow('AMBIGUOUS')
    expect(() => refs.resolve('activate', [displayed])).toThrow('WINDOW_NOT_EXPOSED')
    expect(refs.has('w')).toBe(true)
    refs.resolve('show', [])
    expect(refs.has('w')).toBe(false)
    expect(() => refs.resolve('show', [row('other'), metadata, displayed])).toThrow('AMBIGUOUS')
    refs.resolve('show', [displayed])
    expect(remembered).toEqual([])
    refs.begin({ method: 'show', params: app })({ ...shown, windowId: 'd' })
    expect(remembered).toEqual(['d'])
    expect(refs.has('other')).toBe(false)
    expect(refs.has('m')).toBe(false)
    refs.require('d', 'getState')
    expect(() => refs.require('d', 'invoke')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.require('d', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.require('d', 'screenshot')).not.toThrow()
  })

  it('invalidates before every window change, including failed sends, and leaves ordinary operations alone', () => {
    const changes: CuaOperation[] = [
      show,
      { method: 'activate', params: app },
      { method: 'launchApp', params: app },
      { method: 'moveWindow', params: { ...target, x: 2, y: 3 } },
      { method: 'resizeWindow', params: { ...target, width: 20, height: 30 } },
      { method: 'restoreWindow', params: target },
      { method: 'minimizeWindow', params: target },
      { method: 'closeWindow', params: target },
    ]
    const { refs } = fixture()
    for (const op of changes) {
      refs.begin(list)([row('w'), row('other')])
      refs.begin(op)
      expect(refs.has('w')).toBe(false)
      expect(refs.has('other')).toBe(false)
    }
    refs.begin(list)([row('w')])
    refs.begin({ method: 'typeText', params: { ...target, text: 'sample' } })({ dispatched: true })
    refs.require('w', 'getState')
    refs.begin(show)({ ...shown, dispatched: true })
    expect(refs.has('w')).toBe(false)
  })

  it('restores only a matching prior target on a verified no-dispatch show', () => {
    const { refs, remembered } = fixture()
    refs.begin(list)([row('w')])
    const finish = refs.begin(show)
    expect(refs.has('w')).toBe(false)
    finish(shown)
    refs.require('w', 'click')
    expect(() => finish(shown)).toThrow()
    expect(() => refs.begin(show)({ ...shown, windowId: 'other' })).toThrow()
    expect(refs.has('w')).toBe(false)
    expect(() => refs.begin({ method: 'show', params: app })(shown)).toThrow()
    expect(() => refs.resolve('show', [metadata, displayed])).toThrow('AMBIGUOUS')
    refs.begin(list)([row('replacement')])
    expect(() => refs.begin(show)).toThrow('STALE_TARGET')
    refs.require('replacement', 'show')
    refs.begin(list)([])
    expect(() => refs.begin(show)).toThrow('STALE_TARGET')
    expect(remembered).toEqual(['w', 'w', 'replacement'])
  })

  it('rejects duplicate or malformed evidence atomically and binds state to the original request', () => {
    const { refs, remembered } = fixture()
    refs.resolve('activate', [row('w')])
    expect(() => refs.resolve('show', [row('x'), row('')])).toThrow('INVALID_RESULT')
    expect(() => refs.resolve('show', [row('x'), row('x')])).toThrow('INVALID_RESULT')
    expect(() => refs.begin(list)([row('x'), row('')])).toThrow('INVALID_RESULT')
    expect(() => refs.begin(list)([row('x'), row('x')])).toThrow('INVALID_RESULT')
    expect(() => refs.begin(state)(observed('other', [row('x')]))).toThrow('INVALID_RESULT')
    expect(() => refs.begin(state)(observed('w', [row('x')], 'other'))).toThrow('INVALID_RESULT')
    expect(refs.has('x')).toBe(false)
    expect(remembered).toEqual([])
    refs.require('w', 'click')
  })

  it('promotes an app-scoped metadata show and numeric graduation only after fresh observations', () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin' })
    const review = { appHandle: 'a', toolUseId: 'review' }
    const metadataRow = (windowId: string) => ({
      ...row(windowId),
      metadataOnly: true as const,
      isOnScreen: false,
      onCurrentSpace: true,
    })
    const rows = [metadataRow('182257'), metadataRow('182249')]
    refs.resolve('show', rows, review)
    const finish = refs.begin(appShow, 'review')
    expect(() => finish({ windowId: '182257', dispatched: true, foregroundChanged: true })).toThrow(
      'STALE_TARGET',
    )
    refs.resolve('show', rows, review)
    const rejected = refs.begin(appShow, 'review')
    expect(() => rejected({ windowId: 'unknown', dispatched: true, foregroundChanged: false })).toThrow(
      'STALE_TARGET',
    )
    refs.resolve('show', rows, review)
    refs.begin(
      appShow,
      'review',
    )({
      windowId: '182257',
      dispatched: true,
      foregroundChanged: false,
    })
    expect(refs.has('182249')).toBe(false)
    expect(() => refs.require('182257', 'screenshot')).not.toThrow()
    expect(() => refs.require('182257', 'invoke')).toThrow('WINDOW_NOT_EXPOSED')
    const shot = refs.begin({ method: 'screenshot', params: { ...app, windowId: '182257' } })
    shot({
      windowId: '182257',
      pixelWidth: 1,
      pixelHeight: 1,
      bounds: row('182257').bounds,
      coordinateSpace: 'screenshot-pixels',
      mimeType: 'image/png',
      data: 'AAAA',
    })
    refs.require('182257', 'click')
    // A fresh full listing can resolve the same public CG number to an AX window.
    refs.begin(list)([row('182257')])
    refs.require('182257', 'click')
    expect(() => refs.require('182257', 'screenshot')).not.toThrow()
  })

  it('delegates a known other-Space metadata app show to the helper preflight', () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin' })
    const review = { appHandle: 'a', toolUseId: 'review' }
    const other = { ...metadata, windowId: '182257', title: '微信', onCurrentSpace: false }
    refs.resolve('show', [other], review)
    const finish = refs.begin(appShow, 'review')
    // A no-op/background refusal is decided by the helper; the Host accepts a
    // matching public window ID without inventing screen authority.
    finish({ windowId: '182257', dispatched: false, foregroundChanged: false })
    refs.require('182257', 'getState')
    expect(() => refs.require('182257', 'click')).toThrow('WINDOW_NOT_EXPOSED')
  })

  it('keeps an existing window authority when an app-scoped show is a background no-op', () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin' })
    const review = { appHandle: 'a', toolUseId: 'review' }
    refs.begin(list)([row('182257'), metadata])
    refs.resolve('show', [row('182257'), metadata], review)
    refs.require('182257', 'click')
    refs.begin(appShow, 'review')({ windowId: '182257', dispatched: false, foregroundChanged: false })
    refs.require('182257', 'click')
    expect(refs.has('m')).toBe(false)
    expect(() => refs.require('m', 'click')).toThrow('STALE_TARGET')
  })

  it('rechecks only published Mac window numbers after a refused show or an app activation', async () => {
    const refs = createWindowTargets(() => {}, { platform: 'darwin' })
    const other = { ...metadata, windowId: '42', onCurrentSpace: false, isOnScreen: false }
    const review = { appHandle: 'a', toolUseId: 'review' }
    refs.begin(list)([other])
    refs.resolve('show', [other, { ...other, windowId: '43' }], review)
    refs.begin(appShow, 'review') // The helper refused the restore before dispatch.
    await refs.refresh('43', async () => {
      throw Error('private sibling')
    })
    expect(refs.has('43')).toBe(false)
    await refs.refresh('42', async () => [other])
    refs.require('42', 'screenshot')
    expect(() => refs.require('42', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    refs.begin({ method: 'screenshot', params: { ...app, windowId: '42' } })({
      windowId: '42',
      pixelWidth: 1,
      pixelHeight: 1,
      bounds: other.bounds,
      coordinateSpace: 'screenshot-pixels',
      mimeType: 'image/png',
      data: 'AAAA',
    })
    for (const method of ['click', 'mouseMove', 'scroll', 'drag'] as const) refs.require('42', method)
    expect(() => refs.require('42', 'invoke')).toThrow('WINDOW_NOT_EXPOSED')
    expect(() => refs.require('43', 'click')).toThrow('STALE_TARGET')
    const activate = { method: 'activate', params: app } as const
    refs.begin(activate)({ dispatched: true, foregroundChanged: true, windowId: null })
    await refs.refresh('42', async () => [row('42'), row('43')])
    refs.require('42', 'getState')
    expect(() => refs.require('42', 'show')).toThrow('WINDOW_NOT_EXPOSED')
    expect(refs.has('43')).toBe(false)
    refs.begin(activate)({ dispatched: true, foregroundChanged: true, windowId: null })
    await expect(refs.refresh('42', async () => [row('43')])).rejects.toThrow('STALE_TARGET')
    expect(refs.has('42')).toBe(false)
    refs.begin(list)([row('42')])
    refs.begin(activate)
    await expect(
      refs.refresh('42', async () => {
        refs.clear()
        return [row('42')]
      }),
    ).rejects.toThrow('STALE_TARGET')
    expect(refs.has('42')).toBe(false)
  })

  it('publishes the verified window returned by a successful activate as a read target', () => {
    const { refs, remembered } = fixture()
    refs.begin(list)([row('w')])
    const finish = refs.begin({ method: 'activate', params: app })
    expect(refs.has('w')).toBe(false)
    finish({ dispatched: true, foregroundChanged: true, windowId: 'activated' })
    refs.require('activated', 'getState')
    refs.require('activated', 'screenshot')
    expect(() => refs.require('activated', 'click')).toThrow('WINDOW_NOT_EXPOSED')
    expect(remembered).toEqual(['w', 'activated'])
    expect(() => finish({ dispatched: true, foregroundChanged: true, windowId: 'again' })).toThrow(
      'STALE_TARGET',
    )
    const read = refs.begin({ method: 'screenshot', params: { ...app, windowId: 'activated' } })
    read(screenshot('activated'))
    refs.require('activated', 'click')
    const refresh = refs.begin({ method: 'getState', params: { ...app, windowId: 'activated' } })
    refresh({ ...observed('activated', [row('activated')]), tree: 'AXWindow' })
    refs.require('activated', 'invoke')
  })

  it('cannot resurrect a cleared or replaced window set through pending completions', () => {
    const { refs, remembered } = fixture()
    const pending = refs.begin(list)
    refs.clear()
    expect(() => pending([row('retired')])).toThrow('STALE_TARGET')
    refs.begin(list)([row('w')])
    const read = refs.begin(list)
    const refresh = refs.begin(state)
    const restore = refs.begin(show)
    refs.clear()
    refs.resolve('activate', [row('new')])
    expect(() => read([row('late')])).toThrow('STALE_TARGET')
    expect(() => refresh(observed('w', [row('w')]))).toThrow('STALE_TARGET')
    expect(() => restore(shown)).toThrow('STALE_TARGET')
    refs.require('new', 'click')
    expect(refs.has('w')).toBe(false)
    expect(remembered).toEqual(['w'])

    const retiring = createWindowTargets(() => retiring.clear())
    expect(() => retiring.begin(list)([row('w')])).toThrow('STALE_TARGET')
    expect(retiring.has('w')).toBe(false)
  })
})
