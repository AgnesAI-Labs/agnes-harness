import { describe, expect, it } from 'vitest'
import { createWindowTargets } from '../src/index.js'
import { type CuaOperation, type CuaResult, parseResult, StateResult } from '../src/protocol.js'

const app = { appHandle: 'a' }
const list = { method: 'listWindows', params: app } as const
const target = { ...app, windowId: 'w' }
const state = { method: 'getState', params: target } as const
const show = { method: 'show', params: target } as const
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
  it('keeps displayed and metadata-only references restricted to their original scopes', () => {
    const { refs, remembered } = fixture()
    refs.begin(list)([row('w'), metadata, displayed])
    expect(remembered).toEqual(['w', 'm', 'd'])
    expect(() => refs.require('absent', 'getState')).toThrow('STALE_TARGET')
    for (const id of ['m', 'd']) {
      expect(refs.has(id)).toBe(true)
      refs.require(id, 'getState')
      for (const method of ['typeText', 'screenshot', 'handoff', 'activate'] as const)
        expect(() => refs.require(id, method)).toThrow('WINDOW_NOT_EXPOSED')
    }
    refs.require('w', 'typeText')
    refs.require('d', 'show')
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
    for (const method of ['show', 'activate'] as const) {
      expect(() => refs.resolve(method, [row('x'), row('y')])).toThrow('AMBIGUOUS')
      expect(() => refs.resolve(method, [row('x'), metadata])).toThrow('WINDOW_NOT_EXPOSED')
    }
    expect(() => refs.resolve('activate', [])).toThrow('AMBIGUOUS')
    expect(() => refs.resolve('activate', [displayed])).toThrow('WINDOW_NOT_EXPOSED')
    expect(refs.has('w')).toBe(true)
    refs.resolve('show', [])
    expect(refs.has('w')).toBe(false)
    refs.resolve('show', [row('other'), metadata, displayed])
    expect(remembered).toEqual([])
    refs.begin({ method: 'show', params: app })({ ...shown, windowId: 'd' })
    expect(remembered).toEqual(['d'])
    expect(refs.has('other')).toBe(false)
    expect(refs.has('m')).toBe(false)
    refs.require('d', 'show')
    expect(() => refs.require('d', 'screenshot')).toThrow('WINDOW_NOT_EXPOSED')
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
    refs.resolve('show', [row('w')])
    const finish = refs.begin(show)
    expect(refs.has('w')).toBe(false)
    finish(shown)
    refs.require('w', 'click')
    expect(() => finish(shown)).toThrow()
    expect(() => refs.begin(show)({ ...shown, windowId: 'other' })).toThrow()
    expect(refs.has('w')).toBe(false)
    expect(() => refs.begin({ method: 'show', params: app })(shown)).toThrow()
    refs.resolve('show', [metadata, displayed])
    expect(() => refs.begin({ method: 'show', params: app })({ ...shown, windowId: 'm' })).toThrow()
    expect(remembered).toEqual(['w'])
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

  it('cannot resurrect a cleared or replaced window set through pending completions', () => {
    const { refs, remembered } = fixture()
    const pending = refs.begin(list)
    refs.clear()
    expect(() => pending([row('retired')])).toThrow('STALE_TARGET')
    refs.resolve('show', [row('w')])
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
    expect(remembered).toEqual([])

    const retiring = createWindowTargets(() => retiring.clear())
    expect(() => retiring.begin(list)([row('w')])).toThrow('STALE_TARGET')
    expect(retiring.has('w')).toBe(false)
  })
})
