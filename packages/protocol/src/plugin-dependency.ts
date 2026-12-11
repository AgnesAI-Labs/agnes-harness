const prefix = 'Missing required plugin services: '
const remedy = ' Install and enable the provider plugin.'

export const requiredPluginDependencyPrefix = 'Required dependency: '

export function isPublicPluginDependencyName(name: string): boolean {
  return /^@?[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,126}$/.test(name) && !/[A-Za-z0-9_-]{40,}/.test(name)
}

export function pluginServiceFailureReason(names: readonly string[]): string | undefined {
  // The reason and its recovery hint share the package wire contract's 512-character limit.
  const safe = [...new Set(names.filter(isPublicPluginDependencyName))].sort()
  const budget = 512 - prefix.length - remedy.length - 1
  let listed = ''
  for (const name of safe) {
    const next = listed ? `${listed}, ${name}` : name
    if (next.length > budget) break
    listed = next
  }
  if (listed) return `${prefix}${listed}.`
}

export function missingPluginServices(reason: string | undefined): string[] {
  if (!reason?.startsWith(prefix) || !reason.endsWith('.')) return []
  const names = reason.slice(prefix.length, -1).split(', ')
  return names.every(isPublicPluginDependencyName) ? names : []
}

export function pluginServiceFailureHint(reason: string | undefined): string | undefined {
  const value = reason?.endsWith(remedy) ? reason.slice(0, -remedy.length) : reason
  const publicReason = pluginServiceFailureReason(missingPluginServices(value))
  if (publicReason) return publicReason + remedy
}
