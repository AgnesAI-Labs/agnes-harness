import { Check } from '@sinclair/typebox/value'
import {
  type CuaMethod,
  type CuaOperation,
  type CuaResult,
  type CuaWindowInfo,
  validateActionResult,
  WindowsResult,
} from './protocol.js'

type WindowScope = 'metadata' | 'displayed' | 'window'

function windowScope(row: CuaWindowInfo): WindowScope {
  return !row.metadataOnly ? 'window' : row.displayedOnSpace ? 'displayed' : 'metadata'
}

const invalidating: ReadonlySet<CuaMethod> = new Set([
  'activate',
  'show',
  'launchApp',
  'moveWindow',
  'resizeWindow',
  'restoreWindow',
  'minimizeWindow',
  'closeWindow',
])

/** One selected application per connection. Transport, grant and currency checks stay with the caller. */
export function createWindowTargets(remember: (id: string) => void) {
  // Replacing the map also retires outstanding completions, even if it was already empty.
  let known = new Map<string, WindowScope>()
  function clear() {
    known = new Map()
  }

  function require(id: string, method: CuaMethod) {
    const scope = known.get(id)
    if (!scope) throw Error('STALE_TARGET')
    if (scope !== 'window' && method !== 'getState' && !(scope === 'displayed' && method === 'show'))
      throw Error('WINDOW_NOT_EXPOSED')
  }

  /** Resolve a signed app-only preflight read without publishing its private references. */
  function resolve(method: 'show' | 'activate', rows: unknown) {
    if (!Check(WindowsResult, rows)) throw Error('INVALID_RESULT')
    const found = new Map<string, WindowScope>()
    for (const row of rows) {
      if (found.has(row.windowId)) throw Error('INVALID_RESULT')
      found.set(row.windowId, windowScope(row))
    }
    const scopes = new Set(found.values())
    if (!(method === 'show' && scopes.has('displayed'))) {
      if (scopes.has('metadata') || scopes.has('displayed')) throw Error('WINDOW_NOT_EXPOSED')
      if (found.size > 1 || (method === 'activate' && !found.size)) throw Error('AMBIGUOUS')
    }
    known = found
  }

  /** Call immediately before sending. Commit once, only after validating the live connection and grant. */
  function begin(op: CuaOperation): (result: CuaResult<CuaMethod>) => void {
    const prior = known
    if (invalidating.has(op.method)) clear()
    if (op.method !== 'show' && op.method !== 'listWindows' && op.method !== 'getState') return () => {}

    const request = structuredClone(op)
    const current = known
    let consumed = false
    return (result) => {
      if (consumed || current !== known) throw Error('STALE_TARGET')
      consumed = true
      const updates = new Map<string, WindowScope>()
      if (request.method === 'show') {
        const { dispatched, windowId } = validateActionResult<'show'>(request, result)
        if (dispatched || windowId === null) return
        // An already displayed window keeps its old scope. A restore needs a fresh enumeration.
        const scope = prior.get(windowId)
        if (!scope) throw Error('STALE_TARGET')
        if (scope === 'metadata') throw Error('WINDOW_NOT_EXPOSED')
        updates.set(windowId, scope)
      } else {
        const rows =
          request.method === 'listWindows'
            ? validateActionResult<'listWindows'>(request, result)
            : validateActionResult<'getState'>(request, result).windows
        for (const row of rows) updates.set(row.windowId, windowScope(row))
      }
      // A targeted state can omit siblings. Only full observations replace their scope.
      const next =
        request.method === 'getState' && request.params.windowId
          ? new Map(current)
          : new Map<string, WindowScope>()
      for (const [id, scope] of updates) {
        remember(id)
        if (current !== known) throw Error('STALE_TARGET')
        next.set(id, scope)
      }
      known = next
    }
  }
  return { has: (id: string) => known.has(id), clear, require, resolve, begin }
}
