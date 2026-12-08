import {
  capToMicrocredits,
  chargeToMicrocredits,
  conservativeModelCredits,
} from '@agnes/core-child-control/child/credits'
import { hasChildControl, hasDurableReservations } from '@agnes/core-child-control/child/store'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type Seq } from '@agnes/core-common/types'
import type { CatalogPricing } from '@agnes/protocol'
import {
  prepareTakeoverHold,
  recoverTakeoverHold,
  releaseAbandonedTakeover,
  saveTakeoverHold,
  type TakeoverHold,
} from '../loop/background-takeover-hold.js'
import { sessionIdentity } from '../loop/scope.js'
import type { SessionImpl, TurnEndReason } from '../step/session.js'

export type TreePermit = {
  permitId: string
  requestHash: string
  quote?: { pricing: CatalogPricing; microCredits: bigint; inputTokens: number }
  maxTokens?: number
  rootTaskId?: string
  writerGeneration?: number
}
export type TreeBudgetTarget = { route: string; model: string }
export type TreeReservationIdentity = { effectId: string; requestHash: string }
/**
 * A reservation against a root of the caller's own rather than the open turn's. `rootTaskId` names
 * the root, created with a cap of `rootCredits` the first time; the hold is quoted at
 * `maxOutputTokens` output tokens instead of the catalogue's maximum.
 */
export type TreeRootOptions = {
  rootTaskId?: string
  rootCredits?: number
  maxOutputTokens?: number
  inheritedPath?: { rootTaskId: string; scopeIds: readonly string[] }
  syncSummary?: true
  backgroundSummary?: true
  takeover?: Pick<TakeoverHold, 'trigger' | 'target' | 'upper'>
}

declare const explicitTreeReservation: unique symbol
export type TreeReservationHandle = TreePermit & {
  readonly effectId: string
  readonly rootTaskId: string
  readonly writerGeneration: number
  readonly [explicitTreeReservation]: true
}

export type TreeReservationResult =
  | { status: 'unreserved' }
  | { status: 'blocked'; reason: TurnEndReason }
  | {
      status: 'terminal'
      durableStatus: 'settled' | 'released' | 'unknown'
      permitId: string
      effectId: string
      requestHash: string
    }
  | {
      status: 'reserved'
      handle: TreeReservationHandle
      existing: boolean
      durableStatus: 'held'
    }

type ExplicitReservationState = {
  session: SessionImpl
  status: 'held' | 'releasing' | 'released' | 'settling' | 'settled' | 'unknown'
  operation?: Promise<void>
  settlement?: {
    credits: number | undefined
    originSeq: Seq
    creditSource: 'gateway' | 'estimated' | 'unknown'
  }
}

type ExplicitReservationIdentity = {
  auditBindingHash: string
  quoteHash: string
  result: Promise<TreeReservationResult>
}

const lastTreePermit = new WeakMap<object, TreePermit>()
const explicitTreeReservations = new WeakMap<TreeReservationHandle, ExplicitReservationState>()
const explicitReservationIdentities = new WeakMap<object, Map<string, ExplicitReservationIdentity>>()

/** Quote the same deployment credits the provider binds to the original physical attempt. */
export function summaryQuote(
  s: SessionImpl,
  target: TreeBudgetTarget,
  input: number,
  output: number,
  pricing = s.d.provider.catalogPricing?.(target.route, target.model),
) {
  if (
    !pricing ||
    pricing.unit !== 'USD/1M tokens' ||
    pricing.rounding !== 'nearest-microcredit' ||
    !Number.isFinite(pricing.creditsPerUsd) ||
    pricing.creditsPerUsd <= 0 ||
    [pricing.rates.input, pricing.rates.output, pricing.rates.cacheRead, pricing.rates.cacheWrite].some(
      (n) => !Number.isFinite(n) || n < 0,
    ) ||
    !Number.isSafeInteger(input) ||
    input < 0 ||
    !Number.isSafeInteger(output) ||
    output <= 0
  )
    throw new CoreError('E_BUDGET', 'summary has no authoritative price bound')
  return conservativeModelCredits(input, output, pricing.rates, pricing.creditsPerUsd)
}

const takeoverHolds = new WeakMap<object, TakeoverHold>()

/** Escrow for the next foreground compaction of this operation. The original tree permit
 * stays held throughout handoff; the sync effect's cost row settles that same permit. */
export async function reserveTakeoverBudget(
  s: SessionImpl,
  logicalId: string,
  target: TreeBudgetTarget,
  window: number,
  cap: number | null,
  inheritedPath?: TreeRootOptions['inheritedPath'],
) {
  if (!(await treeBudgetApplies(s))) {
    if (cap !== null || s.preset.treeBudgetCredits !== null)
      throw new CoreError('E_BUDGET', 'bounded takeover has no reservable budget owner')
    return { credits: 0, check: async () => {}, release: async () => {} }
  }
  await releaseAbandonedTakeover(s)
  const op = s.op()
  const owner = sessionIdentity(s)
  const model = s.d.provider.models().find((r) => r.route === target.route && r.id === target.model)
  if (
    !op ||
    !model ||
    !Number.isSafeInteger(window) ||
    window < 1 ||
    !Number.isSafeInteger(model.maxTokens) ||
    model.maxTokens < 1 ||
    Object.values(model.cost).some((n) => !Number.isFinite(n) || n < 0) ||
    takeoverHolds.has(owner)
  )
    throw new CoreError('E_BUDGET', 'takeover has no bounded quote')
  const tokens = Math.min(window, model.contextWindow)
  const quote = await s.d.runtime.billingProjected({ tokensEstimate: tokens, model: target.model })
  const upper = Math.max(quote.credits, summaryQuote(s, target, tokens, model.maxTokens))
  if (!Number.isFinite(upper) || upper < 0 || (cap !== null && upper > cap))
    throw new CoreError('E_BUDGET', 'takeover exceeds available budget')
  const identity = {
    effectId:
      'takeover-' +
      sha256Hex(
        canonicalJson([
          s.d.log.contextIdentity?.incarnation,
          s.lane,
          op.meta.triggerSeq,
          logicalId,
          s.latestAdmissionSeq,
        ]),
      ),
    requestHash: sha256Hex(canonicalJson([target, upper, tokens])),
  }
  const reservation = await reserveTreeBudgetHandle(s, upper, target, identity, tokens, {
    ...(inheritedPath ? { inheritedPath } : {}),
    takeover: { trigger: op.meta.triggerSeq, target, upper },
  })
  if (reservation.status !== 'reserved') throw new CoreError('E_BUDGET', 'takeover budget unavailable')
  const hold: TakeoverHold = {
    trigger: op.meta.triggerSeq,
    target,
    upper,
    handle: reservation.handle,
    transferred: false,
  }
  takeoverHolds.set(owner, hold)
  return {
    credits: upper,
    async check() {
      const store = s.d.log.storage
      if (!hasDurableReservations(store)) throw new CoreError('E_BUDGET', 'takeover store unavailable')
      const permit = await store.peekReservation(hold.handle.permitId)
      const current = s.d.provider.models().find((r) => r.route === target.route && r.id === target.model)
      if (
        takeoverHolds.get(owner) !== hold ||
        hold.transferred ||
        hold.claiming ||
        !current ||
        summaryQuote(s, target, Math.min(window, current.contextWindow), current.maxTokens) > hold.upper ||
        permit?.status !== 'held' ||
        permit.effectId !== hold.handle.effectId ||
        permit.requestHash !== hold.handle.requestHash ||
        permit.rootTaskId !== hold.handle.rootTaskId ||
        permit.qMicro < chargeToMicrocredits(hold.upper) ||
        permit.writerGeneration !== hold.handle.writerGeneration ||
        (await store.writerGeneration(permit.rootTaskId)) !== permit.writerGeneration
      )
        throw new CoreError('E_BUDGET', 'takeover escrow no longer covers recovery')
    },
    async release() {
      if (hold.claiming || hold.transferred || takeoverHolds.get(owner) !== hold) return
      takeoverHolds.delete(owner)
      await releaseAbandonedTakeover(s, hold.handle)
    },
  }
}

export function setTreePermit(s: SessionImpl, permit: TreePermit): void {
  lastTreePermit.set(s.loopScope, permit)
}

/** Child records inherit the tree even when the live preset no longer names a cap. */
export async function treeBudgetApplies(s: SessionImpl): Promise<boolean> {
  const storage = s.d.log.storage
  return (
    s.turn?.hardBudgetCap !== undefined ||
    s.preset.treeBudgetCredits !== null ||
    (hasChildControl(storage) && !!(await storage.lookupByKey(s.key)))
  )
}

async function reserveTreeBudgetPermit(
  s: SessionImpl,
  projectedCredits: number,
  target: TreeBudgetTarget,
  identity: TreeReservationIdentity | undefined,
  endTurnOnBlocked: boolean,
  inputTokens = 0,
  quotedModel?: ReturnType<SessionImpl['d']['provider']['models']>[number] | null,
  opts: TreeRootOptions = {},
): Promise<
  | 'unreserved'
  | { reason: TurnEndReason }
  | {
      permit: TreePermit
      effectId: string
      existing: boolean
      durableStatus: 'held' | 'settled' | 'released' | 'unknown'
    }
> {
  const storage = s.d.log.storage
  // A root of the caller's own stands apart from the turn: no turn cap, no inherited child scope.
  const own = opts.rootTaskId
  const applies = own !== undefined || (await treeBudgetApplies(s))
  await s.catchUpSummaryReceipts?.(applies)
  if (!applies) return 'unreserved'
  if (!hasChildControl(storage)) {
    if (endTurnOnBlocked) await s.endTurn('budget')
    return { reason: 'budget' }
  }
  const rec = own === undefined ? await storage.lookupByKey(s.key) : null
  const path = opts.inheritedPath
  if (
    path &&
    (!rec ||
      path.rootTaskId !== rec.rootTaskId ||
      canonicalJson(path.scopeIds) !== canonicalJson(rec.ancestorScopeIds))
  )
    return { reason: 'budget' }
  const hardCap = own === undefined ? s.turn?.hardBudgetCap : undefined
  const treeCredits =
    own !== undefined
      ? (opts.rootCredits ?? null)
      : hardCap === undefined
        ? s.preset.treeBudgetCredits
        : Math.min(hardCap, s.preset.treeBudgetCredits ?? hardCap)
  // A bounded ordinary turn owns its root. Never silently drop an inherited tree constraint.
  if (hardCap !== undefined && (rec || hardCap < 0.000001)) {
    if (endTurnOnBlocked) await s.endTurn('budget')
    return { reason: 'budget' }
  }
  if (!Number.isFinite(projectedCredits) || projectedCredits < 0) {
    if (endTurnOnBlocked) await s.endTurn('budget')
    return { reason: 'budget' }
  }
  let scopeIds = rec?.ancestorScopeIds
  let rootTaskId = rec?.rootTaskId
  if (!rec && treeCredits !== null) {
    rootTaskId = own ?? `${s.key}:${s.lane}:${s.state.openTurn.get(s.lane)?.startSeq ?? 0}`
    const root = await storage.ensureRootScope(rootTaskId, capToMicrocredits(treeCredits))
    scopeIds = [root.scopeId]
  }
  if (!rootTaskId || !scopeIds?.length) return 'unreserved'
  let recModel = quotedModel ?? undefined
  if (quotedModel === undefined) {
    let catalogue: ReturnType<typeof s.d.provider.models> = []
    try {
      catalogue = s.d.provider.models()
    } catch {
      catalogue = []
    }
    recModel = catalogue.find((item) => item.route === target.route && item.id === target.model)
  }
  const complete = !!recModel && Number.isSafeInteger(recModel.maxTokens) && recModel.maxTokens > 0
  const price = s.d.provider.catalogPricing?.(target.route, target.model)
  const pricing = price && structuredClone(price)
  let upper: number
  try {
    if (!complete || !recModel || !pricing)
      throw new CoreError('E_BUDGET', 'tree reservation requires a bounded model')
    upper = summaryQuote(s, target, inputTokens, opts.maxOutputTokens ?? recModel.maxTokens, pricing)
  } catch (error) {
    if (!(error instanceof CoreError) || error.code !== 'E_BUDGET') throw error
    if (endTurnOnBlocked) await s.endTurn('budget')
    return { reason: 'budget' }
  }
  const hold = Math.max(projectedCredits, upper)
  const requestHash =
    complete && recModel
      ? `${recModel.route}/${recModel.id}/${recModel.maxTokens}/${recModel.cost.input}/${recModel.cost.output}`
      : `${target.route}/${target.model}/unlisted`
  const effectId = identity?.effectId ?? `preflight:${s.d.ids.effectId()}`
  const boundRequestHash = identity?.requestHash ?? requestHash
  const writerGeneration = (await storage.writerGeneration?.(rootTaskId)) ?? 1
  const request = {
    rootTaskId,
    scopeIds,
    qMicro: chargeToMicrocredits(hold),
    effectId,
    requestHash: boundRequestHash,
    writerGeneration,
  }
  if (opts.backgroundSummary || opts.syncSummary)
    await s.d.log.append([
      s.ev(
        'x/core/side-reservation',
        {
          rootTaskId,
          effectId,
          requestHash: boundRequestHash,
          writerGeneration,
          qMicro: request.qMicro.toString(),
          writerEpoch: s.contextWriter.writerEpoch,
          incarnation: s.d.log.contextIdentity?.incarnation,
        },
        { ignorable: true },
      ),
    ])
  const escrow = opts.takeover
  const reserved = escrow
    ? await s.locked(async () => {
        await prepareTakeoverHold(s, escrow, request, recModel?.maxTokens)
        return storage.reserve(request)
      })
    : await storage.reserve(request)
  if (!reserved.ok) {
    if (endTurnOnBlocked) await s.endTurn('budget')
    return { reason: 'budget' }
  }
  if (identity === undefined && reserved.status !== 'held') {
    if (endTurnOnBlocked) await s.endTurn('budget')
    return { reason: 'budget' }
  }
  if (reserved.existing && identity !== undefined) {
    if (!storage.lookupReservationByIdentity)
      throw new CoreError('E_UNSUPPORTED', 'durable reservation recovery is unavailable')
    const durable = await storage.lookupReservationByIdentity(rootTaskId, effectId, boundRequestHash)
    if (!durable || durable.permitId !== reserved.permitId || durable.status !== reserved.status)
      throw new CoreError('E_BUDGET', 'durable tree reservation recovery disagrees with reserve result', {
        permitId: reserved.permitId,
      })
  }
  return {
    effectId,
    existing: reserved.existing,
    durableStatus: reserved.status,
    permit: {
      permitId: reserved.permitId,
      requestHash: boundRequestHash,
      rootTaskId,
      writerGeneration,
      ...(!identity ? { quote: { pricing, microCredits: request.qMicro, inputTokens } } : {}),
      ...(complete && recModel ? { maxTokens: recModel.maxTokens } : {}),
    },
  }
}

export async function reserveTreeBudget(
  s: SessionImpl,
  projectedCredits: number,
  target: TreeBudgetTarget,
  inputTokens = 0,
  owner: object = s.loopScope,
): Promise<'ok' | { reason: TurnEndReason }> {
  const reserved = await reserveTreeBudgetPermit(s, projectedCredits, target, undefined, true, inputTokens)
  if (reserved === 'unreserved') return 'ok'
  if ('reason' in reserved) return reserved
  lastTreePermit.set(owner, reserved.permit)
  return 'ok'
}

/**
 * Reserve a tree-budget hold without replacing the primary inference permit.
 * The effect id and a hash binding the caller's request identity to its full quote are persisted.
 */
export async function reserveTreeBudgetHandle(
  s: SessionImpl,
  projectedCredits: number,
  target: TreeBudgetTarget,
  identity: TreeReservationIdentity,
  inputTokens = 0,
  opts: TreeRootOptions = {},
): Promise<TreeReservationResult> {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u.test(identity.effectId) ||
    /(?:authorization|bearer|credential|secret|password|api[_-]?key|token|sk-[A-Za-z0-9])/iu.test(
      identity.effectId,
    ) ||
    !/^[0-9a-f]{64}$/u.test(identity.requestHash)
  )
    throw new CoreError('E_BUDGET', 'explicit tree reservation audit identity is invalid')
  if (!Number.isSafeInteger(inputTokens) || inputTokens < 0)
    throw new CoreError('E_BUDGET', 'explicit tree reservation input token quote is invalid')
  // A session outside any configured/inherited tree does not need a durable reservation backend.
  // Preserve legacy storage compatibility by deciding applicability before the narrow capability gate.
  if (opts.rootTaskId === undefined && !(await treeBudgetApplies(s))) return { status: 'unreserved' }
  if (!hasDurableReservations(s.d.log.storage))
    throw new CoreError('E_UNSUPPORTED', 'durable explicit tree reservations are unavailable')
  let recModel: ReturnType<typeof s.d.provider.models>[number] | undefined
  try {
    recModel = s.d.provider.models().find((item) => item.route === target.route && item.id === target.model)
  } catch {
    recModel = undefined
  }
  const owner = sessionIdentity(s)
  const quoteHash = sha256Hex(
    canonicalJson({
      auditBindingHash: identity.requestHash,
      target,
      projectedCredits,
      inputTokens,
      ...(opts.rootTaskId === undefined && !opts.inheritedPath ? {} : { root: opts }),
      ...(opts.backgroundSummary
        ? {
            maxOutputTokens: opts.maxOutputTokens,
            pricing: s.d.provider.catalogPricing?.(target.route, target.model) ?? null,
          }
        : {}),
      model: recModel
        ? {
            route: recModel.route,
            id: recModel.id,
            contractId: recModel.contract_id,
            maxTokens: recModel.maxTokens,
            cost: recModel.cost,
          }
        : null,
    }),
  )
  let identities = explicitReservationIdentities.get(sessionIdentity(s))
  if (!identities) {
    identities = new Map()
    explicitReservationIdentities.set(sessionIdentity(s), identities)
  }
  const prior = identities.get(identity.effectId)
  if (prior) {
    if (prior.auditBindingHash !== identity.requestHash || prior.quoteHash !== quoteHash)
      throw new CoreError('E_BUDGET', 'explicit tree reservation identity was reused with a different quote')
    const cached = await prior.result
    if (cached.status === 'reserved') {
      const state = explicitTreeReservations.get(cached.handle)
      // A failed terminal write has an ambiguous outcome. Never return the cached dispatchable
      // handle until the caller explicitly reconciles it against the durable record.
      if (state && (state.status === 'unknown' || state.status === 'released' || state.status === 'settled'))
        return {
          status: 'terminal',
          durableStatus: state.status,
          permitId: cached.handle.permitId,
          effectId: cached.handle.effectId,
          requestHash: cached.handle.requestHash,
        }
    }
    return cached
  }
  const op = s.op()
  const result = (async (): Promise<TreeReservationResult> => {
    if (op?.phase.kind === 'compaction' && op.phase.effectIds?.includes(identity.effectId)) {
      let hold = takeoverHolds.get(owner)
      if (!hold) {
        await s.admissionHistoryReady
        const prior = await s.locked(() =>
          recoverTakeoverHold(s, op.meta.triggerSeq, identity.effectId, quoteHash),
        )
        if (prior?.status === 'terminal') return prior
        if (prior?.status === 'held') {
          hold = prior.hold
          explicitTreeReservations.set(hold.handle, { session: s, status: 'held' })
        }
      }
      if (hold && hold.trigger === op.meta.triggerSeq) {
        const needed =
          recModel &&
          Math.max(
            projectedCredits,
            summaryQuote(s, target, inputTokens, opts.maxOutputTokens ?? recModel.maxTokens),
          )
        if (
          target.route !== hold.target.route ||
          target.model !== hold.target.model ||
          needed === undefined ||
          !Number.isFinite(needed) ||
          needed > hold.upper ||
          opts.rootTaskId !== undefined
        )
          return { status: 'blocked', reason: 'budget' }
        if (hold.claiming && hold.claiming !== identity.effectId)
          return { status: 'blocked', reason: 'budget' }
        if (!hold.transferred) {
          hold.claiming = identity.effectId
          try {
            await saveTakeoverHold(s, hold, { effectId: identity.effectId, quoteHash })
            hold.transferred = true
          } finally {
            delete hold.claiming
          }
        }
        takeoverHolds.delete(owner)
        return { status: 'reserved', handle: hold.handle, existing: true, durableStatus: 'held' }
      }
    }
    const boundIdentity = { ...identity, requestHash: quoteHash }
    const reserved = await reserveTreeBudgetPermit(
      s,
      projectedCredits,
      target,
      boundIdentity,
      false,
      inputTokens,
      recModel ?? null,
      opts,
    )
    if (reserved === 'unreserved') return { status: 'unreserved' }
    if ('reason' in reserved) return { status: 'blocked', reason: reserved.reason }
    if (reserved.durableStatus !== 'held')
      return {
        status: 'terminal',
        durableStatus: reserved.durableStatus,
        permitId: reserved.permit.permitId,
        effectId: reserved.effectId,
        requestHash: reserved.permit.requestHash,
      }
    const handle = Object.freeze({
      ...reserved.permit,
      effectId: reserved.effectId,
    }) as TreeReservationHandle
    explicitTreeReservations.set(handle, { session: s, status: 'held' })
    return {
      status: 'reserved',
      handle,
      existing: reserved.existing,
      durableStatus: reserved.durableStatus,
    }
  })()
  identities.set(identity.effectId, {
    auditBindingHash: identity.requestHash,
    quoteHash,
    result,
  })
  try {
    const resolved = await result
    if (resolved.status !== 'reserved') identities.delete(identity.effectId)
    return resolved
  } catch (error) {
    identities.delete(identity.effectId)
    throw error
  }
}

function invalidateReservationIdentity(s: SessionImpl, effectId: string): void {
  explicitReservationIdentities.get(sessionIdentity(s))?.delete(effectId)
}

function explicitReservationState(s: SessionImpl, handle: TreeReservationHandle): ExplicitReservationState {
  const state = explicitTreeReservations.get(handle)
  if (!state || sessionIdentity(state.session) !== sessionIdentity(s))
    throw new CoreError('E_BUDGET', 'tree reservation handle does not belong to this session', {
      permitId: handle.permitId,
    })
  return state
}

/** Repeated releases are idempotent; releasing a settling/settled hold is an error. */
export async function releaseTreeReservationHandle(
  s: SessionImpl,
  handle: TreeReservationHandle,
): Promise<void> {
  const state = explicitReservationState(s, handle)
  if (state.status === 'unknown')
    throw new CoreError('E_BUDGET', 'tree reservation outcome requires reconciliation', {
      permitId: handle.permitId,
    })
  if (state.status === 'released' || state.status === 'releasing') return state.operation
  if (state.status !== 'held')
    throw new CoreError('E_BUDGET', 'tree reservation was already settled', { permitId: handle.permitId })
  const storage = s.d.log.storage
  if (!hasDurableReservations(storage))
    throw new CoreError('E_UNSUPPORTED', 'durable explicit tree reservations are unavailable')
  const operation = storage.releaseReservation({
    permitId: handle.permitId,
    writerGeneration: handle.writerGeneration,
  })
  state.status = 'releasing'
  state.operation = operation
  try {
    await operation
    state.status = 'released'
    invalidateReservationIdentity(s, handle.effectId)
  } catch (error) {
    state.status = 'unknown'
    throw error
  }
}

/**
 * Repeating the identical settlement is idempotent. A different settlement or release after the
 * first terminal operation fails closed, including when the provider outcome is unknown.
 */
export async function settleTreeSpendHandle(
  s: SessionImpl,
  handle: TreeReservationHandle,
  credits: number | undefined,
  originSeq: Seq,
  creditSource: 'gateway' | 'estimated' | 'unknown' = credits === undefined ? 'unknown' : 'estimated',
  microCredits?: number,
): Promise<void> {
  if (!Number.isSafeInteger(originSeq) || originSeq < 1)
    throw new CoreError('E_BUDGET', 'tree reservation origin sequence is invalid')
  if (credits !== undefined && (!Number.isFinite(credits) || credits < 0))
    throw new CoreError('E_BUDGET', 'tree reservation settlement credits are invalid')
  if (
    (credits === undefined && creditSource !== 'unknown') ||
    (credits !== undefined && creditSource === 'unknown')
  )
    throw new CoreError('E_BUDGET', 'tree reservation settlement credit source is inconsistent')
  const state = explicitReservationState(s, handle)
  if (state.status === 'unknown')
    throw new CoreError('E_BUDGET', 'tree reservation outcome requires reconciliation', {
      permitId: handle.permitId,
    })
  if (state.status === 'settling' || state.status === 'settled') {
    const settlement = state.settlement
    if (
      settlement &&
      settlement.credits === credits &&
      settlement.originSeq === originSeq &&
      settlement.creditSource === creditSource
    )
      return state.operation
    throw new CoreError('E_BUDGET', 'tree reservation has a different settlement', {
      permitId: handle.permitId,
    })
  }
  if (state.status !== 'held')
    throw new CoreError('E_BUDGET', 'tree reservation was already released', {
      permitId: handle.permitId,
    })
  const storage = s.d.log.storage
  if (!hasDurableReservations(storage))
    throw new CoreError('E_UNSUPPORTED', 'durable explicit tree reservations are unavailable')
  const operation = storage.settleOrigin({
    permitId: handle.permitId,
    writerGeneration: handle.writerGeneration,
    originSessionKey: s.key,
    originCostSeq: originSeq,
    actualMicro:
      credits === undefined
        ? null
        : chargeToMicrocredits(microCredits === undefined ? credits : { microCredits }),
    complete: credits !== undefined,
    creditSource,
  })
  state.status = 'settling'
  state.settlement = { credits, originSeq, creditSource }
  state.operation = operation
  try {
    await operation
    state.status = credits === undefined ? 'unknown' : 'settled'
    invalidateReservationIdentity(s, handle.effectId)
  } catch (error) {
    // A rejected settlement may already have consumed or marked the durable permit unknown. It is
    // not replayable until the store reports the permit's durable status.
    state.status = 'unknown'
    throw error
  }
}

export type TreeReservationReconciliation =
  | { status: 'held' | 'released' | 'settled' | 'unknown' }
  | { status: 'unsupported' }

/** Reconcile an ambiguous local operation using the durable permit record, when the store supports it. */
export async function reconcileTreeReservationHandle(
  s: SessionImpl,
  handle: TreeReservationHandle,
): Promise<TreeReservationReconciliation> {
  const state = explicitReservationState(s, handle)
  const storage = s.d.log.storage
  if (!hasDurableReservations(storage)) return { status: 'unsupported' }
  const durable = await storage.peekReservation(handle.permitId)
  if (!durable || durable.effectId !== handle.effectId || durable.requestHash !== handle.requestHash)
    throw new CoreError('E_BUDGET', 'durable tree reservation identity does not match its handle', {
      permitId: handle.permitId,
    })
  if (durable.status === 'held') {
    state.status = 'held'
    delete state.operation
  } else if (durable.status === 'released') {
    state.status = 'released'
    state.operation = Promise.resolve()
  } else if (durable.status === 'settled') {
    state.status = 'settled'
    state.operation = Promise.resolve()
  } else {
    // Unknown spend remains non-replayable even after it has been located durably.
    state.status = 'unknown'
    delete state.operation
  }
  if (durable.status !== 'held') invalidateReservationIdentity(s, handle.effectId)
  return { status: durable.status }
}

/**
 * Explicit recovery/takeover fence. Production recovery must call this deliberately; ordinary
 * reservation retries never bump the generation.
 */
export async function takeoverTreeReservationWriter(
  s: SessionImpl,
  handle: TreeReservationHandle,
): Promise<TreeReservationHandle> {
  const state = explicitReservationState(s, handle)
  if (state.status !== 'held')
    throw new CoreError('E_BUDGET', 'only a held tree reservation can be taken over', {
      permitId: handle.permitId,
    })
  const storage = s.d.log.storage
  if (!hasDurableReservations(storage))
    throw new CoreError('E_UNSUPPORTED', 'durable explicit tree reservations are unavailable')
  const durable = await storage.takeoverReservation(handle.permitId, handle.writerGeneration)
  if (
    durable.rootTaskId !== handle.rootTaskId ||
    durable.effectId !== handle.effectId ||
    durable.requestHash !== handle.requestHash
  )
    throw new CoreError('E_BUDGET', 'reservation takeover returned a different durable identity', {
      permitId: handle.permitId,
    })
  // The generation is a root-wide epoch. Invalidate every cached handle from the old writer, not
  // only the permit used to authorize takeover; each sibling identity must be recovered at the new
  // generation before it can dispatch again.
  const identities = explicitReservationIdentities.get(sessionIdentity(s))
  const identity = identities?.get(handle.effectId)
  if (identities) {
    for (const [effectId, cachedIdentity] of [...identities]) {
      const cached = await cachedIdentity.result
      if (cached.status !== 'reserved' || cached.handle.rootTaskId !== handle.rootTaskId) continue
      const cachedState = explicitTreeReservations.get(cached.handle)
      if (cachedState) cachedState.status = 'unknown'
      identities.delete(effectId)
    }
  } else {
    state.status = 'unknown'
  }
  const next = Object.freeze({
    ...handle,
    writerGeneration: durable.writerGeneration,
  }) as TreeReservationHandle
  explicitTreeReservations.set(next, { session: s, status: 'held' })
  if (identity)
    identities?.set(handle.effectId, {
      ...identity,
      result: Promise.resolve({
        status: 'reserved',
        handle: next,
        existing: true,
        durableStatus: 'held',
      }),
    })
  return next
}

export function treePermitOf(s: SessionImpl, owner: object = s.loopScope): TreePermit | undefined {
  return lastTreePermit.get(owner)
}

/** Once admission finishes, the physical request owns its permit across intervening awaits. */
export function bindPrimaryPermit(owner: object, wire: object) {
  const permit = lastTreePermit.get(owner)
  if (permit && wire !== owner) {
    lastTreePermit.delete(owner)
    lastTreePermit.set(wire, permit)
  }
}

export function clearTreePermit(s: SessionImpl): void {
  lastTreePermit.delete(s.loopScope)
}

/** Release a reservation when the request is refused before any provider effect can start. */
export async function releaseTreeReservation(s: SessionImpl, owner: object = s.loopScope): Promise<void> {
  const permit = lastTreePermit.get(owner)
  if (!permit) return
  try {
    const storage = s.d.log.storage
    if (hasChildControl(storage))
      await storage.releaseReservation(
        permit.writerGeneration === undefined
          ? permit.permitId
          : { permitId: permit.permitId, writerGeneration: permit.writerGeneration },
      )
  } finally {
    lastTreePermit.delete(owner)
  }
}

/** Transfer a primary hold to a deferred receipt before a public iterator releases its scope. */
export function takeTreeSpend(
  s: SessionImpl,
  dispatched?: () => boolean,
  owner: object = s.loopScope,
): ((credits: number | undefined, seq: Seq) => Promise<void>) | undefined {
  const storage = s.d.log.storage
  if (!hasChildControl(storage)) return undefined
  const permit = lastTreePermit.get(owner)
  if (!permit) return undefined
  lastTreePermit.delete(owner)
  return async (credits, originSeq) => {
    if (dispatched && !dispatched()) {
      await storage.releaseReservation({
        permitId: permit.permitId,
        writerGeneration: permit.writerGeneration!,
      })
      return
    }
    await storage.settleOrigin({
      permitId: permit.permitId,
      ...(permit.writerGeneration === undefined ? {} : { writerGeneration: permit.writerGeneration }),
      originSessionKey: s.key,
      originCostSeq: originSeq,
      actualMicro: credits === undefined ? null : chargeToMicrocredits(credits),
      complete: credits !== undefined,
      creditSource: credits === undefined ? 'unknown' : 'estimated',
    })
  }
}

export async function settleTreeSpend(
  s: SessionImpl,
  credits: number | undefined,
  originSeq: Seq,
): Promise<void> {
  await takeTreeSpend(s)?.(credits, originSeq)
}
