import type { ConfigAccount, ConfigAccountInput, ConfigSnapshot, MediaKind } from '@agnes/protocol'
import {
  Banner,
  Button,
  EmptyState,
  Field,
  Icon,
  Menu,
  ModelFieldSelect,
  preserveRouteParams,
  reportSuccess,
  SettingsBlock,
  SettingsDrill,
  SettingsGroup,
  SettingsInfo,
  SettingsSubpage,
  SettingsTag,
  StateSwitch,
  useSettingsSubpages,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MediaAccountEditor } from './media-account-editor.js'
import { ModelSlotsPending, type ModelSlotsState, modelSlotsSettings } from './model-slots.js'
import { failureCode, type SideModelsClient, type SideModelsCredentials } from './side-models/model.js'

const BUILTIN_IMAGE_MODEL_HINTS = new Set([
  'black-forest-labs/flux-3-image',
  'black-forest-labs/flux-3-image-klein',
  'black-forest-labs/flux.2-flex',
  'black-forest-labs/flux.2-klein-4b',
  'black-forest-labs/flux.2-max',
  'black-forest-labs/flux.2-pro',
  'bytedance-seed/seedream-4.5',
  'bytedance-seed/seedream-5-0-flash',
  'bytedance-seed/seedream-5-0-lite',
  'bytedance-seed/seedream-5-0-pro',
  'bytedance-seed/seedream-5-5',
  'google/gemini-2.5-flash-image',
  'google/gemini-3-pro-image',
  'google/gemini-3-pro-image-preview',
  'google/gemini-3.1-flash-image',
  'google/gemini-3.1-flash-image-preview',
  'google/gemini-3.1-flash-lite-image',
  'google/gemini-nano-banana-2.1',
  'openai/gpt-5-image',
  'openai/gpt-5-image-mini',
  'openai/gpt-5.4-image-2',
  'openai/gpt-image-1',
  'openai/gpt-image-1-mini',
  'openai/gpt-image-2',
  'qwen/qwen-image-2.1-pro',
  'qwen/qwen-image-2.1-turbo',
  'qwen/qwen-image-3',
  'qwen/qwen-image-3-pro',
  'gpt-image-1',
  'gpt-image-1-mini',
  'gpt-image-2',
  'dall-e-3',
  'gemini-2.5-flash-image',
  'gemini-3-pro-image',
  'gemini-3.1-flash-image',
])

const BUILTIN_VIDEO_MODEL_HINTS = new Set([
  'sora-2',
  'sora-2-pro',
  'agnes-video-2.5',
  'agnes-video-2.5-flash',
])

const SUBPAGE_IDS = {
  image: { list: 'image-models', detail: 'image-account', add: 'add-image-model' },
  video: { list: 'video-models', detail: 'video-account', add: 'add-video-model' },
} as const

type MediaOption = Readonly<{
  route: string
  model: string
  label: string
  group: 'existing' | 'dedicated'
}>

function modelMatchesKind(
  model: ConfigAccount['models'][number],
  dedicated: boolean,
  kind: MediaKind,
): boolean {
  const caps = model.mediaCapabilities
  if (dedicated) {
    if (caps?.length) return caps.includes(kind)
    return model.mediaWire === 'openai-videos' ? kind === 'video' : kind === 'image'
  }
  if (caps?.length) return caps.includes(kind)
  return kind === 'image' ? BUILTIN_IMAGE_MODEL_HINTS.has(model.id) : BUILTIN_VIDEO_MODEL_HINTS.has(model.id)
}

function collectOptions(accounts: readonly ConfigAccount[], kind: MediaKind): MediaOption[] {
  const out: MediaOption[] = []
  const seen = new Set<string>()
  for (const account of accounts) {
    if (!account.enabled || !account.credentialConfigured) continue
    const dedicated = account.providerId === 'agnes-media-image'
    for (const model of account.models) {
      if (!modelMatchesKind(model, dedicated, kind)) continue
      const key = `${account.route}\0${model.id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        route: account.route,
        model: model.id,
        label: `${account.label} · ${model.name || model.id}`,
        group: dedicated ? 'dedicated' : 'existing',
      })
    }
  }
  return out
}

function dedicatedAccountsFor(accounts: readonly ConfigAccount[], kind: MediaKind): ConfigAccount[] {
  return accounts.filter(
    (account) =>
      account.providerId === 'agnes-media-image' &&
      account.models.some((model) => modelMatchesKind(model, true, kind)),
  )
}

function endpointHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host
  } catch {
    return baseUrl
  }
}

const isZh = () =>
  typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')

function readMediaAccountParam(): string | undefined {
  if (typeof window === 'undefined') return undefined
  const value = new URL(window.location.href).searchParams.get('account')?.trim()
  return value || undefined
}

function syncMediaAccountParam(accountId: string | undefined): void {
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

export type MediaModelsPanelProps = {
  client: SideModelsClient
  configuration: ConfigSnapshot | undefined
  canSave: boolean
  credentials?: SideModelsCredentials
  /** When true, renders only the two `SettingsDrill` rows so they compose into the unified Specialized models group. */
  embedded?: boolean
  onSaved(snapshot: ConfigSnapshot): Promise<void> | void
}

/**
 * Hierarchical Image & Video model drill-downs embedded under Settings → Models (`模型` tab):
 * - Level 1 (`模型`): `图像模型` & `视频模型` drill-down rows with live status summary
 * - Level 2 (`模型与账户 > 图像模型` / `视频模型`): Default slot selector + dedicated accounts list
 * - Level 3 (`模型与账户 > 图像模型 > 账户详情 / 添加图像模型`): Dedicated model detail & creation page
 */
export function MediaModelsPanel({
  client,
  configuration,
  canSave,
  credentials,
  embedded = false,
  onSaved,
}: MediaModelsPanelProps) {
  const zh = isZh()
  const subpages = useSettingsSubpages()
  const [localConfig, setLocalConfig] = useState<ConfigSnapshot | undefined>(configuration)
  const [slotsState, setSlotsState] = useState<ModelSlotsState>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<MediaKind>()
  const [editingAccountId, setEditingAccountId] = useState<Partial<Record<MediaKind, string>>>({})
  const [removingId, setRemovingId] = useState<string | undefined>()
  const abortRef = useRef<AbortController>()

  useEffect(() => {
    if (configuration !== undefined) setLocalConfig(configuration)
  }, [configuration])

  useEffect(() => {
    if (configuration !== undefined) return
    let active = true
    void client.get().then(
      (snapshot) => {
        if (active) setLocalConfig(snapshot)
      },
      () => undefined,
    )
    return () => {
      active = false
    }
  }, [client, configuration])

  const effectiveConfig = configuration ?? localConfig
  const effectiveCanSave = canSave || (configuration === undefined && localConfig !== undefined)

  const handleSaved = useCallback(
    async (saved: ConfigSnapshot) => {
      setLocalConfig(saved)
      await onSaved(saved)
    },
    [onSaved],
  )

  const loadSlots = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const next = await modelSlotsSettings(undefined, signal)
        if (!signal?.aborted) {
          setSlotsState(next)
          setError('')
        }
      } catch {
        if (!signal?.aborted) setError(zh ? '无法读取媒体模型槽位。' : 'Could not load media model slots.')
      }
    },
    [zh],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: account removals can prune media slots on the backend.
  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller
    void loadSlots(controller.signal)
    const onSlotsChanged = () => void loadSlots(controller.signal)
    window.addEventListener('agnes:model-slots-changed', onSlotsChanged)
    return () => {
      controller.abort()
      window.removeEventListener('agnes:model-slots-changed', onSlotsChanged)
    }
  }, [loadSlots, effectiveConfig?.revision])

  const accounts = effectiveConfig?.accounts ?? []
  const imageOptions = useMemo(() => collectOptions(accounts, 'image'), [accounts])
  const videoOptions = useMemo(() => collectOptions(accounts, 'video'), [accounts])
  const imageDedicated = useMemo(() => dedicatedAccountsFor(accounts, 'image'), [accounts])
  const videoDedicated = useMemo(() => dedicatedAccountsFor(accounts, 'video'), [accounts])

  const wasMediaDetailRef = useRef(false)
  // Keep `?account=<id>` in sync with the open Level 3 detail subpage so F5 reloads recover cleanly,
  // without touching `?account=` owned by sibling detail subpages (e.g. chat/decision/voice accounts).
  useEffect(() => {
    const top = subpages.stack.at(-1)
    if (top === SUBPAGE_IDS.image.detail) {
      wasMediaDetailRef.current = true
      const target = editingAccountId.image ?? readMediaAccountParam() ?? imageDedicated[0]?.accountId
      if (target) syncMediaAccountParam(target)
      return
    }
    if (top === SUBPAGE_IDS.video.detail) {
      wasMediaDetailRef.current = true
      const target = editingAccountId.video ?? readMediaAccountParam() ?? videoDedicated[0]?.accountId
      if (target) syncMediaAccountParam(target)
      return
    }
    if (wasMediaDetailRef.current) {
      wasMediaDetailRef.current = false
      if (top !== 'account' && top !== 'side-model' && top !== 'voice-account') {
        syncMediaAccountParam(undefined)
      }
    }
    setEditingAccountId((prev) => (Object.keys(prev).length > 0 ? {} : prev))
  }, [subpages.stack, editingAccountId, imageDedicated, videoDedicated])

  const saveSlot = async (kind: MediaKind, encoded?: string) => {
    if (!slotsState?.canSave || busy) return
    const nextSlots = { ...slotsState.slots }
    if (encoded === '') {
      delete nextSlots[kind]
    } else if (encoded !== undefined) {
      const [route, model] = JSON.parse(encoded) as [string, string]
      nextSlots[kind] = { route, model }
    }
    setBusy(true)
    setError('')
    try {
      const saved = await modelSlotsSettings(
        { revision: slotsState.revision, slots: nextSlots },
        abortRef.current?.signal,
      )
      if (!abortRef.current?.signal.aborted) {
        setSlotsState(saved)
        setPending(undefined)
        refreshMediaSettingsRevision()
        reportSuccess(
          `media-slot-${kind}`,
          kind === 'image'
            ? zh
              ? '已保存默认生图模型'
              : 'Saved default image model'
            : zh
              ? '已保存默认生视频模型'
              : 'Saved default video model',
        )
        window.dispatchEvent(new Event('agnes:model-slots-changed'))
      }
    } catch (cause) {
      const signal = abortRef.current?.signal
      if (signal?.aborted) return
      await loadSlots(signal)
      if (signal?.aborted) return
      if (cause instanceof ModelSlotsPending) setPending(kind)
      else setError(zh ? '保存失败，请重试。' : 'Could not save media model slot.')
    } finally {
      if (!abortRef.current?.signal.aborted) setBusy(false)
    }
  }

  const runAccountAction = async (accountId: string, action: ConfigAccountInput['action']) => {
    if (busy || !effectiveCanSave || !effectiveConfig) return
    setBusy(true)
    setError('')
    try {
      const saved = await client.account({
        accountId,
        action,
        expectedRevision: effectiveConfig.revision,
      })
      await handleSaved(saved)
      setRemovingId(undefined)
      reportSuccess('media-account-action', zh ? '已更新专用媒体账户' : 'Updated dedicated media account')
    } catch (err) {
      if (failureCode(err) === 'CONFIG_REVISION_CONFLICT') {
        const fresh = await client.get().catch(() => undefined)
        if (fresh) await handleSaved(fresh)
        setError(zh ? '配置已被更新，请重试。' : 'Configuration changed; try again.')
      } else {
        setError(zh ? '操作失败，请重试。' : 'Could not update this media account.')
      }
      throw err
    } finally {
      setBusy(false)
    }
  }

  const summaryHint = (
    kind: MediaKind,
    options: readonly MediaOption[],
    dedicated: readonly ConfigAccount[],
  ): string => {
    const current = slotsState?.slots[kind]
    const matched = current
      ? options.find((opt) => opt.route === current.route && opt.model === current.model)
      : undefined
    const autoDefault = options.find((opt) => opt.group === 'dedicated')?.label ?? options[0]?.label
    const defaultText = matched ? matched.label : autoDefault
    if (defaultText) return defaultText
    if (!dedicated.length) return ''
    return zh ? `${dedicated.length} 个专用账号` : `${dedicated.length} dedicated`
  }

  const openDetail = (kind: MediaKind, account: ConfigAccount) => {
    setEditingAccountId((prev) => ({ ...prev, [kind]: account.accountId }))
    subpages.open(SUBPAGE_IDS[kind].detail)
  }

  const openAdd = (kind: MediaKind) => {
    setEditingAccountId((prev) => {
      const next = { ...prev }
      delete next[kind]
      return next
    })
    subpages.open(SUBPAGE_IDS[kind].add)
  }

  const renderLevel2 = (
    kind: MediaKind,
    options: readonly MediaOption[],
    dedicated: readonly ConfigAccount[],
  ) => {
    const isImage = kind === 'image'
    const ids = SUBPAGE_IDS[kind]
    const current = slotsState?.slots[kind]
    const value = current ? JSON.stringify([current.route, current.model]) : ''
    const existingOpts = options.filter((o) => o.group === 'existing')
    const dedicatedOpts = options.filter((o) => o.group === 'dedicated')
    const valueInOptions = value !== '' && options.some((o) => JSON.stringify([o.route, o.model]) === value)
    const autoLabel =
      options.length === 1
        ? zh
          ? `自动（${options[0]!.label}）`
          : `Automatic (${options[0]!.label})`
        : options.length > 1
          ? zh
            ? '自动选择（优先专用模型）'
            : 'Automatic (prefer dedicated models)'
          : zh
            ? '未配置可用模型'
            : 'No eligible model configured'

    const requestedId = editingAccountId[kind] ?? readMediaAccountParam()
    const editingAccount = requestedId ? dedicated.find((row) => row.accountId === requestedId) : dedicated[0]
    const modelLabel = isImage
      ? zh
        ? '默认生图模型'
        : 'Default image model'
      : zh
        ? '默认生视频模型'
        : 'Default video model'
    const badgeGlyph = isImage ? (zh ? '图' : 'I') : zh ? '视' : 'V'

    return (
      <div data-testid={`media-section-${kind}`}>
        {error && <Banner tone="error">{error}</Banner>}
        {pending === kind && (
          <Banner tone="warning">
            {zh
              ? '已保存，尚未生效。请重试应用，必要时重启服务。'
              : 'Saved but not active. Retry or restart the service.'}
            <Button
              htmlType="button"
              appearance="ghost"
              disabled={busy || !effectiveCanSave || !slotsState?.canSave}
              onClick={() => void saveSlot(kind)}
            >
              {zh ? '重试应用' : 'Retry activation'}
            </Button>
          </Banner>
        )}

        <SettingsBlock bare>
          <Field
            label={modelLabel}
            hint={
              isImage
                ? zh
                  ? '对话中发出画图或改图指令时自动调用，可选已有账户模型或下方专用图像模型。'
                  : 'Used automatically for image generation and editing. Choose from existing or dedicated accounts.'
                : zh
                  ? '对话中发出生成视频指令时自动调用，可选已有账户模型或下方专用视频模型。'
                  : 'Used automatically for video generation. Choose from existing or dedicated accounts.'
            }
          >
            <ModelFieldSelect
              label={modelLabel}
              data-testid={`media-slot-${kind}`}
              value={value}
              disabled={!effectiveCanSave || !slotsState?.canSave || busy}
              onChange={(event) => void saveSlot(kind, event.currentTarget.value)}
            >
              <option value="">{autoLabel}</option>
              {value !== '' && !valueInOptions && current && (
                <option value={value}>{`${current.route} · ${current.model}`}</option>
              )}
              {dedicatedOpts.length > 0 && (
                <optgroup
                  label={
                    isImage
                      ? zh
                        ? '专用图像模型'
                        : 'Dedicated image models'
                      : zh
                        ? '专用视频模型'
                        : 'Dedicated video models'
                  }
                >
                  {dedicatedOpts.map((opt) => (
                    <option
                      data-model-id={opt.model}
                      key={`${opt.route}:${opt.model}`}
                      value={JSON.stringify([opt.route, opt.model])}
                    >
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {existingOpts.length > 0 && (
                <optgroup label={zh ? '已有账户模型' : 'Existing account models'}>
                  {existingOpts.map((opt) => (
                    <option
                      data-model-id={opt.model}
                      key={`${opt.route}:${opt.model}`}
                      value={JSON.stringify([opt.route, opt.model])}
                    >
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </ModelFieldSelect>
          </Field>
        </SettingsBlock>

        <SettingsBlock
          bare
          className="side-models media-models-dedicated-block"
          label={
            <>
              {isImage
                ? zh
                  ? '专用图像模型账户'
                  : 'Dedicated image accounts'
                : zh
                  ? '专用视频模型账户'
                  : 'Dedicated video accounts'}
              <SettingsInfo
                text={
                  isImage
                    ? zh
                      ? '专用图像账户仅用于生图与改图，不会混入普通对话模型选择器。'
                      : 'Dedicated image accounts are used only for image generation and stay out of the chat picker.'
                    : zh
                      ? '专用视频账户仅用于生成视频，不会混入普通对话模型选择器。'
                      : 'Dedicated video accounts are used only for video generation and stay out of the chat picker.'
                }
              />
            </>
          }
        >
          <SettingsGroup className={dedicated.length === 0 ? 'side-models-empty' : 'config-account-list'}>
            {dedicated.length === 0 ? (
              <EmptyState
                data-testid={`media-dedicated-empty-${kind}`}
                icon={<Icon name={isImage ? 'sparkles' : 'play'} />}
                title={
                  isImage
                    ? zh
                      ? '尚未添加专用图像模型'
                      : 'No dedicated image accounts yet'
                    : zh
                      ? '尚未添加专用视频模型'
                      : 'No dedicated video accounts yet'
                }
                description={
                  isImage
                    ? zh
                      ? '点击下方按钮添加 OpenAI Images、OpenRouter 或自定义兼容接口，自动拉取可用模型。'
                      : 'Add an OpenAI Images, OpenRouter, or custom endpoint; available models are fetched automatically.'
                    : zh
                      ? '点击下方按钮添加视频生成兼容接口，填写地址与密钥后自动拉取可用模型。'
                      : 'Add a video generation endpoint; available models are fetched automatically.'
                }
              />
            ) : (
              dedicated.map((account) => {
                const kindModels = account.models.filter((m) => modelMatchesKind(m, true, kind))
                const firstModel = kindModels[0]?.name || kindModels[0]?.id || ''
                const modelSummary =
                  kindModels.length === 1
                    ? firstModel
                    : zh
                      ? `${firstModel} · ${kindModels.length} 个模型`
                      : `${firstModel} · ${kindModels.length} models`
                const isDefaultAccount = current?.route === account.route
                const confirming = removingId === `${kind}:${account.accountId}`
                return (
                  <div
                    key={account.accountId}
                    className="agnes-settings-item config-account side-model"
                    data-testid={`media-account-${kind}-${account.accountId}`}
                    data-enabled={account.enabled}
                  >
                    <span className="agnes-settings-logo" aria-hidden="true">
                      {badgeGlyph}
                    </span>
                    <span className="agnes-settings-item-copy">
                      <span className="side-model-name">
                        <Button
                          htmlType="button"
                          className="config-account-select"
                          appearance="ghost"
                          data-testid={`media-account-open-${kind}-${account.accountId}`}
                          disabled={!effectiveCanSave || busy}
                          onClick={() => openDetail(kind, account)}
                        >
                          {account.label}
                        </Button>
                        {isDefaultAccount && (
                          <SettingsTag tone="muted">{zh ? '默认' : 'Default'}</SettingsTag>
                        )}
                        {!account.credentialConfigured && (
                          <SettingsTag tone="warn">{zh ? '缺少凭据' : 'Missing key'}</SettingsTag>
                        )}
                        {!account.enabled && (
                          <SettingsTag tone="muted">{zh ? '已停用' : 'Disabled'}</SettingsTag>
                        )}
                      </span>
                      <span className="agnes-settings-item-description config-account-meta">
                        <span>{modelSummary}</span>
                        <span aria-hidden="true">·</span>
                        <span translate="no" title={account.baseUrl}>
                          {endpointHost(account.baseUrl)}
                        </span>
                      </span>
                    </span>
                    <span className="side-model-row-actions">
                      <StateSwitch
                        label={account.label}
                        checked={account.enabled}
                        disabled={!effectiveCanSave || busy}
                        onToggle={(enabled) =>
                          void runAccountAction(account.accountId, enabled ? 'enable' : 'disable').catch(
                            () => undefined,
                          )
                        }
                      />
                      {confirming ? (
                        <>
                          <Button
                            htmlType="button"
                            appearance="danger"
                            size="small"
                            disabled={!effectiveCanSave || busy}
                            onClick={() =>
                              void runAccountAction(account.accountId, 'remove').catch(() => undefined)
                            }
                          >
                            {zh ? '确认删除' : 'Confirm'}
                          </Button>
                          <Button
                            htmlType="button"
                            appearance="ghost"
                            size="small"
                            disabled={busy}
                            onClick={() => setRemovingId(undefined)}
                          >
                            {zh ? '取消' : 'Cancel'}
                          </Button>
                        </>
                      ) : (
                        <Menu
                          label={account.label}
                          trigger={
                            <Button
                              appearance="ghost"
                              aria-label={zh ? `${account.label} 的操作` : `Actions for ${account.label}`}
                              data-testid={`media-account-menu-${kind}-${account.accountId}`}
                            >
                              <Icon name="ellipsis" />
                            </Button>
                          }
                          items={[
                            {
                              id: 'edit',
                              label: zh ? '查看 / 编辑' : 'View / Edit',
                              disabled: !effectiveCanSave || busy,
                              onSelect: () => openDetail(kind, account),
                            },
                            {
                              id: 'remove',
                              label: zh ? '删除' : 'Remove',
                              danger: true,
                              disabled: !effectiveCanSave || busy,
                              onSelect: () => setRemovingId(`${kind}:${account.accountId}`),
                            },
                          ]}
                        />
                      )}
                    </span>
                  </div>
                )
              })
            )}
            <Button
              type="text"
              className="config-account-add"
              data-testid={`media-dedicated-add-${kind}`}
              disabled={!effectiveCanSave || busy}
              onClick={() => openAdd(kind)}
            >
              <Icon name="plus" />
              {isImage
                ? zh
                  ? '添加专用图像模型'
                  : 'Add dedicated image model'
                : zh
                  ? '添加专用视频模型'
                  : 'Add dedicated video model'}
            </Button>
          </SettingsGroup>
        </SettingsBlock>

        {/* Level 3: Account detail (edit/view) subpage */}
        <SettingsSubpage id={ids.detail} title={zh ? '账户详情' : 'Account details'}>
          {editingAccount ? (
            <MediaAccountEditor
              key={editingAccount.accountId}
              kind={kind}
              zh={zh}
              client={client}
              configuration={effectiveConfig}
              account={editingAccount}
              canSave={effectiveCanSave}
              credentials={credentials}
              onSaved={handleSaved}
              onDelete={(accountId) => runAccountAction(accountId, 'remove')}
              onCancel={() => subpages.close()}
            />
          ) : (
            effectiveConfig !== undefined && (
              <SettingsGroup className="side-models-empty">
                <EmptyState
                  icon={<Icon name={isImage ? 'sparkles' : 'play'} />}
                  title={zh ? '未找到对应的专用账户' : 'Dedicated account not found'}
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
            )
          )}
        </SettingsSubpage>

        {/* Level 3: Add new dedicated account subpage */}
        <SettingsSubpage
          id={ids.add}
          title={
            isImage ? (zh ? '添加图像模型' : 'Add image model') : zh ? '添加视频模型' : 'Add video model'
          }
        >
          <MediaAccountEditor
            key={`new-${kind}`}
            kind={kind}
            zh={zh}
            client={client}
            configuration={effectiveConfig}
            canSave={effectiveCanSave}
            credentials={credentials}
            onSaved={handleSaved}
            onCancel={() => subpages.close()}
          />
        </SettingsSubpage>
      </div>
    )
  }

  const drills = (
    <>
      <SettingsDrill
        id={SUBPAGE_IDS.image.list}
        data-testid="media-drill-image"
        icon={embedded ? 'agnes-settings-image' : 'sparkles'}
        label={zh ? '图像模型' : 'Image models'}
        hint={summaryHint('image', imageOptions, imageDedicated)}
        value={
          <SettingsTag tone={imageOptions.length > 0 ? 'ok' : 'muted'}>
            {imageOptions.length > 0 ? (zh ? '已配置' : 'Configured') : zh ? '未配置' : 'Not set'}
          </SettingsTag>
        }
      >
        {renderLevel2('image', imageOptions, imageDedicated)}
      </SettingsDrill>
      <SettingsDrill
        id={SUBPAGE_IDS.video.list}
        data-testid="media-drill-video"
        icon={embedded ? 'agnes-settings-video' : 'play'}
        label={zh ? '视频模型' : 'Video models'}
        hint={summaryHint('video', videoOptions, videoDedicated)}
        value={
          <SettingsTag tone={videoOptions.length > 0 ? 'ok' : 'muted'}>
            {videoOptions.length > 0 ? (zh ? '已配置' : 'Configured') : zh ? '未配置' : 'Not set'}
          </SettingsTag>
        }
      >
        {renderLevel2('video', videoOptions, videoDedicated)}
      </SettingsDrill>
    </>
  )

  if (embedded) return drills

  return (
    <div id="media-generation-settings" data-testid="media-generation-settings">
      {error && <Banner tone="error">{error}</Banner>}
      <p className="agnes-settings-note">
        {zh
          ? '在对话中发出画图、改图或生视频指令时自动调用对应模型，点击下方入口分别管理。'
          : 'Configured models are called automatically when you generate images or videos in conversation. Select a category below to manage.'}
      </p>
      <SettingsGroup>{drills}</SettingsGroup>
    </div>
  )
}

export type MediaSettingsBinding = Omit<MediaModelsPanelProps, 'embedded'>

let activeBinding: MediaSettingsBinding | undefined
const bindingListeners = new Set<() => void>()

export function getMediaSettingsBinding(): MediaSettingsBinding | undefined {
  return activeBinding
}

export function subscribeMediaSettingsBinding(listener: () => void) {
  bindingListeners.add(listener)
  return () => {
    bindingListeners.delete(listener)
  }
}

/**
 * Publishes the live configuration binding used by the unified Specialized models section inside
 * Settings → Models (`模型` tab).
 */
export function setMediaSettingsBinding(binding: MediaSettingsBinding | undefined): void {
  activeBinding = binding
  for (const listener of bindingListeners) listener()
}

export function refreshMediaSettingsRevision(): void {
  const binding = activeBinding
  if (!binding) return
  void binding.client.get().then(
    (saved) => binding.onSaved(saved),
    () => undefined,
  )
}
