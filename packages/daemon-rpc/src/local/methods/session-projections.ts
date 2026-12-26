import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import {
  AGNES_ERRORS,
  type RpcError,
  rpcError,
  type SessionProjectUIOpeningParams,
  type SessionProjectUIParams,
  type SessionProjectUIPatchParams,
  UI_OPENING_DEFAULT_MAX_NODES,
  UI_OPENING_MAX_NODES,
  UI_PROJECTION_DEFAULT_MAX_BYTES,
  UI_PROJECTION_MAX_BYTES,
  UI_PROJECTION_MIN_MAX_BYTES,
  UI_PROJECTION_RESYNC_REQUIRED,
  type UIProjectionUpdate,
  type UITimeline,
  type UITimelinePatch,
} from '@agnes/protocol'
import type { registerWorkspaceFiles } from '../workspace-files.js'
import {
  uiOpeningReadMethod,
  uiPatchReadMethod,
  type WorkspaceReadCancellation,
  workspaceReadRequestId,
} from '../workspace-read-cancellation.js'
import type { AgnesContext } from './agnes.js'
import { boundedProjectionInteger, encodeUIHistoryCursor } from './session-history.js'

const MAX_UI_PROJECTION_BASELINES_PER_CONNECTION = 32
type ProjectionBaseline = Pick<UITimeline, 'sessionId' | 'generation' | 'upto'> & {
  mode: 'full' | 'windowed'
}
const uiProjectionBaselines = new WeakMap<object, Map<string, ProjectionBaseline>>()
// Requesting a bounded opening opts the connection out of implicit full replacements on a miss.
// The client can still use an explicit full baseline. Failed or pending openings publish no baseline.
const boundedProjectionConnections = new WeakSet<object>()

const uiProjectionKey = (sessionId: string, surface?: string): string =>
  JSON.stringify([sessionId, surface ?? null])

function projectionBaselinesFor(connection: object): Map<string, ProjectionBaseline> {
  let baselines = uiProjectionBaselines.get(connection)
  if (!baselines) {
    baselines = new Map()
    uiProjectionBaselines.set(connection, baselines)
  }
  return baselines
}

function rememberProjection(
  connection: object,
  key: string,
  timeline: Pick<UITimeline, 'sessionId' | 'generation' | 'upto'>,
  mode: ProjectionBaseline['mode'] = 'full',
): void {
  const baselines = projectionBaselinesFor(connection)
  // Map insertion order is the LRU queue. A connection may inspect arbitrary session ids, so the
  // weak outer key alone is insufficient. Only watermarks are retained now; Core owns the nodes.
  baselines.delete(key)
  baselines.set(key, {
    sessionId: timeline.sessionId,
    generation: timeline.generation,
    upto: timeline.upto,
    mode,
  })
  while (baselines.size > MAX_UI_PROJECTION_BASELINES_PER_CONNECTION) {
    const oldest = baselines.keys().next().value
    if (oldest === undefined) break
    baselines.delete(oldest)
  }
}

const projectionResyncRequired = () => rpcError('INTERNAL_ERROR', { code: UI_PROJECTION_RESYNC_REQUIRED })

function requireProjectionEntry(registry: AgnesContext['registry'], sessionId: string) {
  try {
    return registry.require(sessionId)
  } catch (error) {
    // The caller has already checked the durable owner. Its runtime may be between admissions.
    if ((error as Partial<RpcError> | undefined)?.code === AGNES_ERRORS.SESSION_NOT_FOUND)
      throw rpcError('OVERLOADED')
    throw error
  }
}

type ProjectionRequests = { active: number; next: number; latestOpening: number; published: number }
const pendingProjections = new WeakMap<object, Map<string, ProjectionRequests>>()

export function discardSessionProjections(connection: object, sessionId: string): void {
  const baselines = uiProjectionBaselines.get(connection)
  if (baselines) {
    for (const [key, baseline] of baselines) {
      if (baseline.sessionId === sessionId) baselines.delete(key)
    }
  }
  const pending = pendingProjections.get(connection)
  if (pending) {
    for (const [key, requests] of pending) {
      if ((JSON.parse(key) as [string, string | null])[0] === sessionId) requests.published = requests.next
    }
  }
}

function beginProjection(connection: object, key: string, mode: 'full' | 'windowed' | 'patch') {
  const pending = pendingProjections.get(connection) ?? new Map<string, ProjectionRequests>()
  const requests = pending.get(key) ?? { active: 0, next: 0, latestOpening: 0, published: 0 }
  pendingProjections.set(connection, pending)
  pending.set(key, requests)
  requests.active += 1
  const order = ++requests.next
  const previousPublication = requests.published
  if (mode === 'windowed') {
    requests.latestOpening = order
    boundedProjectionConnections.add(connection)
  }

  let released = false
  // Pending orders survive LRU eviction, then disappear as soon as all overlapping requests settle.
  const isCurrent = () =>
    !released &&
    order > requests.published &&
    (mode !== 'windowed' || order === requests.latestOpening) &&
    (mode !== 'patch' || previousPublication === requests.published)
  return {
    isCurrent,
    publish: (
      timeline: Pick<UITimeline, 'sessionId' | 'generation' | 'upto'>,
      mode?: ProjectionBaseline['mode'],
    ) => {
      if (!isCurrent()) return
      requests.published = order
      rememberProjection(connection, key, timeline, mode)
    },
    release: () => {
      if (released) return
      released = true
      requests.active -= 1
      if (requests.active === 0) pending.delete(key)
      if (pending.size === 0) pendingProjections.delete(connection)
    },
  }
}

type CoreUIProjectionUpdate =
  | { kind: 'patch'; patch: Omit<UITimelinePatch, 'generation'> }
  | { kind: 'replace'; timeline: Omit<UITimeline, 'generation'> }

export function registerSessionProjections(
  ep: LocalEndpoint,
  cx: Pick<AgnesContext, 'registry'>,
  requireOwner: (method: string, sessionId: string, call: CallContext) => void,
  beginProjectionRead: ReturnType<typeof registerWorkspaceFiles>,
) {
  ep.register('_agnes/v1/session.projectUI', async (params, c) => {
    const p = params as SessionProjectUIParams
    requireOwner('session.projectUI', p.sessionId, c)
    if (p.upto !== undefined && (!Number.isSafeInteger(p.upto) || p.upto < 0))
      throw rpcError('INVALID_PARAMS', { reason: 'invalid projection upper bound' })
    const entry = cx.registry.require(p.sessionId)
    const generation = entry.generation
    const projection = beginProjection(c.conn, uiProjectionKey(p.sessionId, p.surface), 'full')
    try {
      const timeline = await entry.session.projectUI(p.upto, p.surface ? { surface: p.surface } : {})
      const current = { ...timeline, generation } as UITimeline
      projection.publish(current)
      return current
    } finally {
      projection.release()
    }
  })
  ep.register('_agnes/v1/session.projectUIOpening', async (params, c) => {
    const p = params as SessionProjectUIOpeningParams
    requireOwner(uiOpeningReadMethod, p.sessionId, c)
    const maxNodes = boundedProjectionInteger(
      p.maxNodes,
      UI_OPENING_DEFAULT_MAX_NODES,
      1,
      UI_OPENING_MAX_NODES,
      'opening node limit',
    )
    const maxBytes = boundedProjectionInteger(
      p.maxBytes,
      UI_PROJECTION_DEFAULT_MAX_BYTES,
      UI_PROJECTION_MIN_MAX_BYTES,
      UI_PROJECTION_MAX_BYTES,
      'projection byte limit',
    )
    const registerResponse = c.openingResponse
    if (!registerResponse) throw rpcError('INTERNAL_ERROR')
    const requestId = workspaceReadRequestId(p.sessionId, c)
    const entry = requireProjectionEntry(cx.registry, p.sessionId)
    const { generation, session, ac } = entry
    const principalId = c.conn.principalId
    const denied = () =>
      rpcError('CAPABILITY_DENIED', { method: uiOpeningReadMethod, sessionId: p.sessionId })
    const authorize = () => {
      requireOwner(uiOpeningReadMethod, p.sessionId, c)
      if (c.conn !== ep.conn || c.conn.principalId !== principalId || c.signal.aborted) throw denied()
    }
    const requireCurrentEntry = () => {
      const current = cx.registry.get(p.sessionId)
      if (current?.fenced) throw denied()
      if (
        !current ||
        current.session !== session ||
        current.generation !== generation ||
        current.ac !== ac ||
        ac.signal.aborted ||
        !(entry.sameEntry?.(current) ?? entry === current)
      )
        throw rpcError('OVERLOADED')
    }
    requireCurrentEntry()
    const cancellation =
      requestId === undefined
        ? undefined
        : beginProjectionRead(uiOpeningReadMethod, session, p.sessionId, requestId, c, () => {
            authorize()
            requireCurrentEntry()
          })
    const projection = beginProjection(c.conn, uiProjectionKey(p.sessionId, p.surface), 'windowed')
    const verifyAccess = () => {
      authorize()
      cancellation?.access.signal.throwIfAborted()
      requireCurrentEntry()
      cancellation?.verifyBinding()
    }
    let timeline: UITimeline | undefined
    let failed = false
    registerResponse({
      verify: () => {
        try {
          verifyAccess()
          if (failed || !projection.isCurrent() || timeline?.sessionId !== p.sessionId)
            throw projectionResyncRequired()
        } catch (error) {
          failed = true
          throw error
        }
      },
      commit: () => {
        if (!failed && timeline) projection.publish(timeline, 'windowed')
      },
      release: () => {
        projection.release()
        cancellation?.release()
      },
    })

    const options = {
      ...(p.surface ? { surface: p.surface } : {}),
      maxNodes,
      // Leave room for response metadata. The exact serialized result is checked below.
      maxBytes: Math.max(1, maxBytes - 4096),
    }
    const openWithCancellation = session.projectUIOpening as (
      input: typeof options,
      access: WorkspaceReadCancellation,
    ) => ReturnType<typeof session.projectUIOpening>
    let core: Awaited<ReturnType<typeof session.projectUIOpening>>
    try {
      core = await (cancellation
        ? openWithCancellation.call(session, options, cancellation.access)
        : session.projectUIOpening(options))
    } catch (error) {
      const rejection = error as Partial<RpcError> | undefined
      if (
        rejection?.code === AGNES_ERRORS.CAPABILITY_DENIED ||
        (rejection?.code === AGNES_ERRORS.SEMANTIC_REJECTED &&
          rejection.data?.code === 'SESSION_READ_CANCELLED')
      ) {
        authorize()
        cancellation?.access.signal.throwIfAborted()
        throw denied()
      }
      // An early worker rejection is still subject to the same current authority checks.
      verifyAccess()
      throw error
    }
    verifyAccess()
    let nodes = core.timeline.nodes
    let startIndex = core.startIndex
    for (;;) {
      const nodeIds = new Set(nodes.map((node) => node.id))
      const turns = core.timeline.turns.filter((turn) => turn.nodeIds.some((id) => nodeIds.has(id)))
      const hasEarlier = startIndex > 0
      const history = hasEarlier
        ? {
            hasEarlier: true as const,
            cursor: encodeUIHistoryCursor({
              sessionId: p.sessionId,
              generation,
              surface: p.surface ?? null,
              cut: core.timeline.upto,
              beforeIndex: startIndex,
              totalNodes: core.totalNodes,
            }),
            startIndex,
            totalNodes: core.totalNodes,
          }
        : { hasEarlier: false as const, startIndex, totalNodes: core.totalNodes }
      const result = {
        timeline: { ...core.timeline, generation, nodes, turns },
        history,
      }
      if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) {
        timeline = result.timeline
        return result
      }
      if (nodes.length <= 1) throw rpcError('INTERNAL_ERROR', { code: 'UI_PROJECTION_NODE_TOO_LARGE' })
      nodes = nodes.slice(1)
      startIndex += 1
    }
  })
  ep.register(`_agnes/v1/${uiPatchReadMethod}`, async (params, c): Promise<UIProjectionUpdate> => {
    const p = params as SessionProjectUIPatchParams
    requireOwner(uiPatchReadMethod, p.sessionId, c)
    if (
      !Number.isSafeInteger(p.after) ||
      p.after < 0 ||
      (p.upto !== undefined && (!Number.isSafeInteger(p.upto) || p.upto < p.after))
    )
      throw rpcError('INVALID_PARAMS', { reason: 'invalid projection patch bounds' })
    const registerResponse = c.openingResponse
    if (!registerResponse) throw rpcError('INTERNAL_ERROR')
    const requestId = workspaceReadRequestId(p.sessionId, c)
    const entry = requireProjectionEntry(cx.registry, p.sessionId)
    const { session, generation, ac } = entry
    const principalId = c.conn.principalId
    const denied = () => rpcError('CAPABILITY_DENIED', { method: uiPatchReadMethod, sessionId: p.sessionId })
    let ownerRevoked = false
    const requireCurrentEntry = () => {
      const current = cx.registry.get(p.sessionId)
      if (current?.fenced) throw denied()
      if (
        !current ||
        current.session !== session ||
        current.generation !== generation ||
        current.ac !== ac ||
        ac.signal.aborted ||
        !(entry.sameEntry?.(current) ?? entry === current)
      )
        throw projectionResyncRequired()
    }
    const authorizeOwner = () => {
      if (c.conn !== ep.conn || c.conn.principalId !== principalId || c.signal.aborted) throw denied()
      if (ownerRevoked) throw denied()
      try {
        requireOwner(uiPatchReadMethod, p.sessionId, c)
      } catch (error) {
        ownerRevoked = true
        throw error
      }
    }
    // Ownership was checked at the request boundary. No asynchronous work has run yet.
    if (c.conn !== ep.conn || c.conn.principalId !== principalId || c.signal.aborted) throw denied()
    requireCurrentEntry()
    const cancellation =
      requestId === undefined
        ? undefined
        : beginProjectionRead(uiPatchReadMethod, session, p.sessionId, requestId, c, () => {
            authorizeOwner()
            requireCurrentEntry()
          })
    const access = cancellation?.access
    const key = uiProjectionKey(p.sessionId, p.surface)
    const baselines = projectionBaselinesFor(c.conn)
    const previous = baselines.get(key)
    const projection = beginProjection(c.conn, key, 'patch')
    const verifyAccess = () => {
      authorizeOwner()
      access?.signal.throwIfAborted()
      requireCurrentEntry()
      cancellation?.verifyBinding()
    }
    const verify = () => {
      verifyAccess()
      if (
        !projection.isCurrent() ||
        baselines.get(key) !== previous ||
        (!previous && boundedProjectionConnections.has(c.conn))
      )
        throw projectionResyncRequired()
    }

    let staged: ProjectionBaseline | undefined
    registerResponse({
      verify,
      commit: () => {
        try {
          verify()
        } catch {
          // A delayed completion must not overwrite a successor or publish an evicted baseline.
          return
        }
        if (staged) projection.publish(staged, staged.mode)
      },
      release: () => {
        projection.release()
        cancellation?.release()
      },
    })

    const options = p.surface ? { surface: p.surface } : {}
    const read = async <T>(dispatch: () => Promise<T>) => {
      verify()
      let result: T
      try {
        result = await dispatch()
      } catch (error) {
        const rejection = error as Partial<RpcError> | undefined
        if (
          rejection?.code === AGNES_ERRORS.CAPABILITY_DENIED ||
          (rejection?.code === AGNES_ERRORS.SEMANTIC_REJECTED &&
            rejection.data?.code === 'SESSION_READ_CANCELLED')
        ) {
          authorizeOwner()
          access?.signal.throwIfAborted()
          if (rejection.code === AGNES_ERRORS.CAPABILITY_DENIED) throw denied()
          throw rpcError('SEMANTIC_REJECTED', { code: 'SESSION_READ_CANCELLED' })
        }
        verifyAccess()
        // A worker failure cannot establish a connection's projection baseline mismatch.
        if (rejection?.data?.code === UI_PROJECTION_RESYNC_REQUIRED) throw rpcError('INTERNAL_ERROR')
        throw error
      }
      verify()
      return result
    }
    const replace = (timeline: Omit<UITimeline, 'generation'>): UIProjectionUpdate => {
      if (timeline.sessionId !== p.sessionId || (p.upto !== undefined && timeline.upto > p.upto))
        throw rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID', method: `_agnes/v1/${uiPatchReadMethod}` })
      const current = { ...timeline, generation }
      staged = { sessionId: current.sessionId, generation, upto: current.upto, mode: 'full' }
      return { kind: 'replace', timeline: current }
    }
    const rebuild = async () => {
      const projectWithCancellation = session.projectUI as (
        upto: number | undefined,
        input: typeof options,
        privateAccess: WorkspaceReadCancellation,
      ) => ReturnType<typeof session.projectUI>
      const timeline = await read(() =>
        access
          ? projectWithCancellation.call(session, p.upto, options, access)
          : session.projectUI(p.upto, options),
      )
      return replace(timeline)
    }

    if (
      !previous ||
      previous.sessionId !== p.sessionId ||
      previous.generation !== generation ||
      previous.upto !== p.after
    ) {
      if (previous?.mode === 'windowed') {
        verify()
        throw projectionResyncRequired()
      }
      return rebuild()
    }
    const patchWithCancellation = session.projectUIPatch as (
      after: number,
      upto: number | undefined,
      input: typeof options,
      privateAccess: WorkspaceReadCancellation,
    ) => Promise<CoreUIProjectionUpdate>
    const update: CoreUIProjectionUpdate = await read(() =>
      access
        ? patchWithCancellation.call(session, p.after, p.upto, options, access)
        : session.projectUIPatch(p.after, p.upto, options),
    )
    if (update.kind === 'replace') {
      if (previous.mode === 'windowed') throw projectionResyncRequired()
      return replace(update.timeline)
    }
    const patch = { ...update.patch, generation }
    const windowCoordinatesValid =
      previous.mode !== 'windowed' ||
      (Number.isSafeInteger(patch.totalNodes) &&
        (patch.totalNodes ?? -1) >= 0 &&
        patch.changes.every((change) => change.op !== 'upsert' || change.index < (patch.totalNodes ?? 0)))
    if (
      patch.sessionId === p.sessionId &&
      patch.from === p.after &&
      patch.upto >= patch.from &&
      patch.upto <= session.lastSeq &&
      (p.upto === undefined || patch.upto <= p.upto) &&
      windowCoordinatesValid
    ) {
      staged = { sessionId: patch.sessionId, generation, upto: patch.upto, mode: previous.mode }
      return { kind: 'patch', patch }
    }
    if (previous.mode === 'windowed') throw projectionResyncRequired()
    // Repair an incompatible optimization result using Core's authoritative projection.
    return rebuild()
  })
}
