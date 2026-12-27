type Access = 'all' | 'disabled' | 'unknown' | readonly string[]

/**
 * Fresh Host evidence for one Native publication. Keep legacy intake fenced
 * through dispatch. Inventory covers all old Hosts and their executors. Mark
 * reconciliation complete only after checking in-flight actions and durably
 * recording any uncertain outward effects for review without replay.
 *
 * Supply exact Native identity refs. A legacy allowlist requires a verified
 * mapping of bundle ID, team ID and signature together. Use 'unknown' for
 * incomplete mappings or constraints that cannot be preserved, and 'absent'
 * only for confirmed absence of legacy policy. A list alone is restrictive.
 */
export interface DesktopCutover {
  readonly instanceId: string
  readonly nativeOptIn: 'local-user' | 'disabled' | 'unknown'
  readonly drain: {
    readonly intake: 'fenced' | 'open' | 'unknown'
    readonly inventory: 'complete' | 'partial' | 'unknown'
    readonly activeHosts: number
    readonly activeExecutors: number
    readonly inFlight: number
    readonly reconciliation: 'complete' | 'pending' | 'unknown'
  }
  readonly legacy: Access | 'absent'
  readonly organization: Access
  readonly native: Access
}

// Reject inherited defaults and unrecognized constraints instead of silently dropping them.
function exactRecord(value: unknown, keys: readonly string[]): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

function validRef(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value !== 'unknown' &&
    value.length > 0 &&
    value.length <= 1024 &&
    !/[\s/\\*\p{Cc}]/u.test(value)
  )
}

function effectiveAccess(
  evidence: DesktopCutover | undefined,
  instanceId: string,
): 'all' | Set<string> | undefined {
  if (
    !exactRecord(evidence, ['instanceId', 'nativeOptIn', 'drain', 'legacy', 'organization', 'native']) ||
    !validRef(instanceId) ||
    evidence?.instanceId !== instanceId ||
    evidence.nativeOptIn !== 'local-user'
  )
    return undefined
  const { drain, legacy, organization, native } = evidence
  if (
    !exactRecord(drain, [
      'intake',
      'inventory',
      'activeHosts',
      'activeExecutors',
      'inFlight',
      'reconciliation',
    ]) ||
    drain.intake !== 'fenced' ||
    drain.inventory !== 'complete' ||
    drain.activeHosts !== 0 ||
    drain.activeExecutors !== 0 ||
    drain.inFlight !== 0 ||
    drain.reconciliation !== 'complete'
  )
    return undefined

  let allowed: Set<string> | undefined
  for (const policy of [legacy === 'absent' ? 'all' : legacy, organization, native]) {
    if (policy === 'all') continue
    if (!Array.isArray(policy)) return undefined
    const intersection = new Set<string>()
    for (const identity of policy) {
      if (!validRef(identity)) return undefined
      if (!allowed || allowed.has(identity)) intersection.add(identity)
    }
    if (!intersection.size) return undefined
    allowed = intersection
  }
  return allowed ?? 'all'
}

/** Lifecycle prerequisite only. This does not grant application access. */
export function desktopCutoverReady(evidence: DesktopCutover | undefined, instanceId: string): boolean {
  return effectiveAccess(evidence, instanceId) !== undefined
}

/** Re-evaluate with current Host evidence and the bound target before dispatch. */
export function desktopCutoverAllows(
  evidence: DesktopCutover | undefined,
  instanceId: string,
  appIdentity: string | undefined,
): boolean {
  if (!validRef(appIdentity)) return false
  const access = effectiveAccess(evidence, instanceId)
  return access === 'all' || access?.has(appIdentity) === true
}
