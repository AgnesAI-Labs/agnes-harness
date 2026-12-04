import type { PackageRequiredMcp } from '@agnes/protocol'

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

/** The id form an MCP connection can have; any other entry (a scoped package id, say) only narrows. */
const MCP_ID = /^[a-z][a-z0-9._-]{0,127}$/
/** A bundle this package cannot read (another package's, or a cycle): it may write any list. */
const UNKNOWN = Symbol('unknown')
type Step = Record<string, unknown> | typeof UNKNOWN

/**
 * The Host's preset merge, mirrored: `mergeValue` in host-common/src/presets/merge.ts (this package
 * does not depend on host-common). Scalars override, an array replaces, two maps merge key by key.
 */
function mergeValue(base: unknown, over: unknown): unknown {
  if (over === undefined) return base
  if (Array.isArray(over)) return over
  const [left, right] = [record(base), record(over)]
  if (!left || !right) return over
  const out: Record<string, unknown> = { ...left }
  for (const [key, value] of Object.entries(right)) out[key] = mergeValue(left[key], value)
  return out
}

/**
 * The MCP connections each of the package's agents (a bundle with `launch`) requires at launch: the
 * `profile.mcp` list written last, in the Host's order. That order is the launch preset's `bundles`,
 * then its own `composition.mcp` (the preset layer), then the agent bundle, each bundle's `extends`
 * applied first, parents once. Admin-layer bundles an operator selects for the deployment apply
 * between the two: `adminMcp` is the list they write last, or undefined when they write none. A
 * package's own reading leaves it out; a profile's status passes it, so an operator who replaced a
 * preset's list is not asked for the connections it dropped. A list another package's bundle may
 * write is not claimed.
 * An id equal to the package's own id only narrows its tools, and a package that supplies MCP
 * resources itself may supply any id, so neither is listed. Bundles without `launch` require nothing:
 * no launch checks them.
 */
export function bundleRequiredMcp(
  packageId: string,
  bundles: unknown,
  suppliesMcp = false,
  adminMcp?: readonly unknown[],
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
  // As the Host resolves it: same-name presets merge along the agent's bundle chain
  // (`sessionBundlePresets`, host-common/src/profile/composition.ts), then the `extends` chain is
  // walked to its root and merged root first (`resolvePreset`, host-common/src/presets/resolve.ts).
  // A name these bundles do not define is a Host preset, which writes no MCP list or bundles.
  const presetSteps = (own: readonly Step[], name: unknown): Step[] => {
    if (typeof name !== 'string') return []
    // Another package's bundle may define or refine any preset.
    if (own.includes(UNKNOWN)) return [UNKNOWN]
    const docs: Record<string, unknown> = {}
    for (const step of own as Record<string, unknown>[])
      for (const [key, doc] of Object.entries(record(step.presets) ?? {}))
        docs[key] = mergeValue(docs[key], doc)
    const chain: Record<string, unknown>[] = []
    const seen = new Set<string>()
    for (let at: unknown = name; typeof at === 'string' && !seen.has(at) && record(docs[at]); ) {
      seen.add(at)
      const doc = record(docs[at]) as Record<string, unknown>
      chain.unshift(doc)
      at = doc.extends
    }
    let preset: Record<string, unknown> = {}
    for (const { extends: _link, ...doc } of chain)
      preset = mergeValue(preset, doc) as Record<string, unknown>
    const mcp = record(preset.composition)?.mcp
    return [
      ...expand(Array.isArray(preset.bundles) ? preset.bundles : []),
      ...(mcp === undefined ? [] : [{ profile: { mcp } }]),
    ]
  }
  const effective = (name: string): readonly unknown[] | undefined => {
    const own = expand([`${packageId}#${name}`])
    let value: readonly unknown[] | undefined
    const admin: Step[] = adminMcp === undefined ? [] : [{ profile: { mcp: adminMcp } }]
    for (const step of [
      ...presetSteps(own, record(record(catalog[name])?.launch)?.preset),
      ...admin,
      ...own,
    ]) {
      const mcp = step === UNKNOWN ? undefined : record(step.profile)?.mcp
      if (step === UNKNOWN) value = undefined
      else if (Array.isArray(mcp)) value = mcp
    }
    return value
  }
  const byId = new Map<string, string[]>()
  for (const name of Object.keys(catalog)) {
    if (!record(record(catalog[name])?.launch)) continue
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
