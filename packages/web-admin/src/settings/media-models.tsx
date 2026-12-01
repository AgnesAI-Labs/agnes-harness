import type { ConfigAccount, ConfigAccountInput, ConfigSnapshot, MediaKind } from '@agnes/protocol'
import { settingsSections } from '@agnes/web-client'
import {
  Badge,
  Banner,
  Button,
  EmptyState,
  Field,
  Icon,
  reportSuccess,
  SettingsBlock,
  SettingsGroup,
  SettingsSelect,
  SettingsTag,
  StateSwitch,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { MediaAccountEditor } from './media-account-editor.js'
import { type ModelSlotsState, modelSlotsSettings } from './model-slots.js'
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

export type MediaModelsPanelProps = {
  client: SideModelsClient
  configuration: ConfigSnapshot | undefined
  canSave: boolean
  credentials?: SideModelsCredentials
  onSaved(snapshot: ConfigSnapshot): Promise<void> | void
}

/**
 * Top-level Settings → Models → Image & Video tab (`id: 'media'`, `group: 'accounts'`).
 * Separates image generation and video generation into two independent sections, each with its
 * own default model selector and dedicated model accounts editor.
 */
export function MediaModelsPanel({
  client,
  configuration,
  canSave,
  credentials,
  onSaved,
}: MediaModelsPanelProps) {
  const zh = isZh()
  const [localConfig, setLocalConfig] = useState<ConfigSnapshot | undefined>(configuration)
  const [slotsState, setSlotsState] = useState<ModelSlotsState>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [editor, setEditor] = useState<{ kind: MediaKind; account?: ConfigAccount } | undefined>()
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

  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller
    void loadSlots(controller.signal)
    return () => controller.abort()
  }, [loadSlots, effectiveConfig?.revision])

  const accounts = effectiveConfig?.accounts ?? []
  const imageOptions = useMemo(() => collectOptions(accounts, 'image'), [accounts])
  const videoOptions = useMemo(() => collectOptions(accounts, 'video'), [accounts])
  const imageDedicated = useMemo(() => dedicatedAccountsFor(accounts, 'image'), [accounts])
  const videoDedicated = useMemo(() => dedicatedAccountsFor(accounts, 'video'), [accounts])

  const saveSlot = async (kind: MediaKind, encoded: string) => {
    if (!slotsState?.canSave || busy) return
    const nextSlots = { ...slotsState.slots }
    if (!encoded) {
      delete nextSlots[kind]
    } else {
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
    } catch {
      if (!abortRef.current?.signal.aborted) {
        setError(zh ? '保存失败，请重试。' : 'Could not save media model slot.')
      }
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
      reportSuccess('media-account-action', zh ? '已更新专用媒体配置' : 'Updated dedicated media model')
    } catch (err) {
      if (failureCode(err) === 'CONFIG_REVISION_CONFLICT') {
        const fresh = await client.get().catch(() => undefined)
        if (fresh) await handleSaved(fresh)
        setError(zh ? '配置已被更新，请重试。' : 'Configuration changed; try again.')
      } else {
        setError(zh ? '操作失败，请重试。' : 'Could not update this media model.')
      }
    } finally {
      setBusy(false)
    }
  }

  const renderSection = (
    kind: MediaKind,
    options: readonly MediaOption[],
    dedicated: readonly ConfigAccount[],
  ) => {
    const isImage = kind === 'image'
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

    const editingThisKind = editor?.kind === kind

    return (
      <SettingsBlock
        key={kind}
        bare
        className="side-models"
        data-testid={`media-section-${kind}`}
        label={
          <span>
            {isImage ? (zh ? '图像生成' : 'Image generation') : zh ? '视频生成' : 'Video generation'}
          </span>
        }
      >
        <div className="side-editor-fields" style={{ marginBottom: '12px' }}>
          <Field
            label={
              isImage
                ? zh
                  ? '默认生图模型'
                  : 'Default image model'
                : zh
                  ? '默认生视频模型'
                  : 'Default video model'
            }
            hint={
              isImage
                ? zh
                  ? '在对话中发出画图或改图指令时自动调用。可直接复用已有账户模型，或在下方单独添加专用生图模型。'
                  : 'Used automatically when generating or editing images in conversation. Reuse an existing account model or add a dedicated image model below.'
                : zh
                  ? '在对话中发出生成视频指令时自动调用。可复用已有账户模型，或在下方单独添加专用生视频模型。'
                  : 'Used automatically when generating videos in conversation. Reuse an existing account model or add a dedicated video model below.'
            }
          >
            <SettingsSelect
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
                        ? '专用生图模型'
                        : 'Dedicated image models'
                      : zh
                        ? '专用生视频模型'
                        : 'Dedicated video models'
                  }
                >
                  {dedicatedOpts.map((opt) => (
                    <option key={`${opt.route}:${opt.model}`} value={JSON.stringify([opt.route, opt.model])}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              )}
              {existingOpts.length > 0 && (
                <optgroup label={zh ? '已有账户模型' : 'Existing account models'}>
                  {existingOpts.map((opt) => (
                    <option key={`${opt.route}:${opt.model}`} value={JSON.stringify([opt.route, opt.model])}>
                      {opt.label}
                    </option>
                  ))}
                </optgroup>
              )}
            </SettingsSelect>
          </Field>
        </div>

        <SettingsGroup className={dedicated.length === 0 && !editingThisKind ? 'side-models-empty' : 'config-account-list'}>
          {dedicated.length === 0 && !editingThisKind ? (
            <EmptyState
              data-testid={`media-dedicated-empty-${kind}`}
              icon={<Icon name="sparkles" />}
              title={
                isImage
                  ? zh
                    ? '尚未添加专用生图模型'
                    : 'No dedicated image models yet'
                  : zh
                    ? '尚未添加专用生视频模型'
                    : 'No dedicated video models yet'
              }
              description={
                isImage
                  ? zh
                    ? '可单独配置 OpenAI Images、OpenRouter 或自定义生图接口，填写地址和密钥后自动拉取可用模型。'
                    : 'Add an OpenAI Images, OpenRouter, or custom image endpoint. Models are fetched automatically.'
                  : zh
                    ? '可单独配置 OpenAI Videos 兼容接口，填写地址和密钥后自动拉取可用生视频模型。'
                    : 'Add an OpenAI Videos compatible endpoint. Available video models are fetched automatically.'
              }
            />
          ) : (
            dedicated.map((account) => {
              const kindModels = account.models.filter((m) => modelMatchesKind(m, true, kind))
              const modelSummary =
                kindModels.length === 1
                  ? kindModels[0]!.name || kindModels[0]!.id
                  : zh
                    ? `${kindModels.length} 个模型`
                    : `${kindModels.length} models`
              const confirming = removingId === `${kind}:${account.accountId}`
              return (
                <div
                  key={account.accountId}
                  className="agnes-settings-item config-account side-model"
                  data-testid={`media-account-${kind}-${account.accountId}`}
                  data-enabled={account.enabled}
                >
                  <span className="agnes-settings-logo" aria-hidden="true">
                    <Icon name="sparkles" />
                  </span>
                  <span className="agnes-settings-item-copy">
                    <span className="side-model-name">
                      <Button
                        htmlType="button"
                        className="config-account-select"
                        appearance="ghost"
                        disabled={!effectiveCanSave || busy}
                        onClick={() => setEditor({ kind, account })}
                      >
                        {account.label}
                      </Button>
                      <Badge>{isImage ? (zh ? '生图' : 'Image') : zh ? '生视频' : 'Video'}</Badge>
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
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                    <StateSwitch
                      label={account.label}
                      checked={account.enabled}
                      disabled={!effectiveCanSave || busy}
                      onToggle={(enabled) =>
                        void runAccountAction(account.accountId, enabled ? 'enable' : 'disable')
                      }
                    />
                    <Button
                      htmlType="button"
                      appearance="ghost"
                      size="small"
                      disabled={!effectiveCanSave || busy}
                      onClick={() => setEditor({ kind, account })}
                    >
                      {zh ? '编辑' : 'Edit'}
                    </Button>
                    {confirming ? (
                      <>
                        <Button
                          htmlType="button"
                          appearance="danger"
                          size="small"
                          disabled={!effectiveCanSave || busy}
                          onClick={() => void runAccountAction(account.accountId, 'remove')}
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
                      <Button
                        htmlType="button"
                        appearance="ghost"
                        size="small"
                        disabled={!effectiveCanSave || busy}
                        onClick={() => setRemovingId(`${kind}:${account.accountId}`)}
                      >
                        {zh ? '删除' : 'Remove'}
                      </Button>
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
            onClick={() => setEditor({ kind })}
          >
            <Icon name="plus" />
            {isImage
              ? zh
                ? '添加专用生图模型'
                : 'Add dedicated image model'
              : zh
                ? '添加专用生视频模型'
                : 'Add dedicated video model'}
          </Button>
        </SettingsGroup>

        {editingThisKind && (
          <MediaAccountEditor
            key={editor.account?.accountId ?? `new-${kind}`}
            kind={kind}
            zh={zh}
            client={client}
            configuration={effectiveConfig}
            account={editor.account}
            canSave={effectiveCanSave}
            credentials={credentials}
            onSaved={handleSaved}
            onCancel={() => setEditor(undefined)}
          />
        )}
      </SettingsBlock>
    )
  }

  return (
    <div id="media-generation-settings" data-testid="media-generation-settings">
      {error && <Banner tone="error">{error}</Banner>}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
        {renderSection('image', imageOptions, imageDedicated)}
        {renderSection('video', videoOptions, videoDedicated)}
      </div>
    </div>
  )
}

type MediaSettingsBinding = MediaModelsPanelProps

let activeBinding: MediaSettingsBinding | undefined
const bindingListeners = new Set<() => void>()

function subscribeBinding(listener: () => void) {
  bindingListeners.add(listener)
  return () => {
    bindingListeners.delete(listener)
  }
}

function BoundMediaModelsPage() {
  const binding = useSyncExternalStore(subscribeBinding, () => activeBinding)
  if (!binding) return null
  return <MediaModelsPanel {...binding} />
}

/**
 * Registers the `图像与视频` tab in Settings → Models (`模型 | 运行配置 | 图像与视频`) once and
 * updates its live configuration binding whenever the settings controller reloads or saves.
 */
export function setMediaSettingsBinding(binding: MediaSettingsBinding): void {
  activeBinding = binding
  if (!settingsSections.get('media')) {
    settingsSections.register({
      id: 'media',
      group: 'accounts',
      order: 12,
      icon: 'sparkles',
      runtimeCatalog: false,
      titleKey: 'settings-shell.page.media',
      groupTitleKey: 'settings-shell.modelNav',
      component: BoundMediaModelsPage,
    })
  }
  for (const listener of bindingListeners) listener()
}
