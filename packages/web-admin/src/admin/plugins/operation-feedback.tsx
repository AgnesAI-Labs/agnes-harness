import type { PackageInstalledDescriptor, PackageOperation } from '@agnes/protocol'
import { resolvePluginMetadata } from '@agnes/protocol'
import { publishFeedback, resolveFeedback, useUiText } from '@agnes/web-ui'
import { useEffect, useRef } from 'react'
import { PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog } from './locales/admin.js'

export function additiveUiPartialMessage(
  operation: PackageOperation | undefined,
  item: PackageInstalledDescriptor | undefined,
  t: (key: string, vars?: Readonly<Record<string, string>>) => string,
): string | undefined {
  if (operation?.state !== 'completed' || operation.additiveUi?.status !== 'unapproved') return undefined
  const enabled =
    item?.actual === 'running' &&
    item.actualIntegrity === item.integrity &&
    operation.installed?.integrity === item.integrity
  const reason = t(
    operation.additiveUi.reason === 'ADDITIVE_UI_STORE_UNAVAILABLE'
      ? 'additive.storeUnavailable'
      : 'additive.reviewChanged',
  )
  return t(enabled ? 'additive.partialEnabled' : 'additive.partial', { reason })
}

export function PluginOperationFeedback({
  operation,
  installed,
  onEnable,
}: {
  operation: PackageOperation | undefined
  installed: readonly PackageInstalledDescriptor[]
  onEnable?: (packageId: string) => void
}) {
  const { t, locale } = useUiText(PLUGIN_ADMIN_LOCALE_NAMESPACE, pluginAdminLocaleCatalog)
  const initial = useRef(operation?.operationId)
  useEffect(() => {
    // The notice asks for an enable; once one is set, readiness shows on the plugin itself.
    for (const item of installed) if (item.desired === 'enabled') resolveFeedback(`plugin-enable:${item.id}`)
    if (operation?.state !== 'completed' || initial.current === operation.operationId) return
    const kind = operation.operation
    if (!['enable', 'disable', 'install', 'update', 'remove', 'rollback'].includes(kind)) return
    const item = installed.find((row) => row.id === operation.packageId)
    const name = resolvePluginMetadata(item?.metadata, locale)?.displayName ?? operation.packageId ?? ''
    const id = operation.packageId
    const partial = additiveUiPartialMessage(operation, item, t)
    publishFeedback({
      id: operation.operationId,
      scope: `plugin-enable:${id}`,
      outcome: partial ? 'partial' : 'success',
      message: partial ?? t(`ux.success.${kind}`, { name }),
      ...(kind === 'install' && id && onEnable && item?.desired !== 'enabled'
        ? {
            effect: {
              kind: 'enable-required' as const,
              message: t('review.enableRequired'),
              action: { label: t('review.enable'), onSelect: () => onEnable(id) },
            },
          }
        : {}),
    })
  }, [operation, installed, locale, t, onEnable])
  return null
}
