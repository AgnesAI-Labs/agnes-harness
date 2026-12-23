import type { ConfigAccount, ConfigModel, ConfigSnapshot, MediaKind, MediaWire } from '@agnes/protocol'
import { CredentialsApi } from '@agnes/resource-control-web/credentials-api'
import {
  Banner,
  Button,
  Field,
  IconButton,
  reportSuccess,
  SettingsChips,
  SettingsChipToggle,
  SettingsGroup,
  SettingsInput,
  SettingsPickerSelect,
  SettingsSection,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { catalogueErrorText } from './account-compatible.js'
import { ModelRemovalDialog } from './model-removal-dialog.js'
import {
  accountIdFor,
  endpointOk,
  failureCode,
  isSideProvider,
  MODEL_ID,
  type SideModelsClient,
  type SideModelsCredentials,
} from './side-models/model.js'

const MEDIA_LIMITS = { contextWindow: 128_000, maxTokens: 8_192 } as const

type MediaWirePreset = Readonly<{
  wire: MediaWire
  baseUrl: string
  labelZh: string
  labelEn: string
  shortZh: string
  shortEn: string
}>

const WIRE_PRESETS: Readonly<Record<MediaKind, readonly MediaWirePreset[]>> = {
  image: [
    {
      wire: 'openai-images',
      baseUrl: 'https://api.openai.com/v1',
      labelZh: 'OpenAI Images 兼容（/v1/images）',
      labelEn: 'OpenAI Images compatible (/v1/images)',
      shortZh: 'OpenAI Images 兼容',
      shortEn: 'OpenAI Images',
    },
    {
      wire: 'openrouter-images',
      baseUrl: 'https://openrouter.ai/api/v1',
      labelZh: 'OpenRouter 图像模型（按模型选择端点）',
      labelEn: 'OpenRouter image models (endpoint depends on model)',
      shortZh: 'OpenRouter 图像模型',
      shortEn: 'OpenRouter Images',
    },
    {
      wire: 'chat-modalities',
      baseUrl: 'https://api.openai.com/v1',
      labelZh: '自定义多模态对话接口（/v1/chat/completions）',
      labelEn: 'Custom multimodal chat (/v1/chat/completions)',
      shortZh: '自定义多模态接口',
      shortEn: 'Custom Multimodal',
    },
  ],
  video: [
    {
      wire: 'openai-videos',
      baseUrl: 'https://api.openai.com/v1',
      labelZh: 'OpenAI Videos 兼容（/v1/videos）',
      labelEn: 'OpenAI Videos compatible (/v1/videos)',
      shortZh: 'OpenAI Videos 兼容',
      shortEn: 'OpenAI Videos',
    },
  ],
}

const IMAGE_MODEL_HINT_RE =
  /(image|flux|dall-e|seedream|imagen|sdxl|midjourney|ideogram|recraft|nano-banana|gpt-image|qwen-image)/i
const VIDEO_MODEL_HINT_RE =
  /(video|sora|veo|kling|runway|luma|hailuo|pika|wan|vidu|seedance|cogvideo|minimax-video)/i

function isLikelyKindModel(id: string, kind: MediaKind): boolean {
  return kind === 'image' ? IMAGE_MODEL_HINT_RE.test(id) : VIDEO_MODEL_HINT_RE.test(id)
}

function sortByKindRelevance(ids: readonly string[], kind: MediaKind): string[] {
  const matched: string[] = []
  const rest: string[] = []
  for (const id of ids) {
    if (isLikelyKindModel(id, kind)) matched.push(id)
    else rest.push(id)
  }
  return [...matched, ...rest]
}

function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url.trim()
  }
}

function defaultWireFor(kind: MediaKind, account?: ConfigAccount): MediaWire {
  const matching = account?.models.find((m) =>
    m.mediaCapabilities?.length
      ? m.mediaCapabilities.includes(kind)
      : kind === 'video'
        ? m.mediaWire === 'openai-videos'
        : m.mediaWire !== 'openai-videos',
  )
  if (matching?.mediaWire) return matching.mediaWire
  return WIRE_PRESETS[kind][0]!.wire
}

function initialModelsFor(kind: MediaKind, account?: ConfigAccount): string[] {
  if (!account) return []
  return account.models
    .filter((m) =>
      m.mediaCapabilities?.length
        ? m.mediaCapabilities.includes(kind)
        : kind === 'video'
          ? m.mediaWire === 'openai-videos'
          : m.mediaWire !== 'openai-videos',
    )
    .map((m) => m.id)
}

export type MediaAccountEditorProps = {
  kind: MediaKind
  zh: boolean
  client: SideModelsClient
  configuration: ConfigSnapshot | undefined
  account?: ConfigAccount | undefined
  canSave: boolean
  credentials?: SideModelsCredentials | undefined
  onSaved(snapshot: ConfigSnapshot): Promise<void> | void
  onDelete?(accountId: string): Promise<void>
  onCancel(): void
}

type ProbeStatus =
  | { state: 'idle' }
  | { state: 'loading' }
  | { state: 'ok'; count: number }
  | { state: 'warn'; text: string }
  | { state: 'error'; text: string }

/**
 * Level 3 dedicated image/video model detail & creation subpage:
 * Mirrors the native Account details layout with summary header card, 2-column connection grid,
 * automatic connection test & model discovery, chip toggle selection, and footer actions.
 */
export function MediaAccountEditor({
  kind,
  zh,
  client,
  configuration,
  account,
  canSave,
  credentials,
  onSaved,
  onDelete,
  onCancel,
}: MediaAccountEditorProps) {
  const [credStore] = useState<SideModelsCredentials>(() => credentials ?? new CredentialsApi())
  const presets = WIRE_PRESETS[kind]
  const reusableAccounts = useMemo(
    () =>
      (configuration?.accounts ?? []).filter(
        (row) => !isSideProvider(row.providerId) && row.credentialConfigured && row.authType !== 'oauth',
      ),
    [configuration?.accounts],
  )

  const [wire, setWire] = useState<MediaWire>(() => defaultWireFor(kind, account))
  const [baseUrl, setBaseUrl] = useState<string>(() => account?.baseUrl ?? presets[0]!.baseUrl)
  const [credMode, setCredMode] = useState<'key' | 'reuse'>('key')
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [reusedAccountId, setReusedAccountId] = useState('')
  const [label, setLabel] = useState<string>(() => account?.label ?? '')
  const [listedIds, setListedIds] = useState<string[]>([])
  const [selectedIds, setSelectedIds] = useState<string[]>(() => initialModelsFor(kind, account))
  const [filterText, setFilterText] = useState('')
  const [probe, setProbe] = useState<ProbeStatus>({ state: 'idle' })
  const [saving, setSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [removal, setRemoval] = useState<ConfigModel>()
  const [formError, setFormError] = useState('')
  const fallbackIdRef = useRef(crypto.randomUUID().slice(0, 8))
  const probeSeqRef = useRef(0)
  const createdCredRef = useRef<{ key: string; id: string }>()

  useEffect(
    () => () => {
      probeSeqRef.current += 1
    },
    [],
  )

  const trimmedUrl = baseUrl.trim()
  const trimmedKey = apiKey.trim()
  const reusedRef = credMode === 'reuse' && reusedAccountId ? `account://${reusedAccountId}` : ''
  const endpointChanged =
    account !== undefined && trimmedUrl.replace(/\/$/, '') !== account.baseUrl.replace(/\/$/, '')
  const hasSavedKey = account !== undefined && account.credentialConfigured && !endpointChanged
  const hasUsableCredential = credMode === 'reuse' ? reusedRef !== '' : trimmedKey !== '' || hasSavedKey

  const activePreset = presets.find((p) => p.wire === wire) ?? presets[0]!

  const runProbe = useCallback(async () => {
    if (!endpointOk(trimmedUrl) || !hasUsableCredential) return
    const seq = ++probeSeqRef.current
    setProbe({ state: 'loading' })
    try {
      const result = await client.test({
        providerId: 'agnes-media-image',
        baseUrl: trimmedUrl,
        ...(account ? { accountId: account.accountId } : {}),
        ...(credMode === 'reuse' ? { credentialRef: reusedRef } : trimmedKey ? { apiKey: trimmedKey } : {}),
      })
      if (seq !== probeSeqRef.current) return
      if (result.catalogueError) {
        setListedIds([])
        setProbe({
          state: 'warn',
          text: `${catalogueErrorText(result.catalogueError)} ${
            zh ? '仍可在下方手动输入模型 ID。' : 'You can still enter model IDs manually below.'
          }`,
        })
        return
      }
      const sorted = sortByKindRelevance(
        result.models.map((m) => m.id),
        kind,
      )
      setListedIds(sorted)
      if (sorted.length > 0) {
        setProbe({ state: 'ok', count: sorted.length })
        setSelectedIds((prev) => {
          if (prev.length > 0) return prev
          const matched = sorted.filter((id) => isLikelyKindModel(id, kind))
          if (matched.length > 0) return matched.slice(0, 6)
          return sorted.length <= 4 ? [...sorted] : []
        })
      } else {
        setProbe({
          state: 'warn',
          text: zh
            ? '连接成功，但接口未返回模型列表，请手动输入模型 ID。'
            : 'Connected, but the endpoint returned no models. Enter model IDs manually.',
        })
      }
    } catch (error) {
      if (seq !== probeSeqRef.current) return
      const code = failureCode(error)
      setListedIds([])
      setProbe({
        state: 'error',
        text:
          code === 'CONFIG_CREDENTIAL_REJECTED'
            ? zh
              ? 'API Key 认证失败，请检查密钥是否正确。'
              : 'API key was rejected by the endpoint.'
            : zh
              ? '无法连接到该地址，请检查服务地址或网络。'
              : 'Could not reach the endpoint. Check the Base URL or network.',
      })
    }
  }, [account, client, credMode, hasUsableCredential, kind, reusedRef, trimmedKey, trimmedUrl, zh])

  // Automatically test connection & fetch models after filling Base URL + credential.
  useEffect(() => {
    if (!endpointOk(trimmedUrl) || !hasUsableCredential) {
      probeSeqRef.current += 1
      setProbe((prev) => (prev.state === 'loading' ? { state: 'idle' } : prev))
      return
    }
    const timer = setTimeout(() => {
      void runProbe()
    }, 450)
    return () => clearTimeout(timer)
  }, [hasUsableCredential, runProbe, trimmedUrl])

  const clearFetchedAutoSelection = () => {
    if (account) return
    const prevListed = new Set(listedIds)
    setListedIds([])
    setSelectedIds((prev) => prev.filter((id) => !prevListed.has(id)))
  }

  const handleWireChange = (nextWire: MediaWire) => {
    const prevDefault = presets.find((p) => p.wire === wire)?.baseUrl
    const nextDefault = presets.find((p) => p.wire === nextWire)?.baseUrl
    setWire(nextWire)
    if (!account && nextDefault && (!trimmedUrl || trimmedUrl === prevDefault)) {
      clearFetchedAutoSelection()
      setBaseUrl(nextDefault)
    }
  }

  const handleReuseSelect = (nextAccountId: string) => {
    clearFetchedAutoSelection()
    setReusedAccountId(nextAccountId)
    const chosen = reusableAccounts.find((row) => row.accountId === nextAccountId)
    if (chosen && !account) {
      const isPresetUrl = presets.some((p) => p.baseUrl === trimmedUrl)
      if (!trimmedUrl || isPresetUrl) setBaseUrl(chosen.baseUrl)
    }
  }

  const manualIds = useMemo(
    () => selectedIds.filter((id) => !listedIds.includes(id)),
    [listedIds, selectedIds],
  )
  const visibleListedIds = useMemo(() => {
    const q = filterText.trim().toLowerCase()
    if (!q) return listedIds
    return listedIds.filter((id) => id.toLowerCase().includes(q))
  }, [filterText, listedIds])

  const updateSelected = (next: readonly string[]) => {
    const selected = new Set(next.filter((id) => MODEL_ID.test(id)))
    const removedId = selectedIds.find((id) => !selected.has(id))
    const removed = account?.models.find((model) => model.id === removedId)
    if (removed) {
      setRemoval(removed)
      return
    }
    setSelectedIds([...selected])
    setFormError('')
  }

  const derivedLabel = `${hostOf(trimmedUrl) || (zh ? '媒体服务' : 'Media')} (${
    kind === 'image' ? (zh ? '生图' : 'Image') : zh ? '生视频' : 'Video'
  })`

  const handleSave = async () => {
    if (saving || !canSave) return
    if (!endpointOk(trimmedUrl)) {
      setFormError(
        zh
          ? '请输入有效的服务地址（仅支持 https:// 或本机 http://localhost）。'
          : 'Enter a valid Base URL (https:// or local http://localhost).',
      )
      return
    }
    if (!hasUsableCredential) {
      setFormError(
        credMode === 'reuse'
          ? zh
            ? '请选择要复用的已有账户。'
            : 'Choose an existing account to reuse.'
          : endpointChanged
            ? zh
              ? '修改服务地址后需重新输入 API Key。'
              : 'Enter an API key after changing the Base URL.'
            : zh
              ? '请输入 API Key，或切换为复用已有账户凭据。'
              : 'Enter an API key or reuse an existing account credential.',
      )
      return
    }
    if (selectedIds.length === 0) {
      setFormError(zh ? '请至少选择或输入一个模型 ID。' : 'Select or enter at least one model ID.')
      return
    }

    setSaving(true)
    setFormError('')
    try {
      const finalLabel = label.trim() || derivedLabel
      let credentialRef: string | undefined
      if (credMode === 'reuse') {
        credentialRef = reusedRef
      } else if (trimmedKey) {
        const cacheKey = `${finalLabel}\0${trimmedKey}`
        if (createdCredRef.current?.key === cacheKey) {
          credentialRef = createdCredRef.current.id
        } else {
          const created = await credStore.create(finalLabel, trimmedKey)
          createdCredRef.current = { key: cacheKey, id: created.id }
          credentialRef = created.id
        }
      }

      const takenIds = new Set((configuration?.accounts ?? []).map((row) => row.accountId))
      const accountId = account?.accountId ?? accountIdFor(finalLabel, takenIds, fallbackIdRef.current)
      const selectedSet = new Set(selectedIds)
      const existingById = new Map((account?.models ?? []).map((m) => [m.id, m]))
      // Preserve models of the opposite capability if editing a legacy mixed media account.
      const preservedOther: ConfigModel[] = account
        ? account.models.flatMap((m) => {
            if (selectedSet.has(m.id)) return []
            const otherCaps = (
              m.mediaCapabilities?.length
                ? m.mediaCapabilities
                : m.mediaWire === 'openai-videos'
                  ? (['video'] as const)
                  : (['image'] as const)
            ).filter((c) => c !== kind)
            return otherCaps.length > 0 ? [{ ...m, mediaCapabilities: otherCaps }] : []
          })
        : []
      const kindModels: ConfigModel[] = selectedIds.map((id) => {
        const prev = existingById.get(id)
        const otherCaps = (prev?.mediaCapabilities ?? []).filter((c) => c !== kind)
        return {
          id,
          name: prev?.name || id,
          contextWindow: prev?.contextWindow ?? MEDIA_LIMITS.contextWindow,
          maxTokens: prev?.maxTokens ?? MEDIA_LIMITS.maxTokens,
          ...(prev?.cost ? { cost: prev.cost } : {}),
          mediaCapabilities: [...otherCaps, kind],
          mediaWire: wire,
        }
      })
      const models = [...kindModels, ...preservedOther]
      const saved = await client.save({
        providerId: 'agnes-media-image',
        accountId,
        label: finalLabel,
        baseUrl: trimmedUrl,
        ...(credentialRef ? { credentialRef } : {}),
        model: models[0]!.id,
        models,
        ...(configuration?.revision !== undefined ? { expectedRevision: configuration.revision } : {}),
      })
      await onSaved(saved)
      reportSuccess(
        `media-account-${kind}`,
        kind === 'image'
          ? zh
            ? '已保存专用图像模型'
            : 'Saved dedicated image model'
          : zh
            ? '已保存专用视频模型'
            : 'Saved dedicated video model',
      )
      onCancel()
    } catch (error) {
      const code = failureCode(error)
      if (code === 'CONFIG_REVISION_CONFLICT') {
        const fresh = await client.get().catch(() => undefined)
        if (fresh) await onSaved(fresh)
        setFormError(
          zh ? '配置已被其他操作更新，请重新点击保存。' : 'Configuration changed; try saving again.',
        )
      } else if (code === 'CONFIG_CREDENTIAL_REJECTED') {
        setFormError(zh ? '凭据验证未通过，请检查 API Key。' : 'Credential was rejected.')
      } else {
        setFormError(zh ? '保存失败，请检查地址与模型设置后重试。' : 'Could not save this media model.')
      }
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (!account || !onDelete || saving || !canSave) return
    setSaving(true)
    setFormError('')
    try {
      await onDelete(account.accountId)
      onCancel()
    } catch {
      setFormError(zh ? '删除失败，请重试。' : 'Could not remove this account.')
    } finally {
      setSaving(false)
      setConfirmDelete(false)
    }
  }

  const badgeGlyph = kind === 'image' ? (zh ? '图' : 'I') : zh ? '视' : 'V'

  return (
    <div className="side-editor" data-testid={`media-editor-${kind}`}>
      <p className="agnes-settings-note">
        {kind === 'image'
          ? zh
            ? '填写服务地址与 API Key 后自动测试连接并拉取模型，勾选需要的图像模型保存。'
            : 'Enter Base URL and API Key to test the connection and fetch models automatically, then pick the image models to enable.'
          : zh
            ? '填写服务地址与 API Key 后自动测试连接并拉取模型，勾选需要的视频模型保存。'
            : 'Enter Base URL and API Key to test the connection and fetch models automatically, then pick the video models to enable.'}
      </p>

      {/* Account / Protocol summary card matching native Account details page */}
      <SettingsGroup>
        <div className="agnes-settings-item config-account">
          <span className="agnes-settings-logo" aria-hidden="true">
            {badgeGlyph}
          </span>
          <span className="agnes-settings-item-copy">
            <span className="agnes-settings-item-label">
              {label.trim() || (zh ? activePreset.shortZh : activePreset.shortEn)}
            </span>
            <span className="agnes-settings-item-description" translate="no">
              {hostOf(trimmedUrl) || activePreset.baseUrl}
            </span>
          </span>
        </div>
      </SettingsGroup>

      <SettingsSection title={zh ? '连接' : 'Connection'}>
        <div className="side-editor-fields">
          <Field label={zh ? '接口协议' : 'Protocol'}>
            <SettingsPickerSelect
              data-testid={`media-editor-wire-${kind}`}
              value={wire}
              disabled={saving || presets.length === 1}
              onChange={(event) => handleWireChange(event.currentTarget.value as MediaWire)}
            >
              {presets.map((preset) => (
                <option key={preset.wire} value={preset.wire}>
                  {zh ? preset.labelZh : preset.labelEn}
                </option>
              ))}
            </SettingsPickerSelect>
          </Field>

          {reusableAccounts.length > 0 && (
            <Field label={zh ? '凭据来源' : 'Credential source'}>
              <SettingsPickerSelect
                data-testid={`media-editor-cred-mode-${kind}`}
                value={credMode}
                disabled={saving}
                onChange={(event) => {
                  setCredMode(event.currentTarget.value as 'key' | 'reuse')
                  setFormError('')
                }}
              >
                <option value="key">{zh ? '输入独立 API Key' : 'Enter a dedicated API key'}</option>
                <option value="reuse">
                  {zh ? '复用已有账户的 API Key' : 'Reuse an existing account API key'}
                </option>
              </SettingsPickerSelect>
            </Field>
          )}

          <Field
            label={zh ? '服务地址' : 'Base URL'}
            hint={zh ? '接口地址，通常以 /v1 结尾' : 'Endpoint address, usually ending with /v1'}
          >
            <SettingsInput
              className="side-editor-mono"
              data-testid={`media-editor-baseurl-${kind}`}
              placeholder="https://api.openai.com/v1"
              value={baseUrl}
              disabled={saving}
              onChange={(event) => {
                setBaseUrl(event.target.value)
                setFormError('')
              }}
            />
          </Field>

          {credMode === 'reuse' ? (
            <Field label={zh ? '复用账户' : 'Account to reuse'}>
              <SettingsPickerSelect
                data-testid={`media-editor-reuse-${kind}`}
                value={reusedAccountId}
                disabled={saving}
                onChange={(event) => handleReuseSelect(event.currentTarget.value)}
              >
                <option value="">{zh ? '选择一个已有账户…' : 'Select an existing account…'}</option>
                {reusableAccounts.map((row) => (
                  <option key={row.accountId} value={row.accountId}>
                    {row.label} ({hostOf(row.baseUrl)})
                  </option>
                ))}
              </SettingsPickerSelect>
            </Field>
          ) : (
            <Field
              label={zh ? 'API 密钥' : 'API Key'}
              htmlFor={`media-editor-apikey-${kind}`}
              hint={
                hasSavedKey
                  ? zh
                    ? '留空则保留当前已保存的密钥；填写新密钥会自动测试并更新。'
                    : 'Leave blank to keep the saved key; enter a new key to test and replace it.'
                  : zh
                    ? '加密保存在本地凭据库中，填写后自动测试连接。'
                    : 'Stored encrypted locally and tested automatically.'
              }
            >
              <div className="media-apikey-row">
                <SettingsInput
                  id={`media-editor-apikey-${kind}`}
                  type={showKey ? 'text' : 'password'}
                  autoComplete="off"
                  data-testid={`media-editor-apikey-${kind}`}
                  placeholder={
                    hasSavedKey
                      ? zh
                        ? '输入新密钥或留空保持不变'
                        : 'Enter a new key or keep current'
                      : 'sk-...'
                  }
                  value={apiKey}
                  disabled={saving}
                  onChange={(event) => {
                    setApiKey(event.target.value)
                    setFormError('')
                  }}
                />
                <IconButton
                  name={showKey ? 'eye-off' : 'eye'}
                  label={showKey ? (zh ? '隐藏密钥' : 'Hide key') : zh ? '显示密钥' : 'Show key'}
                  onClick={() => setShowKey((prev) => !prev)}
                />
              </div>
            </Field>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title={zh ? '模型' : 'Models'}>
        <div className="account-field account-compatible-models">
          <div className="account-field-head">
            <span className="field-hint" data-testid={`media-editor-probe-${kind}`} role="status">
              {probe.state === 'loading'
                ? zh
                  ? '正在测试连接并拉取可用模型…'
                  : 'Testing connection and fetching models…'
                : probe.state === 'ok'
                  ? zh
                    ? `✓ 连接成功，拉取到 ${probe.count} 个模型（已优先置顶推荐模型，点击勾选）`
                    : `✓ Connected — fetched ${probe.count} models`
                  : probe.state === 'warn' || probe.state === 'error'
                    ? probe.text
                    : zh
                      ? '填写服务地址与密钥后自动获取，或点击右侧手动拉取。'
                      : 'Fetched automatically once URL and key are set.'}
            </span>
            <Button
              appearance="link"
              size="small"
              htmlType="button"
              data-testid={`media-editor-fetch-${kind}`}
              disabled={
                saving || probe.state === 'loading' || !endpointOk(trimmedUrl) || !hasUsableCredential
              }
              onClick={() => void runProbe()}
            >
              {probe.state === 'loading'
                ? zh
                  ? '正在获取…'
                  : 'Fetching…'
                : zh
                  ? '获取模型'
                  : 'Fetch models'}
            </Button>
          </div>

          {listedIds.length > 12 && (
            <SettingsInput
              aria-label={zh ? '筛选已拉取的模型 ID' : 'Filter fetched model IDs'}
              data-testid={`media-editor-filter-${kind}`}
              placeholder={zh ? '搜索拉取到的模型 ID…' : 'Filter fetched model IDs…'}
              value={filterText}
              disabled={saving}
              onChange={(event) => setFilterText(event.target.value)}
            />
          )}

          {visibleListedIds.length > 0 && (
            <SettingsChipToggle
              label={zh ? '从接口拉取的模型' : 'Models from endpoint'}
              options={visibleListedIds.map((id) => ({ value: id, label: id }))}
              values={selectedIds.filter((id) => visibleListedIds.includes(id))}
              disabled={saving}
              onChange={(nextVisible) => {
                const keptHidden = selectedIds.filter(
                  (id) => listedIds.includes(id) && !visibleListedIds.includes(id),
                )
                updateSelected([...keptHidden, ...nextVisible, ...manualIds])
              }}
            />
          )}

          <SettingsChips
            label={zh ? '手动添加模型 ID' : 'Add model IDs manually'}
            addLabel={zh ? '添加' : 'Add'}
            placeholder={
              kind === 'image'
                ? zh
                  ? '例如 gpt-image-2、dall-e-3'
                  : 'e.g. gpt-image-2, dall-e-3'
                : zh
                  ? '例如 agnes-video-2.5-flash、sora-2'
                  : 'e.g. agnes-video-2.5-flash, sora-2'
            }
            values={manualIds}
            disabled={saving}
            onChange={(nextManual) =>
              updateSelected([...selectedIds.filter((id) => listedIds.includes(id)), ...nextManual])
            }
          />
        </div>
      </SettingsSection>

      <SettingsSection title={zh ? '账户名称' : 'Account name'}>
        <Field
          label={zh ? '显示名称（可选）' : 'Display name (optional)'}
          hint={zh ? `留空将自动命名为「${derivedLabel}」` : `Defaults to "${derivedLabel}"`}
        >
          <SettingsInput
            data-testid={`media-editor-label-${kind}`}
            placeholder={derivedLabel}
            value={label}
            disabled={saving}
            onChange={(event) => setLabel(event.target.value)}
          />
        </Field>
      </SettingsSection>

      {removal && (
        <ModelRemovalDialog
          models={[removal]}
          disabled={saving || !canSave}
          onCancel={() => setRemoval(undefined)}
          onConfirm={() => {
            setSelectedIds((ids) => ids.filter((id) => id !== removal.id))
            setRemoval(undefined)
            setFormError('')
          }}
        />
      )}
      {formError && <Banner tone="error">{formError}</Banner>}

      <div className="side-editor-actions">
        <div>
          {account &&
            onDelete &&
            (confirmDelete ? (
              <span className="side-model-row-actions">
                <Button
                  htmlType="button"
                  appearance="danger"
                  size="small"
                  data-testid={`media-editor-delete-confirm-${kind}`}
                  disabled={saving || !canSave}
                  onClick={() => void handleDelete()}
                >
                  {zh ? '确认删除账户' : 'Confirm remove'}
                </Button>
                <Button
                  htmlType="button"
                  appearance="ghost"
                  size="small"
                  disabled={saving}
                  onClick={() => setConfirmDelete(false)}
                >
                  {zh ? '取消' : 'Cancel'}
                </Button>
              </span>
            ) : (
              <Button
                htmlType="button"
                appearance="danger"
                size="small"
                data-testid={`media-editor-delete-${kind}`}
                disabled={saving || !canSave}
                onClick={() => setConfirmDelete(true)}
              >
                {zh ? '删除账户' : 'Remove account'}
              </Button>
            ))}
        </div>
        <div className="side-editor-actions-group">
          <Button htmlType="button" appearance="ghost" disabled={saving} onClick={onCancel}>
            {zh ? '取消' : 'Cancel'}
          </Button>
          <Button
            htmlType="button"
            appearance="primary"
            data-testid={`media-editor-save-${kind}`}
            disabled={!canSave || saving || selectedIds.length === 0}
            onClick={() => void handleSave()}
          >
            {saving ? (zh ? '保存中…' : 'Saving…') : zh ? '保存配置' : 'Save'}
          </Button>
        </div>
      </div>
    </div>
  )
}
