import type { PackageMcpRequirement, PackagePresentation } from '@agnes/protocol'

type Text = (key: string) => string

/**
 * The MCP connections a package's bundles need, each with whether it is configured and enabled now.
 * Shown on the install review and the plugin's detail; it never blocks installing.
 */
export function McpRequirements({
  presentation,
  requirements,
  t,
}: {
  presentation: PackagePresentation | undefined
  requirements: readonly PackageMcpRequirement[] | undefined
  t: Text
}) {
  const required = (presentation?.requiredMcp ?? requirements ?? []).map((row) => row.id)
  if (!required.length) return null
  const state = new Map(requirements?.map((row) => [row.id, row.configured]))
  const missing = required.some((id) => state.get(id) === false)
  return (
    <span data-testid="plugin-mcp-requirements">
      {required.map((id, index) => (
        <span key={id} data-mcp-id={id} data-configured={String(state.get(id) ?? 'unknown')}>
          {index > 0 && t('review.separator')}
          <code>{id}</code>
          {state.has(id) && ` (${t(state.get(id) ? 'mcp.configured' : 'mcp.missing')})`}
        </span>
      ))}
      {missing && <span data-testid="plugin-mcp-missing-hint"> {t('mcp.missingHint')}</span>}
    </span>
  )
}
