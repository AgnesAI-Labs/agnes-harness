import type { Host } from '@agnes/host'

export function sessionProviderSelections(host: Host | undefined) {
  if (!host) throw new Error('Provider selections require an assembled Host')
  const selections = new Map<
    string,
    { kind: string; provider: string; sourcePackage: string; containers: number }
  >()
  for (const catalog of host.providerCatalogs?.() ?? [host.providers.catalog()]) {
    const seen = new Set<string>()
    for (const entry of catalog) {
      const { id: provider, kind, sourcePackage } = entry
      if (entry.selectedFor.length === 0 || sourcePackage === 'builtin') continue
      const key = JSON.stringify([kind, provider, sourcePackage])
      if (seen.has(key)) continue
      seen.add(key)
      const selection = selections.get(key)
      if (selection) selection.containers++
      else selections.set(key, { kind, provider, sourcePackage, containers: 1 })
    }
  }
  return [...selections.values()]
}
