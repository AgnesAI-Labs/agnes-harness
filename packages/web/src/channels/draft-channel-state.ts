import type { ComposerDraftCarry } from '../composer-drafts.js'
import { CHANNELS_CHANGED, channelsChanged, PLUGINS_INVALIDATED } from '../pages/channel-model.js'
import { channelName } from '../pages/channel-name.js'
import type { ChannelAvailability, ChannelOverview } from '../pages/channel-types.js'
import {
  clearChannelRecovery,
  readChannelRecovery,
  resetChannelRecoveryForTests,
  saveChannelRecovery,
} from './draft-channel-recovery.js'
import {
  type AttachmentMode,
  type AttachmentVerbosity,
  normalizeMode,
  normalizeSessionChannels,
  normalizeVerbosity,
  type SessionChannelBinding,
  type SessionChannelsListResponse,
} from './session-channel-types.js'

export type { AttachmentMode, AttachmentVerbosity }

export type ChannelCaller = <T = unknown>(method: string, params: unknown) => Promise<T>

export type DraftChannelBindMode = 'submit' | 'create-now'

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
  commandId?: string
  mode: DraftChannelBindMode
  outcomeUnknown?: true
  journalOutcomeUnknown?: true
}

export type DraftChannelSnapshot = Readonly<{
  workspace?: string
  selection?: DraftChannelSelection
  pendingSessionId?: string
  bindError?: DraftChannelBindError
  bindInFlight?: boolean
  bindInFlightSessionId?: string
  activeDraftBindSessionIds?: readonly string[]
  liveBindSessionId?: string
}>

export type DraftChannelBridge = Readonly<{
  channelCall?: ChannelCaller
  prepareComposerSession?: (options?: { carryDraft?: ComposerDraftCarry }) => Promise<{ id: string }>
  continueInLocalDraft?: (sessionId: string) => void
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

const DETERMINISTIC_BIND_REFUSALS = new Set([
  'SEMANTIC_REJECTED',
  'ID_CONFLICT',
  'SESSION_ARCHIVED',
  'OVERLOADED',
  'CAPABILITY_DENIED',
  'INVALID_REQUEST',
])

function errorRefusalCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const nested = (error as { data?: { code?: unknown } }).data?.code
  return typeof nested === 'string' ? nested : undefined
}

const draftStore = createSimpleStore<DraftChannelSnapshot>({})
let draftEpoch = 0
let bindInFlightToken: object | undefined
const activeLiveBinds: Array<{ sessionId: string }> = []
const activeDraftBinds: Array<{ sessionId: string; token: object }> = []
let inflightBind:
  | {
      sessionId: string
      epoch: number
      promise: Promise<boolean>
    }
  | undefined

function currentLiveBindSessionId(): string | undefined {
  return activeLiveBinds.at(-1)?.sessionId
}

function currentActiveDraftBindSessionIds(): readonly string[] | undefined {
  if (activeDraftBinds.length === 0) return undefined
  const unique: string[] = []
  for (const entry of activeDraftBinds) {
    if (!unique.includes(entry.sessionId)) unique.push(entry.sessionId)
  }
  return unique
}

function withActiveBinds(next: DraftChannelSnapshot): DraftChannelSnapshot {
  const liveBindSessionId = currentLiveBindSessionId()
  const activeDraftBindSessionIds = currentActiveDraftBindSessionIds()
  return {
    ...next,
    ...(liveBindSessionId !== undefined ? { liveBindSessionId } : {}),
    ...(activeDraftBindSessionIds !== undefined ? { activeDraftBindSessionIds } : {}),
  }
}

function syncActiveBindsSnapshot(): void {
  const current = draftStore.getSnapshot()
  const { activeDraftBindSessionIds: _prevDraft, liveBindSessionId: _prevLive, ...rest } = current
  draftStore.set(withActiveBinds(rest))
}

function beginBindInFlight(sessionId: string): object {
  const token = {}
  bindInFlightToken = token
  activeDraftBinds.push({ sessionId, token })
  const current = draftStore.getSnapshot()
  const { activeDraftBindSessionIds: _prevDraft, liveBindSessionId: _prevLive, ...rest } = current
  draftStore.set(
    withActiveBinds({
      ...rest,
      bindInFlight: true,
      bindInFlightSessionId: sessionId,
    }),
  )
  return token
}

function clearBindInFlight(token: object): void {
  const idx = activeDraftBinds.findIndex((entry) => entry.token === token)
  const removed = idx !== -1
  if (removed) activeDraftBinds.splice(idx, 1)
  const isCurrentToken = bindInFlightToken === token
  if (isCurrentToken) bindInFlightToken = undefined
  if (!removed && !isCurrentToken) return
  const current = draftStore.getSnapshot()
  const { activeDraftBindSessionIds: _prevDraft, liveBindSessionId: _prevLive, ...base } = current
  if (isCurrentToken) {
    const { bindInFlight: _inFlight, bindInFlightSessionId: _sessionId, ...rest } = base
    draftStore.set(withActiveBinds(rest))
    return
  }
  draftStore.set(withActiveBinds(base))
}

/** Subscribable store for draft pre-assembly channel selection and fail-closed bind recovery. */
export const draftChannelState = {
  subscribe: draftStore.subscribe,
  getSnapshot: draftStore.getSnapshot,
  epoch(): number {
    return draftEpoch
  },
  beginSessionBind(sessionId: string): () => void {
    const entry = { sessionId }
    activeLiveBinds.push(entry)
    syncActiveBindsSnapshot()
    let released = false
    return () => {
      if (released) return
      released = true
      const idx = activeLiveBinds.indexOf(entry)
      if (idx !== -1) {
        activeLiveBinds.splice(idx, 1)
        syncActiveBindsSnapshot()
      }
    }
  },
  isSessionBindInFlight(sessionId?: string): boolean {
    if (!sessionId) return activeLiveBinds.length > 0
    return activeLiveBinds.some((entry) => entry.sessionId === sessionId)
  },
  isDraftBindInFlight(sessionId?: string): boolean {
    if (!sessionId) return activeDraftBinds.length > 0
    return activeDraftBinds.some((entry) => entry.sessionId === sessionId)
  },
  hasPendingForSession(sessionId: string | undefined, createdInThisSubmit: boolean): boolean {
    const { selection, pendingSessionId, bindError } = draftStore.getSnapshot()
    if (!selection) return false
    if (createdInThisSubmit) return true
    if (!sessionId) return false
    return pendingSessionId === sessionId || bindError?.sessionId === sessionId
  },
  restoreForSession(sessionId: string): void {
    if (draftStore.getSnapshot().bindError?.sessionId === sessionId) return
    const restored = readChannelRecovery(sessionId)
    if (!restored) return
    draftEpoch++
    draftStore.set(withActiveBinds({ ...restored, pendingSessionId: sessionId }))
  },
  setWorkspace(workspace: string | undefined): void {
    const current = draftStore.getSnapshot()
    if (current.workspace === workspace) return
    draftEpoch++
    draftStore.set(withActiveBinds(workspace === undefined ? {} : { workspace }))
  },
  resetForWorkspace(workspace: string | undefined): void {
    draftEpoch++
    draftStore.set(withActiveBinds(workspace === undefined ? {} : { workspace }))
  },
  select(selection: DraftChannelSelection): void {
    draftEpoch++
    const current = draftStore.getSnapshot()
    draftStore.set(
      withActiveBinds({
        ...(current.workspace !== undefined ? { workspace: current.workspace } : {}),
        selection: { ...selection },
      }),
    )
  },
  updateSelection(
    patch: Partial<Pick<DraftChannelSelection, 'mode' | 'verbosity' | 'expectedVersion' | 'commandId'>>,
  ): void {
    const current = draftStore.getSnapshot()
    if (!current.selection) return
    const modeChanged = patch.mode !== undefined && patch.mode !== current.selection.mode
    const verbosityChanged = patch.verbosity !== undefined && patch.verbosity !== current.selection.verbosity
    const versionChanged =
      patch.expectedVersion !== undefined && patch.expectedVersion !== current.selection.expectedVersion
    const commandIdChanged = patch.commandId !== undefined && patch.commandId !== current.selection.commandId
    if (!(modeChanged || verbosityChanged || versionChanged || commandIdChanged)) return
    if (
      (current.bindInFlight ||
        (current.pendingSessionId && draftChannelState.isDraftBindInFlight(current.pendingSessionId)) ||
        current.bindError) &&
      !modeChanged &&
      !verbosityChanged &&
      versionChanged &&
      patch.commandId === undefined
    ) {
      return
    }
    const nextSelection: DraftChannelSelection = { ...current.selection }
    if (patch.mode !== undefined) nextSelection.mode = patch.mode
    if (patch.verbosity !== undefined) nextSelection.verbosity = patch.verbosity
    if (patch.expectedVersion !== undefined) nextSelection.expectedVersion = patch.expectedVersion
    if (patch.commandId !== undefined) nextSelection.commandId = patch.commandId
    const paramsChanged = modeChanged || verbosityChanged || versionChanged
    let nextBindError = current.bindError
    if (paramsChanged) {
      if (patch.commandId === undefined) {
        delete nextSelection.commandId
        if (nextBindError?.commandId !== undefined) {
          const { commandId: _stale, ...rest } = nextBindError
          nextBindError = rest
        }
      } else if (nextBindError) {
        nextBindError = { ...nextBindError, commandId: patch.commandId }
      }
    }
    const userEdited = modeChanged || verbosityChanged
    if (userEdited) draftEpoch++
    draftStore.set({
      ...current,
      selection: nextSelection,
      ...(nextBindError ? { bindError: nextBindError } : {}),
    })
  },
  attachPendingSession(sessionId: string): void {
    const current = draftStore.getSnapshot()
    if (!current.selection || current.pendingSessionId === sessionId) return
    draftStore.set({ ...current, pendingSessionId: sessionId })
  },
  setBindError(bindError: DraftChannelBindError): void {
    const current = draftStore.getSnapshot()
    let nextSelection = current.selection
    if (bindError.commandId === undefined && nextSelection?.commandId !== undefined) {
      const { commandId: _refused, ...rest } = nextSelection
      nextSelection = rest
    }
    draftStore.set({
      ...current,
      ...(nextSelection ? { selection: nextSelection } : {}),
      bindError,
    })
  },
  clear(): void {
    draftEpoch++
    const current = draftStore.getSnapshot()
    if (
      !current.selection &&
      !current.bindError &&
      !current.pendingSessionId &&
      !current.bindInFlight &&
      current.bindInFlightSessionId === undefined
    ) {
      return
    }
    draftStore.set(withActiveBinds(current.workspace !== undefined ? { workspace: current.workspace } : {}))
  },
  reset(): void {
    draftEpoch++
    inflightBind = undefined
    bindInFlightToken = undefined
    activeLiveBinds.length = 0
    activeDraftBinds.length = 0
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
  const { bindError, bindInFlight, pendingSessionId } = draftChannelState.getSnapshot()
  if (bindInFlight) return
  const targetSessionId = bindError?.sessionId ?? pendingSessionId
  if (
    targetSessionId &&
    (draftChannelState.isSessionBindInFlight(targetSessionId) ||
      draftChannelState.isDraftBindInFlight(targetSessionId))
  ) {
    return
  }
  if (bindError?.mode === 'create-now' && bindError.sessionId) {
    void bindPendingDraftChannel({
      sessionId: bindError.sessionId,
      createdInThisSubmit: false,
      mode: 'create-now',
    }).catch(() => undefined)
    return
  }
  bridgeStore.getSnapshot().submitComposer?.()
}

export function sendDraftLocallyOnly(): void {
  if (draftChannelState.getSnapshot().bindError?.outcomeUnknown) return
  draftChannelState.clear()
  bridgeStore.getSnapshot().submitComposer?.()
}

export function continueChannelDraftLocally(): void {
  const error = draftChannelState.getSnapshot().bindError
  if (error?.outcomeUnknown && error.sessionId) {
    bridgeStore.getSnapshot().continueInLocalDraft?.(error.sessionId)
  }
}

export function cancelDraftChannelBindError(): void {
  if (draftChannelState.getSnapshot().bindError?.outcomeUnknown) return
  draftChannelState.clear()
}

async function refreshDraftBindVersion(
  caller: ChannelCaller,
  sessionId: string,
  selection: DraftChannelSelection,
  currentVersion: number,
  currentCommandId: string,
  startEpoch: number,
  journalOutcomeUnknown: boolean,
): Promise<{ alreadyBound: boolean; expectedVersion: number; commandId: string }> {
  const list = await caller<SessionChannelsListResponse>('channels.sessionList', { sessionId })
  const instances = normalizeSessionChannels(list, [], false)
  const matched = instances.find(
    (item) => item.extension === selection.extension && item.id === selection.instanceId,
  )
  if (!matched) {
    return { alreadyBound: false, expectedVersion: currentVersion, commandId: currentCommandId }
  }
  if (
    matched.bindings.some(
      (binding) =>
        binding.targetId === selection.targetId &&
        binding.state === 'active' &&
        (binding.mode ?? 'sync') === selection.mode &&
        (selection.mode !== 'sync' || (binding.verbosity ?? 'concise') === selection.verbosity),
    )
  ) {
    return { alreadyBound: true, expectedVersion: matched.version, commandId: currentCommandId }
  }
  const target = matched.targets.find((item) => item.id === selection.targetId)
  if (target?.unavailable) {
    throw new Error('Channel target is already bound to another session')
  }
  if (
    matched.version !== currentVersion ||
    (journalOutcomeUnknown && target?.confirmed && !matched.bindings.length)
  ) {
    const nextCommandId = crypto.randomUUID()
    if (draftChannelState.epoch() === startEpoch) {
      draftChannelState.updateSelection({ expectedVersion: matched.version, commandId: nextCommandId })
    }
    return { alreadyBound: false, expectedVersion: matched.version, commandId: nextCommandId }
  }
  return { alreadyBound: false, expectedVersion: currentVersion, commandId: currentCommandId }
}

function shouldClearConfirmedDraft(
  startEpoch: number,
  sessionId: string,
  selection: DraftChannelSelection,
): boolean {
  if (draftChannelState.epoch() === startEpoch) return true
  const current = draftChannelState.getSnapshot()
  return Boolean(
    (current.bindInFlightSessionId === sessionId ||
      current.pendingSessionId === sessionId ||
      current.bindError?.sessionId === sessionId) &&
      current.selection?.extension === selection.extension &&
      current.selection?.instanceId === selection.instanceId &&
      current.selection?.targetId === selection.targetId,
  )
}

/**
 * Fail-closed atomic bind executed after `session.new` and before the first user prompt is sent.
 * Preserves the draft selection and records a stable `commandId` + `sessionId` on failure so Retry
 * reuses the created session without creating duplicate sessions.
 */
export async function bindPendingDraftChannel(input: {
  sessionId: string
  createdInThisSubmit: boolean
  mode?: DraftChannelBindMode | undefined
  channelCall?: ChannelCaller | undefined
}): Promise<boolean> {
  const startEpoch = draftChannelState.epoch()
  if (inflightBind && inflightBind.sessionId === input.sessionId && inflightBind.epoch === startEpoch) {
    return inflightBind.promise
  }
  const { selection, pendingSessionId, bindError: rawBindError } = draftChannelState.getSnapshot()
  if (!selection) return false
  const bindError =
    rawBindError && (!rawBindError.sessionId || rawBindError.sessionId === input.sessionId)
      ? rawBindError
      : undefined
  if (
    !input.createdInThisSubmit &&
    pendingSessionId !== input.sessionId &&
    bindError?.sessionId !== input.sessionId
  ) {
    return false
  }
  if (
    draftChannelState.isSessionBindInFlight(input.sessionId) ||
    draftChannelState.isDraftBindInFlight(input.sessionId)
  ) {
    throw new Error('Channel binding already in progress')
  }
  const mode: DraftChannelBindMode = input.mode ?? bindError?.mode ?? 'submit'
  const caller = input.channelCall ?? getDraftChannelBridge().channelCall
  let expectedVersion = selection.expectedVersion ?? 0
  let commandId = bindError?.commandId ?? selection.commandId ?? crypto.randomUUID()
  if (selection.commandId !== commandId && draftChannelState.epoch() === startEpoch) {
    draftChannelState.updateSelection({ commandId })
  }
  if (!caller) {
    const failure = new Error('Channel operation unavailable')
    if (draftChannelState.epoch() === startEpoch) {
      draftChannelState.setBindError({
        message: failure.message,
        sessionId: input.sessionId,
        commandId,
        mode,
        ...(bindError?.outcomeUnknown ? { outcomeUnknown: true } : {}),
        ...(bindError?.journalOutcomeUnknown ? { journalOutcomeUnknown: true } : {}),
      })
    }
    throw failure
  }
  let settled = false
  const entry: NonNullable<typeof inflightBind> = {
    sessionId: input.sessionId,
    epoch: startEpoch,
    promise: undefined as unknown as Promise<boolean>,
  }
  const inFlightToken = beginBindInFlight(input.sessionId)
  const promise = (async (): Promise<boolean> => {
    let dispatched = false
    try {
      if (bindError) {
        const refreshed = await refreshDraftBindVersion(
          caller,
          input.sessionId,
          selection,
          expectedVersion,
          commandId,
          startEpoch,
          bindError.journalOutcomeUnknown === true,
        )
        if (draftChannelState.epoch() !== startEpoch) {
          throw new Error('Draft channel binding cancelled')
        }
        if (refreshed.alreadyBound) {
          clearChannelRecovery(input.sessionId)
          if (shouldClearConfirmedDraft(startEpoch, input.sessionId, selection)) {
            draftChannelState.clear()
          }
          channelsChanged()
          return true
        }
        expectedVersion = refreshed.expectedVersion
        commandId = refreshed.commandId
      }
      dispatched = true
      saveChannelRecovery(
        input.sessionId,
        { ...selection, expectedVersion, commandId },
        {
          message: '',
          sessionId: input.sessionId,
          commandId,
          mode,
          outcomeUnknown: true,
        },
      )
      await caller('channels.sessionBind', {
        sessionId: input.sessionId,
        extension: selection.extension,
        instanceId: selection.instanceId,
        targetId: selection.targetId,
        mode: selection.mode,
        verbosity: selection.verbosity,
        expectedVersion,
        commandId,
      })
      clearChannelRecovery(input.sessionId)
      if (shouldClearConfirmedDraft(startEpoch, input.sessionId, selection)) {
        draftChannelState.clear()
      }
      channelsChanged()
      return true
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : String(error)
      const code = errorRefusalCode(error)
      const refused = code !== undefined && DETERMINISTIC_BIND_REFUSALS.has(code)
      const next: DraftChannelBindError = {
        message,
        sessionId: input.sessionId,
        mode,
        ...(!refused ? { commandId } : {}),
        ...(bindError?.outcomeUnknown || (dispatched && !refused) ? { outcomeUnknown: true } : {}),
        ...(code === 'OUTCOME_UNKNOWN' || (!dispatched && bindError?.journalOutcomeUnknown)
          ? { journalOutcomeUnknown: true }
          : {}),
      }
      if (next.outcomeUnknown) {
        saveChannelRecovery(input.sessionId, { ...selection, expectedVersion }, next)
      } else if (dispatched) {
        clearChannelRecovery(input.sessionId)
      }
      if (draftChannelState.epoch() === startEpoch) draftChannelState.setBindError(next)
      throw error
    } finally {
      settled = true
      if (inflightBind === entry) {
        inflightBind = undefined
      }
      clearBindInFlight(inFlightToken)
    }
  })()
  entry.promise = promise
  if (!settled) {
    inflightBind = entry
  }
  return promise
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
    const current = Promise.resolve().then(async () => {
      try {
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
  resetChannelRecoveryForTests()
  bridgeStore.set({})
  channelBindingsStore.reset()
}
