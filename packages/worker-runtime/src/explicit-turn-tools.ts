import type { Host, HostSession } from '@agnes/host'

/** Tools a turn already named. Cold catalogs for other servers stay in the background. */
export function explicitTurnTools(session: HostSession, host: Host): string[] {
  const selected = host.sessionCapabilities?.(session.key)?.tools ?? []
  return [
    ...(session.preset?.tools?.allow ?? []),
    ...(session.toolFilter?.allow ?? []),
    ...(session.roleAuthority?.tools.ids ?? []),
    ...selected.flatMap(({ id, reasons }) =>
      reasons.some((reason) => reason.rule === 'tool-unavailable') ? [id] : [],
    ),
  ]
}
