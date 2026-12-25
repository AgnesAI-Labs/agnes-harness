import type { McpServerDescriptor } from '@agnes/protocol'
import { type LocaleTranslator, resourceFailureLabel } from '@agnes/web-ui'
import type { ResourceAdminApi } from './api.js'
import { sandboxProfileOf } from './mcp-form.js'

export async function readMcpTools(api: ResourceAdminApi, id: string, cursor?: string) {
  const { items, nextCursor, catalogRevision } = await api.mcpTools(id, cursor)
  return { items, nextCursor, revision: catalogRevision }
}

export async function readMcpStatus(
  api: ResourceAdminApi,
  server: McpServerDescriptor,
  t: LocaleTranslator,
  detailText: LocaleTranslator,
  locale: string,
): Promise<readonly (readonly [string, string])[]> {
  const value = await api.mcpStatus(server.serverId)
  const trustRequired =
    value.connectionState === 'unavailable' && value.lastSafeError?.code === 'MCP_UNTRUSTED_REVISION'
  const panel: (readonly [string, string])[] = [
    [t('fact.connection'), trustRequired ? t('fact.awaiting-trust') : value.connectionState],
  ]
  if (server.transportKind === 'stdio')
    panel.push([t('sandbox.title'), t(`sandbox.${sandboxProfileOf(server.definition)}`)])
  panel.push(
    [t('fact.tools'), String(value.toolCount)],
    [t('fact.observed-revision'), value.observedRevision ?? t('fact.none')],
    [t('fact.catalog-revision'), value.catalogRevision ?? t('fact.none')],
    [t('fact.updated-at'), new Date(value.observedAt).toLocaleString(locale)],
  )
  if (!trustRequired && value.lastSafeError)
    panel.push([
      t('fact.safe-error'),
      detailText('safe-error', {
        code: value.lastSafeError.code,
        message: resourceFailureLabel(value.lastSafeError.code, t),
      }),
    ])
  return panel
}
