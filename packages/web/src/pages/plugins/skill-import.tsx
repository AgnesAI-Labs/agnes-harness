import type { PackageSource, SkillImportParams, SkillImportResult } from '@agnes/protocol'
import {
  Button,
  CapabilityList,
  CopyableValue,
  Dialog,
  FactList,
  MetaText,
  SettingsDetails,
  SettingsState,
  SettingsToolbar,
} from '@agnes/web-ui'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PluginView } from './admin-view.js'
import { McpImportReview } from './mcp-import-review.js'
import { SkillCandidates } from './skill-candidates.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string
const pending = (result?: SkillImportResult) => result?.state === 'running'
const MEASURE_UNITS = ['bytes', 'depth', 'entries', 'files', 'path'] as const
type MeasureUnit = (typeof MEASURE_UNITS)[number]

function measureUnit(
  code: string | undefined,
  diagnostic: SkillImportResult['diagnostic'],
): MeasureUnit | undefined {
  const named = diagnostic && 'unit' in diagnostic ? diagnostic.unit : undefined
  if (typeof named === 'string' && (MEASURE_UNITS as readonly string[]).includes(named))
    return named as MeasureUnit
  if (diagnostic?.actual === undefined || diagnostic.limit === undefined) return undefined
  if (code === 'SKILL_PATH_INVALID') return 'path'
  if (code === 'SKILL_SIZE_LIMIT' || code === 'SKILL_FILE_REFUSED') return 'bytes'
  return undefined
}

/** Prefer the file, field and measured limit over the generic refusal sentence. */
export function skillImportReason(
  t: Text,
  code: string | undefined,
  diagnostic?: SkillImportResult['diagnostic'],
): string {
  const unit = measureUnit(code, diagnostic)
  if (unit && diagnostic?.actual !== undefined && diagnostic.limit !== undefined)
    return diagnostic.file
      ? t(`skill.import.measure.${unit}`, {
          file: diagnostic.file,
          actual: diagnostic.actual,
          limit: diagnostic.limit,
        })
      : t(`skill.import.measureTotal.${unit}`, { actual: diagnostic.actual, limit: diagnostic.limit })
  if (diagnostic?.file && code === 'SKILL_FILE_REFUSED')
    return t('skill.import.unsupportedFile', { file: diagnostic.file })
  if (
    code === 'SKILL_DESCRIPTION_TOO_LONG' &&
    diagnostic?.actual !== undefined &&
    diagnostic.limit !== undefined
  )
    return t('skill.import.descriptionLength', {
      field: diagnostic.field ?? 'description',
      file: diagnostic.file ?? 'SKILL.md',
      actual: diagnostic.actual,
      limit: diagnostic.limit,
    })
  if (code === 'SKILL_DOCUMENT_PROFILE_UNSUPPORTED' && diagnostic?.field)
    return t('skill.import.unsupportedField', {
      field: diagnostic.field,
      file: diagnostic.file ?? 'SKILL.md',
    })
  if (code === 'SKILL_DOCUMENT_INVALID' && diagnostic?.file)
    return t('skill.import.invalidDocument', { file: diagnostic.file })
  if (!code) return t('skill.import.failed')
  const key = `skill.import.reason.${code}`
  const reason = t(key)
  return reason === key ? t('skill.import.failed') : reason
}

/** Explicit community-install progress is the scoped product exception to page-based editing. */
function useSkillInstall({
  view,
  initialSource,
  enable = false,
  onBeforeCommit,
  onInstalled,
  onClose,
}: {
  view: PluginView
  initialSource: string | PackageSource
  enable?: boolean | undefined
  onBeforeCommit?: (() => Promise<void>) | undefined
  onInstalled?: ((result: SkillImportResult) => void) | undefined
  t: Text
  onClose(): void
}) {
  const [result, setResult] = useState<SkillImportResult>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [closeError, setCloseError] = useState('')
  const [selectedSkills, setSelectedSkills] = useState<string[]>([])
  const [selectedServers, setSelectedServers] = useState<string[]>([])
  const initialChoices = useRef(false)
  const [bindings, setBindings] = useState<Record<string, string>>({})
  const [testConnection, setTestConnection] = useState(false)
  const [mcpSandboxProfile, setMcpSandboxProfile] =
    useState<NonNullable<SkillImportParams['mcpSandboxProfile']>>('strict')
  const [rollbackRequested, setRollbackRequested] = useState(false)
  const api = view.api
  const current = useRef<SkillImportResult>()
  const cancellingRef = useRef(new Map<string, Promise<void>>())
  const cancelledRef = useRef(new Set<string>())
  const active = useRef(false)
  const installedReportedRef = useRef(false)
  const onInstalledRef = useRef(onInstalled)
  onInstalledRef.current = onInstalled
  const accept = useCallback((next: SkillImportResult) => {
    if (next.kind === 'mcp' && next.state === 'prepared' && next.mcp) {
      const available = next.mcp.skills.filter((row) => row.state === 'prepared').map((row) => row.path)
      const initial = !initialChoices.current
      initialChoices.current = true
      setSelectedSkills((previous) =>
        initial ? available : previous.filter((path) => available.includes(path)),
      )
      setSelectedServers(next.mcp.servers.filter((row) => row.selected).map((row) => row.serverId))
    }
    current.current = next
    setResult(next)
    if (!installedReportedRef.current && (next.state === 'installed' || next.state === 'ready')) {
      installedReportedRef.current = true
      onInstalledRef.current?.(next)
    }
  }, [])
  const cancel = useCallback(
    (value = current.current): Promise<void> => {
      const proposalId = value?.proposalId
      if (
        !api ||
        !proposalId ||
        !['prepared', 'running'].includes(value.state) ||
        cancelledRef.current.has(proposalId)
      )
        return Promise.resolve()
      const pending = cancellingRef.current.get(proposalId)
      if (pending) return pending
      const cancellation = api
        .skillImport({ action: 'cancel', proposalId })
        .then((next) => {
          cancelledRef.current.add(proposalId)
          if (current.current?.proposalId === proposalId) current.current = { ...current.current, ...next }
        })
        .finally(() => cancellingRef.current.delete(proposalId))
      cancellingRef.current.set(proposalId, cancellation)
      return cancellation
    },
    [api],
  )
  useEffect(() => {
    active.current = true
    if (!api)
      return () => {
        active.current = false
      }
    let mounted = true
    setBusy(true)
    void api
      .skillImport({
        action: 'check',
        source: typeof initialSource === 'string' ? { type: 'git', ref: initialSource } : initialSource,
        scope: 'user',
        enable,
      })
      .then((next) => {
        if (mounted) accept(next)
        else void cancel(next).catch(() => undefined)
      })
      .catch(() => {
        if (mounted) setError('skill.import.failed')
      })
      .finally(() => {
        if (mounted) setBusy(false)
      })
    return () => {
      mounted = false
      active.current = false
      void cancel().catch(() => undefined)
    }
  }, [api, initialSource, enable, accept, cancel])
  useEffect(() => {
    if (error || result?.state !== 'running' || !result?.proposalId || !api) return
    const proposalId = result.proposalId
    let mounted = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const next = await api.skillImport({ action: 'status', proposalId })
        if (!mounted) return
        accept(next)
        if (pending(next) && next.proposalId === proposalId) timer = setTimeout(poll, 700)
      } catch {
        if (mounted) setError('skill.import.failed')
      }
    }
    timer = setTimeout(poll, 300)
    return () => {
      mounted = false
      clearTimeout(timer)
    }
  }, [api, result?.state, result?.proposalId, error, accept])
  const run = async (action: 'check' | 'commit' | 'rollback', subdirectory?: string) => {
    if (!api || busy) return
    const value = current.current
    if (action === 'commit' && (value?.state !== 'prepared' || !value.proposalId || !value.digest)) return
    if (action === 'rollback' && (!value?.proposalId || !value.digest)) return
    setBusy(true)
    setError('')
    setCloseError('')
    try {
      if (action === 'check') {
        await cancel(value)
        setTestConnection(false)
      }
      if (action === 'commit' && onBeforeCommit) await onBeforeCommit()
      const next = await api.skillImport(
        action === 'check'
          ? {
              action,
              source:
                value?.resolvedSource ??
                (typeof initialSource === 'string' ? { type: 'git', ref: initialSource } : initialSource),
              ...(subdirectory ? { subdirectory } : {}),
              scope: 'user',
              enable,
              ...(Object.keys(bindings).length ? { credentialBindings: bindings } : {}),
              mcpSandboxProfile,
              ...(value?.kind === 'mcp' ? { mcpServers: selectedServers } : {}),
            }
          : {
              action,
              ...(value?.proposalId ? { proposalId: value.proposalId } : {}),
              ...(value?.digest ? { expectedDigest: value.digest } : {}),
              ...(action === 'commit' && value?.kind === 'mcp'
                ? { skillDirectories: selectedSkills, mcpServers: selectedServers, testConnection }
                : {}),
            },
      )
      if (active.current) accept(next)
      else await cancel(next)
    } catch {
      if (active.current) setError('skill.import.failed')
    } finally {
      if (active.current) setBusy(false)
    }
  }
  const close = async () => {
    if (busy) return
    setBusy(true)
    setCloseError('')
    try {
      await cancel()
      if (!active.current) return
      const value = current.current
      if (
        value?.kind === 'mcp' &&
        (value.state === 'installed' ||
          value.phase === 'rolled-back' ||
          (['failed', 'interrupted'].includes(value.state) &&
            ['registering', 'testing', 'rolling-back'].includes(value.phase ?? '')))
      ) {
        window.dispatchEvent(new Event('agnes:plugins-invalidated'))
        await view.refresh()
      }
      if (active.current) onClose()
    } catch {
      if (active.current) {
        setCloseError('skill.import.failed')
        setBusy(false)
      }
    }
  }
  const phase = result?.phase
  const checking =
    pending(result) && ['acquiring', 'identifying', 'validating', 'environment'].includes(phase ?? '')
  const retry = () => {
    if (error && pending(result)) setError('')
    else void run('check')
  }
  return {
    canRemove: result?.kind === 'mcp' && view.canEffect('packages.remove'),
    mcpSandboxProfile,
    setMcpSandboxProfile,
    mcpConfigurationChanged:
      !!result?.mcp &&
      (JSON.stringify([...selectedServers].sort()) !==
        JSON.stringify(
          result.mcp.servers
            .filter((server) => server.selected)
            .map((server) => server.serverId)
            .sort(),
        ) ||
        result.mcp.servers.some(
          (server) =>
            selectedServers.includes(server.serverId) &&
            server.transport === 'stdio' &&
            server.sandboxProfile !== mcpSandboxProfile,
        )),
    selectedServers,
    setSelectedServers,
    result,
    busy,
    error,
    closeError,
    checking,
    phase,
    run,
    close,
    retry,
    selectedSkills,
    setSelectedSkills,
    bindings,
    setBindings,
    testConnection,
    setTestConnection,
    rollbackRequested,
    setRollbackRequested,
  }
}

export function SkillInstallDialog(props: Parameters<typeof useSkillInstall>[0]) {
  const { t } = props
  const flow = useSkillInstall(props)
  const { result, busy, error, closeError, checking, phase, run, close } = flow
  const reason = skillImportReason(t, result?.message, result?.diagnostic)
  return (
    <Dialog
      open
      size="lg"
      title={t('skill.import.title')}
      className="skill-install-dialog"
      onCancel={() => void close()}
      closable={!busy}
      keyboard={!busy}
      mask={{ closable: false }}
      footer={<SkillInstallActions {...flow} t={t} />}
    >
      <div aria-live="polite" aria-busy={busy || pending(result)}>
        <ol className="skill-install-steps" aria-label={t('skill.import.progress')}>
          {['check', 'review', 'install', 'done'].map((step, index) => (
            <li
              key={step}
              aria-current={
                index ===
                (!result || checking
                  ? 0
                  : result.state === 'prepared' || result.state === 'selection_required'
                    ? 1
                    : pending(result)
                      ? 2
                      : 3)
                  ? 'step'
                  : undefined
              }
            >
              {t(`skill.import.step.${step}`)}
            </li>
          ))}
        </ol>
        {(!result || checking) && !error && (
          <SettingsState tone="loading">{t(`skill.import.phase.${phase ?? 'acquiring'}`)}</SettingsState>
        )}
        {(error || closeError) && <SettingsState tone="error">{t(error || closeError)}</SettingsState>}
        {result && (
          <>
            {result.state !== 'selection_required' && (
              <p>
                <strong>{result.name}</strong>{' '}
                {!checking && t(`${result.kind === 'mcp' ? 'mcp' : 'skill'}.import.state.${result.state}`)}
              </p>
            )}
            {result.description && <p>{result.description}</p>}
            {result.message && (
              <SettingsState
                tone={result.state === 'failed' || result.state === 'unsupported' ? 'error' : 'empty'}
              >
                {reason}
              </SettingsState>
            )}
            {result.state === 'selection_required' && !result.candidates?.length && (
              <p>{t('skill.import.noSkills')}</p>
            )}
            {!!result.candidates?.length && (
              <SkillCandidates
                candidates={result.candidates}
                busy={busy}
                t={t}
                onSelect={(candidate) => void run('check', candidate)}
              />
            )}
            {result.state === 'prepared' && result.kind !== 'mcp' && <p>{t('skill.import.help')}</p>}
            {result.kind === 'mcp' && (
              <McpImportReview
                result={result}
                selectedServers={flow.selectedServers}
                onServers={(value) => {
                  flow.setSelectedServers(value)
                  flow.setTestConnection(false)
                }}
                configurationChanged={flow.mcpConfigurationChanged}
                selected={flow.selectedSkills}
                onSelected={flow.setSelectedSkills}
                bindings={flow.bindings}
                onBinding={(key, value) => flow.setBindings((previous) => ({ ...previous, [key]: value }))}
                test={flow.testConnection}
                onTest={flow.setTestConnection}
                busy={busy}
                sandboxProfile={flow.mcpSandboxProfile}
                onSandboxProfile={flow.setMcpSandboxProfile}
                canTest={
                  props.view.canEffect('packages.trust') &&
                  props.view.canEffect('packages.activate') &&
                  (result.mcp?.servers
                    .filter((server) => flow.selectedServers.includes(server.serverId))
                    .every((server) => server.credentialKind === 'none') ||
                    props.view.canEffect('credentials.read'))
                }
                onConfigure={() => void run('check')}
                t={t}
              />
            )}
            {flow.rollbackRequested && (
              <SettingsState tone="error">{t('mcp.import.rollbackHelp')}</SettingsState>
            )}
            {result.environment && (
              <section className="plugin-review-section" aria-label={t('skill.import.environment')}>
                <h4 className="plugin-review-heading">{t('skill.import.environment')}</h4>
                <CapabilityList
                  variant="rows"
                  items={result.environment.map(
                    (item) =>
                      `${item.name}${item.required ? ` ${item.required}` : ''}：${t(`skill.import.env.${item.state}`)}${item.actual ? ` (${item.actual})` : ''}`,
                  )}
                />
                <MetaText>{t('skill.import.unverified')}</MetaText>
              </section>
            )}
            {result.files && (
              <SettingsDetails
                title={t('skill.import.files', { count: result.fileCount ?? result.files.length })}
              >
                {/* biome-ignore lint/a11y/noRedundantRoles: WebKit drops native list role when list-style is none. */}
                <ul role="list" className="skill-import-files">
                  {result.files.map((file) => (
                    <li key={file}>{file}</li>
                  ))}
                </ul>
                <FactList
                  flat
                  rows={[
                    ...(result.digest
                      ? [
                          {
                            key: 'digest',
                            label: t('external.digest'),
                            value: <CopyableValue label={t('external.digest')} value={result.digest} />,
                          },
                        ]
                      : []),
                    ...(result.resolvedSource?.ref
                      ? [
                          {
                            key: 'source',
                            label: t('external.sourceRef'),
                            value: (
                              <CopyableValue
                                label={t('external.sourceRef')}
                                value={result.resolvedSource.ref}
                              />
                            ),
                          },
                        ]
                      : []),
                  ]}
                />
              </SettingsDetails>
            )}
          </>
        )}
      </div>
    </Dialog>
  )
}

function SkillInstallActions({
  result,
  busy,
  error,
  run,
  close,
  retry,
  rollbackRequested,
  setRollbackRequested,
  canRemove,
  mcpConfigurationChanged,
  selectedServers,
  selectedSkills,
  t,
}: ReturnType<typeof useSkillInstall> & { t: Text }) {
  return (
    <SettingsToolbar>
      <Button disabled={busy} onClick={() => void close()}>
        {t(result?.state === 'prepared' || pending(result) ? 'skill.import.cancel' : 'skill.import.close')}
      </Button>
      {result?.state === 'prepared' && !error && (
        <Button
          appearance="primary"
          disabled={
            busy ||
            mcpConfigurationChanged ||
            (result.kind === 'mcp' && !selectedServers.length && !selectedSkills.length) ||
            !!result.mcp?.requiredCredentials.length ||
            !!result.mcp?.issues.length
          }
          onClick={() => void run('commit')}
        >
          {t('skill.import.confirm')}
        </Button>
      )}
      {(error || result?.state === 'failed' || result?.state === 'cancelled') && (
        <Button disabled={busy} onClick={retry}>
          {t('skill.import.retry')}
        </Button>
      )}
      {result?.kind === 'mcp' && ['installed', 'failed', 'interrupted'].includes(result.state) && (
        <Button
          disabled={busy || !canRemove}
          onClick={() => {
            if (rollbackRequested) void run('rollback')
            else setRollbackRequested(true)
          }}
        >
          {t(rollbackRequested ? 'mcp.import.confirmRollback' : 'mcp.import.rollback')}
        </Button>
      )}
    </SettingsToolbar>
  )
}
