import type { PluginConfigSnapshot } from '@agnes/protocol'
import { useCredentialOptions } from '@agnes/resource-control-web/credentials'
import {
  Button,
  Disclosure,
  Icon,
  type PluginFormIssue,
  type PluginSchema,
  PluginSchemaFields,
  pluginSchemaDefault,
  reportSuccess,
  SettingsPickerSelect,
  SettingsState,
  StatusMessage,
  useUiText,
} from '@agnes/web-ui'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PluginConfigApi } from './config-api.js'
import { PLUGIN_CONFIG_ADMIN_NAMESPACE, pluginConfigAdminCatalog } from './config-locale.js'
import type { AdminContext } from './types.js'

type ExactRow = Readonly<{ rowId: string; isCurrent(): boolean; onMissing(): void }>

/** Bundled schema keys that omit explicit titles; zh-CN copy comes from the admin locale catalog. */
const BUNDLED_ZH_SCHEMA_KEYS = new Set([
  'stateDir',
  'promptMaxChars',
  'admissionContextMaxPages',
  'admissionContextTimeoutMs',
])

function withBundledZhSchemaFallback(schema: PluginSchema): PluginSchema {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const props = schema.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return schema
  const zhCatalog = pluginConfigAdminCatalog['zh-CN']
  let changed = false
  const nextProps: Record<string, unknown> = {}
  for (const [key, raw] of Object.entries(props as Record<string, unknown>)) {
    if (!BUNDLED_ZH_SCHEMA_KEYS.has(key) || !raw || typeof raw !== 'object' || Array.isArray(raw)) {
      nextProps[key] = raw
      continue
    }
    const prop = raw as Record<string, unknown>
    const rawLocales = prop['x-locales']
    const locales =
      rawLocales && typeof rawLocales === 'object' && !Array.isArray(rawLocales)
        ? (rawLocales as Record<string, unknown>)
        : undefined
    const rawZh = locales?.['zh-CN']
    const zh =
      rawZh && typeof rawZh === 'object' && !Array.isArray(rawZh)
        ? (rawZh as Record<string, unknown>)
        : undefined
    const nextZh: Record<string, unknown> = { ...(zh ?? {}) }
    const fallbackTitle = zhCatalog[`schema.${key}.title`]
    const fallbackDescription = zhCatalog[`schema.${key}.description`]
    if (typeof prop.title !== 'string' && typeof nextZh.title !== 'string' && fallbackTitle)
      nextZh.title = fallbackTitle
    if (typeof nextZh.description !== 'string' && fallbackDescription)
      nextZh.description = fallbackDescription
    changed = true
    nextProps[key] = { ...prop, 'x-locales': { ...(locales ?? {}), 'zh-CN': nextZh } }
  }
  return changed ? { ...schema, properties: nextProps } : schema
}

/** True when a plugin schema declares editable options or already stores non-empty values. */
function hasConfigurableOptions(schema: unknown, value: unknown): boolean {
  const hasNonEmptyValue =
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.keys(value).length > 0
      : value !== undefined && value !== null
  if (typeof schema === 'boolean') return schema && hasNonEmptyValue
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return false
  const node = schema as Record<string, unknown>
  const props = node.properties
  const hasProps = Boolean(
    props && typeof props === 'object' && !Array.isArray(props) && Object.keys(props).length > 0,
  )
  const hasStructure =
    hasProps ||
    node.additionalProperties === true ||
    Boolean(node.additionalProperties && typeof node.additionalProperties === 'object') ||
    Array.isArray(node.oneOf) ||
    Array.isArray(node.anyOf) ||
    Array.isArray(node.enum) ||
    Object.hasOwn(node, 'const') ||
    typeof node.$ref === 'string' ||
    (typeof node.type === 'string' && node.type !== 'object') ||
    Array.isArray(node.type)
  return hasStructure || hasNonEmptyValue
}

/** The workbench's bound Configure action uses the same editor and permissions as plugin details. */
export function PluginRowConfiguration({
  context,
  packageId,
  target,
}: {
  context: AdminContext
  packageId: string
  target: ExactRow
}) {
  const { profile, clientId } = context
  const api = useMemo(() => new PluginConfigApi({ profile, clientId }), [profile, clientId])
  return (
    <PluginConfigPanel
      api={api}
      id={packageId}
      canSave={!context.readOnly && context.permissions.includes('packages.activate')}
      exactRow={target}
    />
  )
}

export function PluginConfigPanel({
  api,
  id,
  canSave,
  exactRow,
  hasSummary = false,
}: {
  api: PluginConfigApi
  id: string
  canSave: boolean
  exactRow?: ExactRow
  hasSummary?: boolean
}) {
  const { t } = useUiText(PLUGIN_CONFIG_ADMIN_NAMESPACE, pluginConfigAdminCatalog)
  const credentials = useCredentialOptions(id)
  const [snapshot, setSnapshot] = useState<PluginConfigSnapshot>()
  const [rowId, setRowId] = useState('')
  const [draft, setDraft] = useState<unknown>()
  const [issues, setIssues] = useState<readonly PluginFormIssue[]>([])
  const [invalidJson, setInvalidJson] = useState<ReadonlySet<string>>(new Set())
  const [validating, setValidating] = useState(false)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState('')
  const [refusalReason, setRefusalReason] = useState('')
  const [loadVersion, setLoadVersion] = useState(0)
  const [editorVersion, setEditorVersion] = useState(0)
  const alive = useRef(true)
  const generation = useRef(0)
  const onInvalid = useCallback((path: string, invalid: boolean) => {
    setInvalidJson((prior) => {
      if (prior.has(path) === invalid) return prior
      const next = new Set(prior)
      if (invalid) next.add(path)
      else next.delete(path)
      return next
    })
  }, [])
  useEffect(() => {
    void loadVersion
    if (exactRow && !exactRow.isCurrent()) return
    alive.current = true
    const abort = new AbortController()
    void api
      .get(id, abort.signal)
      .then((snapshot) => {
        if (abort.signal.aborted || (exactRow && !exactRow.isCurrent())) return
        const entry = exactRow
          ? snapshot.entries.find(({ rowId }) => rowId === exactRow.rowId)
          : snapshot.entries[0]
        if (exactRow && !entry) {
          setSnapshot(snapshot)
          setRowId('')
          exactRow.onMissing()
          return
        }
        setSnapshot(snapshot)
        setRowId(entry?.rowId ?? '')
        setDraft(entry?.value)
        setIssues([])
        setInvalidJson(new Set())
        setNotice('')
        setRefusalReason('')
      })
      .catch(() => {
        if (!abort.signal.aborted) setNotice('unavailable')
      })
    return () => {
      alive.current = false
      abort.abort()
    }
  }, [api, id, loadVersion, exactRow])
  const entry = snapshot?.entries.find((entry) => entry.rowId === rowId)
  const displaySchema = useMemo(
    () => (entry ? withBundledZhSchemaFallback(entry.schema as PluginSchema) : undefined),
    [entry],
  )
  const configurable = Boolean(entry && hasConfigurableOptions(entry.schema, draft))
  const dirty = Boolean(entry && JSON.stringify(draft) !== JSON.stringify(entry.value))
  useEffect(() => {
    if (!entry || !configurable || invalidJson.size) {
      generation.current++
      setValidating(false)
      return
    }
    const current = ++generation.current
    const abort = new AbortController()
    setValidating(true)
    const timer = setTimeout(() => {
      if (exactRow && !exactRow.isCurrent()) return
      void api
        .validate(id, entry.rowId, draft, abort.signal)
        .then((result) => {
          if (!abort.signal.aborted && generation.current === current) {
            setIssues(result.issues)
            setValidating(false)
          }
        })
        .catch(() => {
          if (!abort.signal.aborted) {
            setNotice('unavailable')
            setIssues([{ path: '', code: 'validation' }])
            setValidating(false)
          }
        })
    }, 180)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [api, id, entry, configurable, draft, invalidJson, exactRow])
  const change = (value: unknown) => {
    setDraft(value)
    setValidating(true)
    setNotice('')
    setRefusalReason('')
  }
  const save = async () => {
    if (!snapshot || !entry || issues.length || invalidJson.size || validating || !canSave) return
    if (exactRow && !exactRow.isCurrent()) return
    setSaving(true)
    try {
      const result = await api.save(id, entry.rowId, draft, snapshot.revision)
      if (!alive.current || (exactRow && !exactRow.isCurrent())) return
      setIssues(result.issues)
      setNotice(result.ok && result.reason === 'saved' ? '' : result.reason)
      setRefusalReason(result.reason === 'refused' ? (result.refusalReason ?? '') : '')
      if (result.ok && result.reason === 'saved') {
        reportSuccess(
          `plugin-config:${id}`,
          t('saved'),
          result.reload === 'next-session' ? { kind: 'new-sessions', message: t('next') } : undefined,
        )
        const latest = await api.get(id).catch(() => {
          if (alive.current) setNotice('refreshFailed')
          return undefined
        })
        if (alive.current && latest && (!exactRow || exactRow.isCurrent())) {
          const refreshed = latest.entries.find((item) => item.rowId === entry.rowId)
          if (exactRow && !refreshed) {
            exactRow.onMissing()
            return
          }
          if (latest.revision === result.revision) {
            setSnapshot(latest)
            setDraft(refreshed?.value)
          } else setNotice('conflict')
        }
      }
    } catch {
      if (alive.current) setNotice('unavailable')
    } finally {
      if (alive.current) setSaving(false)
    }
  }
  return (
    <section data-testid="plugin-config-panel" className="plugin-config-panel" aria-label={t('config')}>
      {notice && (
        <StatusMessage
          kind={notice === 'pending' ? 'pending' : 'error'}
          data-testid="plugin-config-notice"
          action={{ label: t('reload'), onSelect: () => setLoadVersion((value) => value + 1) }}
        >
          {t(notice)}
          {notice === 'refused' && refusalReason && (
            <span data-testid="plugin-config-refusal-reason"> {refusalReason}</span>
          )}
        </StatusMessage>
      )}
      {!snapshot && !notice && <SettingsState tone="loading">{t('loading')}</SettingsState>}
      {snapshot && !entry && <p className="plugin-config-empty">{t('empty')}</p>}
      {(exactRow || (snapshot && (snapshot.entries.length > 1 || configurable))) && (
        <div className="plugin-config-header">
          <div className="plugin-config-header-meta">
            {entry && snapshot && (
              <>
                {exactRow ? (
                  <span className="plugin-config-row-badge" data-testid="plugin-config-exact-row">
                    {entry.rowId}
                  </span>
                ) : snapshot.entries.length > 1 ? (
                  <SettingsPickerSelect
                    aria-label={t('row')}
                    data-testid="plugin-config-entry"
                    className="plugin-config-entry-select"
                    value={rowId}
                    disabled={saving}
                    onChange={(event) => {
                      const next = snapshot.entries.find((item) => item.rowId === event.currentTarget.value)
                      if (next) {
                        setValidating(true)
                        setRowId(next.rowId)
                        setDraft(next.value)
                        setIssues([])
                        setInvalidJson(new Set())
                        setNotice('')
                        setRefusalReason('')
                      }
                    }}
                  >
                    {snapshot.entries.map((item) => (
                      <option key={item.rowId} value={item.rowId}>
                        {item.rowId}
                      </option>
                    ))}
                  </SettingsPickerSelect>
                ) : null}
                <span
                  className="plugin-config-reload-pill"
                  data-reload={entry.reload}
                  data-testid="plugin-config-reload-mode"
                >
                  {t(entry.reload === 'live' ? 'live' : 'next')}
                </span>
              </>
            )}
          </div>
          <Button
            size="small"
            appearance="ghost"
            htmlType="button"
            icon={<Icon name="refresh-cw" />}
            disabled={saving}
            onClick={() => setLoadVersion((value) => value + 1)}
          >
            {t('reload')}
          </Button>
        </div>
      )}
      {entry && snapshot && !configurable && !hasSummary && (
        <p className="plugin-config-empty" data-testid="plugin-config-no-options">
          {t('noOptions')}
        </p>
      )}
      {entry && snapshot && configurable && (
        <>
          {issues.length > 0 && (
            // biome-ignore lint/a11y/noRedundantRoles: WebKit drops native list role when list-style is none.
            <ul role="list" className="plugin-config-errors" data-testid="plugin-config-errors">
              {issues.map((issue) => (
                <li key={`${issue.path}:${issue.code}`}>
                  <span role="alert">
                    {issue.path || '/'}: {t('fieldError', { code: issue.code })}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <form
            className="plugin-config-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault()
              void save()
            }}
          >
            <div className="plugin-config-fields">
              <PluginSchemaFields
                secretOptions={credentials}
                key={`${entry.rowId}:${loadVersion}:${editorVersion}`}
                root={displaySchema ?? (entry.schema as PluginSchema)}
                schema={displaySchema ?? (entry.schema as PluginSchema)}
                value={draft}
                path=""
                issues={issues}
                disabled={!canSave || saving}
                onChange={change}
                onInvalid={onInvalid}
              />
            </div>
            <div className="plugin-config-footer">
              <span className="plugin-config-validating" role="status">
                {validating ? t('validating') : dirty ? t('modified') : ''}
              </span>
              <div className="plugin-config-footer-actions">
                <Button
                  htmlType="button"
                  disabled={!canSave || saving}
                  onClick={() => {
                    setEditorVersion((version) => version + 1)
                    setInvalidJson(new Set())
                    change(pluginSchemaDefault(entry.schema as PluginSchema, entry.schema as PluginSchema))
                  }}
                >
                  {t('defaults')}
                </Button>
                <Button
                  appearance="primary"
                  htmlType="submit"
                  data-testid="plugin-config-save"
                  loading={saving}
                  disabled={!canSave || saving || validating || issues.length > 0 || invalidJson.size > 0}
                >
                  {t('save')}
                </Button>
              </div>
            </div>
          </form>
        </>
      )}
      {entry && snapshot && (configurable || snapshot.audit.some((fact) => fact.rowId === rowId)) && (
        <Disclosure
          variant="plain"
          className="plugin-config-history"
          data-testid="plugin-config-history"
          summary={t('audit')}
        >
          <p className="plugin-config-revision">{t('revision', { revision: snapshot.revision })}</p>
          {snapshot.audit
            .filter((fact) => fact.rowId === rowId)
            .map((fact) => (
              <article key={fact.revision} className="plugin-config-audit-item">
                <p>{t('auditFact', { who: fact.who, when: fact.when })}</p>
                <pre>{JSON.stringify({ before: fact.before, after: fact.after }, null, 2)}</pre>
              </article>
            ))}
        </Disclosure>
      )}
    </section>
  )
}
