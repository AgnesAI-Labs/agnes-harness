import type { Actor, DecisionPresentation, DecisionRequest } from '../gen/ts/session-v1.js'

/** Backend snapshot, outside all author-controlled inputs. Identity changes on reopen. */
export interface PermissionContext {
  /** Effective backend permission, including a trusted session switch; never a recipe or provider id. */
  readonly policy: string
  readonly actor: Actor
  readonly sessionKey: string
  readonly sessionId: string
  readonly epoch: number
}
/** Private backend capability carried into the effect's transaction; never accepted from JSON.
 * Mint with permissionEffectAdmission; verify asynchronously, then assertActive inside commit/CAS. */
export type PermissionEffectAdmission = Readonly<{
  verify(): Promise<void>
  assertActive(): void
}>

// Either historical discriminator is enough to keep a retired question out of
// live permission handling. The ledger still validates its full original snapshot.
export function isRetiredOutcomeDecision(request: DecisionRequest): boolean {
  return request.owner === 'core/unknown-outcome' || request.spec.purpose === 'unknown-outcome'
}

const permissionPurposes = new Set([
  'permission',
  'tool.permission',
  'candidate.test',
  'plugin.publish',
  'memory',
  'credential.admin',
  'skills.install',
  'mcp.connect',
  'gate',
  'refine',
  'calibrate',
  'budget',
])

export const isPermissionPurpose = (purpose: string) => permissionPurposes.has(purpose)

/**
 * Only trusted permission entries can be answered automatically. A business signature is
 * always a question, even when a plugin offers the same buttons as a permission request.
 */
export function automaticPermissionDecision(
  context: Pick<PermissionContext, 'policy' | 'actor'> | undefined,
  purpose = 'permission',
  options: readonly string[] = ['allowed-once', 'rejected'],
  category: 'permission' | 'question' = 'permission',
  _presentation?: DecisionPresentation,
) {
  if (
    context?.policy !== 'full-access' ||
    category !== 'permission' ||
    !isPermissionPurpose(purpose) ||
    !options.includes('allowed-once')
  )
    return undefined
  return {
    verdict: 'allowed-once' as const,
    reason: 'full-access' as const,
    answeredBy: {
      ...structuredClone(context.actor),
      role: 'system',
      attrs: { ...structuredClone(context.actor.attrs), permissionPolicy: 'full-access' },
    },
  }
}

export function samePermissionContext(expected: PermissionContext, current: PermissionContext | undefined) {
  return (
    !!current &&
    !!expected.sessionKey &&
    !!expected.sessionId &&
    Number.isSafeInteger(expected.epoch) &&
    expected.epoch >= 0 &&
    expected.sessionKey === current.sessionKey &&
    expected.sessionId === current.sessionId &&
    expected.epoch === current.epoch &&
    expected.policy === current.policy &&
    JSON.stringify(expected.actor) === JSON.stringify(current.actor)
  )
}
