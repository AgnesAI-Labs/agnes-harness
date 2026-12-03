import { CHANNELS_CHANGED, channelsChanged, PLUGINS_INVALIDATED } from '../pages/channel-model.js'
import { channelName } from '../pages/channel-name.js'
import type { ChannelAvailability, ChannelOverview } from '../pages/channel-types.js'
import {
  type AttachmentMode,
  type AttachmentVerbosity,
  normalizeMode,
  normalizeVerbosity,
  type SessionChannelBinding,
} from './session-channel-types.js'

export type { AttachmentMode, AttachmentVerbosity }

export type ChannelCaller = <T = unknown>(method: string, params: unknown) => Promise<T>

export type DraftChannelSelection = {
  extension: string
  instanceId: string
  targetId: string
  targetLabel: string
  mode: AttachmentMode
  verbosity: AttachmentVerbosity
  expectedVersion?: number
  commandId?: string
}

export type DraftChannelBindError = {
  message: string
  sessionId?: string
  commandId: string
}

export type DraftChannelSnapshot = Readonly<{
  workspace?: string
  selection?: DraftChannelSelection
  bindError?: DraftChannelBindError
}>

export type DraftChannelBridge = Readonly<{
  channelCall?: ChannelCaller
  prepareComposerSession?: () => Promise<{ id: string }>
  submitComposer?: () => void
}>

export type SessionBindingBadge = Readonly<{
  sessionId: string
  targetLabel: string
  providerName?: string
  mode: AttachmentMode
  verbosity: AttachmentVerbosity
  count: number
}>

export type ChannelBindingsSnapshot = Readonly<{
  available: boolean
  loaded: boolean
  bySession: Readonly<Record<string, SessionBindingBadge>>
}>

function createSimpleStore<T>(initial: T) {
  let state = initial
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  return {
    getSnapshot: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      if (Object.is(state, next)) return
      state = next
      emit()
    },
  }
}

const draftStore = createSimpleStore<DraftChannelSnapshot>({})

/** Subscribable store for draft pre-assembly channel selection and fail-closed bind recovery. */
export const draftChannelState = {
  subscribe: draftStore.subscribe,
  getSnapshot: draftStore.getSnapshot,
  setWorkspace(workspace: string | undefined): void {
    const current = draftStore.getSnapshot()
    if (current.workspace === workspace) return
    draftStore.set(workspace === undefined ? {} : { workspace })
  },
  resetForWorkspace(workspace: string | undefined): void {
    draftStore.set(workspace === undefined ? {} : { workspace })
  },
  select(selection: DraftChannelSelection): void {
    const current = draftStore.getSnapshot()
    draftStore.set({
      ...(current.workspace !== undefined ? { workspace: current.workspace } : {}),
      selection: { ...selection },
    })
  },
  updateSelection(
    patch: Partial<Pick<DraftChannelSelection, 'mode' | 'verbosity' | 'expectedVersion'>>,
  ): void {
    const current = draftStore.getSnapshot()
    if (!current.selection) return
    draftStore.set({
      ...current,
      selection: { ...current.selection, ...patch },
    })
  },
  setBindError(bindError: DraftChannelBindError): void {
    const current = draftStore.getSnapshot()
    draftStore.set({ ...current, bindError })
  },
  clear(): void {
    const current = draftStore.getSnapshot()
    if (!current.selection && !current.bindError) return
    draftStore.set(current.workspace !== undefined ? { workspace: current.workspace } : {})
  },
  reset(): void {
    draftStore.set({})
  },
}

const bridgeStore = createSimpleStore<DraftChannelBridge>({})

export const draftChannelBridge = {
  subscribe: bridgeStore.subscribe,
  getSnapshot: bridgeStore.getSnapshot,
}

export function getDraftChannelBridge(): DraftChannelBridge {
  return bridgeStore.getSnapshot()
}

export function registerDraftChannelBridge(partial: DraftChannelBridge): () => void {
  const current = bridgeStore.getSnapshot()
  const next: DraftChannelBridge = { ...current, ...partial }
  bridgeStore.set(next)
  return () => {
    const latest = bridgeStore.getSnapshot()
    const cleaned: Record<string, unknown> = { ...latest }
    for (const [key, value] of Object.entries(partial)) {
      if (cleaned[key] === value) delete cleaned[key]
    }
    bridgeStore.set(cleaned as DraftChannelBridge)
  }
}

export function retryDraftChannelBindAndSend(): void {
  bridgeStore.getSnapshot().submitComposer?.()
}

export function sendDraftLocallyOnly(): void {
  draftChannelState.clear()
  bridgeStore.getSnapshot().submitComposer?.()
}

export function cancelDraftChannelBindError(): void {
  draftChannelState.clear()
}

/**
 * Fail-closed atomic bind executed after `session.new` and before the first user prompt is sent.
 * Preserves the draft selection and records a stable `commandId` + `sessionId` on failure so Retry
 * reuses the created session without creating duplicate sessions.
 */
export async function bindPendingDraftChannel(input: {
  sessionId: string
  createdInThisSubmit: boolean
  channelCall?: ChannelCaller | undefined
}): Promise<boolean> {
  const { selection, bindError } = draftChannelState.getSnapshot()
  if (!selection) return false
  if (!input.createdInThisSubmit && bindError?.sessionId !== input.sessionId) return false
  const caller = input.channelCall ?? getDraftChannelBridge().channelCall
  const commandId = bindError?.commandId ?? selection.commandId ?? crypto.randomUUID()
  if (!caller) {
    const failure = new Error('Channel operation unavailable')
    draftChannelState.setBindError({ message: failure.message, sessionId: input.sessionId, commandId })
    throw failure
  }
  try {
    await caller('channels.sessionBind', {
      sessionId: input.sessionId,
      extension: selection.extension,
      instanceId: selection.instanceId,
      targetId: selection.targetId,
      mode: selection.mode,
      verbosity: selection.verbosity,
      expectedVersion: selection.expectedVersion ?? 0,
      commandId,
    })
    draftChannelState.clear()
    channelsChanged()
    return true
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : String(error)
    draftChannelState.setBindError({ message, sessionId: input.sessionId, commandId })
    throw error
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
        if (binding.state !== 'active') continue
        const existing = bySession[binding.sessionId]
        if (existing) {
          bySession[binding.sessionId] = { ...existing, count: existing.count + 1 }
        } else {
          bySession[binding.sessionId] = {
            sessionId: binding.sessionId,
            targetLabel: binding.label || binding.targetId,
            providerName,
            mode: normalizeMode(binding.mode),
            verbosity: normalizeVerbosity(binding.verbosity),
            count: 1,
          }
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
    const caller = bridgeStore.getSnapshot().channelCall
    if (!caller) {
      if (snapshot.available || snapshot.loaded) update(EMPTY_BINDINGS)
      return
    }
    if (inflight) {
      dirty = true
      return
    }
    inflight = Promise.resolve()
      .then(async () => {
        do {
          dirty = false
          const mine = epoch
          const activeCaller = bridgeStore.getSnapshot().channelCall
          if (!activeCaller) {
            update(EMPTY_BINDINGS)
            return
          }
          try {
            const avail = await activeCaller<Partial<ChannelAvailability>>('channels.availability', {})
            if (mine !== epoch) continue
            const providers = Array.isArray(avail?.providers) ? avail.providers : []
            const installed = Array.isArray(avail?.installedChannels) ? avail.installedChannels : []
            const available = providers.length > 0 || installed.length > 0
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
            if (mine === epoch) update({ available: false, loaded: true, bySession: {} })
          }
        } while (dirty && listeners.size > 0)
      })
      .finally(() => {
        inflight = undefined
      })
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
    lastCaller = bridgeStore.getSnapshot().channelCall
    unwatchBridge = bridgeStore.subscribe(() => {
      const nextCaller = bridgeStore.getSnapshot().channelCall
      if (nextCaller === lastCaller) return
      lastCaller = nextCaller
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
    syncSession(sessionId: string, bindings: readonly SessionChannelBinding[]): void {
      const active = bindings.filter((item) => item.state === 'active')
      const nextBySession = { ...snapshot.bySession }
      const primary = active[0]
      if (!primary) {
        if (!(sessionId in nextBySession)) return
        delete nextBySession[sessionId]
      } else {
        nextBySession[sessionId] = {
          sessionId,
          targetLabel: primary.label,
          providerName: primary.providerName,
          mode: primary.mode,
          verbosity: primary.verbosity,
          count: active.length,
        }
      }
      update({ ...snapshot, available: true, loaded: true, bySession: nextBySession })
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

/** Test helper: clears draft selection, bind errors, bridge registrations, and cached sidebar bindings. */
export function resetDraftChannelRuntime(): void {
  draftChannelState.reset()
  bridgeStore.set({})
  channelBindingsStore.reset()
}
