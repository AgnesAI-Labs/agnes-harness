import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  type ObserverRecordOrigin,
  openObserverSessionProjection,
} from '@agnes/core-ledger/project/observer-projection'
import { observerRecordBytes } from '@agnes/core-ledger/project/observer-usage'
import type { ObserverBackendCommand, ObserverReadPort } from '@agnes/observability/contract'
import {
  createUsageStorageBudget,
  type openUsageControl,
  openUsageProjection,
  openUsageStore,
  type UsageOrigin,
  type UsageStorageBudget,
} from '@agnes/observability/observer'
import { jcs, type ObserverGrant, sha256Hex } from '@agnes/protocol'
import { usageBootstrap } from './observer-usage-bootstrap.js'
import type { RebuildSeed } from './observer-usage-scope.js'
import { usagePreparationWitness } from './observer-usage-witness.js'
export type UsageLocalStatus = {
  revision: number
  state: 'active' | 'blocked' | 'outOfScope' | 'discarded'
  reason?: string
  sourceRetention?: 'held' | 'released' | 'unknown'
}
export type Hold = {
  sessionId: string
  fromSeq: number
  toSeq: number
  reasonId: string
  state: 'planned' | 'active' | 'releasing' | 'released'
}
export type SessionState = UsageLocalStatus & {
  head?: number
  scope?: boolean
  grants?: boolean
  hold?: string
  released?: boolean
}
export type ObserverUsageOptions = {
  home: string
  profile: string
  persistence?: string
  privateRoot: string
  read: ObserverReadPort
  signal: AbortSignal
  backend: ObserverBackendCommand
  authority<T>(id: string, signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>): Promise<T>
  current?(id: string): ObserverGrant | undefined
  /** Same home metadata budget, reserved before original retained proof capture. */
  reserveRecovery?(input: unknown, count: number, bytes: number): () => void
  /** Private synchronous capture fencing before every actual disposable index reset. */
  beforeProjectionOpen?(newUsageGeneration: string): void
  /** One admitted home lifetime, shared with policy and every replacement Worker context. */
  storage?: {
    budget: UsageStorageBudget
    admit(): Promise<void>
    openPrivate(): Promise<
      Awaited<ReturnType<typeof import('@agnes/system-node').openObserverContinuityStore>>
    >
  }
}
/**
 * Every projection row of a session carries its key. A number allocated in the projection index,
 * which is rebuilt with it on every open, replaces the 64-character digest in each of those rows.
 */
async function projectionKey(index: Awaited<ReturnType<typeof openUsageProjection>>, sessionKey: string) {
  const alias = `alias/${sessionKey}`
  const known = await index.get<number>(alias)
  if (known !== undefined) return String(known)
  return index.transaction(async () => {
    const raced = await index.get<number>(alias)
    if (raced !== undefined) return String(raced)
    const next = (await index.get<number>('alias/next')) ?? 0
    await index.set('alias/next', next + 1)
    await index.set(alias, next)
    return String(next)
  })
}
/** Default local producer. All source/writer work is outside page callbacks. */
export function createUsageContext(options: ObserverUsageOptions) {
  const generation = randomUUID(),
    budget = options.storage?.budget ?? createUsageStorageBudget(),
    root = join(options.home, 'observability', 'usage')
  const lifetime = new AbortController(),
    signal = AbortSignal.any([lifetime.signal, options.signal])
  const bootstrap = usageBootstrap(options, budget, signal)
  let publicationBlocked = false,
    publicationFailed = false
  let unavailable: (id: string) => boolean = () => false
  let resources: Promise<Awaited<ReturnType<typeof open>>> | undefined
  // Session keys are hashed on every status read and materialized record; keep a bounded memo.
  const keys = new Map<string, string>()
  const key = (id: string) => {
    let value = keys.get(id)
    if (value === undefined) {
      value = sha256Hex(id)
      if (keys.size >= 256) keys.clear()
      keys.set(id, value)
    }
    return value
  }
  const open = async () => {
    const control = await bootstrap.control()
    let projection: Awaited<ReturnType<typeof openUsageProjection>> | undefined
    try {
      options.beforeProjectionOpen?.(generation)
      projection = await openUsageProjection({ directory: join(root, 'projection'), budget, signal })
      const index = projection
      const origin = async (id: string) => index.get<ObserverRecordOrigin>(`origin/${id}`)
      const pin = async (origin: UsageOrigin, id: string, caller: AbortSignal) => {
        const full = await originFor(id)
        if (!full) throw Error('observerOriginUnavailable')
        await retain(
          control,
          {
            sessionId: full.sessionId,
            fromSeq: 1,
            toSeq: origin.sourceCut,
            reasonId: `usage:${sha256Hex(jcs([full.sessionId, id]))}`,
            state: 'planned',
          },
          caller,
        )
      }
      const originFor = origin
      const store = await openUsageStore({
        directory: join(root, 'records'),
        budget,
        signal,
        encode: observerRecordBytes,
        origin,
        eligible: async (grant, base) => {
          const full = await index.get<ObserverRecordOrigin>(
            `turn-origin/${base.streamId}/${base.turnStartSeq}`,
          )
          if (!full || full.historical) return false
          const current = options.current?.(full.sessionId)
          return current ? jcs(current) === jcs(grant) : undefined
        },
        retainSource: pin,
        preparation: usagePreparationWitness({
          home: options.home,
          profile: options.profile,
          ...(options.persistence ? { persistence: options.persistence } : {}),
          root: options.privateRoot,
          control,
          budget,
          ...(options.storage ? { openPrivate: options.storage.openPrivate } : {}),
        }),
        retention: async (id) => {
          const full = await origin(id)
          if (!full) return
          const proof = await index.get(`proof/${key(full.sessionId)}`)
          const state = await control.get<SessionState>(`session/${key(full.sessionId)}`)
          const created = await control.get<{ at: string }>(`created/${id}`)
          if (proof && state?.grants === false && created)
            return { state: 'neverAuthorized' as const, at: created.at }
        },
      })
      return { control, index, store }
    } catch (error) {
      await projection?.close()
      throw error
    }
  }
  const ready = () => (resources ??= open())
  const projector = async (id: string) => {
    const { index } = await ready()
    const rebuild = await index.get<RebuildSeed>(`seed/${key(id)}`)
    const namespace = rebuild ? `binding-${rebuild.binding.seq}` : 'live'
    const projectionId = await projectionKey(index, key(id))
    return {
      ...openObserverSessionProjection(id, index, {
        key: projectionId,
        ...(rebuild ? { rebuild, namespace } : {}),
      }),
      namespace,
    }
  }
  let mutation = Promise.resolve()
  const mutate = <T>(work: () => Promise<T>) => {
    const pending = mutation.then(work)
    mutation = pending.then(
      () => {},
      () => {},
    )
    return pending
  }
  const requireRevision = async (id: string, expected: number) => {
    const current = await status(id)
    if (!Number.isSafeInteger(expected) || current.revision !== expected)
      throw Error('observerRevisionChanged')
    return current
  }
  const retain = async (
    control: Awaited<ReturnType<typeof openUsageControl>>,
    hold: Hold,
    caller: AbortSignal,
  ) => {
    const previous = await control.get<Hold>(`hold/${hold.reasonId}`)
    if (previous?.state === 'active') return
    await control.set(`hold/${hold.reasonId}`, hold)
    await options.authority(hold.sessionId, caller, (signal) =>
      options.backend(
        hold.sessionId,
        'retention.pin',
        { fromSeq: hold.fromSeq, toSeq: hold.toSeq, reasonId: hold.reasonId },
        signal,
      ),
    )
    await control.set(`hold/${hold.reasonId}`, { ...hold, state: 'active' })
  }
  const release = async (hold: Hold, caller: AbortSignal) => {
    const control = await bootstrap.control()
    await control.set(`hold/${hold.reasonId}`, { ...hold, state: 'releasing' })
    await options.authority(hold.sessionId, caller, (signal) =>
      options.backend(hold.sessionId, 'retention.release', { reasonId: hold.reasonId }, signal),
    )
    await control.set(`hold/${hold.reasonId}`, { ...hold, state: 'released' })
  }
  const status = async (id: string): Promise<UsageLocalStatus> => {
    const control = await bootstrap.control(),
      state = await control.get<SessionState>(`session/${key(id)}`)
    if (unavailable(id))
      return {
        revision: state?.revision ?? 0,
        state: 'blocked',
        reason: 'observerSourceUnsupported',
        sourceRetention: 'unknown',
      }
    const hold = state?.hold ? await control.get<Hold>(`hold/${state.hold}`) : undefined
    return state
      ? {
          revision: state.revision,
          state: state.state,
          sourceRetention: state.released
            ? 'released'
            : hold?.state === 'active' || state.scope
              ? 'held'
              : 'unknown',
          ...(state.reason ? { reason: state.reason } : {}),
        }
      : { revision: 0, state: 'outOfScope' }
  }
  return {
    options,
    signal,
    generation,
    key,
    ready,
    retainedResources: () => resources,
    controlReady: bootstrap.control,
    invalidatePublication() {
      publicationBlocked = true
    },
    finishPreparation() {
      publicationBlocked = false
    },
    failPublication() {
      publicationFailed = true
    },
    canPublish() {
      return !publicationBlocked && !publicationFailed
    },
    projector,
    mutate,
    requireRevision,
    retain,
    release,
    status,
    /** Whether a session's source is currently unsupported; reports only, it never gates records. */
    sourceUnavailable(value: (id: string) => boolean) {
      unavailable = value
    },
    async close() {
      lifetime.abort()
      await mutation
      if (resources) {
        const value = await resources.catch(() => undefined)
        await value?.store.close()
        await value?.index.close()
      }
      await bootstrap.close()
    },
  }
}
export type UsageContext = ReturnType<typeof createUsageContext>

export function usageFailureReason(error: unknown) {
  return error instanceof Error &&
    [
      'storageBlocked',
      'projectionRulesUnavailable',
      'projectionConflict',
      'observerSourceUnsupported',
      'observerSourceOrder',
    ].includes(error.message)
    ? error.message
    : 'observerProjectionUnavailable'
}
