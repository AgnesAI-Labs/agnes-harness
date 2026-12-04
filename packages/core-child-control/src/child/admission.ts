import { fitsCap, MICROCREDITS_PER_CREDIT } from './credits.js'
import type { BudgetScopeRecord, ChildExecutionState, ReserveRequest, ReserveResult } from './types.js'
import { isActiveChildState } from './types.js'

export type GenerationAdmission = { ok: true; childDepth: number } | { ok: false; message: string }

export function admitGeneration(parentDepth: number, generationLimit: number): GenerationAdmission {
  if (!Number.isSafeInteger(parentDepth) || parentDepth < 0)
    return { ok: false, message: 'parent generationDepth is not a non-negative integer' }
  if (!Number.isSafeInteger(generationLimit) || generationLimit < 0)
    return { ok: false, message: 'generation limit is not a non-negative integer' }
  const childDepth = parentDepth + 1
  if (childDepth > generationLimit)
    return {
      ok: false,
      message: `generation ${childDepth} exceeds limit ${generationLimit}`,
    }
  return { ok: true, childDepth }
}

export type FanOutAdmission = { ok: true } | { ok: false; message: string }

export function admitFanOut(parentActive: number, rootActive: number, maxFanOut: number): FanOutAdmission {
  if (!Number.isSafeInteger(maxFanOut) || maxFanOut < 0)
    return { ok: false, message: 'max_fan_out is not a non-negative integer' }
  if (parentActive >= maxFanOut)
    return { ok: false, message: `fan-out limit ${maxFanOut} reached for parent` }
  if (rootActive >= maxFanOut) return { ok: false, message: `fan-out limit ${maxFanOut} reached for root` }
  return { ok: true }
}

export function countActive(states: readonly ChildExecutionState[]): number {
  return states.filter(isActiveChildState).length
}

export function inheritAncestorScopeIds(
  parent: { ancestorScopeIds: readonly string[]; budgetScopeId: string } | null,
  rootScopeId: string,
): string[] {
  const ids = parent ? [...parent.ancestorScopeIds] : [rootScopeId]
  if (parent && ids.at(-1) !== parent.budgetScopeId) ids.push(parent.budgetScopeId)
  if (ids[0] !== rootScopeId) ids.unshift(rootScopeId)
  return ids
}

export type BudgetModeAdmission = { ok: true } | { ok: false; message: string }

export function admitBudgetMode(mode: string | undefined): BudgetModeAdmission {
  if (mode === undefined || mode === 'aggregate') return { ok: true }
  if (mode === 'own') return { ok: false, message: 'unsupported budget mode own' }
  return { ok: false, message: `unsupported budget mode ${mode}` }
}

function unboundedFloorMicro(capMicro: bigint, maxFanOut: number): bigint {
  const share = capMicro / BigInt(Math.max(1, maxFanOut))
  return share < MICROCREDITS_PER_CREDIT ? share : MICROCREDITS_PER_CREDIT
}

/** A permit charges each named scope and every enclosing scope exactly once. */
export function checkReservationScopes(
  request: ReserveRequest,
  lookup: (id: string) => BudgetScopeRecord | null | undefined,
): { ok: true; scopes: BudgetScopeRecord[] } | Extract<ReserveResult, { ok: false }> {
  const ids = new Set(request.scopeIds)
  const invalid = { ok: false, reason: 'invalid', message: 'invalid reservation scope ancestry' } as const
  if (ids.size !== request.scopeIds.length || !ids.has(`root:${request.rootTaskId}`)) return invalid
  const scopes: BudgetScopeRecord[] = []
  for (const id of ids) {
    const scope = lookup(id)
    if (!scope) return { ok: false, reason: 'invalid', message: `unknown budget scope ${id}` }
    if (
      scope.rootTaskId !== request.rootTaskId ||
      (scope.parentScopeId !== null && !ids.has(scope.parentScopeId))
    )
      return invalid
    scopes.push(scope)
  }
  for (const scope of scopes) {
    if (!fitsCap(scope.settledMicro, scope.heldMicro, request.qMicro, scope.capMicro))
      return { ok: false, reason: 'cap', message: `reservation exceeds cap on ${scope.scopeId}` }
  }
  return { ok: true, scopes }
}

export type TreeBudgetScopeNode = {
  readonly scopeId: string
  readonly parentScopeId: string | null
  readonly capMicro: bigint
  readonly settledMicro: bigint
  readonly heldMicro: bigint
  /** True for the root scope or any child scope whose owning task is non-terminal and non-cancelled. */
  readonly ownerActive: boolean
}

export type UnboundedBudgetTask = {
  readonly budgetScopeId: string
  /** Granted floor microcredits captured at admission; older rows have no recorded grant. */
  readonly floorMicro?: bigint
}

/**
 * Evaluates remaining allocatable microcredits for a new child along `ancestorScopeIds`
 * (root -> immediate enclosing scope).
 * - Outside the ancestor path, an active child scope holds its full unspent cap; a terminal
 *   child scope releases its own slack while preserving reservations held by surviving descendants
 *   (e.g., idle/paused grandchildren), clamped to the terminal scope's remaining cap.
 * - Along the ancestor path `S_i -> S_{i+1}`, `S_i` excludes `S_{i+1}`'s own unspent slack and
 *   instead carries up only the already-committed reservations inside `S_{i+1}`, preventing
 *   multi-level double counting while enforcing outer spend and sibling reservations.
 */
export function treeBudgetRemainingMicro(
  ancestorScopeIds: readonly string[],
  allScopes: readonly TreeBudgetScopeNode[],
  unboundedTasks: readonly UnboundedBudgetTask[],
): { ok: true; remainingMicro: bigint; leafCapMicro: bigint } | { ok: false; message: string } {
  const scopeById = new Map(allScopes.map((scope) => [scope.scopeId, scope]))
  if (scopeById.size !== allScopes.length) return { ok: false, message: 'duplicate budget scope' }
  const path = new Set(ancestorScopeIds)
  let leaf: TreeBudgetScopeNode | undefined
  for (const id of ancestorScopeIds) {
    const scope = scopeById.get(id)
    if (!scope) return { ok: false, message: `unknown ancestor scope ${id}` }
    if (scope.parentScopeId !== (leaf?.scopeId ?? null))
      return { ok: false, message: 'invalid ancestor budget scope path' }
    leaf = scope
  }
  const root = scopeById.get(ancestorScopeIds[0] ?? '')
  if (!root || !leaf) return { ok: false, message: 'tree budget scope is missing' }

  const committed = new Map<string, bigint>()
  for (const task of unboundedTasks) {
    const scope = scopeById.get(task.budgetScopeId)
    if (!scope) return { ok: false, message: `unknown budget scope ${task.budgetScopeId}` }
    // A legacy row has no grant or original fan-out. Reserve its largest possible floor until it ends.
    const floor = task.floorMicro ?? unboundedFloorMicro(scope.capMicro, 1)
    if (floor < 0n) return { ok: false, message: 'invalid unbounded child budget floor' }
    committed.set(scope.scopeId, (committed.get(scope.scopeId) ?? 0n) + floor)
  }

  const children = new Map<string, TreeBudgetScopeNode[]>()
  for (const scope of allScopes) {
    if (scope.capMicro <= 0n || scope.heldMicro < 0n || scope.settledMicro < 0n)
      return { ok: false, message: 'invalid budget scope balance' }
    if (scope.parentScopeId === null) continue
    const siblings = children.get(scope.parentScopeId)
    if (siblings) siblings.push(scope)
    else children.set(scope.parentScopeId, [scope])
  }
  const ordered = [root]
  for (const parent of ordered) {
    for (const child of children.get(parent.scopeId) ?? []) ordered.push(child)
  }
  if (ordered.length !== allScopes.length) return { ok: false, message: 'disconnected budget scope tree' }

  // Children contribute to their parent first. A scope on the delegation path makes its slack available
  // to the new child. All other active scopes keep their full unspent cap for their owners.
  let remainingMicro = leaf.capMicro
  for (const scope of ordered.reverse()) {
    const unspent = scope.capMicro - scope.settledMicro - scope.heldMicro
    const reserved = committed.get(scope.scopeId) ?? 0n
    const onPath = path.has(scope.scopeId)
    if (onPath && unspent - reserved < remainingMicro) remainingMicro = unspent - reserved
    if (scope.parentScopeId !== null && unspent > 0n) {
      const branch = (!onPath && scope.ownerActive) || reserved > unspent ? unspent : reserved
      committed.set(scope.parentScopeId, (committed.get(scope.parentScopeId) ?? 0n) + branch)
    }
  }
  return { ok: true, remainingMicro, leafCapMicro: leaf.capMicro }
}

export function checkTreeAncestorBudget(
  ancestorScopeIds: readonly string[],
  allScopes: readonly TreeBudgetScopeNode[],
  unboundedTasks: readonly UnboundedBudgetTask[],
  childCapMicro: bigint | null,
  maxFanOut: number,
): { ok: true; grantedFloorMicro?: bigint } | { ok: false; message: string } {
  if (childCapMicro !== null && childCapMicro <= 0n)
    return { ok: false, message: 'child budget must be positive' }
  const evaluated = treeBudgetRemainingMicro(ancestorScopeIds, allScopes, unboundedTasks)
  if (!evaluated.ok) return { ok: false, message: evaluated.message }
  if (childCapMicro !== null) {
    return childCapMicro > evaluated.remainingMicro
      ? { ok: false, message: 'child budget exceeds remaining ancestor cap' }
      : { ok: true }
  }
  const floor = unboundedFloorMicro(evaluated.leafCapMicro, maxFanOut)
  if (evaluated.remainingMicro <= 0n || (floor > 0n && evaluated.remainingMicro < floor))
    return { ok: false, message: 'ancestor budget cap is exhausted' }
  return { ok: true, grantedFloorMicro: floor }
}
