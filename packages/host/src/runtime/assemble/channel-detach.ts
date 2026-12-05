import type { ChannelRuntime, Logger, PersistenceMetadataPort } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'

const MAX_DETACH_PASSES = 3

/**
 * Scrubs persisted channel bindings for `sessionId` across all indexed channel packages in `profile`.
 * Preserves credential fingerprints (`bindings:cred:*`), checkpoints, targets, and other sessions' bindings.
 */
export function detachPersistedSessionChannels(
  metadata: PersistenceMetadataPort,
  profile: string,
  sessionId: string,
  options?: Readonly<{ excludeOwners?: ReadonlySet<string> }>,
): number {
  const index = metadata.namespace('host:channels', `profile:${profile}`)
  const seenOwners = new Set<string>()
  let removed = 0
  for (const { value } of index.entries()) {
    if (!Array.isArray(value)) continue
    for (const owner of value) {
      if (typeof owner !== 'string' || seenOwners.has(owner) || options?.excludeOwners?.has(owner)) continue
      seenOwners.add(owner)
      const store = metadata.namespace(owner, `profile:${profile}:managed:channel`)
      store.transaction(() => {
        for (const { key, value: entry } of store.entries()) {
          if (
            !key.startsWith('bindings:') ||
            key.startsWith('bindings:cred:') ||
            !entry ||
            typeof entry !== 'object' ||
            Array.isArray(entry)
          )
            continue
          const state = entry as { version?: unknown; bindings?: unknown }
          if (!Array.isArray(state.bindings)) continue
          const kept = state.bindings.filter(
            (binding) =>
              !(
                binding &&
                typeof binding === 'object' &&
                !Array.isArray(binding) &&
                (binding as { sessionId?: unknown }).sessionId === sessionId
              ),
          )
          if (kept.length === state.bindings.length) continue
          if (state.bindings.some((item) => item?.sessionId === sessionId && item.firstMessage === true))
            store.delete(`bindings:first:${key}`)
          removed += state.bindings.length - kept.length
          const nextVersion =
            typeof state.version === 'number' && Number.isSafeInteger(state.version) ? state.version + 1 : 1
          store.set(key, {
            ...(state as Record<string, JsonValue>),
            version: nextVersion,
            bindings: kept as JsonValue[],
          })
        }
      })
    }
  }
  return removed
}

type ChannelStatusInstance = {
  id?: unknown
  version?: unknown
  bindings?: Array<{ sessionId?: unknown; targetId?: unknown; workspace?: unknown }>
}

type ChannelStatusView = {
  reconfiguring?: unknown
  instances?: ChannelStatusInstance[]
}

function isVersionConflict(error: unknown): boolean {
  const code = (error as { data?: { code?: unknown } } | null)?.data?.code
  if (code === 'SEMANTIC_REJECTED' || code === 'VERSION_CONFLICT') return true
  return /changed; refresh|version|SEMANTIC_REJECTED/i.test(
    error instanceof Error ? error.message : String(error),
  )
}

function hasSessionBindings(
  instances: readonly ChannelStatusInstance[] | undefined,
  sessionId: string,
): boolean {
  return (instances ?? []).some(
    (instance) =>
      Array.isArray(instance?.bindings) &&
      instance.bindings.some((binding) => binding?.sessionId === sessionId),
  )
}

async function refreshInstanceVersion(
  runtime: ChannelRuntime,
  instanceId: string,
  sessionId: string,
  targetId: string,
  workspace: string,
): Promise<{ version: number; present: boolean } | undefined> {
  const fromStatus = (runtime.status() as ChannelStatusView)?.instances?.find((row) => row?.id === instanceId)
  if (fromStatus && typeof fromStatus.version === 'number' && Array.isArray(fromStatus.bindings)) {
    return {
      version: fromStatus.version,
      present: fromStatus.bindings.some((b) => b?.sessionId === sessionId && b?.targetId === targetId),
    }
  }
  if (typeof runtime.session !== 'function') return undefined
  try {
    const view = (await runtime.session({ id: sessionId, workspace })) as {
      instances?: ChannelStatusInstance[]
    }
    const fromSession = view?.instances?.find((row) => row?.id === instanceId)
    if (!fromSession || typeof fromSession.version !== 'number' || !Array.isArray(fromSession.bindings))
      return undefined
    return {
      version: fromSession.version,
      present: fromSession.bindings.some(
        (b) => b?.targetId === targetId && (b.sessionId === undefined || b.sessionId === sessionId),
      ),
    }
  } catch {
    return undefined
  }
}

export async function unbindLiveChannelTarget(
  runtime: ChannelRuntime,
  instanceId: string,
  targetId: string,
  initialVersion: number,
  session: { id: string; workspace: string },
): Promise<number> {
  let expectedVersion = initialVersion
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const next = await runtime.binding!('unbind', { instanceId, targetId, expectedVersion }, session)
      const nextVersion = (next as { version?: unknown } | null)?.version
      return typeof nextVersion === 'number' ? nextVersion : expectedVersion
    } catch (error) {
      if (attempt >= 3 || !isVersionConflict(error)) throw error
      const fresh = await refreshInstanceVersion(runtime, instanceId, session.id, targetId, session.workspace)
      if (!fresh) throw error
      if (!fresh.present) return fresh.version
      expectedVersion = fresh.version
    }
  }
  return expectedVersion
}

export async function detachLiveChannelResource(
  extension: string,
  active: { get(): Promise<ChannelRuntime> },
  sessionId: string,
  fallbackWorkspace: string,
  log: Logger,
  recordError: (error: unknown) => void,
  removeBot: (extension: string, instanceId: string, reconfiguring: boolean) => Promise<boolean>,
): Promise<void> {
  try {
    const runtime = await active.get()
    if (!runtime.binding) return
    const failedTargets = new Set<string>()
    let status = runtime.status() as ChannelStatusView
    if (status?.reconfiguring === true) recordError(new Error('Channel runtime is reconfiguring'))
    for (let pass = 0; pass < MAX_DETACH_PASSES; pass++) {
      let attempted = false
      for (const instance of status?.instances ?? []) {
        if (
          typeof instance?.id !== 'string' ||
          typeof instance.version !== 'number' ||
          !Array.isArray(instance.bindings)
        )
          continue
        const matching = instance.bindings.filter(
          (binding) => binding?.sessionId === sessionId && typeof binding.targetId === 'string',
        )
        if (
          matching.length === 1 &&
          instance.bindings.length === 1 &&
          (await removeBot(extension, instance.id, status.reconfiguring === true))
        ) {
          attempted = true
          continue
        }
        let expectedVersion = instance.version
        for (const binding of matching) {
          const targetId = String(binding.targetId)
          const targetKey = `${instance.id}\0${targetId}`
          if (failedTargets.has(targetKey)) continue
          attempted = true
          try {
            expectedVersion = await unbindLiveChannelTarget(runtime, instance.id, targetId, expectedVersion, {
              id: sessionId,
              workspace: typeof binding.workspace === 'string' ? binding.workspace : fallbackWorkspace,
            })
          } catch (error) {
            failedTargets.add(targetKey)
            recordError(error)
            log.warn('Failed to detach channel binding on session archive', {
              sessionId,
              extension,
              instanceId: instance.id,
              error: String(error),
            })
          }
        }
      }
      if (!attempted) break
      status = runtime.status() as ChannelStatusView
      if (status?.reconfiguring === true) recordError(new Error('Channel runtime is reconfiguring'))
      if (!hasSessionBindings(status?.instances, sessionId)) break
    }
    if (hasSessionBindings(status?.instances, sessionId)) {
      recordError(new Error('Channel bindings remained after detach'))
    }
  } catch (error) {
    recordError(error)
    log.warn('Failed to inspect channel bindings on session archive', {
      sessionId,
      extension,
      error: String(error),
    })
  }
}
