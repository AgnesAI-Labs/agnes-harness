import { addMicro } from '@agnes/core-child-control/child/credits'
import type {
  BudgetScopeRecord,
  CostOriginBinding,
  ReservationRecord,
  SettleRequest,
} from '@agnes/core-child-control/child/types'
import { CoreError, type SessionKey } from '@agnes/core-common/types'
import { budgetEffectIdError } from '@agnes/extension-api'

const namespaces = ['preflight:', 'preflight-u16:']
const namespaceOf = (id: string) => namespaces.find((prefix) => id.startsWith(prefix))

// Session keys can themselves contain colons. Index each delimiter so nested keys retain literal
// prefix semantics. Session-prefix lookups visit only the matching bucket, including nested keys.
function* sessionPrefixes(effectId: string) {
  const namespace = namespaceOf(effectId)
  if (!namespace) return
  for (let end = effectId.indexOf(':', namespace.length); end !== -1; end = effectId.indexOf(':', end + 1))
    yield effectId.slice(0, end + 1)
}

/** Index only held permits for recovery while retaining all identities for idempotent reserve/settle. */
export class MemoryReservations {
  readonly byId = new Map<string, ReservationRecord>()
  private readonly held = new Set<ReservationRecord>()
  private readonly byPrefix = new Map<string, Set<ReservationRecord>>()

  add(row: ReservationRecord) {
    this.byId.set(row.permitId, row)
    this.held.add(row)
    for (const prefix of sessionPrefixes(row.effectId)) {
      const rows = this.byPrefix.get(prefix)
      if (rows) rows.add(row)
      else this.byPrefix.set(prefix, new Set([row]))
    }
  }

  finish(row: ReservationRecord, status: Exclude<ReservationRecord['status'], 'held'>) {
    row.status = status
    this.held.delete(row)
    for (const prefix of sessionPrefixes(row.effectId)) {
      const rows = this.byPrefix.get(prefix)
      if (rows?.delete(row) && rows.size === 0) this.byPrefix.delete(prefix)
    }
  }

  listHeld(prefix: string) {
    const error = budgetEffectIdError(prefix)
    if (error) throw error
    const namespace = namespaceOf(prefix)
    const indexed = namespace && prefix.length > namespace.length && prefix.endsWith(':')
    const rows = indexed ? this.byPrefix.get(prefix) : this.held
    const result: Pick<ReservationRecord, 'effectId' | 'permitId'>[] = []
    for (const { effectId, permitId } of rows ?? [])
      if (indexed || effectId.startsWith(prefix)) result.push({ effectId, permitId })
    return result
  }

  lookup(rootTaskId: string, effectId: string, requestHash: string) {
    const error = budgetEffectIdError(effectId)
    if (error) throw error
    const row = this.find(rootTaskId, effectId)
    return row?.requestHash === requestHash ? row : null
  }

  find(rootTaskId: string, effectId: string) {
    for (const row of this.byId.values())
      if (row.rootTaskId === rootTaskId && row.effectId === effectId) return row
  }
}

export function settleMemoryOrigin(
  state: {
    reservations: MemoryReservations
    writerGens: Map<SessionKey, number>
    origins: Map<string, CostOriginBinding>
    scopes: Map<string, BudgetScopeRecord>
  },
  req: SettleRequest,
): void {
  if (req.actualMicro !== null && req.actualMicro < 0n) throw new CoreError('E_BUDGET', 'negative settlement')
  const reservation = state.reservations.byId.get(req.permitId)
  if (!reservation) throw new CoreError('E_BUDGET', 'unknown reservation', { permitId: req.permitId })
  const currentGen = state.writerGens.get(reservation.rootTaskId) ?? 1
  if (
    req.writerGeneration !== undefined &&
    (req.writerGeneration !== reservation.writerGeneration || req.writerGeneration !== currentGen)
  )
    throw new CoreError('E_BUDGET', 'stale reservation writer generation', {
      permitId: req.permitId,
    })
  const originKey = `${req.originSessionKey}:${req.originCostSeq}`
  const prior = state.origins.get(originKey)
  if (prior) {
    const sameScopes =
      prior.scopeIds.length === reservation.scopeIds.length &&
      prior.scopeIds.every((scopeId, index) => scopeId === reservation.scopeIds[index])
    if (
      prior.permitId !== reservation.permitId ||
      prior.effectId !== reservation.effectId ||
      prior.requestHash !== reservation.requestHash ||
      prior.writerGeneration !== reservation.writerGeneration ||
      prior.actualMicro !== req.actualMicro ||
      !sameScopes
    )
      throw new CoreError('E_BUDGET', 'cost origin conflicts with its durable reservation binding', {
        permitId: req.permitId,
      })
    return
  }
  if (reservation.status === 'settled' || reservation.status === 'released')
    throw new CoreError('E_BUDGET', 'permit already consumed', {
      permitId: req.permitId,
      status: reservation.status,
    })
  const actual = req.actualMicro
  const binding = (actualMicro: bigint | null): CostOriginBinding => ({
    permitId: reservation.permitId,
    effectId: reservation.effectId,
    requestHash: reservation.requestHash,
    writerGeneration: reservation.writerGeneration,
    actualMicro,
    scopeIds: [...reservation.scopeIds],
  })
  if (actual === null) {
    state.reservations.finish(reservation, 'unknown')
    state.origins.set(originKey, binding(null))
    return
  }
  if (actual > reservation.qMicro) {
    for (const id of reservation.scopeIds) {
      const scope = state.scopes.get(id)
      if (!scope) continue
      if (scope.heldMicro >= reservation.qMicro) scope.heldMicro -= reservation.qMicro
      scope.settledMicro = addMicro(scope.settledMicro, actual)
    }
    state.reservations.finish(reservation, 'unknown')
    state.origins.set(originKey, binding(actual))
    throw new CoreError('E_BUDGET', 'settled cost overruns reservation', {
      permitId: req.permitId,
      actual: actual.toString(),
      reserved: reservation.qMicro.toString(),
    })
  }
  for (const id of reservation.scopeIds) {
    const scope = state.scopes.get(id)
    if (!scope) continue
    if (scope.heldMicro < reservation.qMicro)
      throw new CoreError('E_BUDGET', 'held balance would go negative', { scopeId: id })
    scope.heldMicro -= reservation.qMicro
    scope.settledMicro = addMicro(scope.settledMicro, actual)
  }
  state.reservations.finish(reservation, 'settled')
  state.origins.set(originKey, binding(actual))
}
