import type { PluginAdminApi } from '../api.js'
import type { AdminContext, AdminPageState } from '../types.js'
import { safeMessage } from './model.js'

export type CatalogPublish = (update: (state: AdminPageState) => AdminPageState) => void

export function resetCommunityCatalog(state: AdminPageState, context: AdminContext): AdminPageState {
  return {
    ...state,
    context,
    community: undefined,
    communityVersion: undefined,
    communityReadFailed: false,
    communityRefresh: { kind: 'idle' },
  }
}

/** Catalog and background discovery share one controller-owned publication fence. */
export class CatalogReads {
  #generation = 0
  #communityGeneration = 0
  #communityPending: { generation: number; read: Promise<void> } | undefined
  #communityRefreshPending: { generation: number; read: Promise<void> } | undefined
  #latest: { api: PluginAdminApi; query: string; readAt: number } | undefined
  #reading: number | undefined

  invalidate(keepResult = false): boolean {
    const interrupted = this.#reading === this.#generation
    this.#generation++
    this.#communityPending = undefined
    this.#communityRefreshPending = undefined
    if (!keepResult) this.#latest = undefined
    return interrupted
  }

  stale(api: PluginAdminApi | undefined, query: string): boolean {
    return (
      !this.#latest ||
      this.#latest.api !== api ||
      this.#latest.query !== query ||
      Date.now() - this.#latest.readAt >= 30_000
    )
  }

  async catalog(
    api: PluginAdminApi,
    query: string,
    cursor: string | undefined,
    current: () => boolean,
    publish: CatalogPublish,
  ) {
    const generation = ++this.#generation
    const communityGeneration = ++this.#communityGeneration
    const valid = () => generation === this.#generation && current()
    this.#reading = generation
    publish((state) => ({ ...state, loading: true, error: undefined }))
    try {
      const page = await api.catalog(query, cursor)
      if (valid()) {
        this.#latest = { api, query, readAt: Date.now() }
        publish((state) => ({
          ...state,
          catalog: cursor ? [...state.catalog, ...page.items] : page.items,
          catalogCollections: page.collections,
          ...(communityGeneration === this.#communityGeneration
            ? {
                community: page.community,
                communityVersion: page.communityVersion,
                communityReadFailed: false,
                ...(state.communityRefresh?.kind === 'refreshing'
                  ? { communityRefresh: { kind: 'idle' as const } }
                  : {}),
              }
            : {}),
          nextCursor: page.nextCursor,
          loading: false,
          connection: 'connected',
        }))
      }
    } catch (error) {
      if (valid()) {
        this.#latest = undefined
        publish((state) => ({
          ...state,
          loading: false,
          error: safeMessage(error),
          connection: 'offline',
          ...(communityGeneration === this.#communityGeneration &&
          state.communityRefresh?.kind === 'refreshing'
            ? { communityRefresh: { kind: 'idle' as const } }
            : {}),
        }))
      }
    } finally {
      if (this.#reading === generation) this.#reading = undefined
    }
  }

  community(api: PluginAdminApi, current: () => boolean, publish: CatalogPublish): Promise<void> {
    if (this.#communityRefreshPending?.generation === this.#generation)
      return this.#communityRefreshPending.read
    if (this.#communityPending?.generation === this.#generation) return this.#communityPending.read
    const generation = this.#generation
    const communityGeneration = ++this.#communityGeneration
    const valid = () =>
      generation === this.#generation && communityGeneration === this.#communityGeneration && current()
    const pending = (async () => {
      try {
        const page = await api.catalog()
        if (valid())
          publish((state) => ({
            ...state,
            community: page.community,
            communityVersion: page.communityVersion,
            communityReadFailed: false,
          }))
      } catch {
        if (valid()) {
          this.#latest = undefined
          publish((state) => ({ ...state, communityReadFailed: true }))
        }
      } finally {
        if (this.#communityPending?.generation === generation) this.#communityPending = undefined
      }
    })()
    this.#communityPending = { generation, read: pending }
    return pending
  }

  refreshCommunityNow(api: PluginAdminApi, current: () => boolean, publish: CatalogPublish): Promise<void> {
    if (this.#communityRefreshPending?.generation === this.#generation)
      return this.#communityRefreshPending.read
    const generation = this.#generation
    const communityGeneration = ++this.#communityGeneration
    const valid = () =>
      generation === this.#generation && communityGeneration === this.#communityGeneration && current()
    publish((state) => ({ ...state, communityRefresh: { kind: 'refreshing' } }))
    const pending = (async () => {
      try {
        const page = await api.refreshCatalog()
        if (valid())
          publish((state) => ({
            ...state,
            community: page.community,
            communityVersion: page.communityVersion,
            communityReadFailed: false,
            communityRefresh:
              page.community?.state === 'failed'
                ? { kind: 'failed', error: page.community.error ?? 'network' }
                : { kind: 'idle' },
          }))
      } catch {
        if (valid())
          publish((state) => ({
            ...state,
            communityRefresh: { kind: 'failed', error: 'request-failed' },
          }))
      } finally {
        if (this.#communityRefreshPending?.generation === generation)
          this.#communityRefreshPending = undefined
      }
    })()
    this.#communityRefreshPending = { generation, read: pending }
    return pending
  }
}
