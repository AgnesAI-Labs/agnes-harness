import type { Lease } from '@agnes/cua-contract'
import { Type } from '@sinclair/typebox'
import { Check } from '@sinclair/typebox/value'
import {
  type ActionOptions,
  type CuaMethod,
  type CuaOperation,
  type CuaResult,
  type CuaWindowInfo,
  NativeResourceParameters,
  operationKind,
  validateActionResult,
  WindowsResult,
} from './protocol.js'
import { check, digest, type Pending } from './review.js'

type Baseline = { app: string; window: string | undefined; id: string; expires: number }
type WindowScope = 'metadata' | 'displayed' | 'shown' | 'shownPixel' | 'pixel' | 'window'
type ShowReview = Readonly<{ appHandle: string; toolUseId: string }>
type WindowStamp = { bounds: string; version?: string }
type Coverage = { version: string; through: number; seen: Uint8Array; incomplete: boolean }
type Pages = {
  windows: ReadonlyMap<string, WindowScope>
  versions: ReadonlyMap<string, string>
  coverage: Coverage | undefined
  focus: string | null | undefined
  delivered: Map<string, string>
  treeDigests: Set<string>
  next: string | undefined
}
type Observations = {
  authority: string
  windows?: Baseline & { members: Map<string, WindowStamp>; complete: boolean }
  pixels?: Baseline & { stamp: WindowStamp }
  tree?: Baseline & {
    stamp: WindowStamp | undefined
    pages?: Pages
    incomplete: boolean
    pressable?: Set<string>
  }
}

function stamp(row: CuaWindowInfo): WindowStamp {
  return { bounds: digest(row.bounds), version: digest(row) }
}

function retainSurface(
  ref: Baseline & { stamp: WindowStamp | undefined },
  app: string,
  members: ReadonlyMap<string, WindowStamp>,
) {
  if (ref.app !== app) return false
  if (!ref.window) return true
  const current = members.get(ref.window)
  if (!current) return false
  if (ref.stamp && ref.stamp.bounds !== current.bounds) return false
  if (ref.stamp?.version && ref.stamp.version !== current.version) return false
  // The first listing after a targeted read can supply missing metadata.
  // It must never extend the observation lifetime or overwrite a conflict.
  ref.stamp = current
  return true
}

function comparable(refs: Observations, p: CuaOperation<'wait'>['params'], now: number) {
  const condition = p.condition === 'stable' ? p.source : (p.condition ?? 'tree')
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
  if (condition === 'tree') {
    // A tree wait consumes the native observation. Leave an unfinished page
    // sequence intact, and never use known gaps to attest to stability.
    if (refs.tree?.pages?.next || (p.condition === 'stable' && refs.tree?.incomplete)) return false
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

// StatePages emits a header on the first JSON line of each Mac page. The
// offset is in delivery order, while position is the original AX index.
const header = Type.Object({
  ...NativeResourceParameters.getState.properties,
  offset: Type.Integer({ minimum: 0 }),
  observed: Type.Integer({ minimum: 1 }),
  limits: Type.Array(Type.String()),
  unreadable: Type.Boolean(),
})

function pageCoverage(
  state: CuaResult<'getState'>,
  params: CuaOperation<'getState'>['params'],
  previous?: Coverage,
  pressable?: Set<string>,
): Coverage | undefined {
  // Plain text trees have no native coverage fields. Never interpret their
  // labels as metadata, or allow a structured sequence to drop its header.
  if (!previous && !state.tree.startsWith('{')) return
  const lines = state.tree.split('\n')
  function row(line: string) {
    try {
      return JSON.parse(line) as {
        coverage?: unknown
        position: number
        summarized?: boolean
        enabled?: boolean
        elementId?: string
        actions?: unknown
      } | null
    } catch {
      return null
    }
  }
  const first = row(lines[0] ?? '')
  if (!previous && first?.coverage === undefined) return
  check(first && Check(header, first.coverage), 'INVALID_RESULT')
  const { offset, observed, maxElements, maxDepth, limits, unreadable } = first.coverage
  const version = digest({ observed, maxElements, maxDepth, limits, unreadable })
  const through = offset + lines.length
  check(
    observed <= maxElements &&
      (!('maxElements' in params) || params.maxElements === maxElements) &&
      (!('maxDepth' in params) || params.maxDepth === maxDepth) &&
      offset === (previous?.through ?? 0) &&
      (!previous || previous.version === version) &&
      (state.nextCursor ? through < observed : through === observed),
    'INVALID_RESULT',
  )
  const seen = previous?.seen ?? new Uint8Array(Math.ceil(observed / 8))
  let incomplete = previous?.incomplete || unreadable || limits.length > 0
  for (const [index, line] of lines.entries()) {
    const item = index === 0 ? first : row(line)
    check(item && (!index || item.coverage === undefined), 'INVALID_RESULT')
    const pos = item.position
    check(Number.isInteger(pos) && pos >= 0 && pos < observed, 'INVALID_RESULT')
    const byte = pos >> 3
    const mask = 1 << (pos & 7)
    const bits = seen[byte] ?? 0
    check(!(bits & mask), 'INVALID_RESULT')
    seen[byte] = bits | mask
    if (item.summarized) incomplete = true
    else if (
      pressable &&
      item.enabled === true &&
      typeof item.elementId === 'string' &&
      Array.isArray(item.actions) &&
      item.actions.length === 1 &&
      item.actions[0] === 'AXPress'
    )
      pressable.add(item.elementId)
  }
  return { version, through, seen, incomplete }
}

function publishPage(
  refs: Observations,
  cursor: string | undefined,
  surface: Omit<Baseline, 'id'> & { pressable?: Set<string> },
  state: CuaResult<'getState'>,
  params: CuaOperation<'getState'>['params'],
) {
  const next = state.nextCursor === undefined ? undefined : digest(state.nextCursor)
  if (!cursor) {
    const target = state.windows.find((row) => row.windowId === surface.window)
    refs.tree = {
      ...surface,
      stamp: target ? stamp(target) : surface.window ? refs.windows?.members.get(surface.window) : undefined,
      id: state.snapshotId,
      incomplete: !!state.hasUnreadableElements || (state.truncated && !next),
    }
    const coverage =
      next || surface.pressable ? pageCoverage(state, params, undefined, surface.pressable) : undefined
    if (next) {
      if (coverage?.incomplete) refs.tree.incomplete = true
      refs.tree.pages = {
        coverage,
        windows: pageWindows(state),
        versions: new Map(state.windows.map((row) => [row.windowId, digest(row)])),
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
  for (const row of state.windows) {
    const version = pages.versions.get(row.windowId) ?? tree.stamp?.version
    check(!version || version === digest(row), 'INVALID_RESULT')
  }
  check(state.focusedWindowId === undefined || state.focusedWindowId === pages.focus, 'INVALID_RESULT')
  check(!next || (next !== cursor && !pages.delivered.has(next)), 'INVALID_RESULT')
  // The same payload under a fresh cursor is a replay even if the envelope changed.
  check(!pages.treeDigests.has(treeDigest), 'INVALID_RESULT')
  const coverage = pageCoverage(state, params, pages.coverage, tree.pressable)
  check(!!coverage === !!pages.coverage, 'INVALID_RESULT')
  pages.coverage = coverage
  pages.treeDigests.add(treeDigest)
  pages.delivered.set(cursor, signature)
  pages.next = next
  // The final page only ends delivery. It cannot repair an earlier gap.
  if (state.hasUnreadableElements || pages.coverage?.incomplete) tree.incomplete = true
}

/** Only retain references published on this lease. No images, AX contents or cursor plaintext. */
export function createObservations(now: () => number) {
  const observations = new WeakMap<Lease, Observations>()
  return (lease: Lease, pending: Pending) => {
    const { call, op, facts, grantRevision, device } = pending
    const active = observations.get(lease)
    // A request digest includes the cursor, so bind authority independently of the page.
    const bound = () =>
      digest({
        owner: { ...call, toolUseId: null },
        identity: facts.identity,
        grantRevision,
        view: facts.view,
        readModes: facts.readModes,
        destinations: facts.destinations,
        device,
      })
    const requireAXPress = 'requireAXPress' in device && device.requireAXPress
    if (operationKind(op.method) === 'write') {
      observations.delete(lease)
      if (requireAXPress && op.method === 'click') {
        const tree = active?.tree
        const p = op.params
        check(
          'elementId' in p &&
            typeof p.elementId === 'string' &&
            active?.authority === bound() &&
            tree &&
            tree.expires > now() &&
            tree.id === p.snapshotId &&
            tree.app === p.appHandle &&
            tree.window === p.windowId &&
            tree.pressable?.has(p.elementId),
          'STALE_TARGET',
        )
      }
      if (op.method === 'show' && facts.platform === 'darwin') {
        // The Mac helper returns a null ID only for an authorized reopen.
        const reopen =
          !('windowId' in op.params) &&
          facts.allowReopen === true &&
          facts.existingWindowOnly === false &&
          pending.ready.kind === 'write' &&
          (pending.ready.approval === 'human_once' ||
            (call.permissionMode === 'app' && pending.ready.approval === 'covered'))
        return (result: CuaResult<CuaMethod>) => {
          const { dispatched, foregroundChanged, windowId } = validateActionResult<'show'>(op, result)
          check(
            (foregroundChanged === false && windowId !== null) ||
              (dispatched &&
                reopen &&
                windowId === null &&
                (foregroundChanged === false ||
                  (foregroundChanged === true && facts.way === 'focus' && facts.allowActivation === true))),
            dispatched ? 'READBACK_FAILED' : 'STALE_TARGET',
          )
        }
      }
      return
    }
    const authority = bound()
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
          ((params.condition ?? 'tree') === 'tree' && refs.tree?.incomplete) ||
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
    } else if (op.method === 'listWindows') delete refs.windows
    else {
      // The public screenshot and the AX read each replace the worker's
      // observation. Neither can keep the other source's old wait token.
      delete refs.tree
      delete refs.pixels
      if (refs.windows?.app !== app || !window) delete refs.windows
    }

    observations.set(lease, reading)
    return (result: CuaResult<CuaMethod>) => {
      check(observations.get(lease) === reading && expires > now(), 'STALE_TARGET')
      if (op.method === 'listWindows') {
        check(Array.isArray(result), 'INVALID_RESULT')
        const rows = result as CuaResult<'listWindows'>
        // Rotating CG tokens cannot prove membership changes. Verified
        // siblings can still be compared individually for focus and state.
        const members = new Map(
          rows.filter((row) => !row.metadataOnly).map((row) => [row.windowId, stamp(row)]),
        )
        refs.windows = {
          app,
          window,
          id: call.toolUseId,
          expires,
          members,
          complete: members.size === rows.length,
        }
        if (tree && !retainSurface(tree, app, members)) delete refs.tree
        if (tree?.pages && !tree.window) {
          const roots = tree.pages.versions
          if (roots.size !== rows.length || rows.some((row) => roots.get(row.windowId) !== digest(row)))
            delete refs.tree
        }
        if (refs.pixels && !retainSurface(refs.pixels, app, members)) delete refs.pixels
      } else if (op.method === 'screenshot') {
        check('pixelWidth' in result && window, 'INVALID_RESULT')
        const bounds = digest(result.bounds)
        const listed = refs.windows?.members.get(window)
        if (listed && listed.bounds !== bounds) delete refs.windows
        refs.pixels = {
          app,
          window,
          id: call.toolUseId,
          expires,
          stamp: listed?.bounds === bounds ? listed : { bounds },
        }
      } else {
        check('tree' in result && 'windows' in result && 'snapshotId' in result, 'INVALID_RESULT')
        if (cursor) check(tree && tree === refs.tree && tree.expires > now(), 'STALE_TARGET')
        // A CG-only refresh echoes a retired request ID. It publishes neither
        // a comparable tree nor a membership baseline for the previous IDs.
        if (
          !cursor &&
          window &&
          !result.tree &&
          result.windows.some((row) => row.metadataOnly) &&
          !result.windows.some((row) => row.windowId === window && !row.metadataOnly)
        ) {
          check(!result.nextCursor, 'INVALID_RESULT')
          return
        }
        publishPage(
          refs,
          cursor,
          { app, window, expires, ...(requireAXPress && !cursor && { pressable: new Set<string>() }) },
          result,
          op.params,
        )
      }
      observations.set(lease, refs)
    }
  }
}

function windowScope(row: CuaWindowInfo, metadata?: ReadonlySet<string>): WindowScope {
  if (row.metadataOnly) return row.displayedOnSpace ? 'displayed' : 'metadata'
  // A CG-only opaque token cannot become writable. Public CG window numbers
  // are stable decimal IDs and may gain an AX binding after background show
  // or app restoration; a fresh full listing must still supply the new row.
  check(!metadata?.has(digest(row.windowId)) || /^[1-9]\d*$/u.test(row.windowId), 'INVALID_RESULT')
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
  // A layout change retires all authority. Previously public Mac window
  // numbers are hints for one signed re-enumeration, never targets by themselves.
  const refreshable = new Set<string>()
  // Keep negative evidence for this connection, even across an empty list,
  // a lost refresh or clear(). A retired CG token can never name an AX window.
  const metadata = new Set<string>()
  let showPreflight:
    | {
        candidates: 'displayed' | ReadonlySet<string>
        metadata?: boolean
        review?: ShowReview
      }
    | undefined
  function clear() {
    showPreflight = undefined
    refreshable.clear()
    known = new Map()
  }

  const pixelMethods: ReadonlySet<CuaMethod> = new Set([
    'getState',
    'screenshot',
    'click',
    'mouseMove',
    'drag',
    'scroll',
  ])
  function require(id: string, method: CuaMethod) {
    const scope = known.get(id)
    if (!scope) throw Error('STALE_TARGET')
    if (scope === 'window') return
    if (scope === 'pixel' || scope === 'shownPixel') {
      if (!pixelMethods.has(method)) throw Error('WINDOW_NOT_EXPOSED')
      return
    }
    // Display evidence alone cannot distinguish a recycled window number.
    // Screenshots are read-only and may promote a metadata/displayed window
    // to pixel input only after the frame is delivered back to the model.
    if (method !== 'getState' && method !== 'screenshot') throw Error('WINDOW_NOT_EXPOSED')
  }

  function inventory(rows: unknown) {
    if (!Check(WindowsResult, rows)) throw Error('INVALID_RESULT')
    const found = new Map<string, WindowScope>()
    for (const row of rows) {
      if (found.has(row.windowId)) throw Error('INVALID_RESULT')
      found.set(row.windowId, windowScope(row, metadata))
    }
    return { rows, found }
  }

  async function refresh(id: string, list: () => Promise<unknown>) {
    if (known.has(id) || !refreshable.delete(id)) return
    const current = known
    const { found } = inventory(await list())
    const scope = found.get(id)
    check(current === known && scope, 'STALE_TARGET')
    // The private list cannot publish siblings or authorize a write. A fresh
    // public state or delivered screenshot is still required for input.
    known = new Map(current)
    known.set(id, scope === 'window' ? 'shown' : 'metadata')
    if (scope !== 'window') metadata.add(digest(id))
  }

  /** Resolve a signed app-only preflight read without publishing its private references. */
  function resolve(method: 'show' | 'activate', result: unknown, review?: ShowReview) {
    showPreflight = undefined
    // Even a rejected replacement retires pending completions. Preserve
    // already published references until the entire new sample validates.
    known = new Map(known)
    const { rows, found } = inventory(result)
    const scopes = new Set(found.values())
    const displayedPreflight = method === 'show' && found.size === 1 && scopes.has('displayed')
    const allMetadata =
      found.size > 0 && [...found.values()].every((scope) => scope === 'metadata' || scope === 'displayed')
    const windowRows = [...found.entries()].filter(([, scope]) => scope === 'window')
    const singleWindowWithMetadata =
      method === 'show' &&
      !displayedPreflight &&
      windowRows.length === 1 &&
      (scopes.has('metadata') || scopes.has('displayed')) &&
      [...found.values()].every(
        (scope) => scope === 'window' || scope === 'metadata' || scope === 'displayed',
      )
    const metadataKnown = rows.some(
      (row) =>
        found.has(row.windowId) &&
        (row.displayedOnSpace === true || row.onCurrentSpace === true || row.isOnScreen),
    )
    const knownOtherSpace = rows.some(
      (row) => found.has(row.windowId) && row.metadataOnly === true && row.onCurrentSpace === false,
    )
    // A metadata-only application already known to live on another Space is
    // delegated to the helper, which returns a displayed no-op or
    // BACKGROUND_RESTORE_UNAVAILABLE without switching Spaces.
    const metadataPreflight =
      method === 'show' &&
      !displayedPreflight &&
      ((allMetadata && (metadataKnown || knownOtherSpace)) || singleWindowWithMetadata)
    if (scopes.has('metadata') || (scopes.has('displayed') && !displayedPreflight && !metadataPreflight)) {
      if (!metadataPreflight) throw Error('WINDOW_NOT_EXPOSED')
    }
    // Only a signed Mac show can consume the helper's focus sample for this
    // review. The runtime never picks the first window or infers focus.
    const bound = method === 'show' && options?.platform === 'darwin' && review?.toolUseId && review.appHandle
    if ((found.size > 1 && !bound) || (method === 'activate' && !found.size)) throw Error('AMBIGUOUS')
    if (method === 'activate') {
      known = found
      return
    }
    showPreflight = {
      candidates: displayedPreflight ? 'displayed' : new Set(found.keys()),
      ...(metadataPreflight && { metadata: true }),
      ...(bound && { review: { ...review } }),
    }
    // A private read can withdraw a public reference, never create or upgrade one.
    for (const id of known.keys()) {
      const fresh = found.get(id)
      if (!fresh) known.delete(id)
      else if (fresh !== 'window') known.set(id, fresh)
    }
    if (displayedPreflight && rows[0]) metadata.add(digest(rows[0].windowId))
    if (metadataPreflight) {
      for (const [id, scope] of found) if (scope !== 'window') metadata.add(digest(id))
    }
  }

  /** Call immediately before sending. Commit once, only after validating the live connection and grant. */
  function begin(op: CuaOperation, toolUseId?: string): (result: CuaResult<CuaMethod>) => void {
    const prior = known
    const appShow = op.method === 'show' && !('windowId' in op.params)
    const sample = appShow ? showPreflight : undefined
    const candidates = sample?.candidates
    showPreflight = undefined
    if (appShow) {
      check(candidates, 'STALE_TARGET')
      if (sample?.review)
        check(
          sample.review.toolUseId === toolUseId && sample.review.appHandle === op.params.appHandle,
          'STALE_TARGET',
        )
    }
    if (op.method === 'show' && op.params.windowId) require(op.params.windowId, 'show')
    const target = op.method === 'getState' && op.params.windowId
    if (target) require(target, 'getState')
    const limited =
      !!target &&
      prior.get(target) !== 'window' &&
      prior.get(target) !== 'shown' &&
      prior.get(target) !== 'shownPixel'
    // A limited read replaces the CG inventory even when the reply is lost.
    // Retire its read references before sending. Keep independent AX siblings.
    if (limited) {
      check(!('cursor' in op.params), 'STALE_TARGET')
      known = new Map([...prior].filter(([, scope]) => scope === 'window'))
    }
    if (invalidating.has(op.method)) {
      clear()
      if (options?.platform === 'darwin' && ['show', 'activate', 'restoreWindow'].includes(op.method))
        for (const id of prior.keys()) if (/^[1-9]\d*$/u.test(id)) refreshable.add(id)
    }
    if (op.method === 'activate') {
      const request = structuredClone(op)
      const current = known
      let consumed = false
      return (result) => {
        if (consumed || current !== known) throw Error('STALE_TARGET')
        consumed = true
        const { windowId } = validateActionResult<'activate'>(request, result)
        if (windowId) {
          const next = new Map(current)
          next.set(windowId, 'shown')
          known = next
          remember(windowId)
        }
      }
    }
    if (
      op.method !== 'show' &&
      op.method !== 'listWindows' &&
      op.method !== 'getState' &&
      op.method !== 'screenshot'
    )
      return () => {}

    const request = structuredClone(op)
    const current = known
    let consumed = false
    return (result) => {
      if (consumed || current !== known) throw Error('STALE_TARGET')
      consumed = true
      if (request.method === 'screenshot') {
        const shot = validateActionResult<'screenshot'>(request, result, options)
        const id = request.params.windowId
        check(shot.windowId === id, 'INVALID_RESULT')
        const scope = current.get(id)
        check(scope, 'STALE_TARGET')
        if (scope !== 'window' && scope !== 'pixel' && scope !== 'shownPixel') {
          const next = new Map(current)
          // Keep the verified shown window's ability to return an AX tree.
          // Metadata-only screenshots remain limited to a CG refresh.
          next.set(id, scope === 'shown' ? 'shownPixel' : 'pixel')
          known = next
          remember(id)
        }
        return
      }
      const updates = new Map<string, WindowScope>()
      if (request.method === 'show') {
        const { dispatched, windowId, foregroundChanged } = validateActionResult<'show'>(request, result)
        // Authorization is checked against the reviewed facts above. Only an
        // empty Mac preflight can return a focus change without a window token.
        check(
          foregroundChanged === false ||
            (foregroundChanged === true &&
              options?.platform === 'darwin' &&
              candidates !== 'displayed' &&
              candidates?.size === 0 &&
              !!sample?.review &&
              dispatched &&
              windowId === null),
          'STALE_TARGET',
        )
        if (sample?.metadata) {
          check(foregroundChanged === false, 'STALE_TARGET')
          check(
            windowId !== null && candidates !== 'displayed' && !!candidates && candidates.has(windowId),
            'STALE_TARGET',
          )
          // The helper restored or disclosed a real window in the background.
          // It becomes a read/screenshot target until a frame authorizes pixels,
          // but an already observed AX window keeps its existing authority.
          updates.set(windowId, !dispatched && prior.get(windowId) === 'window' ? 'window' : 'shown')
        } else if (candidates === 'displayed') {
          // Only the peer can correlate successive CG samples. A no-op can
          // publish a fresh read reference, never inherit window authority.
          check(!dispatched && windowId !== null, 'STALE_TARGET')
          updates.set(windowId, 'metadata')
        } else if (candidates?.size === 0) {
          check(dispatched && windowId === null, 'STALE_TARGET')
          return
        } else {
          check(windowId !== null && (!candidates || candidates.has(windowId)), 'STALE_TARGET')
          if (dispatched) {
            if (options?.platform === 'darwin' && /^[1-9]\d*$/u.test(windowId)) {
              refreshable.add(windowId)
              remember(windowId)
            }
            return
          }
          // A newly disclosed ID can be inspected. Only an independent public
          // observation can establish its scope for subsequent writes.
          updates.set(windowId, prior.get(windowId) === 'window' ? 'window' : 'shown')
        }
      } else if (request.method === 'listWindows') {
        for (const row of validateActionResult<'listWindows'>(request, result))
          updates.set(row.windowId, windowScope(row, metadata))
      } else {
        const state = validateActionResult<'getState'>(request, result, options)
        const rows = state.windows
        if (limited) {
          check(
            !state.nextCursor &&
              state.tree === '' &&
              rows.some((row) => row.metadataOnly) &&
              (!state.focusedWindowId || rows.some((row) => row.windowId === state.focusedWindowId)),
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
          const scope = windowScope(row, metadata)
          if (limited && scope === 'window' && prior.get(row.windowId) !== 'window') continue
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
      for (const [id, scope] of updates) {
        if (scope === 'metadata' || scope === 'displayed') metadata.add(digest(id))
      }
      if (request.method === 'listWindows' || (request.method === 'getState' && !target)) refreshable.clear()
      known = next
    }
  }
  return { has: (id: string) => known.has(id), clear, require, refresh, resolve, begin }
}
