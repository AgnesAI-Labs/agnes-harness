import { createWindowTargets } from '@agnes/cua'
import {
  type CuaOperation,
  type CuaParameters,
  validateActionResult,
  validateOperation,
} from '@agnes/cua/protocol'
import type { MacAction } from '../../src/session.js'

// Synthetic identities for task 38. Only the opaque windowId crosses the method boundary.
export const app = { appHandle: 'lab' }
export const document = {
  start: 1,
  cg: 72,
  ax: 'ax-original',
  row: {
    appName: 'WindowLab',
    windowId: 'original',
    title: 'Lab',
    bounds: { x: 150, y: 200, width: 420, height: 140 },
    isOnScreen: true,
    onCurrentSpace: null,
  },
}

export const replacements = [
  {
    reason: 'window number reuse',
    replacement: { ...document, ax: 'ax-new', row: { ...document.row, windowId: 'new' } },
  },
  {
    reason: 'process restart with recycled identifiers',
    replacement: { ...document, start: 2, row: { ...document.row, windowId: 'restarted' } },
  },
]

// Replay WindowLab.swift command 6. A synthetic checkbox makes attempted stale writes observable.
// Swift owns AX freshness in production. This fixture substitutes only the in-memory peer.
export function windowLab() {
  const targets = createWindowTargets(() => {})
  const writes: CuaParameters<'invoke'>[] = []
  const observations: { start: number; cg: number; ax: string; snapshotId: string; focused: boolean }[] = []
  let { row } = document
  let focused = true
  let fail = false
  let current: string | undefined

  function respond(op: CuaOperation) {
    if (!('appHandle' in op.params) || op.params.appHandle !== app.appHandle) throw Error('STALE_TARGET')
    if (op.method === 'listWindows') {
      if (fail) {
        fail = false
        current = undefined
        throw Error('UNAVAILABLE')
      }
      return [row]
    }
    if (op.method !== 'getState' && op.method !== 'invoke') throw Error('unexpected method')
    const { windowId } = op.params
    if (!windowId) throw Error('missing window')
    targets.require(windowId, op.method)
    if (op.method === 'invoke') {
      if (op.params.snapshotId !== current || op.params.elementId !== 'control') throw Error('STALE_TARGET')
      writes.push(op.params)
      current = undefined
      return { dispatched: true }
    }
    const { start, cg, ax } = document
    current = `s${observations.length + 1}`
    observations.push({ start, cg, ax, snapshotId: current, focused })
    return {
      ...app,
      windowId: row.windowId,
      windows: [row],
      snapshotId: current,
      tree: JSON.stringify({
        elementId: 'control',
        role: 'AXCheckBox',
        label: 'Option',
        enabled: true,
        depth: 1,
        ...(focused && { focused }),
      }),
      truncated: false,
    }
  }

  const act: MacAction = async (op) => {
    const request = validateOperation(op, 'text')
    const publish = targets.begin(request)
    const result = validateActionResult(op, respond(request))
    publish(result)
    return result
  }
  return {
    act,
    observations,
    writes,
    navigate() {
      row = { ...row, title: row.title + ' · Next', bounds: { ...row.bounds, x: row.bounds.x + 15 } }
      current = undefined
    },
    blur() {
      focused = false
      current = undefined
    },
    failNextList() {
      fail = true
    },
  }
}
