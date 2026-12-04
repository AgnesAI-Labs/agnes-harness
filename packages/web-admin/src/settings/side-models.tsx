import type { ConfigAccount, ConfigAccountInput, ConfigModel, ConfigSnapshot } from '@agnes/protocol'
import { CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import {
  Button,
  createDocumentLocaleSource,
  EmptyState,
  ExpandTrack,
  Icon,
  preserveRouteParams,
  SettingsGroup,
  SettingsSubpage,
  SIDE_MODEL_PAGE_IDS,
  SUBPAGE_CLOSE_EVENT,
  setSettingsSideModelPage,
  UiLocaleProvider,
  useSettingsSubpages,
  useUiText,
} from '@agnes/web-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { captureRequest, useRequestScope } from './async-request.js'
import { configurationField } from './dialog.js'
import { SideModelEditor } from './side-models/editor.js'
import { SideModelList } from './side-models/list.js'
import {
  type AdapterPreset,
  accountIdFor,
  type EditorDraft,
  endpointOk,
  failureCode,
  isSideProvider,
  KIND_PROVIDERS,
  MODEL_ID,
  presetsFor,
  readModels,
  type SideModelKind,
  type SideModelsClient,
  type SideModelsCredentials,
  type SideProviderId,
  savedDraft,
  VOICE_LIMITS,
  type VoiceError,
  voiceModels,
  voiceRows,
} from './side-models/model.js'
import { SIDE_MODELS_NAMESPACE, sideModelsCatalog } from './side-models-locale.js'

export type { SideModelsClient, SideModelsCredentials } from './side-models/model.js'

type PanelProps = {
  /** Decision models on the model page (the default), voice models on the voice page. */
  kind?: SideModelKind
  client: SideModelsClient
  configuration: ConfigSnapshot | undefined
  canSave: boolean
  onSaved(snapshot: ConfigSnapshot): Promise<void> | void
  credentials?: SideModelsCredentials
}

export function SideModelsPanel({ credentials, ...props }: PanelProps) {
  const [locale] = useState(() => createDocumentLocaleSource({ [SIDE_MODELS_NAMESPACE]: sideModelsCatalog }))
  const [store] = useState(() => credentials ?? new CredentialsApi())
  useEffect(() => () => locale.dispose(), [locale])
  return (
    <UiLocaleProvider source={locale.source}>
      <SideModels {...props} credentials={store} />
    </UiLocaleProvider>
  )
}

/** Mount helper for the settings controller's renderRegion, mirroring modelSlotsPanel. */
export function sideModelsPanel(props: PanelProps) {
  return <SideModelsPanel {...props} />
}

const closePage = (page: HTMLElement | undefined) =>
  page?.dispatchEvent(new CustomEvent(SUBPAGE_CLOSE_EVENT, { bubbles: true }))

const VOICE_SUBPAGE_IDS = { edit: 'voice-account', add: 'add-voice-model' } as const

function readSideAccountParam(): string | undefined {
  if (typeof window === 'undefined') return undefined
  const value = new URL(window.location.href).searchParams.get('account')?.trim()
  return value || undefined
}

function syncSideAccountParam(accountId: string | undefined): void {
  if (typeof window === 'undefined') return
  try {
    const url = new URL(window.location.href)
    const current = url.searchParams.get('account') ?? undefined
    if (current === accountId) return
    if (accountId) url.searchParams.set('account', accountId)
    else url.searchParams.delete('account')
    history.replaceState(history.state, '', preserveRouteParams(url))
  } catch {
    // Ignore history restrictions in non-standard environments.
  }
}

/**
 * The side-model list and its editor. Inside the settings dialog the editor is a pushed page of the
 * model pane (`SIDE_MODEL_PAGE_IDS`): this panel renders it into the page the pane lends, and
 * leaving that page by Back or the browser drops the draft. Without that pane it opens below the list.
 */
function SideModels({
  kind = 'decision',
  client,
  configuration,
  canSave,
  onSaved,
  credentials,
}: Omit<PanelProps, 'credentials'> & { credentials: SideModelsCredentials }) {
  const { t, locale } = useUiText(SIDE_MODELS_NAMESPACE, sideModelsCatalog)
  const zh = locale.toLowerCase().startsWith('zh')
  const subpages = useSettingsSubpages()
  const voicePaged = kind === 'voice' && subpages.available
  const lifetime = useRequestScope(client, canSave)
  const editorEpoch = useRef(0)
  const capture = () => {
    const request = captureRequest(lifetime)
    const epoch = editorEpoch.current
    return () => request.isCurrent() && epoch === editorEpoch.current
  }
  const providers = KIND_PROVIDERS[kind]
  const accounts = (configuration?.accounts ?? []).filter(
    (row) => isSideProvider(row.providerId) && providers.includes(row.providerId),
  )
  const [draft, setDraft] = useState<EditorDraft>()
  /** The settings page the editor is on, and whether it was opened onto one. */
  const [page, setPage] = useState<HTMLElement>()
  const [paged, setPaged] = useState(false)
  const [removing, setRemoving] = useState<string>()
  const [copied, setCopied] = useState<string>()
  const [tested, setTested] = useState<{ accountId: string; key: string }>()
  const copyTimers = useRef<number[]>([])
  useEffect(() => {
    const timers = copyTimers.current
    return () => {
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [])
  const copyRoute = async ({ accountId, route }: ConfigAccount) => {
    const board = navigator.clipboard
    if (!board) return
    const current = capture()
    await board.writeText(route)
    if (!current()) return
    setCopied(accountId)
    copyTimers.current.push(
      window.setTimeout(() => setCopied((current) => (current === accountId ? undefined : current)), 2000),
    )
  }
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: scope changes retire pending callbacks and reset their UI state.
  useEffect(() => {
    setBusy(false)
    setStatus('')
  }, [client, canSave])
  const [fieldError, setFieldError] = useState<'baseUrl' | 'credentialRef' | VoiceError>()
  const saved = draft && !draft.isNew ? accounts.find((row) => row.accountId === draft.accountId) : undefined
  const endpointChanged =
    !!draft && !draft.isNew && saved?.baseUrl.replace(/\/$/, '') !== draft.baseUrl.replace(/\/$/, '')
  const [testState, setTestState] = useState('')
  const [options, setOptions] = useState<readonly { id: string; label: string }[]>([])
  const reusableAccountOptions =
    kind === 'media'
      ? (configuration?.accounts ?? [])
          .filter(
            (row) =>
              row.enabled &&
              row.credentialConfigured &&
              row.authType !== 'oauth' &&
              !isSideProvider(row.providerId),
          )
          .map((row) => ({
            id: `account://${row.accountId}`,
            label: `${document.documentElement.lang.toLowerCase().startsWith('zh') ? '复用已有账号' : 'Reuse account'} · ${row.label}`,
            baseUrl: row.baseUrl,
          }))
      : []
  const credentialOptions = [...reusableAccountOptions.map(({ id, label }) => ({ id, label })), ...options]
  const editorOpen = draft !== undefined
  useEffect(() => {
    // Credentials are needed only by the editor; reading the store while the hidden settings
    // panel mounts adds a slow control-plane request to every conversation startup.
    if (!editorOpen) return
    let cancelled = false
    void credentials.list().then(
      (items) => {
        if (!cancelled) setOptions(items)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [credentials, editorOpen])

  const revision = configuration?.revision ?? 0
  const takenIds = new Set((configuration?.accounts ?? []).map((row) => row.accountId))
  const resetMessages = useCallback(() => {
    setStatus('')
    setFieldError(undefined)
    setTestState('')
  }, [])
  /** What a preset fills in: its label, endpoint and models. The credential is the user's to pick. */
  const presetFields = (preset: AdapterPreset) => ({
    providerId: preset.provider,
    presetId: preset.id,
    label: t(preset.labelKey),
    baseUrl: preset.baseUrl,
    models: preset.models(),
  })
  const addDraft = (provider: SideProviderId = providers[0] as SideProviderId): EditorDraft => {
    const preset = presetsFor(provider)[0] as AdapterPreset
    return {
      accountId: '',
      isNew: true,
      fallbackId: `side-${crypto.randomUUID().slice(0, 8)}`,
      credentialRef: '',
      ...presetFields(preset),
    }
  }
  const editorTriggerRef = useRef<HTMLElement | null>(null)
  const editorReturnSelectorRef = useRef<string | null>(null)
  const wasEditorOpenRef = useRef(false)
  useEffect(() => {
    const wasOpen = wasEditorOpenRef.current
    wasEditorOpenRef.current = editorOpen
    if (!wasOpen || editorOpen) return
    const trigger = editorTriggerRef.current
    const selector = editorReturnSelectorRef.current
    editorTriggerRef.current = null
    editorReturnSelectorRef.current = null
    if (trigger?.isConnected && !trigger.closest('[hidden]')) {
      trigger.focus({ preventScroll: true })
      return
    }
    if (selector) {
      const found = document.querySelector<HTMLElement>(selector)
      if (found && !found.closest('[hidden]')) found.focus({ preventScroll: true })
    }
  }, [editorOpen])
  /** Expand the editor inline inside the card so adding or editing never pushes away the model page. */
  const show = (next: EditorDraft) => {
    const active = document.activeElement
    editorTriggerRef.current = active instanceof HTMLElement ? active : null
    const testId = active instanceof HTMLElement ? active.getAttribute('data-testid') : null
    editorReturnSelectorRef.current = testId
      ? `[data-testid="${testId.replace(/["\\]/g, '\\$&')}"]`
      : '[data-testid="side-model-add"]'
    editorEpoch.current++
    setBusy(false)
    resetMessages()
    setRemoving(undefined)
    setPaged(false)
    setDraft(next)
    if (voicePaged) {
      setPaged(true)
      subpages.open(next.isNew ? VOICE_SUBPAGE_IDS.add : VOICE_SUBPAGE_IDS.edit)
      if (!next.isNew) syncSideAccountParam(next.accountId)
      return
    }
    const decisionPaged = kind === 'decision' && subpages.stack.includes('decision-models')
    if (decisionPaged) {
      const id = next.isNew ? SIDE_MODEL_PAGE_IDS.add : SIDE_MODEL_PAGE_IDS.edit
      const row = document.querySelector<HTMLButtonElement>(`[data-settings-drill="${id}"]`)
      setPaged(!!row)
      if (row && row.getAttribute('aria-expanded') !== 'true') row.click()
      if (row && !next.isNew) syncSideAccountParam(next.accountId)
    }
  }
  const openEdit = (account: ConfigAccount) => {
    const saved = savedDraft(account)
    if (saved) show(saved)
  }
  const closeEditor = () => {
    editorEpoch.current++
    setBusy(false)
    if (voicePaged) subpages.close()
    else closePage(page)
    setDraft(undefined)
  }

  // Keep Level 3 voice subpages synchronized with browser navigation, Back, and F5 deep-link reloads.
  const draftRef = useRef(draft)
  draftRef.current = draft
  const accountsRef = useRef(accounts)
  accountsRef.current = accounts
  const addDraftRef = useRef(addDraft)
  addDraftRef.current = addDraft
  const wasVoiceEditRef = useRef(false)
  const pendingAttachModeRef = useRef<'add' | 'edit'>()
  useEffect(() => {
    if (!voicePaged) return
    const top = subpages.stack.at(-1)
    if (top === VOICE_SUBPAGE_IDS.add) {
      if (wasVoiceEditRef.current) {
        wasVoiceEditRef.current = false
        syncSideAccountParam(undefined)
      }
      setPaged(true)
      if (!draftRef.current || !draftRef.current.isNew) {
        resetMessages()
        setDraft(addDraftRef.current())
      }
      return
    }
    if (top === VOICE_SUBPAGE_IDS.edit) {
      wasVoiceEditRef.current = true
      setPaged(true)
      const currentDraft = draftRef.current
      if (currentDraft && !currentDraft.isNew) {
        syncSideAccountParam(currentDraft.accountId)
        return
      }
      if (configuration === undefined) return
      const requestedId = readSideAccountParam()
      const matched = requestedId
        ? accountsRef.current.find((row) => row.accountId === requestedId)
        : accountsRef.current[0]
      if (matched) {
        const restored = savedDraft(matched)
        if (restored) {
          resetMessages()
          setDraft(restored)
          syncSideAccountParam(matched.accountId)
        }
      }
      return
    }
    if (wasVoiceEditRef.current) {
      wasVoiceEditRef.current = false
      if (top !== 'account' && top !== 'side-model' && top !== 'image-account' && top !== 'video-account') {
        syncSideAccountParam(undefined)
      }
    }
    if (draftRef.current) {
      editorEpoch.current++
      setBusy(false)
      setDraft(undefined)
    }
    setPaged(false)
  }, [voicePaged, subpages.stack, configuration, resetMessages])

  // The pane lends its page while it is open. A page opened by a link or by history has no draft:
  // the add page starts one, the edit page restores by `?account=<id>` once configuration is loaded.
  const attach = useRef<(node: HTMLElement, mode: 'add' | 'edit') => () => void>(() => () => {})
  attach.current = (node, mode) => {
    setPage(node)
    setPaged(true)
    pendingAttachModeRef.current = mode
    if (!draftRef.current) {
      if (mode === 'add') {
        syncSideAccountParam(undefined)
        resetMessages()
        setDraft(addDraft())
      } else if (configuration !== undefined) {
        const requestedId = readSideAccountParam()
        const matched = requestedId ? accounts.find((row) => row.accountId === requestedId) : undefined
        const restored = matched ? savedDraft(matched) : undefined
        if (restored) {
          resetMessages()
          setDraft(restored)
          syncSideAccountParam(restored.accountId)
        } else {
          queueMicrotask(() => closePage(node))
        }
      }
    }
    return () => {
      editorEpoch.current++
      pendingAttachModeRef.current = undefined
      setBusy(false)
      setPage((current) => (current === node ? undefined : current))
      setDraft(undefined)
      syncSideAccountParam(undefined)
    }
  }
  useEffect(() => {
    if (kind !== 'decision' || !page || pendingAttachModeRef.current !== 'edit') return
    if (draftRef.current || configuration === undefined) return
    const requestedId = readSideAccountParam()
    const matched = requestedId ? accountsRef.current.find((row) => row.accountId === requestedId) : undefined
    const restored = matched ? savedDraft(matched) : undefined
    if (restored) {
      resetMessages()
      setDraft(restored)
      syncSideAccountParam(restored.accountId)
    } else {
      queueMicrotask(() => closePage(page))
    }
  }, [kind, page, configuration, resetMessages])
  useEffect(() => {
    if (kind !== 'decision') return
    setSettingsSideModelPage({ attach: (node, mode) => attach.current(node, mode) })
    return () => setSettingsSideModelPage(undefined)
  }, [kind])

  const patch = (next: Partial<EditorDraft>) => {
    resetMessages()
    setDraft((current) => {
      if (!current) return current
      const changesSys1Endpoint =
        next.baseUrl !== undefined &&
        next.baseUrl !== current.baseUrl &&
        (current.providerId === 'agnes-sys1' || next.providerId === 'agnes-sys1')
      const reused =
        next.credentialRef && next.credentialRef.startsWith('account://')
          ? reusableAccountOptions.find((item) => item.id === next.credentialRef)
          : undefined
      return {
        ...current,
        ...next,
        ...(reused && next.baseUrl === undefined ? { baseUrl: reused.baseUrl } : {}),
        ...(changesSys1Endpoint ? { credentialRef: '' } : {}),
      }
    })
  }
  const valid = (current: EditorDraft): { models: ConfigModel[]; model?: string } | undefined => {
    if (current.label.trim() === '' || current.label.length > 128) return undefined
    if (!endpointOk(current.baseUrl)) {
      setFieldError('baseUrl')
      return undefined
    }
    if ((current.isNew || endpointChanged) && current.credentialRef === '') {
      setFieldError('credentialRef')
      return undefined
    }
    if (current.providerId === 'openai-audio') {
      const voice = voiceModels(current)
      if ('error' in voice) {
        setFieldError(voice.error)
        return undefined
      }
      return voice
    }
    if (current.providerId === 'agnes-media-image') {
      const mediaRows = current.models.map((row) => ({
        ...row,
        name: row.name.trim() || row.id.trim(),
        mediaCapabilities: row.mediaCapabilities?.length
          ? [...row.mediaCapabilities]
          : (['image'] as NonNullable<ConfigModel['mediaCapabilities']>),
      }))
      const models = readModels(mediaRows, VOICE_LIMITS)
      return models && { models }
    }
    const models = readModels(current.models)
    return models && { models }
  }

  const save = async () => {
    if (!draft || busy || !canSave) return
    const checked = valid(draft)
    if (!checked) {
      setStatus('side.invalid')
      return
    }
    const { models } = checked
    const selected =
      checked.model ??
      (saved && models.some((model) => model.id === saved.model) ? saved.model : (models[0]?.id ?? ''))
    const current = capture()
    setBusy(true)
    setStatus('')
    try {
      const result = await client.save({
        providerId: draft.providerId,
        accountId: draft.isNew ? accountIdFor(draft.label, takenIds, draft.fallbackId) : draft.accountId,
        label: draft.label.trim(),
        baseUrl: draft.baseUrl,
        ...(draft.credentialRef === '' ? {} : { credentialRef: draft.credentialRef }),
        model: selected,
        models,
        expectedRevision: revision,
      })
      if (!current()) return
      setStatus(result.effect === 'restart-required' ? 'side.savedRestart' : 'side.saved')
      closeEditor()
      await onSaved(result)
    } catch (error) {
      if (!current()) return
      if (failureCode(error) === 'CONFIG_REVISION_CONFLICT') {
        // The read model moved under the editor: reload it before letting anyone retry.
        const result = await client.get()
        if (!current()) return
        await onSaved(result)
        if (!current()) return
        setStatus('side.conflict')
        closeEditor()
      } else {
        const field = configurationField(error)
        setFieldError(
          field === 'baseUrl' || field === 'credentialRef'
            ? field
            : failureCode(error) === 'CONFIG_CREDENTIAL_REQUIRED'
              ? 'credentialRef'
              : undefined,
        )
        setStatus('side.failed')
      }
    } finally {
      if (current()) setBusy(false)
    }
  }

  /** The probe the daemon runs; `accountId` lets it use the saved credential. */
  const runTest = async (input: {
    providerId: string
    accountId?: string
    baseUrl: string
    credentialRef: string
    model: string
  }) => {
    const result = await client.test({
      providerId: input.providerId,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      baseUrl: input.baseUrl,
      ...(input.credentialRef === '' ? {} : { credentialRef: input.credentialRef }),
      model: input.model,
    })
    return result.verified ? 'side.testOk' : 'side.testFailed'
  }
  const testKey = (error: unknown) =>
    failureCode(error) === 'CONFIG_CREDENTIAL_REJECTED' ? 'side.testRejected' : 'side.testFailed'

  const probe = async () => {
    if (!draft || busy) return
    const rows = draft.providerId === 'openai-audio' ? voiceRows(draft.models) : draft.models
    const model = rows.find((row) => MODEL_ID.test(row.id))?.id
    if (!model) {
      setTestState('side.invalid')
      return
    }
    const current = capture()
    setBusy(true)
    setTestState('')
    try {
      const result = await runTest({
        providerId: draft.providerId,
        ...(draft.isNew ? {} : { accountId: draft.accountId }),
        baseUrl: draft.baseUrl,
        credentialRef: draft.credentialRef,
        model,
      })
      if (current()) setTestState(result)
    } catch (error) {
      if (!current()) return
      const field = configurationField(error)
      setFieldError(field === 'baseUrl' || field === 'credentialRef' ? field : undefined)
      setTestState(testKey(error))
    } finally {
      if (current()) setBusy(false)
    }
  }

  const testSaved = async (account: ConfigAccount) => {
    if (busy) return
    const current = capture()
    setBusy(true)
    setTested(undefined)
    try {
      const key = await runTest({
        providerId: account.providerId,
        accountId: account.accountId,
        baseUrl: account.baseUrl,
        credentialRef: '',
        model: account.model,
      })
      if (!current()) return
      setTested({ accountId: account.accountId, key })
    } catch (error) {
      if (!current()) return
      setTested({ accountId: account.accountId, key: testKey(error) })
    } finally {
      if (current()) setBusy(false)
    }
  }

  const act = async (accountId: string, action: ConfigAccountInput['action']) => {
    if (busy || !canSave) return
    const current = capture()
    setBusy(true)
    setStatus('')
    try {
      const result = await client.account({ accountId, action, expectedRevision: revision })
      if (!current()) return
      await onSaved(result)
      if (!current()) return
      setRemoving(undefined)
      setStatus('side.saved')
    } catch (error) {
      if (!current()) return
      if (failureCode(error) === 'CONFIG_REVISION_CONFLICT') {
        const result = await client.get()
        if (!current()) return
        await onSaved(result)
        if (!current()) return
        setStatus('side.conflict')
      } else {
        setStatus('side.failed')
      }
    } finally {
      if (current()) setBusy(false)
    }
  }

  const createCredential = async (label: string, value: string) => {
    if (busy || label === '' || value === '') return false
    const current = capture()
    setBusy(true)
    try {
      const item = await credentials.create(label, value)
      if (!current()) return false
      setOptions((current) => [...current, item])
      patch({ credentialRef: item.id })
      return true
    } catch {
      if (!current()) return false
      setStatus('side.failed')
      return false
    } finally {
      if (current()) setBusy(false)
    }
  }

  const ok = status === 'side.saved' || status === 'side.savedRestart'
  const statusLine = (
    <div className="capability-save">
      <span
        role={status && !ok ? 'alert' : 'status'}
        data-tone={ok ? 'success' : 'error'}
        data-testid={status ? 'side-models-status' : undefined}
      >
        {status ? t(status) : ''}
      </span>
    </div>
  )
  const editor = draft && (
    <SideModelEditor
      draft={draft}
      providers={providers}
      route={saved?.route ?? `account-${accountIdFor(draft.label, takenIds, draft.fallbackId)}`}
      canSave={canSave}
      busy={busy}
      fieldError={fieldError}
      endpointChanged={endpointChanged}
      options={credentialOptions}
      testState={testState}
      status={statusLine}
      onPatch={patch}
      onPreset={(preset) => patch(presetFields(preset))}
      onModels={(update) => {
        setStatus('')
        setFieldError((current) => (current?.startsWith('side.voice.') ? undefined : current))
        setDraft((current) => (current ? { ...current, models: update(current.models) } : current))
      }}
      onCreateCredential={createCredential}
      onProbe={() => void probe()}
      onCancel={closeEditor}
      onSave={() => void save()}
    />
  )
  return (
    <>
      <SideModelList
        kind={kind}
        accounts={accounts}
        canSave={canSave}
        busy={busy}
        editing={!!draft}
        removing={removing}
        copied={copied}
        tested={tested}
        status={statusLine}
        onAdd={() => show(addDraft())}
        onEdit={openEdit}
        onToggle={(account, next) => void act(account.accountId, next ? 'enable' : 'disable')}
        onCopy={(account) => void copyRoute(account)}
        onTest={(account) => void testSaved(account)}
        onRemove={(account) => setRemoving(account?.accountId)}
        onConfirmRemove={(account) => void act(account.accountId, 'remove')}
      >
        <ExpandTrack open={!paged && !!editor} id={`${kind}-editor-expand`}>
          {!paged && editor}
        </ExpandTrack>
      </SideModelList>
      {voicePaged ? (
        <>
          <SettingsSubpage id={VOICE_SUBPAGE_IDS.edit} title={zh ? '账户详情' : 'Account details'}>
            {draft && !draft.isNew
              ? editor
              : configuration !== undefined && (
                  <SettingsGroup className="side-models-empty">
                    <EmptyState
                      icon={<Icon name="mic" />}
                      title={zh ? '未找到对应的语音账户' : 'Voice account not found'}
                      description={
                        zh
                          ? '该账户可能已被删除，请返回列表重新选择。'
                          : 'This account may have been removed. Go back to pick another one.'
                      }
                    />
                    <div className="side-models-empty-actions">
                      <Button htmlType="button" appearance="ghost" onClick={() => subpages.back()}>
                        {zh ? '返回列表' : 'Back to list'}
                      </Button>
                    </div>
                  </SettingsGroup>
                )}
          </SettingsSubpage>
          <SettingsSubpage id={VOICE_SUBPAGE_IDS.add} title={zh ? '添加语音模型' : 'Add voice model'}>
            {draft?.isNew ? editor : null}
          </SettingsSubpage>
        </>
      ) : (
        paged && page && editor && createPortal(editor, page)
      )}
    </>
  )
}
