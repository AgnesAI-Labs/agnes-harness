import { sessionOwners } from '@agnes/host-providers/assemble/reference-history'

/** The Host-resolved owner of a session by key; undefined when unknown, never an empty string. */
export type SessionPrincipal = (sessionKey: string) => string | undefined

/** How long a session without a known owner waits before its side tables are read again. */
const MISS_RETRY_MS = 5_000

/**
 * Resolves the session owner from the daemon side tables in `dataDir`, the same source session
 * history reads. A child session (`<root>/<id>…`) has no ownership row of its own; it takes the
 * owner of its root session, the key before the first '/'. A hit is kept for the life of the
 * resolver. A miss is kept for that session for {@link MISS_RETRY_MS} only, so tool calls in an
 * unowned session do not reread every side table each time and a late ownership row is still
 * found. Unreadable side tables, a missing row and an empty principal all answer undefined:
 * plugins then see no `session.principal`. `now` is a monotonic clock in milliseconds.
 */
export function createSessionPrincipal(
  dataDir: string,
  read: (dataDir: string) => ReadonlyMap<string, string> = sessionOwners,
  now: () => number = () => performance.now(),
): SessionPrincipal {
  const known = new Map<string, string>()
  const missedUntil = new Map<string, number>()
  return (sessionKey) => {
    const hit = known.get(sessionKey)
    if (hit !== undefined) return hit
    const at = now()
    if ((missedUntil.get(sessionKey) ?? at) > at) return undefined
    for (const [key, until] of missedUntil) if (until <= at) missedUntil.delete(key)
    let principal: string | undefined
    try {
      principal = ownerOf(read(dataDir), sessionKey)
    } catch {
      principal = undefined
    }
    if (!principal) {
      missedUntil.set(sessionKey, at + MISS_RETRY_MS)
      return undefined
    }
    known.set(sessionKey, principal)
    return principal
  }
}

function ownerOf(owners: ReadonlyMap<string, string>, sessionKey: string): string | undefined {
  if (owners.has(sessionKey)) return owners.get(sessionKey)
  const slash = sessionKey.indexOf('/')
  return slash > 0 ? owners.get(sessionKey.slice(0, slash)) : undefined
}
