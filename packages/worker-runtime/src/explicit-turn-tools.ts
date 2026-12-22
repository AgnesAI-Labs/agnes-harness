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

const MCP_OWNER = /^agnes\/mcp-[a-z0-9-]+-[a-f0-9]{8}$/

/** Owner extension id when the scoped registry already attests this name. Otherwise unknown. */
export function attestedTurnToolOwner(session: HostSession, name: string): string | undefined {
  const tool = session.currentTools().resolve(name)
  if (!tool) return undefined
  if (tool.source.trust !== 'builtin' || tool.packageIdentity !== '@agnes/base') return undefined
  return MCP_OWNER.test(tool.source.source) ? tool.source.source : undefined
}

/** Fires when the scoped registry gains or loses a tool. */
export function watchTurnTools(session: HostSession, listener: () => void): () => void {
  return session.currentTools().onChange(listener)
}

/** Evidence a cold catalog wait uses to drop a server once a named tool belongs to another one. */
export function turnCatalogEvidence(session: HostSession) {
  return {
    owner: (name: string) => attestedTurnToolOwner(session, name),
    subscribe: (listener: () => void) => watchTurnTools(session, listener),
  }
}
