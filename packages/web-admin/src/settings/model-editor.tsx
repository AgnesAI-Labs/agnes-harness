import type { ConfigModel, MediaKind, MediaWire } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import {
  Button,
  Field,
  fallbackT,
  SettingsCheckbox,
  SettingsInput,
  SettingsPickerSelect,
} from '@agnes/web-ui'
import { useId } from 'react'
import { invalidReasoning, ModelReasoning } from './model-editor-reasoning.js'

const isZh = () =>
  typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')
const protocols: Record<MediaWire, string> = {
  'openai-images': 'OpenAI Images',
  'openrouter-images': 'OpenRouter Images',
  'chat-modalities': 'Chat Modalities',
  'openai-videos': 'OpenAI Videos',
}

function mediaWires(kinds: MediaKind[]): MediaWire[] {
  // A single shared hint cannot specify two different protocols.
  if (kinds.length !== 1) return []
  return kinds.includes('video')
    ? ['openai-videos']
    : ['openai-images', 'openrouter-images', 'chat-modalities']
}

export function modelEditorError(model: ConfigModel): string | undefined {
  const zh = isZh()
  if (!/^[^\p{Cc}\p{Z}\s]{1,256}$/u.test(model.id))
    return zh ? '请填写有效的模型 ID' : 'Enter a valid model ID.'
  if (/\p{Cc}/u.test(model.name) || [...model.name].length > 256)
    return zh ? '请检查显示名称' : 'Check the display name.'
  const { contextWindow, maxTokens } = model
  if (
    [contextWindow, maxTokens].some((n) => n !== undefined && (!Number.isSafeInteger(n) || n < 1)) ||
    (contextWindow !== undefined && maxTokens !== undefined && maxTokens > contextWindow)
  )
    return zh ? '请检查上下文窗口和最大输出 Token' : 'Check the context window and maximum output tokens.'
  if (invalidReasoning(model))
    return zh ? '请检查推理等级映射和默认推理强度' : 'Check reasoning mappings and the default effort.'
  if (model.input?.length === 0) return zh ? '请至少选择一种输入类型' : 'Select at least one input type.'
  if (
    model.mediaWire &&
    model.mediaCapabilities?.length &&
    !mediaWires(model.mediaCapabilities).includes(model.mediaWire)
  )
    return zh ? '请选择匹配的媒体生成协议' : 'Choose a compatible media protocol.'
  return undefined
}

type ModelEditorProps = {
  model: ConfigModel
  adding?: boolean
  disabled?: boolean
  /** Catalogue providers can allow preferences without accepting model declarations. */
  catalogueReadOnly?: boolean
  onChange: (next: ConfigModel) => void
}

export function ModelEditor({
  model,
  adding = false,
  disabled = false,
  catalogueReadOnly = false,
  onChange,
}: ModelEditorProps) {
  const uid = useId()
  const zh = isZh()
  const locked = disabled || catalogueReadOnly
  const name = model.name === model.id ? '' : model.name
  const input = model.input ?? ['text']
  const media = model.mediaCapabilities ?? []
  const mediaLabels = {
    image: zh ? '图片生成' : 'Image generation',
    video: zh ? '视频生成' : 'Video generation',
  }
  const wireLabel = zh ? '媒体生成协议' : 'Media protocol'
  const patch = (changes: Partial<ConfigModel>) => onChange({ ...model, ...changes })

  function limit(key: 'contextWindow' | 'maxTokens', label: string) {
    const id = `${uid}-${key}`
    return (
      <Field label={label} htmlFor={id}>
        <span className="model-editor-limit">
          <SettingsInput
            id={id}
            aria-label={label}
            inputMode="numeric"
            disabled={locked}
            value={model[key] ?? ''}
            placeholder={fallbackT('modelSettings.presetAuto')}
            onChange={(e) => {
              const value = e.currentTarget.value
              if (!/^\d*$/.test(value)) return
              const next = { ...model }
              if (value) {
                next[key] = Number(value)
                // Later endpoint reports then keep these limits.
                next.limitsUserOverride = true
              } else {
                delete next[key]
                if (next.contextWindow === undefined && next.maxTokens === undefined)
                  delete next.limitsUserOverride
              }
              onChange(next)
            }}
          />
          <small aria-hidden="true">{zh ? 'Token' : 'tokens'}</small>
        </span>
      </Field>
    )
  }

  return (
    <div className="model-editor">
      <div className="model-editor-properties">
        <Field label={zh ? '模型 ID' : 'Model ID'}>
          <SettingsInput
            aria-label={zh ? '模型 ID' : 'Model ID'}
            readOnly={!adding}
            disabled={disabled}
            title={model.id}
            value={model.id}
            maxLength={256}
            placeholder={zh ? '输入模型 ID' : 'Enter model ID'}
            onChange={
              adding
                ? (e) => patch({ id: e.currentTarget.value, name: name || e.currentTarget.value })
                : undefined
            }
          />
        </Field>
        <Field label={zh ? '显示名称' : 'Display name'}>
          <SettingsInput
            aria-label={zh ? '显示名称' : 'Display name'}
            disabled={locked}
            value={name}
            maxLength={256}
            placeholder={zh ? '默认使用模型 ID' : 'Defaults to model ID'}
            onChange={(e) => patch({ name: e.currentTarget.value || model.id })}
          />
        </Field>
        {limit('contextWindow', fallbackT('modelSettings.windowLabel'))}
        {limit('maxTokens', zh ? '最大输出 Token' : 'Max output tokens')}
      </div>
      <ModelReasoning
        model={model}
        disabled={disabled}
        catalogueReadOnly={catalogueReadOnly}
        zh={zh}
        onChange={onChange}
      />
      <div className="model-editor-section model-editor-capabilities">
        <div className="model-editor-line">
          <strong>{tr('accounts.input.types')}</strong>
          {model.inputUserOverride === false ? (
            <span className="field-hint" role="status">
              {tr('accounts.input.pending')}
            </span>
          ) : (
            <>
              {(['text', 'image'] as const).map((type) => (
                <SettingsCheckbox
                  key={type}
                  value={type}
                  label={tr(`accounts.input.${type}`)}
                  checked={input.includes(type)}
                  disabled={disabled || (input.length === 1 && input.includes(type))}
                  onChange={(e) =>
                    patch({
                      input: (['text', 'image'] as const).filter((value) =>
                        value === type ? e.currentTarget.checked : input.includes(value),
                      ),
                      inputUserOverride: true,
                    })
                  }
                />
              ))}
              {model.inputUserOverride && (
                <Button
                  appearance="link"
                  htmlType="button"
                  disabled={disabled}
                  onClick={() => patch({ inputUserOverride: false })}
                >
                  {tr('accounts.input.inherit')}
                </Button>
              )}
            </>
          )}
        </div>
        <div className="model-editor-line">
          <strong>{zh ? '媒体生成能力' : 'Media generation'}</strong>
          {(['image', 'video'] as const).map((kind) => (
            <SettingsCheckbox
              key={kind}
              value={kind}
              label={mediaLabels[kind]}
              aria-label={mediaLabels[kind]}
              checked={media.includes(kind)}
              disabled={disabled}
              onChange={(e) => {
                const mediaCapabilities = (['image', 'video'] as const).filter((value) =>
                  value === kind ? e.currentTarget.checked : media.includes(value),
                )
                const next = { ...model, mediaCapabilities }
                delete next.mediaWire
                onChange(next)
              }}
            />
          ))}
        </div>
      </div>
      {media.length > 0 && (
        <div className="model-editor-line">
          <strong>{wireLabel}</strong>
          <SettingsPickerSelect
            label={wireLabel}
            disabled={disabled}
            value={model.mediaWire ?? ''}
            onChange={(e) => {
              const next = { ...model }
              if (e.currentTarget.value) next.mediaWire = e.currentTarget.value as MediaWire
              else delete next.mediaWire
              onChange(next)
            }}
          >
            <option value="">{zh ? '自动识别' : 'Auto detect'}</option>
            {mediaWires(media).map((wire) => (
              <option key={wire} value={wire}>
                {protocols[wire]}
              </option>
            ))}
          </SettingsPickerSelect>
        </div>
      )}
    </div>
  )
}
