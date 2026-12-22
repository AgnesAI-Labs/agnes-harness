import type { SessionMeta } from '@agnes/protocol'
import { createExternalStore } from '@agnes/web-ui'
import { CHANNELS_CHANGED, PLUGINS_INVALIDATED } from '../pages/channel-model.js'
import { channelName } from '../pages/channel-name.js'
import type { ChannelAvailability, ChannelOverview } from '../pages/channel-types.js'

export type ChannelCaller = <T = unknown>(method: string, params: unknown) => Promise<T>

export type SessionBindingBadge = Readonly<{
  providerName: string
  icon?: string | undefined
  session?: SessionMeta | undefined
}>

type ChannelBindingsSnapshot = Readonly<{
  available: boolean
  loaded: boolean
  bySession: Readonly<Record<string, SessionBindingBadge>>
}>

const channelCaller = createExternalStore<ChannelCaller | undefined>(undefined)

export function registerChannelCaller(call: ChannelCaller): () => void {
  channelCaller.set(call)
  return () => {
    if (channelCaller.getSnapshot() === call) channelCaller.set(undefined)
  }
}

const EMPTY_BINDINGS: ChannelBindingsSnapshot = { available: false, loaded: false, bySession: {} }

function projectOverviewBadges(overview: ChannelOverview | undefined): Record<string, SessionBindingBadge> {
  const zh = typeof document !== 'undefined' && document.documentElement.lang === 'zh-CN'
  const bySession: Record<string, SessionBindingBadge> = {}
  for (const group of overview?.channels ?? []) {
    if (group.error) continue
    const providerName = channelName(group.provider.manifest, zh)
    for (const instance of group.instances) {
      for (const binding of instance.bindings) {
        if (binding.state !== 'active' && binding.state !== 'waiting') continue
        bySession[binding.sessionId] ??= {
          providerName,
          icon: group.provider.manifest.icon,
          session: binding.session,
        }
      }
    }
  }
  return bySession
}

function createChannelBindingsStore() {
  let snapshot: ChannelBindingsSnapshot = EMPTY_BINDINGS
  const listeners = new Set<() => void>()
  let epoch = 0
  let inflight: Promise<void> | undefined
  let dirty = false
  let unwatchBridge: (() => void) | undefined
  let lastCaller: ChannelCaller | undefined

  const emit = () => {
    for (const listener of listeners) listener()
  }
  const update = (next: ChannelBindingsSnapshot) => {
    snapshot = next
    emit()
  }

  const runRefresh = () => {
    const caller = channelCaller.getSnapshot()
    if (!caller) {
      if (snapshot.available || snapshot.loaded) update(EMPTY_BINDINGS)
      return
    }
    if (inflight) {
      dirty = true
      return
    }
    const current = Promise.resolve().then(async () => {
      try {
        do {
          dirty = false
          const mine = epoch
          const activeCaller = channelCaller.getSnapshot()
          if (!activeCaller) {
            update(EMPTY_BINDINGS)
            return
          }
          let available = snapshot.available
          try {
            const avail = await activeCaller<Partial<ChannelAvailability>>('channels.availability', {})
            if (mine !== epoch) continue
            const providers = Array.isArray(avail?.providers) ? avail.providers : []
            const installed = Array.isArray(avail?.installedChannels) ? avail.installedChannels : []
            available = providers.length > 0 || installed.length > 0
            if (!available) {
              update({ available: false, loaded: true, bySession: {} })
              continue
            }
            if (providers.length === 0) {
              update({ available: true, loaded: true, bySession: {} })
              continue
            }
            const overview = await activeCaller<ChannelOverview>('channels.overview', {})
            if (mine !== epoch) continue
            update({ available: true, loaded: true, bySession: projectOverviewBadges(overview) })
          } catch {
            if (mine === epoch) update({ ...snapshot, available, loaded: true })
          }
        } while (dirty && listeners.size > 0)
      } finally {
        if (inflight === current) inflight = undefined
      }
    })
    inflight = current
  }

  const invalidate = () => {
    epoch++
    dirty = true
    if (listeners.size > 0) runRefresh()
  }

  const attachEvents = () => {
    if (typeof window !== 'undefined') {
      window.addEventListener(CHANNELS_CHANGED, invalidate)
      window.addEventListener(PLUGINS_INVALIDATED, invalidate)
    }
    lastCaller = channelCaller.getSnapshot()
    unwatchBridge = channelCaller.subscribe(() => {
      const nextCaller = channelCaller.getSnapshot()
      if (nextCaller === lastCaller) return
      lastCaller = nextCaller
      update(EMPTY_BINDINGS)
      invalidate()
    })
  }

  const detachEvents = () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(CHANNELS_CHANGED, invalidate)
      window.removeEventListener(PLUGINS_INVALIDATED, invalidate)
    }
    unwatchBridge?.()
    unwatchBridge = undefined
  }

  return {
    getSnapshot: () => snapshot,
    async hasBinding(id: string): Promise<boolean> {
      if (snapshot.bySession[id]) return true
      if (!/^channel:[a-f0-9]{32}$/.test(id)) return false
      const caller = channelCaller.getSnapshot()
      if (!caller) return false
      // A newly paired robot can be ready before the sidebar has refreshed its badges.
      const overview = await caller<ChannelOverview>('channels.overview', {})
      return overview.channels.some((group) =>
        group.instances.some((instance) => instance.bindings.some((binding) => binding.sessionId === id)),
      )
    },
    forgetSession(id: string): void {
      if (!snapshot.bySession[id]) return
      const bySession = { ...snapshot.bySession }
      delete bySession[id]
      update({ ...snapshot, bySession })
      invalidate()
    },
    subscribe(listener: () => void): () => void {
      const first = listeners.size === 0
      listeners.add(listener)
      if (first) {
        attachEvents()
        runRefresh()
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0) detachEvents()
      }
    },
    reset(): void {
      epoch++
      dirty = false
      inflight = undefined
      lastCaller = undefined
      update(EMPTY_BINDINGS)
    },
  }
}

export const channelBindingsStore = createChannelBindingsStore()

export function resetChannelBindingsRuntime(): void {
  channelCaller.set(undefined)
  channelBindingsStore.reset()
}
