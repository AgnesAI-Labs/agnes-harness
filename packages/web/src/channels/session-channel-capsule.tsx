import type { SessionService } from '@agnes/web-client'
import { Banner, Button, Icon, Popover, useDocumentLanguage } from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ComposerDraftCarry } from '../composer-drafts.js'
import { channelDialogState, closeChannelDialog, openChannelDialog } from '../pages/channel-dialog-state.js'
import { CHANNELS_CHANGED, channelsChanged, useChannelsAvailable } from '../pages/channel-model.js'
import type { ChannelOverview } from '../pages/channel-types.js'
import type { HomePageData } from '../pages/host.js'
import { channelText } from './channel-locale.js'
import {
  bindPendingDraftChannel,
  cancelDraftChannelBindError,
  channelBindingsStore,
  continueChannelDraftLocally,
  type DraftChannelSnapshot,
  draftChannelBridge,
  draftChannelState,
  retryDraftChannelBindAndSend,
  sendDraftLocallyOnly,
} from './draft-channel-state.js'
import { SessionChannelPopoverContent } from './session-channel-popover.js'
import {
  type AttachmentMode,
  type AttachmentVerbosity,
  flattenBindings,
  modeStatusKey,
  normalizeDraftInstances,
  normalizeSessionChannels,
  type SessionChannelBinding,
  type SessionChannelCapabilities,
  type SessionChannelInstance,
  type SessionChannelsListResponse,
} from './session-channel-types.js'

const NO_SUBSCRIBE = () => () => undefined
const NO_SESSION = (): string | undefined => undefined
const DETERMINISTIC_BIND_REFUSALS = new Set([
  'SEMANTIC_REJECTED',
  'ID_CONFLICT',
  'CAPABILITY_DENIED',
  'INVALID_REQUEST',
])

function isDraftBindInFlightForSession(
  snapshot: DraftChannelSnapshot,
  sessionId: string | undefined,
): boolean {
  if (
    sessionId &&
    (snapshot.activeDraftBindSessionIds?.includes(sessionId) ||
      draftChannelState.isDraftBindInFlight(sessionId))
  ) {
    return true
  }
  const inFlightSession =
    snapshot.bindInFlightSessionId ?? snapshot.pendingSessionId ?? snapshot.bindError?.sessionId
  return Boolean(snapshot.bindInFlight && (!sessionId || !inFlightSession || inFlightSession === sessionId))
}

function errorRefusalCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string') return direct
  const nested = (error as { data?: { code?: unknown } }).data?.code
  return typeof nested === 'string' ? nested : undefined
}

export interface SessionChannelCapsuleProps {
  sessionId: string | undefined
  data?: Pick<HomePageData, 'call' | 'channelCall'> | undefined
  workspace?: string | undefined
  prepareComposerSession?:
    | ((options?: { carryDraft?: ComposerDraftCarry }) => Promise<{ id: string }>)
    | undefined
  wrapAsDraftHeader?: boolean | undefined
}

function useChannelData(explicit?: Pick<HomePageData, 'call' | 'channelCall'>) {
  const bridge = useSyncExternalStore(draftChannelBridge.subscribe, draftChannelBridge.getSnapshot)
  return useMemo(() => {
    if (explicit) return explicit
    if (!bridge.channelCall) return undefined
    return { call: bridge.channelCall, channelCall: bridge.channelCall }
  }, [explicit, bridge.channelCall])
}

function formatLiveCapsuleLabel(
  bindings: readonly SessionChannelBinding[],
  hasError: boolean,
  lang: 'en' | 'zh-CN',
): string | undefined {
  if (hasError) return channelText('channel.capsule.status.error', undefined, lang)
  const primary = bindings.find((item) => item.state === 'active') ?? bindings[0]
  if (!primary) return undefined
  const status =
    primary.state === 'waiting'
      ? channelText('channel.capsule.status.waiting', undefined, lang)
      : primary.state === 'pending'
        ? channelText('channel.capsule.status.pending', undefined, lang)
        : channelText(modeStatusKey(primary.mode), undefined, lang)
  const extra = bindings.length > 1 ? ` +${bindings.length - 1}` : ''
  return `${primary.label} · ${status}${extra}`
}

/**
 * Conversation-header channel capsule with zero DOM footprint and zero RPCs when no channel
 * package is installed. Handles both live session attachments and draft pre-assembly.
 */
export function SessionChannelCapsule({
  sessionId,
  data: explicitData,
  workspace: explicitWorkspace,
  prepareComposerSession: explicitPrepare,
  wrapAsDraftHeader = false,
}: SessionChannelCapsuleProps) {
  const language = useDocumentLanguage()
  const zh = language === 'zh-CN'
  const lang = zh ? 'zh-CN' : 'en'
  const data = useChannelData(explicitData)
  const bridge = useSyncExternalStore(draftChannelBridge.subscribe, draftChannelBridge.getSnapshot)
  const draft = useSyncExternalStore(draftChannelState.subscribe, draftChannelState.getSnapshot)
  const availability = useChannelsAvailable(data)

  const [open, setOpen] = useState(false)
  const [instances, setInstances] = useState<SessionChannelInstance[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const alive = useRef(true)
  const busyRef = useRef(false)
  const requestSeq = useRef(0)
  const bindCommandId = useRef<{ key: string; commandId: string }>()

  const effectiveWorkspace = explicitWorkspace ?? draft.workspace
  const prepareSession = explicitPrepare ?? bridge.prepareComposerSession
  const channelCall = data?.channelCall ?? data?.call
  const isDraft = !sessionId

  const refresh = useCallback(async () => {
    if (!availability.available || !channelCall) return
    const seq = ++requestSeq.current
    setLoading(true)
    setError('')
    try {
      if (sessionId) {
        const res = await channelCall<SessionChannelsListResponse>('channels.sessionList', { sessionId })
        if (!alive.current || seq !== requestSeq.current) return
        const normalized = normalizeSessionChannels(res, availability.providers, zh)
        setInstances(normalized)
        channelBindingsStore.syncSession(sessionId, flattenBindings(normalized))
      } else {
        const overview = await channelCall<ChannelOverview>('channels.overview', {})
        if (!alive.current || seq !== requestSeq.current) return
        setInstances(normalizeDraftInstances(overview, effectiveWorkspace, zh))
      }
    } catch {
      if (alive.current && seq === requestSeq.current) {
        setError(channelText('channel.popover.loadError', undefined, lang))
      }
    } finally {
      if (alive.current && seq === requestSeq.current) setLoading(false)
    }
  }, [availability.available, availability.providers, channelCall, effectiveWorkspace, lang, sessionId, zh])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(
    () => () => {
      if (sessionId && channelDialogState.getSnapshot()?.sessionQr?.sessionId === sessionId) {
        closeChannelDialog()
      }
    },
    [sessionId],
  )

  useEffect(() => {
    if (!availability.available || !channelCall) {
      setInstances([])
      setError('')
      return
    }
    if (sessionId || open) void refresh()
    const onChanged = () => {
      if (sessionId || open) void refresh()
    }
    window.addEventListener(CHANNELS_CHANGED, onChanged)
    return () => window.removeEventListener(CHANNELS_CHANGED, onChanged)
  }, [availability.available, channelCall, open, refresh, sessionId])

  if (!availability.available) return null

  const bindings = flattenBindings(instances)
  const qrProvider = availability.providers.find(
    (provider) => provider.manifest.id === 'wechat' && provider.manifest.auth?.sessionBinding === true,
  )
  const hasBindError = Boolean(
    draft.bindError && (isDraft || !draft.bindError.sessionId || draft.bindError.sessionId === sessionId),
  )
  const bindOutcomeUnknown = hasBindError && draft.bindError?.outcomeUnknown === true
  const hasPendingDraft = Boolean(draft.selection && (isDraft || draft.pendingSessionId === sessionId))
  const effectiveBusy =
    busy ||
    isDraftBindInFlightForSession(draft, sessionId) ||
    Boolean(
      sessionId &&
        (draft.liveBindSessionId === sessionId || draftChannelState.isSessionBindInFlight(sessionId)),
    )
  const liveLabel = !isDraft ? formatLiveCapsuleLabel(bindings, hasBindError, lang) : undefined
  const draftLabel =
    hasPendingDraft && draft.selection
      ? `${draft.selection.targetLabel} · ${channelText('channel.capsule.status.pending', undefined, lang)}`
      : undefined
  const summaryLabel = liveLabel ?? draftLabel
  const pillState = hasBindError ? 'error' : liveLabel ? 'bound' : draftLabel ? 'pending' : 'unbound'

  const handleAttach = async (input: {
    instance: SessionChannelInstance
    targetId: string
    targetLabel: string
    mode: AttachmentMode
    verbosity: AttachmentVerbosity
  }) => {
    if (sessionId) draftChannelState.restoreForSession(sessionId)
    const recovery = draftChannelState.getSnapshot().bindError
    if (
      busyRef.current ||
      (recovery?.sessionId === sessionId && recovery?.outcomeUnknown) ||
      isDraftBindInFlightForSession(draftChannelState.getSnapshot(), sessionId) ||
      draftChannelState.isSessionBindInFlight(sessionId) ||
      !sessionId ||
      !channelCall
    ) {
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    const releaseLiveBind = draftChannelState.beginSessionBind(sessionId)
    const key = `${sessionId}:${input.instance.extension}:${input.instance.id}:${input.targetId}:${input.instance.version}:${input.mode}:${input.verbosity}`
    if (bindCommandId.current?.key !== key) {
      bindCommandId.current = { key, commandId: crypto.randomUUID() }
    }
    try {
      await channelCall('channels.sessionBind', {
        sessionId,
        extension: input.instance.extension,
        instanceId: input.instance.id,
        targetId: input.targetId,
        mode: input.mode,
        verbosity: input.verbosity,
        expectedVersion: input.instance.version,
        commandId: bindCommandId.current.commandId,
      })
      bindCommandId.current = undefined
      const currentDraft = draftChannelState.getSnapshot()
      if (currentDraft.bindError?.sessionId === sessionId || currentDraft.pendingSessionId === sessionId) {
        draftChannelState.clear()
      }
      channelsChanged()
      await refresh()
    } catch (err) {
      const code = errorRefusalCode(err)
      if (code && DETERMINISTIC_BIND_REFUSALS.has(code)) {
        bindCommandId.current = undefined
      }
      if (alive.current) setError(channelText('channel.popover.mutateError', undefined, lang))
    } finally {
      releaseLiveBind()
      busyRef.current = false
      if (alive.current) setBusy(false)
    }
  }

  const handleUpdateBinding = async (
    binding: SessionChannelBinding,
    patch: {
      mode?: AttachmentMode
      verbosity?: AttachmentVerbosity
      capabilities?: Partial<SessionChannelCapabilities>
    },
  ) => {
    if (
      busyRef.current ||
      isDraftBindInFlightForSession(draftChannelState.getSnapshot(), sessionId) ||
      draftChannelState.isSessionBindInFlight(sessionId) ||
      !sessionId ||
      !channelCall
    ) {
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    const releaseLiveBind = draftChannelState.beginSessionBind(sessionId)
    try {
      await channelCall('channels.sessionUpdate', {
        sessionId,
        extension: binding.extension,
        instanceId: binding.instanceId,
        targetId: binding.targetId,
        ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
        ...(patch.verbosity !== undefined ? { verbosity: patch.verbosity } : {}),
        ...(patch.capabilities !== undefined ? { capabilities: patch.capabilities } : {}),
        expectedVersion: binding.version,
        commandId: crypto.randomUUID(),
      })
      channelsChanged()
      await refresh()
    } catch {
      if (alive.current) setError(channelText('channel.popover.mutateError', undefined, lang))
    } finally {
      releaseLiveBind()
      busyRef.current = false
      if (alive.current) setBusy(false)
    }
  }

  const handleUnbind = async (binding: SessionChannelBinding) => {
    if (
      busyRef.current ||
      isDraftBindInFlightForSession(draftChannelState.getSnapshot(), sessionId) ||
      draftChannelState.isSessionBindInFlight(sessionId) ||
      !sessionId ||
      !channelCall
    ) {
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    const releaseLiveBind = draftChannelState.beginSessionBind(sessionId)
    try {
      await channelCall('channels.sessionUnbind', {
        sessionId,
        extension: binding.extension,
        instanceId: binding.instanceId,
        targetId: binding.targetId,
        expectedVersion: binding.version,
        commandId: crypto.randomUUID(),
      })
      channelsChanged()
      await refresh()
    } catch {
      if (alive.current) setError(channelText('channel.popover.mutateError', undefined, lang))
    } finally {
      releaseLiveBind()
      busyRef.current = false
      if (alive.current) setBusy(false)
    }
  }

  const handleCreateNow = async () => {
    if (
      busyRef.current ||
      isDraftBindInFlightForSession(draftChannelState.getSnapshot(), sessionId) ||
      !prepareSession ||
      !draft.selection ||
      !channelCall
    ) {
      return
    }
    busyRef.current = true
    setBusy(true)
    setError('')
    try {
      const created = await prepareSession({ carryDraft: 'move' })
      await bindPendingDraftChannel({
        sessionId: created.id,
        createdInThisSubmit: true,
        mode: 'create-now',
        channelCall,
      })
      if (alive.current) setOpen(false)
    } catch {
      if (alive.current) setError(channelText('channel.popover.mutateError', undefined, lang))
    } finally {
      busyRef.current = false
      if (alive.current) setBusy(false)
    }
  }

  const capsule = (
    <Popover
      open={open}
      trigger="click"
      placement="bottomRight"
      onOpenChange={(next) => {
        setOpen(next)
        if (next) void refresh()
      }}
      content={
        <SessionChannelPopoverContent
          mode={isDraft ? 'draft' : 'live'}
          instances={instances}
          draftSelection={hasPendingDraft ? draft.selection : undefined}
          hasBindError={hasBindError}
          bindOutcomeUnknown={bindOutcomeUnknown}
          loading={loading}
          busy={effectiveBusy}
          error={error}
          zh={zh}
          onRefresh={() => void refresh()}
          onAttach={(input) => void handleAttach(input)}
          onUpdateBinding={(binding, patch) => void handleUpdateBinding(binding, patch)}
          onUnbind={(binding) => void handleUnbind(binding)}
          onSelectDraft={draftChannelState.select}
          onUpdateDraft={draftChannelState.updateSelection}
          onClearDraft={cancelDraftChannelBindError}
          onCreateNow={isDraft && prepareSession ? () => void handleCreateNow() : undefined}
          onLinkWeChat={
            sessionId && qrProvider
              ? () => {
                  setOpen(false)
                  openChannelDialog({ sessionQr: { sessionId, extension: qrProvider.extension } })
                }
              : undefined
          }
          onClose={() => setOpen(false)}
        />
      }
    >
      <Button
        size="small"
        appearance="ghost"
        className="channel-capsule-btn"
        data-testid="session-channel-capsule"
        data-channel-state={pillState}
        aria-busy={effectiveBusy || undefined}
        aria-expanded={open}
        aria-label={
          summaryLabel
            ? channelText('channel.capsule.ariaBound', { summary: summaryLabel }, lang)
            : channelText('channel.capsule.ariaUnbound', undefined, lang)
        }
      >
        <Icon name="message-square" size={16} />
        <span>{summaryLabel ?? channelText('channel.capsule.unbound', undefined, lang)}</span>
      </Button>
    </Popover>
  )

  if (wrapAsDraftHeader) {
    return (
      <header
        className="conversation-session-header conversation-session-header--draft"
        data-agnes-conversation-header="draft"
      >
        {capsule}
      </header>
    )
  }
  return capsule
}

/** Renders the channel capsule header while drafting a new conversation (zero DOM when channels unavailable). */
export function DraftConversationHeader({ session }: { session?: SessionService | undefined }) {
  const sessionId = useSyncExternalStore(
    session ? session.subscribe : NO_SUBSCRIBE,
    session ? session.getSnapshot : NO_SESSION,
  )
  if (sessionId) return null
  return <SessionChannelCapsule sessionId={undefined} wrapAsDraftHeader={true} />
}

/**
 * Explicit fail-closed recovery banner shown whenever atomic channel binding rejects on first draft
 * submission or "Create & start syncing now". Gated to the active session so errors never leak.
 */
export function DraftChannelBindBanner(props: {
  session?: SessionService | undefined
  sessionId?: string | undefined
}) {
  const language = useDocumentLanguage()
  const lang = language === 'zh-CN' ? 'zh-CN' : 'en'
  const { session } = props
  const subscribedSessionId = useSyncExternalStore(
    session ? session.subscribe : NO_SUBSCRIBE,
    session ? session.getSnapshot : NO_SESSION,
  )
  const draft = useSyncExternalStore(draftChannelState.subscribe, draftChannelState.getSnapshot)
  const { selection, bindError } = draft
  const [retryingSessionId, setRetryingSessionId] = useState<string | undefined>(undefined)
  const retryingSessionRef = useRef<string | undefined>(undefined)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  if (!bindError) return null
  const hasSessionScope = session !== undefined || Object.hasOwn(props, 'sessionId')
  const activeSessionId = props.sessionId ?? subscribedSessionId
  if (hasSessionScope && bindError.sessionId && bindError.sessionId !== activeSessionId) {
    return null
  }

  const target = selection?.targetLabel ?? selection?.targetId ?? ''
  const isCreateNow = bindError.mode === 'create-now'
  const outcomeUnknown = bindError.outcomeUnknown === true
  const title = isCreateNow ? 'channel.bindError.createNow.title' : 'channel.bindError.title'
  const body = isCreateNow ? 'channel.bindError.createNow.body' : 'channel.bindError.body'
  const bannerSessionId = activeSessionId ?? bindError.sessionId
  const liveBindBusy = Boolean(
    bannerSessionId &&
      (draft.liveBindSessionId === bannerSessionId ||
        draftChannelState.isSessionBindInFlight(bannerSessionId)),
  )
  const isRetrying =
    Boolean(bannerSessionId && retryingSessionId === bannerSessionId) ||
    isDraftBindInFlightForSession(draft, bannerSessionId) ||
    liveBindBusy
  const isBannerBusyNow = () => {
    const latest = draftChannelState.getSnapshot()
    const targetSession = activeSessionId ?? latest.bindError?.sessionId
    return (
      Boolean(
        targetSession &&
          (retryingSessionId === targetSession || retryingSessionRef.current === targetSession),
      ) ||
      isDraftBindInFlightForSession(latest, targetSession) ||
      Boolean(targetSession && draftChannelState.isSessionBindInFlight(targetSession))
    )
  }
  const handleRetry = () => {
    if (isBannerBusyNow()) return
    if (isCreateNow) {
      const retrySessionId = bindError.sessionId
      if (!retrySessionId) return
      retryingSessionRef.current = retrySessionId
      setRetryingSessionId(retrySessionId)
      void bindPendingDraftChannel({
        sessionId: retrySessionId,
        createdInThisSubmit: false,
        mode: 'create-now',
      })
        .catch(() => undefined)
        .finally(() => {
          if (retryingSessionRef.current === retrySessionId) {
            retryingSessionRef.current = undefined
          }
          if (aliveRef.current) {
            setRetryingSessionId((current) => (current === retrySessionId ? undefined : current))
          }
        })
      return
    }
    retryDraftChannelBindAndSend()
  }

  return (
    <Banner
      tone="error"
      className="channel-bind-banner"
      data-testid="draft-channel-bind-error"
      action={
        <div className="channel-bind-banner-actions">
          <Button
            size="small"
            appearance="primary"
            data-testid="draft-channel-retry"
            loading={isRetrying}
            disabled={isRetrying}
            onClick={handleRetry}
          >
            {channelText(
              isCreateNow ? 'channel.bindError.createNow.retry' : 'channel.bindError.retry',
              undefined,
              lang,
            )}
          </Button>
          {!isCreateNow && (
            <Button
              size="small"
              data-testid="draft-channel-send-local"
              disabled={isRetrying || outcomeUnknown}
              onClick={() => {
                if (!isBannerBusyNow()) sendDraftLocallyOnly()
              }}
            >
              {channelText('channel.bindError.sendLocal', undefined, lang)}
            </Button>
          )}
          {outcomeUnknown && (
            <Button
              size="small"
              data-testid="draft-channel-new-local-draft"
              disabled={isRetrying}
              onClick={() => {
                if (!isBannerBusyNow()) continueChannelDraftLocally()
              }}
            >
              {channelText('channel.bindError.unknown.newDraft', undefined, lang)}
            </Button>
          )}
          <Button
            size="small"
            appearance="ghost"
            data-testid="draft-channel-cancel"
            disabled={isRetrying || outcomeUnknown}
            onClick={() => {
              if (!isBannerBusyNow()) cancelDraftChannelBindError()
            }}
          >
            {channelText(
              isCreateNow ? 'channel.bindError.createNow.dismiss' : 'channel.bindError.cancel',
              undefined,
              lang,
            )}
          </Button>
        </div>
      }
    >
      <strong>
        {channelText(outcomeUnknown ? 'channel.bindError.unknown.title' : title, undefined, lang)}
      </strong>{' '}
      <span>{channelText(outcomeUnknown ? 'channel.bindError.unknown.body' : body, { target }, lang)}</span>
      {bindError.message ? <span className="channel-bind-banner-detail"> ({bindError.message})</span> : null}
    </Banner>
  )
}
