import type { InstalledChannelSummary, PackageInstalledDescriptor } from '@agnes/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ChannelAvailability, ChannelOverview, Provider } from './channel-types.js'
import type { HomePageData } from './host.js'

export const CHANNELS_CHANGED = 'agnes-channels-changed'
export const PLUGINS_INVALIDATED = 'agnes:plugins-invalidated'
export const DECISIONS_CHANGED = 'agnes:decisions-changed'

export type ChannelProvider = Provider

export type ChannelsAvailabilityState = {
  available: boolean
  loading: boolean
  installedChannels: InstalledChannelSummary[]
  providers: ChannelProvider[]
  refresh: () => void
}

function installedSummaryFromPackage(item: PackageInstalledDescriptor): InstalledChannelSummary | undefined {
  const isChannel =
    item.provides?.includes('channel') === true ||
    item.declaredCapabilities?.managedServices?.some(
      (service) => service.id === 'channel' && service.scope === 'profile',
    ) === true
  if (!isChannel) return undefined
  const state: InstalledChannelSummary['state'] = !item.trusted
    ? 'untrusted'
    : item.desired !== 'enabled'
      ? 'disabled'
      : item.actual === 'failed'
        ? 'failed'
        : 'active'
  const displayName = item.metadata?.displayName
  return {
    packageId: item.id,
    state,
    ...(displayName ? { displayName } : {}),
  }
}

function mergeInstalledChannels(
  fromCatalog: readonly InstalledChannelSummary[],
  fromPackages?: readonly PackageInstalledDescriptor[],
): InstalledChannelSummary[] {
  if (!fromPackages?.length) return [...fromCatalog]
  const byId = new Map<string, InstalledChannelSummary>()
  for (const entry of fromCatalog) byId.set(entry.packageId, entry)
  for (const pkg of fromPackages) {
    if (byId.has(pkg.id)) continue
    const summary = installedSummaryFromPackage(pkg)
    if (summary) byId.set(summary.packageId, summary)
  }
  return [...byId.values()].sort((a, b) => a.packageId.localeCompare(b.packageId))
}

/**
 * Lightweight channel availability probe for progressive disclosure (Plugins tab bar and
 * conversation header capsule). Subscribes to plugin/channel invalidation events with zero polling.
 */
export function useChannelsAvailable(
  data: Pick<HomePageData, 'call' | 'channelCall'> | undefined,
  installed?: readonly PackageInstalledDescriptor[],
): ChannelsAvailabilityState {
  const [providers, setProviders] = useState<ChannelProvider[]>([])
  const [catalogInstalled, setCatalogInstalled] = useState<InstalledChannelSummary[]>([])
  const [loading, setLoading] = useState(Boolean(data))
  const triggerRef = useRef<() => void>(() => {})

  useEffect(() => {
    if (!data) {
      setProviders([])
      setCatalogInstalled([])
      setLoading(false)
      return
    }
    let alive = true
    let epoch = 0
    let dirty = false
    let pending: Promise<void> | undefined
    const call = data.channelCall ?? data.call

    const read = () => {
      if (!alive || pending) return
      pending = Promise.resolve().then(async () => {
        try {
          if (!alive) return
          do {
            dirty = false
            const requested = epoch
            try {
              const value = await call<Partial<ChannelAvailability>>('channels.availability', {})
              if (alive && requested === epoch) {
                setProviders(Array.isArray(value?.providers) ? value.providers : [])
                setCatalogInstalled(Array.isArray(value?.installedChannels) ? value.installedChannels : [])
                setLoading(false)
              }
            } catch {
              if (alive && requested === epoch) setLoading(false)
            }
          } while (alive && dirty)
        } finally {
          pending = undefined
        }
      })
    }

    const invalidate = () => {
      epoch++
      dirty = true
      read()
    }

    triggerRef.current = invalidate
    setLoading(true)
    read()
    window.addEventListener(PLUGINS_INVALIDATED, invalidate)
    window.addEventListener(CHANNELS_CHANGED, invalidate)
    return () => {
      alive = false
      triggerRef.current = () => {}
      window.removeEventListener(PLUGINS_INVALIDATED, invalidate)
      window.removeEventListener(CHANNELS_CHANGED, invalidate)
    }
  }, [data])

  const installedChannels = useMemo(
    () => mergeInstalledChannels(catalogInstalled, installed),
    [catalogInstalled, installed],
  )
  const available = providers.length > 0 || installedChannels.length > 0
  const refresh = useCallback(() => triggerRef.current(), [])
  return { available, loading, installedChannels, providers, refresh }
}

/** Polls channel overview every 5s strictly while `active === true` (panel mounted or dialog open). */
export function useChannelOverview(data: Pick<HomePageData, 'call' | 'channelCall'>, active = true) {
  const [overview, setOverview] = useState<ChannelOverview>()
  const [error, setError] = useState(false)
  const triggerRef = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    if (!active) {
      triggerRef.current = async () => {}
      setOverview(undefined)
      setError(false)
      return
    }
    let alive = true
    let epoch = 0
    let dirty = false
    let pending: Promise<void> | undefined
    const call = data.channelCall ?? data.call

    const read = (): Promise<void> => {
      if (!alive) return Promise.resolve()
      if (pending) return pending
      pending = Promise.resolve().then(async () => {
        try {
          if (!alive) return
          do {
            dirty = false
            const requested = epoch
            try {
              const value = await call<ChannelOverview>('channels.overview', {})
              if (alive && requested === epoch) {
                setOverview(value)
                setError(false)
              }
            } catch {
              if (alive && requested === epoch) {
                setError(true)
              }
            }
          } while (alive && dirty)
        } finally {
          pending = undefined
        }
      })
      return pending
    }

    const invalidate = (): Promise<void> => {
      epoch++
      dirty = true
      return read()
    }

    const poll = () => {
      if (document.visibilityState !== 'hidden' && !pending) void read()
    }

    triggerRef.current = invalidate
    void read()
    const timer = setInterval(poll, 5000)
    window.addEventListener('focus', invalidate)
    window.addEventListener(CHANNELS_CHANGED, invalidate)
    window.addEventListener(PLUGINS_INVALIDATED, invalidate)
    return () => {
      alive = false
      epoch++
      triggerRef.current = async () => {}
      clearInterval(timer)
      window.removeEventListener('focus', invalidate)
      window.removeEventListener(CHANNELS_CHANGED, invalidate)
      window.removeEventListener(PLUGINS_INVALIDATED, invalidate)
    }
  }, [data, active])

  const refresh = useCallback(() => triggerRef.current(), [])
  return { overview, error, refresh }
}

/** Replays a pending channel operation automatically once daemon/UI reports a decision resolution. */
export function useApprovalAutoResume(
  active: boolean,
  decisionId: string | undefined,
  onResume: () => void,
): void {
  const latest = useRef(onResume)
  latest.current = onResume
  useEffect(() => {
    if (!active) return
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<{ decisionId?: unknown } | undefined>).detail
      if (typeof detail?.decisionId === 'string' && decisionId && detail.decisionId !== decisionId) return
      latest.current()
    }
    window.addEventListener(DECISIONS_CHANGED, handle)
    return () => window.removeEventListener(DECISIONS_CHANGED, handle)
  }, [active, decisionId])
}

export const channelsChanged = () => window.dispatchEvent(new Event(CHANNELS_CHANGED))

export const channelBindingCompleted = (extension: string) =>
  window.dispatchEvent(new CustomEvent(CHANNELS_CHANGED, { detail: extension }))
