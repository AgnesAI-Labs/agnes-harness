import {
  contextArtifactReader,
  readApprovedSpill,
  snapshotWorkerArtifactRequest,
  type TrustedSessionArtifactRead,
} from '@agnes/daemon-rpc/local/artifact-read'
import type { ContextArtifactLookup } from '@agnes/daemon-rpc/local/artifact-read-authority'
import { createSpillProjection, type createSqliteStorage, openHistoryBindings } from '@agnes/host'
import type { StoresState } from './assembly-stores.js'

/** Tail notifications are hints. Every read compares against the physical committed head. */
export function connectContextProjection(
  dataDir: string,
  storage: ReturnType<typeof createSqliteStorage>,
  stores: Pick<StoresState, 'projectedArtifactRead' | 'artifactRead' | 'sessionOwnership'>,
  maxBytes: number,
  maxResponseBytes: number,
) {
  const legacy = stores.projectedArtifactRead
  if (!legacy) return
  const projection = createSpillProjection(dataDir, storage)
  const scope = legacy.rpc.scope
  const captureLane = legacy.projection.captureLane
  const rebuilding = new Map<string, Promise<void>>()
  function rebuild(session: string) {
    if (!rebuilding.has(session)) {
      const task = projection.catchUp(session).finally(() => rebuilding.delete(session))
      rebuilding.set(session, task)
      void task.catch(() => undefined)
    }
  }
  let auth: ReturnType<typeof openHistoryBindings> | undefined
  async function lookup(
    session: string,
    lane: string,
    sha: string,
    principal: string,
    signal?: AbortSignal,
  ): Promise<ContextArtifactLookup> {
    const permitted = captureLane(session, lane)
    if (
      !permitted() ||
      stores.sessionOwnership.resolve(session)?.principalId !== principal ||
      signal?.aborted
    )
      return { code: 'DENIED' }
    if (!(await storage.contextV2.inspect(session))) return { code: 'NOT_FOUND' }
    const result = await projection.read(
      session,
      lane,
      sha,
      async (head, deps) => {
        auth ??= openHistoryBindings(dataDir, '@agnes/daemon', storage, () => true)
        const authority = auth
        const capture = await authority
          .resolveAuthSnapshot({
            session,
            lane,
            incarnation: head.incarnation,
            cut: head.cut,
            purpose: 'model-read',
          })
          .catch((error) => {
            if (error instanceof Error && error.message === 'history authority unavailable') return undefined
            throw error
          })
        if (!capture) return () => false
        return () =>
          permitted() &&
          !signal?.aborted &&
          capture.ctx.principal === principal &&
          capture.refresh() &&
          authority.historyAuthorizer.authorize(capture.ctx, deps, capture.snapshot).allow
      },
      maxBytes,
    )
    if ('code' in result) {
      if (result.code === 'UNAVAILABLE') rebuild(session)
      return result
    }
    return result
  }
  const read = contextArtifactReader({
    lookup,
    async fallback(request, caller, signal = new AbortController().signal) {
      const denied = {
        ok: false,
        status: 403,
        code: 'artifact_forbidden',
        message: 'Artifact access is denied.',
      }
      if (!(await scope.resolve(caller, signal))) return denied
      const result = await legacy.rpc.read(request, caller, signal)
      return (await scope.resolve(caller, signal)) ? result : denied
    },
    maxArtifactBytes: maxBytes,
    maxResponseBytes,
  })
  const rpc = {
    ...legacy.rpc,
    read,
    scope: {
      async resolve(target: Parameters<typeof scope.resolve>[0], signal: AbortSignal) {
        const published = await scope.resolve(target, signal).catch(() => undefined)
        if (published) return published
        // A private spill has no public registration to bootstrap legacy lane membership.
        const current = captureLane(target.sessionId, target.laneId)
        if (
          current() &&
          stores.sessionOwnership.resolve(target.sessionId)?.principalId === target.principalId &&
          (await storage.contextV2.inspect(target.sessionId))
        ) {
          const rows = await storage.scan(target.sessionId, { lane: target.laneId, limit: 1 })
          if (rows.length && !signal.aborted && current())
            return { sessionId: target.sessionId, laneId: target.laneId }
        }
        return undefined
      },
    },
  }
  stores.artifactRead = rpc
  const workerRead: TrustedSessionArtifactRead = async (raw, signal, imageMaxBytes) => {
    const r = snapshotWorkerArtifactRequest(raw)
    if (!r || signal?.aborted) return
    const permitted = () =>
      !signal?.aborted && stores.sessionOwnership.resolve(r.sessionId)?.principalId === r.ownerId
    if (!permitted()) return
    const published = await legacy.workerRead(r, signal, imageMaxBytes).catch(() => undefined)
    if (!permitted()) return
    // Only the original image reader can honor a render permit. Context spills are text or JSON.
    if (imageMaxBytes !== undefined || (published && 'ok' in published && published.ok)) return published
    const found = await lookup(r.sessionId, r.laneId, r.sha256, r.ownerId, signal)
    if ('code' in found) {
      if (found.code === 'UNAVAILABLE') throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' })
      return published
    }
    const out = await readApprovedSpill(
      found,
      { sessionId: r.sessionId, laneId: r.laneId, artifact: found.artifact },
      { sessionId: r.sessionId, laneId: r.laneId, principalId: r.ownerId, authKind: 'local' },
      { maxArtifactBytes: maxBytes, maxResponseBytes },
      signal,
    )
    if (out.ok) return out
    if (out.code === 'artifact_unavailable')
      throw Object.assign(new Error('UNAVAILABLE'), { code: 'UNAVAILABLE' })
  }
  stores.projectedArtifactRead = { ...legacy, rpc, workerRead }
  return () => {
    projection.close()
    auth?.close()
  }
}
