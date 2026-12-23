import { type ReactNode, useState } from 'react'
import { PLUGIN_CONFIG_NAMESPACE, pluginConfigCatalog } from './locales/plugin-config.js'
import { PluginSchemaJson } from './plugin-schema-json.js'
import {
  childPath,
  isSchemaObject,
  type PluginSchema,
  pluginFormKind,
  pluginSchemaDefault,
  pluginSchemaText,
  pluginVariantIndex,
  resolvePluginSchema,
} from './plugin-schema-model.js'
import { PluginSchemaSecret } from './plugin-schema-secret.js'
import { SettingsInput } from './settings-layout.js'
import { Button } from './ui/button.js'
import { SettingsPickerSelect } from './ui/picker-select.js'
import { useUiText } from './ui-locale.js'

export type PluginFormIssue = Readonly<{ path: string; code: string }>
export interface PluginSchemaFieldsProps {
  root: PluginSchema
  schema: PluginSchema
  value: unknown
  path: string
  depth?: number
  suppressTitle?: boolean
  secretOptions?: readonly { value: string; label: string }[] | undefined
  disabled?: boolean
  issues: readonly PluginFormIssue[]
  onChange(value: unknown): void
  onInvalid(path: string, invalid: boolean): void
}

/** Format a schema property identifier into a readable label when no explicit title is provided. */
function humanizePropertyKey(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
  if (!spaced) return key
  return spaced.charAt(0).toUpperCase() + spaced.slice(1)
}

/** datetime-local has no zone. Keep the UTC clock so the controlled value does not shift. */
function dateControlValue(format: unknown, value: unknown): string {
  const text = String(value ?? '')
  if (format !== 'date-time' || text === '') return text
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})/.exec(text)
  return match ? `${match[1]}T${match[2]}` : text
}
function dateCommitValue(format: unknown, value: string): string {
  if (format !== 'date-time' || value === '') return value
  return `${value}:00Z`
}

export function PluginSchemaFields(props: PluginSchemaFieldsProps) {
  const { root, value, path, issues, onChange, onInvalid, disabled = false, depth = 0 } = props
  const { t, locale } = useUiText(PLUGIN_CONFIG_NAMESPACE, pluginConfigCatalog)
  const schema = resolvePluginSchema(root, props.schema)
  const node = isSchemaObject(schema) ? schema : {}
  const title = pluginSchemaText(node, 'title', locale)
  const description = pluginSchemaText(node, 'description', locale)
  const kind = pluginFormKind(schema, depth)
  const [branch, setBranch] = useState<number | undefined>()
  const [newKey, setNewKey] = useState('')
  const id = `plugin-config-field-${encodeURIComponent(path)}-${depth}`
  const fieldIssues = issues.filter((issue) => issue.path === path)
  const common = {
    id,
    disabled: disabled || node.readOnly === true,
    'aria-label': title ?? (path || t('title')),
    'aria-invalid': fieldIssues.length > 0,
    'aria-describedby': `${id}-help`,
    'data-testid': `plugin-config-field${path || '/'}`,
  }
  const child = (
    childSchema: PluginSchema,
    childValue: unknown,
    key: string | number,
    change: (value: unknown) => void,
    suppressTitle = false,
  ) => (
    <PluginSchemaFields
      key={key}
      root={root}
      schema={childSchema}
      value={childValue}
      path={childPath(path, key)}
      depth={depth + 1}
      suppressTitle={suppressTitle}
      disabled={common.disabled}
      secretOptions={props.secretOptions}
      issues={issues}
      onChange={change}
      onInvalid={onInvalid}
    />
  )
  const secret =
    node['x-secret'] === true || node.writeOnly === true || node.format === 'credential-reference'
  let control: ReactNode
  if (secret) {
    control = (
      <PluginSchemaSecret
        options={props.secretOptions}
        {...common}
        path={path}
        value={value}
        onChange={onChange}
        onInvalid={onInvalid}
      />
    )
  } else if (kind === 'json') {
    control = (
      <PluginSchemaJson
        path={path}
        value={value}
        disabled={common.disabled}
        onChange={onChange}
        onInvalid={onInvalid}
      />
    )
  } else if (kind === 'variant') {
    const variants = (node.oneOf ?? node.anyOf) as PluginSchema[]
    const index = branch ?? pluginVariantIndex(variants, value)
    const selected = variants[index] ?? true
    control = (
      <div className="plugin-schema-variant">
        <div className="plugin-schema-variant-bar">
          <SettingsPickerSelect
            {...common}
            data-testid={`plugin-config-variant${path || '/'}`}
            aria-label={t('variant')}
            value={index}
            onChange={(event) => setBranch(Number(event.currentTarget.value))}
          >
            {variants.map((variant, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: array positions and schema branch indices are the JSON pointer identities.
              <option key={index} value={index}>
                {isSchemaObject(variant)
                  ? String(variant.title ?? `${t('variant')} ${index + 1}`)
                  : `${t('variant')} ${index + 1}`}
              </option>
            ))}
          </SettingsPickerSelect>
          <Button
            size="small"
            htmlType="button"
            disabled={common.disabled}
            onClick={() => onChange(pluginSchemaDefault(root, selected))}
          >
            {t('defaults')}
          </Button>
        </div>
        <p>{t('variantHelp')}</p>
        <PluginSchemaFields
          key={index}
          root={root}
          schema={selected}
          value={value}
          path={path}
          depth={depth + 1}
          disabled={common.disabled}
          issues={issues}
          onChange={onChange}
          onInvalid={onInvalid}
        />
      </div>
    )
  } else if (kind === 'object') {
    if (!isSchemaObject(value))
      control = (
        <PluginSchemaJson
          path={path}
          value={value}
          disabled={common.disabled}
          onChange={onChange}
          onInvalid={onInvalid}
        />
      )
    else {
      const properties = isSchemaObject(node.properties) ? node.properties : {}
      const required = Array.isArray(node.required) ? (node.required as string[]) : []
      const update = (key: string, next: unknown) => onChange({ ...value, [key]: next })
      const remove = (key: string) =>
        onChange(Object.fromEntries(Object.entries(value).filter(([name]) => name !== key)))
      control = (
        <div className="plugin-schema-group">
          {Object.entries(properties).map(([key, schema]) => {
            const resolved = resolvePluginSchema(root, schema as PluginSchema)
            const propNode = isSchemaObject(resolved) ? resolved : {}
            const propTitle = pluginSchemaText(propNode, 'title', locale)
            const hasDefault = Object.hasOwn(propNode, 'default')
            const isCustomized =
              Object.hasOwn(value, key) &&
              hasDefault &&
              JSON.stringify(value[key]) !== JSON.stringify(propNode.default)
            return (
              <fieldset key={key} className="plugin-schema-fieldset" disabled={common.disabled}>
                <legend>
                  <span>
                    {propTitle ?? humanizePropertyKey(key)}
                    {required.includes(key) ? ` · ${t('required')}` : ''}
                  </span>
                  {isCustomized && (
                    <span className="plugin-schema-legend-meta">
                      <span
                        className="plugin-schema-customized"
                        data-testid={`plugin-config-customized${childPath(path, key)}`}
                      >
                        {t('customized')}
                      </span>
                      <Button
                        size="small"
                        appearance="ghost"
                        htmlType="button"
                        data-testid={`plugin-config-reset${childPath(path, key)}`}
                        disabled={common.disabled}
                        onClick={() => update(key, structuredClone(propNode.default))}
                      >
                        {t('resetDefault')}
                      </Button>
                    </span>
                  )}
                </legend>
                {Object.hasOwn(value, key) ? (
                  <>
                    {child(schema as PluginSchema, value[key], key, (next) => update(key, next), true)}
                    <div className="plugin-schema-fieldset-actions">
                      <Button
                        size="small"
                        appearance="ghost"
                        htmlType="button"
                        disabled={common.disabled}
                        onClick={() => remove(key)}
                      >
                        {t('clear')}
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="plugin-schema-fieldset-actions">
                    <Button
                      size="small"
                      htmlType="button"
                      disabled={common.disabled}
                      onClick={() => update(key, pluginSchemaDefault(root, schema as PluginSchema))}
                    >
                      {t('create')}
                    </Button>
                  </div>
                )}
              </fieldset>
            )
          })}
          {Object.entries(value)
            .filter(([key]) => !Object.hasOwn(properties, key))
            .map(([key, item]) => (
              <fieldset key={key} className="plugin-schema-fieldset">
                <legend>{key}</legend>
                <SettingsInput
                  aria-label={t('rename')}
                  data-testid={`plugin-config-key${childPath(path, key)}`}
                  disabled={common.disabled}
                  defaultValue={key}
                  onBlur={(event) => {
                    const name = event.currentTarget.value
                    if (name && name !== key && !Object.hasOwn(value, name))
                      onChange(
                        Object.fromEntries(
                          Object.entries(value).map(([existing, value]) => [
                            existing === key ? name : existing,
                            value,
                          ]),
                        ),
                      )
                    else event.currentTarget.value = key
                  }}
                />
                {child((node.additionalProperties ?? true) as PluginSchema, item, key, (next) =>
                  update(key, next),
                )}
                <div className="plugin-schema-fieldset-actions">
                  <Button
                    size="small"
                    appearance="ghost"
                    htmlType="button"
                    disabled={common.disabled}
                    onClick={() => remove(key)}
                  >
                    {t('remove')}
                  </Button>
                </div>
              </fieldset>
            ))}
          {node.additionalProperties !== false && (
            <div className="plugin-schema-add-key">
              <SettingsInput
                aria-label={t('key')}
                data-testid={`plugin-config-new-key${path || '/'}`}
                disabled={common.disabled}
                value={newKey}
                onChange={(event) => setNewKey(event.currentTarget.value)}
              />
              <Button
                size="small"
                htmlType="button"
                data-testid={`plugin-config-add-key${path || '/'}`}
                disabled={common.disabled || !newKey || Object.hasOwn(value, newKey)}
                onClick={() => {
                  update(
                    newKey,
                    pluginSchemaDefault(root, (node.additionalProperties ?? true) as PluginSchema),
                  )
                  setNewKey('')
                }}
              >
                {t('addKey')}
              </Button>
            </div>
          )}
        </div>
      )
    }
  } else if (kind === 'array') {
    if (!Array.isArray(value))
      control = (
        <PluginSchemaJson
          path={path}
          value={value}
          disabled={common.disabled}
          onChange={onChange}
          onInvalid={onInvalid}
        />
      )
    else
      control = (
        <div className="agnes-settings-stack">
          {value.map((item, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: array positions and schema branch indices are the JSON pointer identities.
            <fieldset key={index} className="plugin-schema-subcard">
              <legend>{index + 1}</legend>
              {child((node.items ?? true) as PluginSchema, item, index, (next) =>
                onChange(value.map((item, i) => (i === index ? next : item))),
              )}
              <div className="plugin-schema-fieldset-actions">
                <Button
                  size="small"
                  appearance="ghost"
                  htmlType="button"
                  disabled={common.disabled}
                  onClick={() => onChange(value.filter((_, i) => i !== index))}
                >
                  {t('remove')}
                </Button>
              </div>
            </fieldset>
          ))}
          <Button
            size="small"
            htmlType="button"
            data-testid={`plugin-config-add-item${path || '/'}`}
            disabled={common.disabled || (typeof node.maxItems === 'number' && value.length >= node.maxItems)}
            onClick={() =>
              onChange([...value, pluginSchemaDefault(root, (node.items ?? true) as PluginSchema)])
            }
          >
            {t('add')}
          </Button>
        </div>
      )
  } else if (kind === 'enum') {
    const choices = (Array.isArray(node.enum) ? node.enum : [node.const]) as unknown[]
    const selected = choices.findIndex((item) => JSON.stringify(item) === JSON.stringify(value))
    control = (
      <SettingsPickerSelect
        {...common}
        value={selected}
        onChange={(event) => onChange(structuredClone(choices[Number(event.currentTarget.value)]))}
      >
        {selected < 0 && <option value={-1}>{JSON.stringify(value)}</option>}
        {choices.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: array positions and schema branch indices are the JSON pointer identities.
          <option key={index} value={index}>
            {typeof item === 'string' ? item : JSON.stringify(item)}
          </option>
        ))}
      </SettingsPickerSelect>
    )
  } else if (kind === 'boolean') {
    control = (
      <input
        {...common}
        className="plugin-schema-switch"
        type="checkbox"
        checked={value === true}
        onChange={(event) => onChange(event.currentTarget.checked)}
      />
    )
  } else if (kind === 'null') {
    control = (
      <PluginSchemaJson
        path={path}
        value={value}
        disabled={common.disabled}
        onChange={onChange}
        onInvalid={onInvalid}
      />
    )
  } else {
    const format =
      node.format === 'email'
        ? 'email'
        : node.format === 'uri'
          ? 'url'
          : node.format === 'date'
            ? 'date'
            : node.format === 'date-time'
              ? 'datetime-local'
              : 'text'
    const shown = kind === 'number' ? String(value ?? '') : dateControlValue(node.format, value)
    control = (
      <>
        <SettingsInput
          {...common}
          type={kind === 'number' ? 'number' : format}
          step={node.type === 'integer' ? 1 : 'any'}
          {...(node.format === 'date' || node.format === 'date-time' ? { 'data-format': node.format } : {})}
          value={shown}
          onChange={(event) => {
            const next = event.currentTarget.value
            onChange(
              kind === 'number' ? (next === '' ? null : Number(next)) : dateCommitValue(node.format, next),
            )
          }}
        />
      </>
    )
  }
  return (
    <div
      className="config-field plugin-schema-node"
      data-schema-kind={kind}
      data-testid={`plugin-config-node${path || '/'}@${depth}`}
    >
      {title !== undefined && !props.suppressTitle && <label htmlFor={id}>{title}</label>}
      {control}
      <div id={`${id}-help`} className="plugin-schema-help">
        {description !== undefined && <p>{description}</p>}
        {typeof node.format === 'string' && <p>{t('format', { format: node.format })}</p>}
        {fieldIssues.map((issue, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: array positions and schema branch indices are the JSON pointer identities.
          <p role="alert" key={`${issue.code}:${index}`}>
            {t('invalid', { code: issue.code })}
          </p>
        ))}
      </div>
    </div>
  )
}
