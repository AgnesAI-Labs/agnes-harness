import type { ConfigAccount, ConfigSnapshot, MediaKind } from '@agnes/protocol'
import {
  Banner,
  Field,
  reportSuccess,
  SettingsSection,
  SettingsSelect,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  type ModelSlotsState,
  modelSlotsSettings,
} from './model-slots.js'
import { SideModelsPanel, type SideModelsClient } from './side-models.js'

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

const BUILTIN_VIDEO_MODEL_HINTS = new Set(['sora-2', 'sora-2-pro'])

type MediaOption = Readonly<{
  route: string
  model: string
  label: string
  group: 'existing' | 'dedicated'
}>

function collectOptions(accounts: readonly ConfigAccount[], kind: MediaKind): MediaOption[] {
  const out: MediaOption[] = []
  const seen = new Set<string>()
  for (const account of accounts) {
    if (!account.enabled || !account.credentialConfigured) continue
    const dedicated = account.providerId === 'agnes-media-image'
    for (const model of account.models) {
      const caps = model.mediaCapabilities
      const eligible = dedicated
        ? caps?.length
          ? caps.includes(kind)
          : model.mediaWire === 'openai-videos'
            ? kind === 'video'
            : kind === 'image'
        : caps?.length
          ? caps.includes(kind)
          : kind === 'image'
            ? BUILTIN_IMAGE_MODEL_HINTS.has(model.id)
            : BUILTIN_VIDEO_MODEL_HINTS.has(model.id)
      if (!eligible) continue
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

const isZh = () =>
  typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')

export type MediaModelsPanelProps = {
  client: SideModelsClient
  configuration: ConfigSnapshot | undefined
  canSave: boolean
  onSaved(snapshot: ConfigSnapshot): Promise<void> | void
}

/**
 * Settings → Models & accounts section for Image & Video Generation:
 * - Default `image` and `video` slot selectors grouped by existing reusable models vs dedicated media accounts
 * - Embedded dedicated media model account manager (`SideModelsPanel kind="media"`)
 */
export function MediaModelsPanel({ client, configuration, canSave, onSaved }: MediaModelsPanelProps) {
  const zh = isZh()
  const [slotsState, setSlotsState] = useState<ModelSlotsState>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const abortRef = useRef<AbortController>()

  const loadSlots = useCallback(async (signal?: AbortSignal) => {
    try {
      const next = await modelSlotsSettings(undefined, signal)
      if (!signal?.aborted) {
        setSlotsState(next)
        setError('')
      }
    } catch {
      if (!signal?.aborted) setError(zh ? '无法读取媒体模型槽位。' : 'Could not load media model slots.')
    }
  }, [zh])

  useEffect(() => {
    const controller = new AbortController()
    abortRef.current = controller
    void loadSlots(controller.signal)
    return () => controller.abort()
  }, [loadSlots, configuration?.revision])

  const accounts = configuration?.accounts ?? []
  const imageOptions = useMemo(() => collectOptions(accounts, 'image'), [accounts])
  const videoOptions = useMemo(() => collectOptions(accounts, 'video'), [accounts])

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
        reportSuccess('media-slots', zh ? '已保存媒体生成模型设置' : 'Saved media generation model')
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

  const renderSlotSelect = (kind: MediaKind, options: readonly MediaOption[]) => {
    const current = slotsState?.slots[kind]
    const value = current ? JSON.stringify([current.route, current.model]) : ''
    const existing = options.filter((o) => o.group === 'existing')
    const dedicated = options.filter((o) => o.group === 'dedicated')
    const autoLabel =
      options.length === 1
        ? zh
          ? `自动（唯一可用：${options[0]!.label}）`
          : `Automatic (${options[0]!.label})`
        : options.length > 1
          ? zh
            ? '未选择（存在多个可用模型，请明确指定）'
            : 'Not selected (multiple models available — choose one)'
          : zh
            ? '未配置可用模型'
            : 'No eligible model configured'
    const label =
      kind === 'image'
        ? zh
          ? '默认生图模型'
          : 'Default image generation model'
        : zh
          ? '默认生视频模型（二期就绪）'
          : 'Default video generation model (Phase 2)'
    return (
      <Field
        key={kind}
        label={label}
        hint={
          kind === 'image'
            ? zh
              ? '可直接选择上方已配置且具备生图能力的模型，或选择下方自主新增的专用生图模型。'
              : 'Pick an image-capable model from your existing accounts or a dedicated image model below.'
            : zh
              ? '预留视频生成模型槽位；当前一期已支持预先配置，二期接入 OpenAI /v1/videos 兼容协议。'
              : 'Reserved video model slot; Phase 2 enables OpenAI /v1/videos async generation.'
        }
      >
        <SettingsSelect
          data-testid={`media-slot-${kind}`}
          value={value}
          disabled={!canSave || !slotsState?.canSave || busy}
          onChange={(event) => void saveSlot(kind, event.currentTarget.value)}
        >
          <option value="">{autoLabel}</option>
          {existing.length > 0 && (
            <optgroup label={zh ? '已配置模型（复用已有账号）' : 'Existing accounts (reused)'}>
              {existing.map((opt) => (
                <option key={`${opt.route}:${opt.model}`} value={JSON.stringify([opt.route, opt.model])}>
                  {opt.label}
                </option>
              ))}
            </optgroup>
          )}
          {dedicated.length > 0 && (
            <optgroup label={zh ? '专用媒体模型' : 'Dedicated media models'}>
              {dedicated.map((opt) => (
                <option key={`${opt.route}:${opt.model}`} value={JSON.stringify([opt.route, opt.model])}>
                  {opt.label}
                </option>
              ))}
            </optgroup>
          )}
        </SettingsSelect>
      </Field>
    )
  }

  return (
    <div id="media-generation-settings" data-testid="media-generation-settings">
      <SettingsSection
        title={zh ? '图像与视频生成' : 'Image & video generation'}
        description={
          zh
            ? '配置后，在对话中发出画图或生成视频指令即可自动调用对应模型。支持复用已有账号中的生图/生视频模型，也可在下方新增专用媒体模型（可复用已有账号凭据）。'
            : 'Configured models are automatically used when you ask to generate images or videos in conversation. Reuse capable models from existing accounts or add dedicated media models below.'
        }
      >
        {error && <Banner tone="error">{error}</Banner>}
        <div className="side-editor-fields">
          {renderSlotSelect('image', imageOptions)}
          {renderSlotSelect('video', videoOptions)}
        </div>
      </SettingsSection>
      <div style={{ marginTop: '12px' }}>
        <SideModelsPanel
          kind="media"
          client={client}
          configuration={configuration}
          canSave={canSave}
          onSaved={onSaved}
        />
      </div>
    </div>
  )
}

export function mediaModelsPanel(props: MediaModelsPanelProps) {
  return <MediaModelsPanel key={props.configuration?.revision ?? 'loading'} {...props} />
}
