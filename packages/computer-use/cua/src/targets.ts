import type { Lease } from '@agnes/cua-contract'
import { Check } from '@sinclair/typebox/value'
import {
  type ActionOptions,
  type CuaMethod,
  type CuaOperation,
  type CuaResult,
  type CuaWindowInfo,
  operationKind,
  validateActionResult,
  WindowsResult,
} from './protocol.js'
import { check, digest, type Pending } from './review.js'

type Baseline = { app: string; window: string | undefined; id: string; expires: number }
type WindowScope = 'metadata' | 'displayed' | 'window'
type Pages = {
  windows: ReadonlyMap<string, WindowScope>
  focus: string | null | undefined
  delivered: Map<string, string>
  treeDigests: Set<string>
  next: string | undefined
}
type Observations = {
  authority: string
  windows?: Baseline & { members: Set<string>; complete: boolean }
  pixels?: Baseline
  tree?: Baseline & { pages?: Pages; incomplete: boolean }
}

function comparable(refs: Observations, p: CuaOperation<'wait'>['params'], now: number) {
  const condition = p.condition === 'stable' ? p.source : p.condition
  const window = 'windowId' in p ? p.windowId : undefined
  const rows = refs.windows
  if (condition === 'windows' || condition === 'focus' || condition === 'state') {
    if (
      rows &&
      rows.id === p.after &&
      rows.app === p.appHandle &&
      rows.expires > now &&
      (condition === 'windows' ? rows.complete : window && rows.members.has(window))
    )
      return true
    if (condition === 'windows') return false
  }
  const ref = condition === 'pixels' ? refs.pixels : refs.tree
  return ref && ref.id === p.after && ref.app === p.appHandle && ref.window === window && ref.expires > now
}

function pageWindows(state: CuaResult<'getState'>) {
  const windows = new Map(state.windows.map((row) => [row.windowId, windowScope(row)]))
  // A targeted read may omit its own row, but a metadata-only read cannot issue a cursor.
  if (state.windowId) {
    check(!windows.has(state.windowId) || windows.get(state.windowId) === 'window', 'INVALID_RESULT')
    windows.set(state.windowId, 'window')
  }
  check(!state.focusedWindowId || windows.has(state.focusedWindowId), 'INVALID_RESULT')
  return windows
}

function withinWindows(state: CuaResult<'getState'>, windows: ReadonlyMap<string, WindowScope>) {
  return (
    (!state.focusedWindowId || windows.has(state.focusedWindowId)) &&
    state.windows.every((row) => windows.get(row.windowId) === windowScope(row))
  )
}

function publishPage(
  refs: Observations,
  cursor: string | undefined,
  surface: Omit<Baseline, 'id'>,
  state: CuaResult<'getState'>,
) {
  const next = state.nextCursor === undefined ? undefined : digest(state.nextCursor)
  if (!cursor) {
    refs.tree = {
      ...surface,
      id: state.snapshotId,
      incomplete: !!state.hasUnreadableElements || (state.truncated && !next),
    }
    if (next) {
      refs.tree.pages = {
        windows: pageWindows(state),
        focus: state.focusedWindowId,
        delivered: new Map(),
        treeDigests: new Set([digest(state.tree)]),
        next,
      }
    }
    return
  }

  const tree = refs.tree
  const pages = tree?.pages
  check(tree && pages && state.snapshotId === tree.id, 'INVALID_RESULT')
  const treeDigest = digest(state.tree)
  const signature = digest({ ...state, tree: treeDigest })
  const previous = pages.delivered.get(cursor)
  if (previous) {
    // Replaying a delivered page must neither reopen nor advance the pending cursor.
    check(previous === signature, 'INVALID_RESULT')
    return
  }
  check(withinWindows(state, pages.windows), 'INVALID_RESULT')
  check(state.focusedWindowId === undefined || state.focusedWindowId === pages.focus, 'INVALID_RESULT')
  check(!next || (next !== cursor && !pages.delivered.has(next)), 'INVALID_RESULT')
  // The same payload under a fresh cursor is a replay even if the envelope changed.
  check(!pages.treeDigests.has(treeDigest), 'INVALID_RESULT')
  pages.treeDigests.add(treeDigest)
  pages.delivered.set(cursor, signature)
  pages.next = next
  // Every continuation is marked truncated. Only the peer can attest to
  // native coverage after the last page, and a known gap is permanent.
  if (state.hasUnreadableElements) tree.incomplete = true
}

/** Only retain references published on this lease. No images, AX contents or cursor plaintext. */
export function createObservations(now: () => number) {
  const observations = new WeakMap<Lease, Observations>()
  return (lease: Lease, pending: Pending) => {
    const { call, op, facts, grantRevision, device } = pending
    if (operationKind(op.method) === 'write') {
      observations.delete(lease)
      return
    }
    const active = observations.get(lease)
    // A request digest includes the cursor, so bind authority independently of the page.
    const authority = digest({
      owner: { ...call, toolUseId: null },
      identity: facts.identity,
      grantRevision,
      view: facts.view,
      readModes: facts.readModes,
      destinations: facts.destinations,
      device,
    })
    // Reject a bad or concurrent cursor without displacing the read already in flight.
    // A change of authority, however, must also invalidate its pending completion.
    if (active && active.authority !== authority) observations.delete(lease)
    const refs: Observations = active?.authority === authority ? { ...active } : { authority }
    // Retire comparison evidence before a peer can consume it. A failed
    // read leaves no live cursor. Only this read may publish its successor.
    const reading = { authority }
    const expires = facts.validUntilTick ?? Infinity
    if (op.method === 'wait') {
      const params = op.params
      check(comparable(refs, params, now()), 'STALE_TARGET')
      observations.set(lease, reading)
      return (result: CuaResult<CuaMethod>) => {
        const tick = now()
        check(
          observations.get(lease) === reading && expires > tick && comparable(refs, params, tick),
          'STALE_TARGET',
        )
        check('changed' in result, 'INVALID_RESULT')
        if (result.delta && !result.delta.partial)
          check(refs.tree && !refs.tree.incomplete && !refs.tree.pages?.next, 'INVALID_RESULT')
        if (
          result.changed ||
          result.delta?.partial ||
          (result.snapshotId && result.snapshotId !== refs.tree?.id)
        )
          return
        observations.set(lease, refs)
      }
    }
    if (op.method !== 'getState' && op.method !== 'screenshot' && op.method !== 'listWindows') return
    const app = op.params.appHandle
    const window = 'windowId' in op.params ? op.params.windowId : undefined
    const cursor = 'cursor' in op.params ? digest(op.params.cursor) : undefined
    const tree = refs.tree
    if (cursor) {
      check(
        tree?.pages &&
          tree.app === app &&
          tree.window === window &&
          tree.expires > now() &&
          (tree.pages.next === cursor || tree.pages.delivered.has(cursor)),
        'STALE_TARGET',
      )
    } else if (op.method === 'getState') delete refs.tree
    else if (op.method === 'listWindows') delete refs.windows
    else delete refs.pixels

    observations.set(lease, reading)
    return (result: CuaResult<CuaMethod>) => {
      check(observations.get(lease) === reading && expires > now(), 'STALE_TARGET')
      if (op.method === 'listWindows') {
        check(Array.isArray(result), 'INVALID_RESULT')
        const rows = result as CuaResult<'listWindows'>
        // Rotating CG tokens cannot prove membership changes. Verified
        // siblings can still be compared individually for focus and state.
        const members = new Set(rows.filter((row) => !row.metadataOnly).map((row) => row.windowId))
        refs.windows = {
          app,
          window,
          id: call.toolUseId,
          expires,
          members,
          complete: members.size === rows.length,
        }
        if (tree && (tree.app !== app || (tree.window && !members.has(tree.window)))) delete refs.tree
        if (tree?.pages && !tree.window) {
          const roots = tree.pages.windows
          if (roots.size !== rows.length || rows.some((row) => roots.get(row.windowId) !== windowScope(row)))
            delete refs.tree
        }
        if (refs.pixels?.window && (refs.pixels.app !== app || !members.has(refs.pixels.window)))
          delete refs.pixels
      } else if (op.method === 'screenshot') {
        if (tree?.pages && (tree.app !== app || tree.window !== window)) delete refs.tree
        refs.pixels = { app, window, id: call.toolUseId, expires }
      } else {
        check('tree' in result && 'windows' in result && 'snapshotId' in result, 'INVALID_RESULT')
        if (cursor) check(tree && tree === refs.tree && tree.expires > now(), 'STALE_TARGET')
        // A CG-only refresh echoes a retired request ID. It publishes neither
        // a comparable tree nor a membership baseline for the previous IDs.
        if (
          !cursor &&
          window &&
          !result.tree &&
          result.hasUnreadableElements &&
          result.windows.some((row) => row.metadataOnly) &&
          !result.windows.some((row) => row.windowId === window && !row.metadataOnly)
        ) {
          check(!result.nextCursor, 'INVALID_RESULT')
          return
        }
        publishPage(refs, cursor, { app, window, expires }, result)
      }
      observations.set(lease, refs)
    }
  }
}

function windowScope(row: CuaWindowInfo, prior?: ReadonlyMap<string, WindowScope>): WindowScope {
  if (row.metadataOnly) return row.displayedOnSpace ? 'displayed' : 'metadata'
  // Discovering a writable identity requires a separate reference.
  const old = prior?.get(row.windowId)
  check(old === undefined || old === 'window', 'INVALID_RESULT')
  return 'window'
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
export function createWindowTargets(remember: (id: string) => void, options?: ActionOptions) {
  // Replacing the map also retires outstanding completions, even if it was already empty.
  let known = new Map<string, WindowScope>()
  let displayedPreflight = false
  function clear() {
    displayedPreflight = false
    known = new Map()
  }

  function require(id: string, method: CuaMethod) {
    const scope = known.get(id)
    if (!scope) throw Error('STALE_TARGET')
    // Display evidence alone cannot distinguish a recycled window number.
    if (scope !== 'window' && method !== 'getState') throw Error('WINDOW_NOT_EXPOSED')
  }

  /** Resolve a signed app-only preflight read without publishing its private references. */
  function resolve(method: 'show' | 'activate', rows: unknown) {
    displayedPreflight = false
    if (!Check(WindowsResult, rows)) throw Error('INVALID_RESULT')
    const found = new Map<string, WindowScope>()
    for (const row of rows) {
      if (found.has(row.windowId)) throw Error('INVALID_RESULT')
      found.set(row.windowId, windowScope(row, known))
    }
    const scopes = new Set(found.values())
    displayedPreflight = method === 'show' && found.size === 1 && scopes.has('displayed')
    if (scopes.has('metadata') || (scopes.has('displayed') && !displayedPreflight))
      throw Error('WINDOW_NOT_EXPOSED')
    if (found.size > 1 || (method === 'activate' && !found.size)) throw Error('AMBIGUOUS')
    known = found
  }

  /** Call immediately before sending. Commit once, only after validating the live connection and grant. */
  function begin(op: CuaOperation): (result: CuaResult<CuaMethod>) => void {
    const prior = known
    const appDisplay = displayedPreflight && op.method === 'show' && !('windowId' in op.params)
    displayedPreflight = false
    if (op.method === 'show' && op.params.windowId) require(op.params.windowId, 'show')
    const target = op.method === 'getState' && op.params.windowId
    if (target) require(target, 'getState')
    const limited = !!target && prior.get(target) !== 'window'
    // A limited read replaces the CG inventory even when the reply is lost.
    // Retire its read references before sending. Keep independent AX siblings.
    if (limited) {
      check(!('cursor' in op.params), 'STALE_TARGET')
      known = new Map([...prior].filter(([, scope]) => scope === 'window'))
    }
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
        const { dispatched, windowId, foregroundChanged } = validateActionResult<'show'>(request, result)
        if (appDisplay) {
          // Only the peer can correlate successive CG samples. A no-op can
          // publish a fresh read reference, never inherit window authority.
          check(!dispatched && windowId !== null && foregroundChanged === false, 'STALE_TARGET')
          updates.set(windowId, 'metadata')
        } else {
          if (dispatched || windowId === null) return
          // An already displayed window keeps its old scope. A restore needs a fresh enumeration.
          const scope = prior.get(windowId)
          if (!scope) throw Error('STALE_TARGET')
          if (scope !== 'window') throw Error('WINDOW_NOT_EXPOSED')
          updates.set(windowId, scope)
        }
      } else if (request.method === 'listWindows') {
        for (const row of validateActionResult<'listWindows'>(request, result))
          updates.set(row.windowId, windowScope(row, prior))
      } else {
        const state = validateActionResult<'getState'>(request, result, options)
        const rows = state.windows
        if (limited) {
          check(
            !state.nextCursor &&
              state.tree === '' &&
              state.truncated &&
              state.hasUnreadableElements &&
              rows.some((row) => row.metadataOnly),
            'INVALID_RESULT',
          )
        }
        // A continuation cannot publish new windows, expand authority or retire siblings.
        if ('cursor' in request.params) {
          check(withinWindows(state, current), 'STALE_TARGET')
          return
        }
        if (state.nextCursor) pageWindows(state)
        for (const row of rows) {
          // A metadata refresh re-enumerates the catalog. New AX siblings
          // need a separate full observation before they can be targeted.
          const scope = windowScope(row, prior)
          if (limited && scope === 'window' && !prior.has(row.windowId)) continue
          updates.set(row.windowId, limited && row.metadataOnly ? 'metadata' : scope)
        }
      }
      // A targeted state can omit siblings. Only full observations replace their scope.
      const next = target ? new Map(current) : new Map<string, WindowScope>()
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
