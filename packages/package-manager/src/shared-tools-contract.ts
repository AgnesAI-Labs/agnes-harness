import type { AgnesPluginManifestEntry } from './plugin-manifest.js'

const SHARED_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const MAX_SHARED_TOOLS = 128

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Validate an optional persisted `sharedTools` declaration from untrusted snapshot data. */
export function validSharedToolsDeclaration(value: unknown): boolean {
  if (value === undefined) return true
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_SHARED_TOOLS) return false
  const seen = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !SHARED_TOOL_NAME.test(item) || seen.has(item)) return false
    seen.add(item)
  }
  return true
}

function rowAllowsTool(row: AgnesPluginManifestEntry, name: string): boolean {
  const tools = row.capabilities?.tools
  const prefix = tools?.prefix
  if (typeof prefix === 'string' && prefix.length > 0 && !name.startsWith(prefix)) return false
  const declared = tools?.names
  if (declared && declared.length > 0 && !declared.includes(name)) return false
  return true
}

/**
 * Parse and statically validate package-level `agnes.sharedTools`.
 *
 * Pure author-data check: no package imports, filesystem reads or runtime state.
 */
export function parsePackageSharedTools(
  packageId: string,
  input: unknown,
  options: { plugins: readonly AgnesPluginManifestEntry[]; hasBundles: boolean },
): readonly string[] | undefined {
  if (input === undefined) return undefined
  if (options.plugins.length === 0)
    throw new TypeError(`invalid agnes.sharedTools for ${packageId}: requires agnes.plugins`)
  if (!options.hasBundles)
    throw new TypeError(`invalid agnes.sharedTools for ${packageId}: requires agnes.bundles`)
  if (!Array.isArray(input) || input.length === 0 || input.length > MAX_SHARED_TOOLS)
    throw new TypeError(
      `invalid agnes.sharedTools for ${packageId}: must be a non-empty array of at most ${MAX_SHARED_TOOLS} tool names`,
    )
  const seen = new Set<string>()
  const names: string[] = []
  for (const item of input) {
    if (typeof item !== 'string' || !SHARED_TOOL_NAME.test(item))
      throw new TypeError(`invalid agnes.sharedTools for ${packageId}: invalid tool name`)
    if (seen.has(item))
      throw new TypeError(`invalid agnes.sharedTools for ${packageId}: duplicate tool name ${item}`)
    seen.add(item)
    names.push(item)
  }

  const toolRows = options.plugins.filter(
    (row) => row.inject?.includes('tools') || row.capabilities?.tools !== undefined,
  )
  if (toolRows.length > 0) {
    for (const name of names) {
      if (!toolRows.some((row) => rowAllowsTool(row, name)))
        throw new TypeError(
          `invalid agnes.sharedTools for ${packageId}: tool ${name} is not allowed by declared capabilities.tools`,
        )
    }
  }

  names.sort(compare)
  return Object.freeze(names)
}
