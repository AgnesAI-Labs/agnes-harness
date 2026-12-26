import type { ConfigModel, MediaKind, MediaWire } from '@agnes/protocol'
import { tr } from '@agnes/web-foundation/locale-bridge'
import { Button, renderRegion, SettingsCheckbox, SettingsPickerSelect } from '@agnes/web-ui'

import { modelInputChanges } from './model-input-changes.js'

type ModelOverride = {
  input?: NonNullable<ConfigModel['input']> | null | undefined
  mediaCapabilities?: MediaKind[]
  mediaWire?: MediaWire | undefined
}

const isZh = () =>
  typeof document !== 'undefined' && document.documentElement.lang.toLowerCase().startsWith('zh')

/** Per-model declarations; displaying inherited types never writes an override. */
export function accountModelInputs(host: HTMLElement | undefined, changed: () => void) {
  const drafts = new Map<string, ModelOverride>()
  const patch = (id: string, next: Partial<ModelOverride>) => {
    const prev = drafts.get(id) ?? {}
    const merged = { ...prev, ...next }
    if (Object.values(merged).every((v) => v === undefined)) drafts.delete(id)
    else drafts.set(id, merged)
    changed()
  }
  return {
    changes(chosen: ConfigModel[] | undefined, tested: { models: ConfigModel[] } | undefined) {
      return modelInputChanges(this, chosen, tested)
    },
    reset(): void {
      drafts.clear()
    },
    signature(): string {
      return JSON.stringify([...drafts])
    },
    models(models: readonly ConfigModel[]): ConfigModel[] {
      return models.map((model) => {
        const over = drafts.get(model.id)
        if (!over) return model
        const next: ConfigModel = {
          ...model,
          ...(over.input
            ? { input: [...over.input], inputUserOverride: true }
            : over.input === null
              ? { inputUserOverride: false }
              : {}),
        }
        if (over.mediaCapabilities !== undefined) {
          if (over.mediaCapabilities.length > 0) next.mediaCapabilities = [...over.mediaCapabilities]
          else delete next.mediaCapabilities
        }
        if (over.mediaWire !== undefined) next.mediaWire = over.mediaWire
        else if (over.mediaCapabilities !== undefined && over.mediaCapabilities.length === 0)
          delete next.mediaWire
        return next
      })
    },
    declarations(models: readonly ConfigModel[]): ConfigModel[] {
      return models
        .filter((model) => drafts.has(model.id))
        .map(({ id, name, input }) => {
          const over = drafts.get(id)!
          return {
            id,
            name,
            ...(over.input === undefined
              ? {}
              : { input: over.input ?? input ?? ['text'], inputUserOverride: over.input !== null }),
            ...(over.mediaCapabilities !== undefined
              ? { mediaCapabilities: [...over.mediaCapabilities] }
              : {}),
            ...(over.mediaWire ? { mediaWire: over.mediaWire } : {}),
          }
        })
    },
    render(model: ConfigModel | undefined, disabled: boolean): void {
      if (!host) return
      host.hidden = !model
      const over = model ? drafts.get(model.id) : undefined
      const selected = model && (over?.input ?? model.input ?? ['text'])
      const mediaCaps: readonly MediaKind[] = model
        ? (over?.mediaCapabilities ?? model.mediaCapabilities ?? [])
        : []
      const mediaWire = model ? (over?.mediaWire ?? model.mediaWire ?? '') : ''
      const zh = isZh()
      renderRegion(
        host,
        model && selected ? (
          <>
            {over?.input === null ? (
              <p role="status">{tr('accounts.input.pending')}</p>
            ) : (
              <fieldset aria-label={tr('accounts.input.types')}>
                <legend>{tr('accounts.input.types')}</legend>
                {(['text', 'image'] as const).map((type) => (
                  <SettingsCheckbox
                    key={type}
                    label={tr(`accounts.input.${type}`)}
                    value={type}
                    checked={selected.includes(type)}
                    disabled={disabled || (selected.length === 1 && selected.includes(type))}
                    onChange={(event) => {
                      const input = (['text', 'image'] as const).filter((one) =>
                        one === type ? event.currentTarget.checked : selected.includes(one),
                      )
                      if (input.length) patch(model.id, { input })
                    }}
                  />
                ))}
                {(model.inputUserOverride || over?.input) && (
                  <Button
                    appearance="link"
                    htmlType="button"
                    disabled={disabled}
                    onClick={() => {
                      patch(model.id, { input: model.inputUserOverride ? null : undefined })
                    }}
                  >
                    {tr('accounts.input.inherit')}
                  </Button>
                )}
                <p className="field-hint">{tr('accounts.input.hint')}</p>
              </fieldset>
            )}
            <fieldset aria-label={zh ? '媒体生成能力' : 'Media generation capabilities'}>
              <legend>{zh ? '媒体生成能力（可选）' : 'Media generation capabilities (optional)'}</legend>
              {(['image', 'video'] as const).map((kind) => (
                <SettingsCheckbox
                  key={kind}
                  label={
                    kind === 'image'
                      ? zh
                        ? '支持图像生成'
                        : 'Supports image generation'
                      : zh
                        ? '支持视频生成'
                        : 'Supports video generation'
                  }
                  value={kind}
                  checked={mediaCaps.includes(kind)}
                  disabled={disabled}
                  onChange={(event) => {
                    const next = (['image', 'video'] as const).filter((one) =>
                      one === kind ? event.currentTarget.checked : mediaCaps.includes(one),
                    )
                    patch(model.id, { mediaCapabilities: next })
                  }}
                />
              ))}
              {mediaCaps.length > 0 && (
                <div className="account-media-protocol-wrap">
                  <SettingsPickerSelect
                    aria-label={zh ? '媒体生成协议' : 'Media protocol'}
                    value={mediaWire}
                    disabled={disabled}
                    onChange={(event) => {
                      const v = event.currentTarget.value as MediaWire | ''
                      patch(model.id, v ? { mediaWire: v } : { mediaWire: undefined })
                    }}
                  >
                    <option value="">{zh ? '协议：自动识别' : 'Protocol: Auto'}</option>
                    <option value="openrouter-images">
                      {zh ? 'OpenRouter（按模型选择端点）' : 'OpenRouter (endpoint depends on model)'}
                    </option>
                    <option value="openai-images">
                      {zh ? 'OpenAI Images 兼容（/v1/images）' : 'OpenAI Images (/v1/images/generations)'}
                    </option>
                    <option value="openai-videos">
                      {zh ? 'OpenAI Videos 兼容（/v1/videos）' : 'OpenAI Videos (/v1/videos)'}
                    </option>
                  </SettingsPickerSelect>
                </div>
              )}
              <p className="field-hint">
                {zh
                  ? '勾选后，该已配置模型将直接出现在生图/生视频模型选择列表中，无需重复配置密钥。'
                  : 'Checked models appear directly in image/video generation pickers, reusing this account.'}
              </p>
            </fieldset>
          </>
        ) : null,
      )
    },
  }
}
