import type { PackageMcpRequirement, PackagePresentation } from '@agnes/protocol'

/** Ids of the MCP connections this profile has configured, enabled and trusted; undefined when unknown. */
export type ConfiguredMcpReader = (profile: string) => Promise<ReadonlySet<string> | undefined>

type WithRequirements = { presentation?: PackagePresentation; mcpRequirements?: PackageMcpRequirement[] }
type Installed = Readonly<{
  id: string
  trusted?: boolean
  enabled?: boolean
  presentation?: PackagePresentation | undefined
}>
type Dependencies = Readonly<Record<string, string>> | undefined

/** What decides whether a required id is a connection the user has to set up. */
export type McpFacts = Readonly<{
  /** Undefined when the connection list cannot be read: nothing is reported missing. */
  configured: ReadonlySet<string> | undefined
  /** Installed package ids: a `profile.mcp` entry naming one keeps that package's tools, it is no connection. */
  packages: ReadonlySet<string>
  /** Trusted, enabled packages that declare they supply MCP resources, whose ids cannot be read ahead. */
  suppliers: ReadonlySet<string>
}>

/**
 * Reads the profile's MCP connections only when some package requires one. A failed read leaves
 * every requirement unknown rather than reporting a connection as missing.
 */
export async function readMcpFacts(
  reader: ConfiguredMcpReader | undefined,
  profile: string,
  installed: readonly Installed[],
  previewed: readonly (PackagePresentation | undefined)[] = [],
): Promise<McpFacts> {
  const facts = {
    packages: new Set(installed.map((row) => row.id)),
    suppliers: new Set(
      installed
        .filter(
          (row) =>
            row.trusted === true &&
            row.enabled === true &&
            row.presentation?.includes?.provides.includes('mcp') === true,
        )
        .map((row) => row.id),
    ),
  }
  const required = [...installed.map((row) => row.presentation), ...previewed]
  if (!reader || !required.some((presentation) => presentation?.requiredMcp?.length))
    return { ...facts, configured: undefined }
  try {
    return { ...facts, configured: await reader(profile) }
  } catch {
    return { ...facts, configured: undefined }
  }
}

/**
 * The one reading of a package's MCP requirements, for its status, its install review and an agent
 * launch. Ids that name an installed package are dropped. So is every id of a package that declares
 * a dependency (package.json `dependencies`) on a trusted, enabled MCP supplier: that supplier may
 * provide any id. An unrelated supplier changes nothing. The rest carry whether the connection is
 * configured, enabled and trusted. Never an install gate.
 */
export function withMcpRequirements<T extends WithRequirements>(
  value: T,
  facts: McpFacts,
  dependencies: Dependencies,
): T {
  const listed = value.presentation?.requiredMcp
  if (!value.presentation || !listed?.length) return value
  const supplied = Object.keys(dependencies ?? {}).some((id) => facts.suppliers.has(id))
  const required = supplied ? [] : listed.filter((row) => !facts.packages.has(row.id))
  const { requiredMcp: _all, ...presentation } = value.presentation
  const configured = facts.configured
  return {
    ...value,
    presentation: required.length ? { ...presentation, requiredMcp: required } : presentation,
    ...(configured && required.length
      ? {
          mcpRequirements: required.map(({ id, bundles }) => ({
            id,
            bundles,
            configured: configured.has(id),
          })),
        }
      : {}),
  }
}

/** The ids of required connections that are not configured, enabled and trusted, for the status reason. */
export function missingMcp(value: Pick<WithRequirements, 'mcpRequirements'>, bundle?: string): string[] {
  return (value.mcpRequirements ?? [])
    .filter((row) => !row.configured && (bundle === undefined || row.bundles.includes(bundle)))
    .map((row) => row.id)
}

/** Names at most three ids so the reason stays within its 256-character limit. */
export function mcpIdList(ids: readonly string[], separator: string): string {
  const shown = ids.slice(0, 3).map((id) => (id.length > 40 ? `${id.slice(0, 39)}…` : id))
  return ids.length > 3 ? `${shown.join(separator)}${separator}…` : shown.join(separator)
}
