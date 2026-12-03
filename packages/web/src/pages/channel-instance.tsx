import { CredentialCreate, useCredentialWrite } from '@agnes/resource-control-web/credential-create'
import { CREDENTIALS_CHANGED, credentialFailure } from '@agnes/resource-control-web/credentials-api'
import { Field, Select, SettingsCheckbox, SettingsDetails, SettingsInput } from '@agnes/web-ui'
import { type MutableRefObject, useEffect, useId, useRef, useState } from 'react'
import { channelText } from '../channels/channel-locale.js'
import { channelName } from './channel-name.js'
import { ChannelOptions } from './channel-options.js'
import type { Instance, Provider } from './channel-types.js'

export type CredentialResolver = () => Promise<Record<string, string> | undefined>

type CredentialFieldHint = {
  label?: { en: string; 'zh-CN'?: string }
  placeholder?: string
  docsUrl?: string
}

function credentialFieldMeta(provider: Provider, key: string): CredentialFieldHint | undefined {
  const fields = provider.manifest.credentials.fields as Record<string, CredentialFieldHint> | undefined
  return fields && Object.hasOwn(fields, key) ? fields[key] : undefined
}

function hasControlOrSpace(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) return true
  }
  return false
}

function safeHttpsUrl(raw: string | undefined): string | undefined {
  if (!raw || raw !== raw.trim() || hasControlOrSpace(raw) || !raw.startsWith('https://')) {
    return undefined
  }
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
  } catch {
    return undefined
  }
}

export function InstanceForm({
  value,
  provider,
  credentials,
  disabled,
  zh,
  hideCredentials = false,
  onChange,
  resolveCredentials,
}: {
  value: Instance
  provider: Provider
  credentials: { id: string; label: string }[]
  disabled: boolean
  zh: boolean
  hideCredentials?: boolean | undefined
  onChange(value: Instance): void
  resolveCredentials?: MutableRefObject<CredentialResolver | undefined>
}) {
  const prefix = useId()
  const [allowFromText, setAllowFromText] = useState(value.allowFrom.join(','))
  const write = useCredentialWrite()
  // Metadata of credentials created here, shown until the shared list catches up.
  const [created, setCreated] = useState<{ id: string; label: string }[]>([])
  const [inlineError, setInlineError] = useState('')
  // Secret drafts live only in uncontrolled password inputs, never in React state.
  const inlineInputs = useRef<Record<string, HTMLInputElement | null>>({})
  const lang = zh ? 'zh-CN' : 'en'
  const knownIds = new Set([...credentials.map((c) => c.id), ...created.map((c) => c.id)])
  const externalRefs = Object.values(value.credentialRefs)
    .filter((ref) => ref && !knownIds.has(ref))
    .map((ref) => ({
      id: ref,
      label: `${channelText('channel.auth.storedCredential', undefined, lang)} (${ref})`,
    }))
  const choices = [
    ...credentials,
    ...created.filter((item) => !credentials.some((c) => c.id === item.id)),
    ...externalRefs,
  ]

  useEffect(() => {
    const inputs = inlineInputs.current
    return () => {
      for (const input of Object.values(inputs)) {
        if (input) input.value = ''
      }
    }
  }, [])

  const select = (key: string, ref: string | undefined) => {
    const refs = { ...value.credentialRefs }
    if (ref) {
      refs[key] = ref
      const input = inlineInputs.current[key]
      if (input) input.value = ''
    } else {
      delete refs[key]
    }
    setInlineError('')
    onChange({ ...value, credentialRefs: refs })
  }

  if (resolveCredentials) {
    resolveCredentials.current = async () => {
      const refs: Record<string, string> = { ...value.credentialRefs }
      const keys = [...provider.manifest.credentials.required, ...provider.manifest.credentials.optional]
      let changed = false
      for (const key of keys) {
        if (refs[key]) continue
        const input = inlineInputs.current[key]
        const raw = input?.value ?? ''
        if (!raw.trim()) continue
        if (write.blocked) {
          if (input) input.value = ''
          setInlineError(
            zh
              ? '当前权限不允许直接保存凭据，请选择已有凭据。'
              : 'Current permissions do not allow saving credentials. Choose an existing credential instead.',
          )
          return undefined
        }
        const meta = credentialFieldMeta(provider, key)
        const fieldLabel = (zh ? meta?.label?.['zh-CN'] : undefined) || meta?.label?.en || key
        const label = `${channelName(provider.manifest, zh)} ${fieldLabel}`.trim().slice(0, 128)
        try {
          const saved = await write.api.create(label, raw)
          if (!saved.id.startsWith('secret://')) {
            setInlineError(
              zh
                ? '凭据保存结果无效，请重新输入并重试。'
                : 'Saved credential reference was invalid. Try again.',
            )
            if (changed) onChange({ ...value, credentialRefs: refs })
            return undefined
          }
          refs[key] = saved.id
          changed = true
          setCreated((previous) => [...previous, { id: saved.id, label: saved.label }])
          window.dispatchEvent(
            new CustomEvent(CREDENTIALS_CHANGED, { detail: { mode: 'create', id: saved.id } }),
          )
        } catch (cause) {
          const reason = credentialFailure(cause)
          setInlineError(
            reason === 'denied' || reason === 'readOnly'
              ? zh
                ? '没有写入凭据的权限，请检查权限后重新输入。'
                : 'Permission denied while saving credential. Re-enter after checking permissions.'
              : zh
                ? '无法保存凭据，请重新输入并重试。'
                : 'Could not save the credential. Re-enter the secret and try again.',
          )
          if (changed) onChange({ ...value, credentialRefs: refs })
          return undefined
        } finally {
          if (input) input.value = ''
        }
      }
      setInlineError('')
      if (changed) onChange({ ...value, credentialRefs: refs })
      return refs
    }
  }

  const credential = (key: string, optional = false) => {
    const meta = credentialFieldMeta(provider, key)
    const fieldLabel = (zh ? meta?.label?.['zh-CN'] : undefined) || meta?.label?.en || key
    const docsUrl = safeHttpsUrl(meta?.docsUrl)
    const selectedRef = value.credentialRefs[key]
    return (
      <div key={key} className="channel-credential-group">
        <div className="channel-credential-field">
          <Field
            label={fieldLabel + (optional ? '' : ' *')}
            optional={optional}
            htmlFor={`${prefix}-credential-${key}`}
            hint={
              docsUrl ? (
                <a
                  className="channel-credential-docs"
                  href={docsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid={`channel-credential-docs-${key}`}
                >
                  {zh ? '获取说明' : 'How to get this'}
                </a>
              ) : undefined
            }
          >
            <Select
              id={`${prefix}-credential-${key}`}
              aria-label={key}
              disabled={disabled}
              allowClear
              placeholder={zh ? '选择已保存的凭据' : 'Choose a saved credential'}
              value={selectedRef ?? null}
              options={choices.map((item) => ({ value: item.id, label: item.label }))}
              notFoundContent={
                zh
                  ? '暂无凭据，可直接输入或点击“新建凭据”'
                  : 'No credentials yet. Enter below or use New credential.'
              }
              onChange={(ref: string | undefined) => select(key, ref)}
            />
          </Field>
          <CredentialCreate
            testId="channel-credential-create"
            write={write}
            disabled={disabled}
            onCreated={(item) => {
              setCreated((previous) => [...previous, { id: item.id, label: item.label }])
              select(key, item.id)
            }}
          />
        </div>
        {!selectedRef && (
          <div className="channel-credential-inline">
            <SettingsInput
              ref={(node) => {
                inlineInputs.current[key] = node
              }}
              type="password"
              autoComplete="new-password"
              data-testid={`channel-credential-inline-${key}`}
              aria-label={`${fieldLabel} (${zh ? '直接输入密钥' : 'inline secret'})`}
              placeholder={
                meta?.placeholder ??
                (zh
                  ? '或直接粘贴新密钥（提交时自动存入凭据库）'
                  : 'Or paste a new secret (saved to credentials on submit)')
              }
              disabled={disabled || !!write.blocked}
              onChange={() => {
                if (inlineError) setInlineError('')
              }}
            />
          </div>
        )}
      </div>
    )
  }

  return (
    <fieldset disabled={disabled} className="channel-instance channel-credential-form">
      <legend className="visually-hidden">{value.id || (zh ? '新实例' : 'New instance')}</legend>
      {!hideCredentials && (
        <div className="channel-form-section">
          <h5>{zh ? '连接凭据' : 'Connection credentials'}</h5>
          <p>
            {zh
              ? '选择已保存的凭据，或在字段下方直接输入新密钥；密钥只写入、不会显示在此页面。'
              : 'Choose a saved credential or paste a new secret below. Secret values are write-only.'}
          </p>
          <div className="channel-field-grid">
            {provider.manifest.credentials.required.map((key) => credential(key))}
          </div>
          {inlineError && (
            <p role="alert" className="channel-notice" data-testid="channel-credential-inline-error">
              {inlineError}
            </p>
          )}
        </div>
      )}
      <ChannelOptions
        provider={provider}
        value={value.config ?? {}}
        disabled={disabled}
        onChange={(config) => onChange({ ...value, config })}
      />
      <SettingsDetails title={zh ? '高级设置' : 'Advanced settings'} compact>
        <div className="channel-advanced">
          {!!provider.manifest.credentials.optional.length && (
            <div className="channel-field-grid">
              {provider.manifest.credentials.optional.map((key) => credential(key, true))}
            </div>
          )}
          <Field
            label={zh ? '允许的用户 ID' : 'Allowed user IDs'}
            htmlFor={`${prefix}-allowFrom`}
            hint={
              zh
                ? '多个 ID 用逗号分隔，留空允许所有用户。'
                : 'Separate IDs with commas. Leave empty to allow all users.'
            }
          >
            <SettingsInput
              id={`${prefix}-allowFrom`}
              disabled={disabled}
              value={allowFromText}
              onChange={(event) => {
                setAllowFromText(event.target.value)
                onChange({
                  ...value,
                  allowFrom: event.target.value
                    .split(/[,，\n]/)
                    .map((s) => s.trim())
                    .filter(Boolean),
                })
              }}
            />
          </Field>
          <SettingsCheckbox
            disabled={disabled}
            label={zh ? '群聊需要 @机器人' : 'Require a bot mention in groups'}
            checked={value.requireMention}
            onChange={(event) => onChange({ ...value, requireMention: event.target.checked })}
          />
        </div>
      </SettingsDetails>
    </fieldset>
  )
}
