import type { ConfigModel, ThinkingLevel } from '@agnes/protocol'
import {
  Button,
  Disclosure,
  fallbackT,
  Icon,
  IconButton,
  SettingsInput,
  SettingsPickerSelect,
  Switch,
} from '@agnes/web-ui'
import { useRef } from 'react'

const levels: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const levelName = (level: string) => fallbackT(`modelSettings.thinking.${level}`)

function supportsReasoning(model: ConfigModel) {
  return model.thinkingEfforts === undefined
    ? (model.reasoning ?? !!model.thinkingLevelMap)
    : model.thinkingEfforts !== false
}

export function invalidReasoning(model: ConfigModel) {
  const thinking = model.defaultSettings?.thinking
  if (!supportsReasoning(model)) return thinking !== undefined
  const map: Record<string, string> | undefined = model.thinkingEfforts || model.thinkingLevelMap
  // Legacy providers can support reasoning without publishing an explicit map.
  if (!map) return false
  return (
    !Object.keys(map).length ||
    Object.entries(map).some(([level, value]) => !levels.includes(level as ThinkingLevel) || !value.trim()) ||
    (thinking !== undefined && !Object.hasOwn(map, thinking))
  )
}

function withDefault(model: ConfigModel, thinking?: ThinkingLevel) {
  const next = { ...model }
  const settings = { ...model.defaultSettings }
  if (thinking) settings.thinking = thinking
  else delete settings.thinking
  if (Object.keys(settings).length) next.defaultSettings = settings
  else delete next.defaultSettings
  return next
}

export function ModelReasoning({
  model,
  disabled,
  catalogueReadOnly,
  zh,
  onChange,
}: {
  model: ConfigModel
  disabled: boolean
  catalogueReadOnly: boolean
  zh: boolean
  onChange: (model: ConfigModel) => void
}) {
  const enabled = supportsReasoning(model)
  const locked = disabled || catalogueReadOnly
  const map: Record<string, string> | undefined = model.thinkingEfforts || model.thinkingLevelMap
  const rows = Object.entries<string>(map ?? {})
  const spare = levels.filter((level) => !Object.hasOwn(map ?? {}, level))
  const firstAvailable = spare[0]
  const thinking = model.defaultSettings?.thinking
  const previous = useRef<{ id: string; map: Record<string, string> }>()
  const effort = zh ? '默认推理强度' : 'Default reasoning effort'
  const title = zh ? '推理等级' : 'Reasoning levels'
  const parameter = zh ? 'API 参数值' : 'API parameter value'

  function changeMap(next: Record<string, string>) {
    const updated = { ...model, thinkingEfforts: next }
    onChange(thinking && !Object.hasOwn(next, thinking) ? withDefault(updated) : updated)
  }
  function toggle(checked: boolean) {
    if (!checked) {
      previous.current = map ? { id: model.id, map } : undefined
      onChange(withDefault({ ...model, thinkingEfforts: false }))
      return
    }
    const restored = previous.current?.id === model.id ? previous.current.map : map
    changeMap(restored ?? { low: 'low', medium: 'medium', high: 'high' })
  }
  return (
    <div className="model-editor-section">
      <div className="model-editor-line">
        <strong>{zh ? '支持推理' : 'Supports reasoning'}</strong>
        <Switch
          size="small"
          aria-label={zh ? '支持推理' : 'Supports reasoning'}
          disabled={locked}
          checked={enabled}
          onChange={toggle}
        />
        {enabled && (
          <div className="model-editor-line model-editor-effort">
            <span>{effort}</span>
            <SettingsPickerSelect
              label={effort}
              value={thinking ?? ''}
              disabled={disabled}
              onChange={(e) =>
                onChange(withDefault(model, (e.currentTarget.value as ThinkingLevel) || undefined))
              }
            >
              <option value="">{fallbackT('modelSettings.presetAuto')}</option>
              {levels
                .filter((level) => !map || Object.hasOwn(map, level))
                .map((level) => (
                  <option key={level} value={level}>
                    {levelName(level)}
                  </option>
                ))}
            </SettingsPickerSelect>
          </div>
        )}
      </div>
      {enabled && (
        <Disclosure
          className="model-editor-levels"
          variant="plain"
          summary={title}
          meta={
            rows.map(([key]) => levelName(key)).join(zh ? '、' : ', ') || (zh ? '未配置' : 'Not configured')
          }
        >
          <div className="model-editor-map model-editor-map-head">
            <span>{zh ? '等级' : 'Level'}</span>
            <span>{parameter}</span>
            {firstAvailable && !catalogueReadOnly && (
              <Button
                htmlType="button"
                appearance="link"
                size="small"
                icon={<Icon name="plus" />}
                disabled={disabled}
                onClick={() => changeMap({ ...map, [firstAvailable]: '' })}
              >
                {zh ? '添加映射' : 'Add mapping'}
              </Button>
            )}
          </div>
          {rows.map(([key, value], index) => (
            <div key={key} className="model-editor-map">
              <SettingsPickerSelect
                label={`${title} ${index + 1}`}
                value={key}
                disabled={locked}
                onChange={(e) =>
                  changeMap(
                    Object.fromEntries(rows.map(([k, v]) => [k === key ? e.currentTarget.value : k, v])),
                  )
                }
              >
                {levels
                  .filter((level) => level === key || spare.includes(level))
                  .map((level) => (
                    <option key={level} value={level}>
                      {levelName(level)} · {level}
                    </option>
                  ))}
              </SettingsPickerSelect>
              <SettingsInput
                aria-label={`${parameter} ${index + 1}`}
                disabled={locked}
                value={value}
                aria-invalid={!value.trim()}
                onChange={(e) => changeMap({ ...map, [key]: e.currentTarget.value })}
              />
              {!catalogueReadOnly && (
                <IconButton
                  name="x"
                  label={`${zh ? '移除映射' : 'Remove mapping'} ${levelName(key)}`}
                  disabled={disabled}
                  onClick={() => {
                    const next: Record<string, string> = { ...map }
                    delete next[key]
                    changeMap(next)
                  }}
                />
              )}
            </div>
          ))}
        </Disclosure>
      )}
    </div>
  )
}
