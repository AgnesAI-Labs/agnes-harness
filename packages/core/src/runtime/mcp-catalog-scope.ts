import { sessionIdentity } from '../loop/scope.js'
import type { CurrentRuntimeLookup } from './current.js'

/**
 * The session whose turn is freezing its tool snapshot. Only the lookup is read, and only then:
 * a later connection change must not rewrite the fact the first request commits.
 */
export type McpCatalogScopeSession = {
  readonly key: string
  readonly d: { readonly currentRuntime?: CurrentRuntimeLookup }
}

const frozen = new WeakMap<object, boolean>()

/**
 * Record the mounted-catalog fact for the turn that is freezing its snapshot. The loop drives a
 * scoped proxy of the session, so the fact is stored on the session's own identity.
 */
export function freezeMcpCatalogScope(session: McpCatalogScopeSession): void {
  const lookup = session.d.currentRuntime
  const runtime = lookup?.current(session.key)
  frozen.set(
    sessionIdentity(session),
    runtime?.mcpCatalogCanPublish === true || lookup?.mcpCatalogCanPublish?.(session.key) === true,
  )
}

/** The fact frozen with the current turn snapshot. Absent until a snapshot freeze records it. */
export function frozenMcpCatalogScope(session: object): boolean {
  return frozen.get(sessionIdentity(session)) === true
}
