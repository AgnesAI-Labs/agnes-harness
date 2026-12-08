import { sessionOwners } from '@agnes/host-providers/assemble/reference-history'

/** The Host-resolved owner of a session by key; undefined when unknown, never an empty string. */
export type SessionPrincipal = (sessionKey: string) => string | undefined

/**
 * Resolves the session owner from the daemon side tables in `dataDir`, the same source session
 * history reads. A child session (`<root>/<id>…`) has no ownership row of its own; it takes the
 * owner of its root session, the key before the first '/'. A hit is kept for the life of the
 * resolver; a miss is not, so the next call reads again (the ownership row can land after the
 * session opens). Unreadable side tables, a missing row and an empty principal all answer
 * undefined: plugins then see no `session.principal`.
 */
export function createSessionPrincipal(
  dataDir: string,
  read: (dataDir: string) => ReadonlyMap<string, string> = sessionOwners,
): SessionPrincipal {
  const known = new Map<string, string>()
  return (sessionKey) => {
    const hit = known.get(sessionKey)
    if (hit !== undefined) return hit
    let principal: string | undefined
    try {
      principal = ownerOf(read(dataDir), sessionKey)
    } catch {
      return undefined
    }
    if (!principal) return undefined
    known.set(sessionKey, principal)
    return principal
  }
}

function ownerOf(owners: ReadonlyMap<string, string>, sessionKey: string): string | undefined {
  if (owners.has(sessionKey)) return owners.get(sessionKey)
  const slash = sessionKey.indexOf('/')
  return slash > 0 ? owners.get(sessionKey.slice(0, slash)) : undefined
}
