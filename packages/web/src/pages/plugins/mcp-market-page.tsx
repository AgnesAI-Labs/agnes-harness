import type { McpMarketEntry, McpServerDescriptor } from '@agnes/resource-control-web/types'
import {
  Badge,
  Banner,
  Button,
  CatalogIcon,
  ConfirmDialog,
  Field,
  MetaText,
  PLUGIN_PRESENTATION_NAMESPACE,
  PushPage,
  pluginPresentationCatalog,
  SettingsInput,
  SettingsState,
  StateSwitch,
  usePushStack,
  useUiText,
} from '@agnes/web-ui'
import { useState } from 'react'
import {
  mcpDescriptionOf,
  mcpEntryUnsupported,
  mcpInstallCommand,
  mcpNotesOf,
  requiredMcpFields,
} from './mcp-market-logic.js'
import { pluginPage, pluginPageId } from './route.js'
import type { useMcpMarket } from './use-mcp-market.js'

type Text = (key: string, vars?: Readonly<Record<string, string | number>>) => string

function McpMarketDetailBody({
  entry,
  server,
  mcp,
  t,
  onDone,
}: {
  entry: McpMarketEntry
  server: McpServerDescriptor | undefined
  mcp: ReturnType<typeof useMcpMarket>
  t: Text
  onDone(): void
}) {
  const { locale } = useUiText(PLUGIN_PRESENTATION_NAMESPACE, pluginPresentationCatalog)
  const required = requiredMcpFields(entry)
  const [secrets, setSecrets] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const busy = mcp.state.busyId === entry.id
  const unsupported = mcpEntryUnsupported(entry)
  const manualOnly = entry.showInstallLink === false
  const notes = mcpNotesOf(entry, locale)
  const lockedReason = mcp.state.context?.readOnly
    ? t('mcp.market.readOnly')
    : !mcp.canManage
      ? t('mcp.market.permissionMissing')
      : unsupported
        ? t('mcp.market.unsupported')
        : undefined

  const handleInstall = async () => {
    const missing = required.some((field) => !(secrets[field.name] ?? '').trim())
    if (missing) {
      setError(t('mcp.market.missingRequired'))
      return
    }
    setError('')
    try {
      await mcp.install(entry, secrets)
      onDone()
    } catch (cause) {
      setError(
        t('mcp.market.installFailed', {
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
      )
    }
  }

  return (
    <div className="plugins-market-detail" data-testid="mcp-market-detail">
      <div className="plugins-market-detail-head">
        <CatalogIcon id={entry.id} category="mcp" marketCategory={entry.category} size={20} />
        <div>
          <p className="plugins-market-detail-desc">{mcpDescriptionOf(entry, locale)}</p>
          {entry.link && (
            <a href={entry.link} target="_blank" rel="noopener noreferrer">
              {t('mcp.market.homepage')}
            </a>
          )}
        </div>
      </div>

      <div className="plugins-market-detail-block">
        <h3>{entry.transport.kind === 'http' ? t('mcp.market.urlLabel') : t('mcp.market.commandLabel')}</h3>
        <pre className="plugins-market-code">
          <code>{mcpInstallCommand(entry)}</code>
        </pre>
      </div>

      {notes && (
        <div className="plugins-market-detail-block">
          <h3>{t('mcp.market.notesLabel')}</h3>
          <p className="plugins-market-detail-notes">{notes}</p>
        </div>
      )}

      {!server && required.length > 0 && (
        <div className="plugins-market-detail-block">
          <h3>{t('mcp.market.credentialsTitle')}</h3>
          <MetaText>{t('mcp.market.credentialsHelp')}</MetaText>
          <div className="plugins-market-cred-fields">
            {required.map((field) => (
              <Field
                key={field.name}
                label={field.name}
                hint={locale === 'zh-CN' ? (field.descriptionZh ?? field.description) : field.description}
              >
                <SettingsInput
                  type="password"
                  value={secrets[field.name] ?? ''}
                  disabled={busy}
                  onChange={(event) =>
                    setSecrets((current) => ({ ...current, [field.name]: event.target.value }))
                  }
                />
              </Field>
            ))}
          </div>
        </div>
      )}

      {error && <Banner tone="error">{error}</Banner>}
      {!error && server?.lastSafeError?.message && (
        <Banner tone="warning">{server.lastSafeError.message}</Banner>
      )}

      <div className="home-push-actions">
        {server ? (
          <>
            <Badge
              tone={
                server.actual === 'unavailable' || server.actual === 'degraded'
                  ? 'warn'
                  : server.desired === 'enabled'
                    ? 'ok'
                    : 'off'
              }
            >
              {server.actual === 'unavailable' || server.actual === 'degraded'
                ? t('mcp.market.statusAttention')
                : server.desired === 'enabled'
                  ? t('mcp.market.statusReady')
                  : t('mcp.market.statusDisabled')}
            </Badge>
            <StateSwitch
              label={server.displayName}
              checked={server.desired === 'enabled'}
              disabled={busy || !mcp.canManage}
              onToggle={(next) => {
                setError('')
                void mcp.toggle(server, next).catch((cause) => {
                  setError(cause instanceof Error ? cause.message : String(cause))
                })
              }}
            />
            <Button danger disabled={busy || !mcp.canManage} onClick={() => setConfirmRemove(true)}>
              {t('mcp.market.uninstall')}
            </Button>
          </>
        ) : manualOnly ? (
          <Badge tone="off">{t('mcp.market.manualSetup')}</Badge>
        ) : (
          <Button
            appearance="primary"
            loading={busy}
            disabled={busy || lockedReason !== undefined}
            {...(lockedReason ? { disabledReason: lockedReason } : {})}
            onClick={() => void handleInstall()}
          >
            {busy ? t('market.installing') : t('mcp.market.installAndEnable')}
          </Button>
        )}
      </div>

      {server && (
        <ConfirmDialog
          open={confirmRemove}
          title={t('mcp.market.uninstall')}
          confirmLabel={t('mcp.market.uninstall')}
          destructive
          busy={busy}
          onCancel={() => setConfirmRemove(false)}
          onConfirm={async () => {
            setError('')
            try {
              await mcp.remove(server)
              setConfirmRemove(false)
              onDone()
            } catch (cause) {
              setConfirmRemove(false)
              setError(cause instanceof Error ? cause.message : String(cause))
            }
          }}
        >
          <p>{t('mcp.market.confirmUninstall', { name: server.displayName })}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}

/** Pushed page for viewing and installing any MCP market entry (`view=mcp-market:<id>`). */
export function McpMarketPages({ mcp, t }: { mcp: ReturnType<typeof useMcpMarket>; t: Text }) {
  const pages = usePushStack()
  const active = pages.stack.flatMap((segment) => {
    const parsed = pluginPage(segment)
    return parsed?.kind === 'mcp-market' ? [parsed.id] : []
  })
  return (
    <>
      {active.map((id) => {
        const entry = mcp.state.entries.find((row) => row.id === id)
        const server = mcp.state.servers.find((row) => row.serverId === id)
        const pageId = pluginPageId({ kind: 'mcp-market', id })
        return (
          <PushPage key={id} id={pageId} title={entry?.name ?? server?.displayName ?? id}>
            {entry ? (
              <McpMarketDetailBody
                entry={entry}
                server={server}
                mcp={mcp}
                t={t}
                onDone={() => {
                  if (pages.stack.at(-1) === pageId) pages.back()
                }}
              />
            ) : mcp.state.loading ? (
              <SettingsState tone="loading">{t('mcp.market.loading')}</SettingsState>
            ) : (
              <Banner tone="warning">{t('mcp.market.unavailable')}</Banner>
            )}
          </PushPage>
        )
      })}
    </>
  )
}
