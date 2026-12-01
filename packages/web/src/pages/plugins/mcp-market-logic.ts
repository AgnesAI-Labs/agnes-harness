import type { McpServerDefinitionInput } from '@agnes/protocol'
import type { McpMarketEntry, McpMarketField, McpServerDescriptor } from '@agnes/resource-control-web/types'

export function requiredMcpFields(entry: McpMarketEntry): readonly McpMarketField[] {
  return [...entry.env, ...entry.headers].filter((field) => field.required)
}

function headerBinding(entry: McpMarketEntry): 'bearer' | 'x-api-key' | 'x-api-token' | undefined {
  const headers = entry.headers.filter((field) => field.required)
  if (headers.length !== 1) return undefined
  const name = headers[0]?.name.toLowerCase()
  if (name === 'authorization') return 'bearer'
  return name === 'x-api-key' || name === 'x-api-token' ? name : undefined
}

export function mcpEntryUnsupported(entry: McpMarketEntry): boolean {
  return entry.transport.kind === 'http' && entry.headers.some((field) => field.required)
    ? headerBinding(entry) === undefined
    : false
}

export function mcpInstallCommand(entry: McpMarketEntry): string {
  return entry.transport.kind === 'stdio'
    ? [entry.transport.executable, ...entry.transport.args].join(' ')
    : entry.transport.url
}

function isWindowsHost(platform?: string): boolean {
  if (platform !== undefined) return /^win/i.test(platform)
  if (typeof navigator === 'undefined') return false
  return /^win/i.test(navigator.platform) || /\bwindows\b/i.test(navigator.userAgent)
}

export function mcpDefinitionOf(
  entry: McpMarketEntry,
  refs: Readonly<Record<string, string>>,
  options?: Readonly<{ platform?: string }>,
): McpServerDefinitionInput {
  if (entry.transport.kind === 'stdio') {
    const env = entry.env.filter((field) => field.required)
    return {
      serverId: entry.id,
      displayName: entry.name,
      transport: entry.transport,
      sandboxProfile: isWindowsHost(options?.platform) ? 'off-with-warning' : 'network',
      secretBinding:
        env.length === 0
          ? { kind: 'none' }
          : {
              kind: 'stdio-env',
              env: Object.fromEntries(env.map((field) => [field.name, refs[field.name] ?? ''])),
            },
    } as McpServerDefinitionInput
  }
  const binding = headerBinding(entry)
  const refName = entry.headers.find((field) => field.required)?.name
  const credentialRef = refName ? (refs[refName] ?? '') : ''
  return {
    serverId: entry.id,
    displayName: entry.name,
    transport: entry.transport,
    secretBinding: !binding
      ? { kind: 'none' }
      : binding === 'bearer'
        ? { kind: 'http-bearer', credentialRef }
        : { kind: 'http-header', headerName: binding, credentialRef },
  } as McpServerDefinitionInput
}

export function mcpDescriptionOf(entry: McpMarketEntry, locale: string): string {
  return (locale === 'zh-CN' ? entry.description['zh-CN'] : entry.description.en) ?? entry.description.en
}

export function mcpNotesOf(entry: McpMarketEntry, locale: string): string | undefined {
  if (!entry.installationNotes) return undefined
  return (
    (locale === 'zh-CN' ? entry.installationNotes['zh-CN'] : entry.installationNotes.en) ??
    entry.installationNotes.en
  )
}

export function mcpCategoryLabelOf(entry: McpMarketEntry, locale: string): string {
  const label = entry.categoryLabel
  return (locale === 'zh-CN' ? label?.['zh-CN'] : label?.en) ?? label?.en ?? entry.category ?? ''
}

export function mcpMarketMatches(entry: McpMarketEntry, term: string): boolean {
  if (!term) return true
  const haystack =
    `${entry.name} ${entry.id} ${entry.description.en} ${entry.description['zh-CN'] ?? ''} ${entry.categoryLabel?.en ?? ''} ${entry.categoryLabel?.['zh-CN'] ?? ''}`.toLowerCase()
  return haystack.includes(term)
}

export function mcpServerMatches(
  server: McpServerDescriptor,
  term: string,
  market: readonly McpMarketEntry[],
): boolean {
  if (!term) return true
  const entry = market.find((row) => row.id === server.serverId)
  const haystack =
    `${server.displayName} ${server.serverId} ${entry?.description.en ?? ''} ${entry?.description['zh-CN'] ?? ''}`.toLowerCase()
  return haystack.includes(term)
}
