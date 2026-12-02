import type { PackageRequiredMcp } from '@agnes/protocol'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** The id form an MCP connection can have; any other entry (a scoped package id, say) only narrows. */
const MCP_ID = /^[a-z][a-z0-9._-]{0,127}$/
/** A bundle this package cannot read (another package's, or a cycle): it may write any list. */
const UNKNOWN = Symbol('unknown')
type Step = Record<string, unknown> | typeof UNKNOWN

/**
 * The MCP connections each of the package's own bundles requires: the `profile.mcp` list written
 * last, in the Host's order. For an agent (a bundle with `launch`) that order is its launch preset's
 * `bundles` and that preset's own `composition.mcp` (the preset layer), then the agent bundle; each
 * bundle's `extends` apply first, parents once. A list another package's bundle may write is not
 * claimed. An id equal to the package's own id only narrows its tools, and a package that supplies
 * MCP resources itself may supply any id, so neither is listed.
 */
export function bundleRequiredMcp(
  packageId: string,
  bundles: unknown,
  suppliesMcp = false,
): PackageRequiredMcp[] {
  const catalog = record(bundles) ?? {}
  if (suppliesMcp) return []
  const expand = (ids: readonly unknown[]): Step[] => {
    const steps: Step[] = []
    const applied = new Set<string>(),
      visiting = new Set<string>()
    const visit = (id: unknown) => {
      if (typeof id !== 'string' || applied.has(id)) return
      const bundle = id.startsWith(`${packageId}#`)
        ? record(catalog[id.slice(packageId.length + 1)])
        : undefined
      if (!bundle || visiting.has(id) || visiting.size >= 64) {
        steps.push(UNKNOWN)
        return
      }
      visiting.add(id)
      for (const parent of Array.isArray(bundle.extends) ? bundle.extends : []) visit(parent)
      visiting.delete(id)
      applied.add(id)
      steps.push(bundle)
    }
    for (const id of ids) visit(id)
    return steps
  }
  // The launch preset is looked up in the agent's own bundles, the last one that defines it winning.
  const presetSteps = (own: readonly Step[], name: unknown): Step[] => {
    if (typeof name !== 'string') return []
    let preset: Record<string, unknown> | undefined
    let unknown = false
    for (const step of own) {
      const defined = step === UNKNOWN ? undefined : record(record(step.presets)?.[name])
      if (step === UNKNOWN) unknown = true
      else if (defined) [preset, unknown] = [defined, false]
    }
    if (!preset) return unknown ? [UNKNOWN] : []
    const mcp = record(preset.composition)?.mcp
    return [
      ...expand(Array.isArray(preset.bundles) ? preset.bundles : []),
      ...(mcp === undefined ? [] : [{ profile: { mcp } }]),
    ]
  }
  const effective = (name: string): readonly unknown[] | undefined => {
    const own = expand([`${packageId}#${name}`])
    let value: readonly unknown[] | undefined
    for (const step of [...presetSteps(own, record(record(catalog[name])?.launch)?.preset), ...own]) {
      const mcp = step === UNKNOWN ? undefined : record(step.profile)?.mcp
      if (step === UNKNOWN) value = undefined
      else if (Array.isArray(mcp)) value = mcp
    }
    return value
  }
  const byId = new Map<string, string[]>()
  for (const name of Object.keys(catalog)) {
    const ref = `${packageId}#${name}`
    for (const raw of effective(name) ?? []) {
      if (typeof raw !== 'string') continue
      const id = raw.startsWith('mcp/') ? raw.slice(4) : raw
      if (!MCP_ID.test(id) || id === packageId) continue
      const refs = byId.get(id) ?? []
      if (refs.length < 64 && !refs.includes(ref)) refs.push(ref)
      byId.set(id, refs)
    }
  }
  return [...byId].slice(0, 64).map(([id, refs]) => ({ id, bundles: refs }))
}
