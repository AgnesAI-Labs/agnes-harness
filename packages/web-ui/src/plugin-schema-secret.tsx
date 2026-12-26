import { type InputHTMLAttributes, useEffect, useRef, useState } from 'react'
import { PLUGIN_CONFIG_NAMESPACE, pluginConfigCatalog } from './locales/plugin-config.js'
import { SettingsInput } from './settings-layout.js'
import { SettingsPickerSelect } from './ui/picker-select.js'
import { StatusDot } from './ui/status-dot.js'
import { useUiText } from './ui-locale.js'

/** Partial reference typing stays local; plaintext never enters the configuration draft. */
export function PluginSchemaSecret({
  value,
  options,
  path,
  onChange,
  onInvalid,
  ...props
}: {
  value: unknown
  options?: readonly { value: string; label: string }[] | undefined
  path: string
  onChange(value: unknown): void
  onInvalid(path: string, invalid: boolean): void
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onInvalid'>) {
  const { t } = useUiText(PLUGIN_CONFIG_NAMESPACE, pluginConfigCatalog)
  const reference = (value: string) => /^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/.test(value)
  const choices = options?.filter((item) => reference(item.value)) ?? []
  const encoded = typeof value === 'string' && value.startsWith('secret://') ? value : 'secret://'
  const published = useRef(encoded)
  const [text, setText] = useState(encoded)
  const [invalid, setInvalid] = useState(false)
  useEffect(() => {
    if (encoded !== published.current) {
      setText(encoded)
      setInvalid(false)
      onInvalid(path, false)
      published.current = encoded
    }
  }, [encoded, path, onInvalid])
  useEffect(() => () => onInvalid(path, false), [path, onInvalid])
  return (
    <>
      {choices.length > 0 && (
        <SettingsPickerSelect
          aria-label={props['aria-label']}
          data-testid={`plugin-config-credential${path || '/'}`}
          disabled={props.disabled}
          value={choices.some((item) => item.value === encoded) ? encoded : ''}
          onChange={(event) => {
            const next = event.target.value
            if (!reference(next)) return
            setText(next)
            setInvalid(false)
            onInvalid(path, false)
            published.current = next
            onChange(next)
          }}
        >
          <option value="">{t('credential.choose')}</option>
          {choices.map((item) => (
            <option key={item.value} value={item.value}>
              {item.label}
            </option>
          ))}
        </SettingsPickerSelect>
      )}
      <SettingsInput
        {...props}
        type="text"
        autoComplete="off"
        value={text}
        aria-invalid={invalid || props['aria-invalid']}
        onChange={(event) => {
          const next = event.currentTarget.value
          const reference = /^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/.test(next)
          if ('secret://'.startsWith(next) || next.startsWith('secret://')) setText(next)
          setInvalid(!reference)
          onInvalid(path, !reference)
          if (reference) {
            published.current = next
            onChange(next)
          }
        }}
      />
      <div className="plugin-schema-secret-meta">
        {!invalid && reference(text) && (
          <span
            className="plugin-schema-secret-status"
            data-testid={`plugin-config-credential-status${path || '/'}`}
          >
            <StatusDot tone="success" />
            {t('credential.configured')}
          </span>
        )}
        <p role={invalid ? 'alert' : undefined}>{t('secretHelp')}</p>
      </div>
    </>
  )
}
