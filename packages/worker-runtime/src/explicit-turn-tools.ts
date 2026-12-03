import type { Host, HostSession } from '@agnes/host'

/**
 * Tools a turn already named. A role ceiling replaces the preset allow, and a session allow only
 * narrows that list. Cold catalogs for other servers stay in the background.
 */
export function explicitTurnTools(session: HostSession, host: Host): string[] {
  const selected = host.sessionCapabilities?.(session.key)?.tools ?? []
  const role = session.roleAuthority?.tools?.ids
  const preset = session.preset?.tools?.allow
  const sessionAllow = session.toolFilter?.allow
  const allow =
    role === undefined && preset === undefined && sessionAllow === undefined
      ? undefined
      : (role !== undefined || preset !== undefined) && sessionAllow !== undefined
        ? (role ?? preset ?? []).filter((name) => sessionAllow.includes(name))
        : (role ?? preset ?? sessionAllow ?? [])
  const denied = new Set(session.toolFilter?.deny ?? [])
  for (const tool of selected)
    if (!tool.enabled && tool.reasons.some((reason) => reason.rule !== 'tool-unavailable'))
      denied.add(tool.id)
  const unavailable = selected.flatMap((tool) =>
    tool.reasons.some((reason) => reason.rule === 'tool-unavailable') ? [tool.id] : [],
  )
  const names = allow ?? unavailable
  const seen = new Set<string>()
  const result: string[] = []
  for (const name of names) {
    if (denied.has(name) || seen.has(name)) continue
    seen.add(name)
    result.push(name)
  }
  return result
}
