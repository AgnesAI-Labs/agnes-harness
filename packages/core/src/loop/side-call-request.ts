import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import { withTimeout } from '@agnes/core-effects/effects/wrap'
import type { PreparedSideCall, SideCallOptions } from '@agnes/extension-api'
import type { ModelRecord, Provider, RequestBody } from '@agnes/protocol'
import { estimateTokens } from '../execution/model-tokens.js'
import { contextWindowFor } from '../execution/turn/gate.js'
import { SIDE_CALL_DEADLINE_MS, sideCallEffectId } from '../orchestrator/side-call-effect-port.js'
import type { SideCallPlan } from '../orchestrator/side-call-executor.js'
import { bounded } from '../orchestrator/side-call-terminal.js'
import { inputBound } from '../request/model-limits.js'
import { isSystemOne, quoteDecision } from '../request/side-call-bounds.js'
import type { SessionImpl } from '../step/session.js'
import {
  checkSideCallImages,
  deepFreeze,
  sideCallEnvelope as envelope,
  sideCallContent,
  sideCallLabel,
} from './side-call-options.js'

const INVOCATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,122}$/u
const SENSITIVE = /(?:authorization|bearer|credential|secret|password|api[_-]?key|token|sk-[A-Za-z0-9])/iu
const HOST = /^[^\s/\\@?#]+$/u
const DEFAULT_DEADLINE_MS = 10_000
const COUNT_TIMEOUT_MS = 5_000

type RouteDescription = ReturnType<NonNullable<Provider['describeRoute']>>

/** A prepared call as Core keeps it, beside the frozen object the loop holds. */
export type SideCallRequest = SideCallPlan &
  Readonly<{
    turnId: number
    currentTarget(): boolean
  }>

const digest = (value: unknown) => sha256Hex(canonicalJson(value))

export const noTurn = () =>
  new CoreError('E_RELATION', 'A side call requires an open turn', { reason: 'no-turn' })

/** Refuses an invocation id the effect id cannot carry, or one that looks like a credential. */
export function checkInvocationId(value: unknown): string {
  if (typeof value !== 'string' || !INVOCATION_ID.test(value) || SENSITIVE.test(value))
    throw envelope('invocation-id', 'Side call invocationId is invalid')
  return value
}

/** The catalog record of a route and model, and what the provider says would serve it. */
function resolveTarget(s: SessionImpl, route: unknown, model: unknown) {
  if (typeof route !== 'string' || typeof model !== 'string') return undefined
  let record: ModelRecord | undefined
  let description: RouteDescription
  try {
    record = s.d.provider.models().find((item) => item.route === route && item.id === model)
  } catch {
    return undefined
  }
  if (!record) return undefined
  try {
    description = s.d.provider.describeRoute?.(route, model)
  } catch {
    // A provider that cannot describe the route leaves the call without an adapter identity.
    description = undefined
  }
  const pricing = s.d.provider.catalogPricing?.(route, model)
  return {
    record,
    description,
    pricing,
    digest: digest({ record, description: description ?? null, pricing: pricing ?? null }),
  }
}

/** The audit identity of the adapter behind a route; null when the provider gives none it can record. */
function adapterOf(description: RouteDescription): PreparedSideCall['adapter'] {
  const adapter = description?.adapter
  if (
    !description ||
    !bounded(adapter?.id, 128) ||
    (adapter.version !== null && !bounded(adapter.version, 64)) ||
    !bounded(description.api, 128)
  )
    return null
  const host = description.endpointHost
  return Object.freeze({
    id: adapter.id,
    version: adapter.version,
    api: description.api,
    endpointHost: bounded(host, 253) && HOST.test(host) ? host : null,
  })
}

/** A provider count when it can bind one to this exact request, otherwise the text estimate. */
async function inputTokensOf(
  s: SessionImpl,
  request: RequestBody,
): Promise<{ inputTokens: number; source: 'provider' | 'estimate'; localCount?: boolean }> {
  const provider = s.d.provider
  if (
    typeof provider.count === 'function' &&
    (typeof provider.catalogPricing === 'function' ||
      (request.payload === undefined && request.messages.length > 0))
  ) {
    const controller = new AbortController()
    try {
      const counted = await withTimeout(
        Promise.resolve(provider.count(request, { signal: controller.signal })),
        COUNT_TIMEOUT_MS,
        'side call count',
      )
      if (
        counted.source !== 'unsupported' &&
        counted.boundHash === request.derivedHash &&
        Number.isSafeInteger(counted.tokens) &&
        counted.tokens > 0
      )
        return {
          inputTokens: counted.tokens,
          source: 'provider',
          localCount: counted.source === 'local-tokenizer',
        }
    } catch {
      // A count is advisory; the estimate below stands in for it.
    } finally {
      controller.abort()
    }
  }
  const rendered = typeof provider.catalogPricing === 'function' ? inputBound(provider, request) : undefined
  return { inputTokens: rendered ?? estimateTokens(canonicalJson(request)), source: 'estimate' }
}

async function projectedCreditsOf(
  s: SessionImpl,
  inputTokens: number,
  model: string,
): Promise<number | null> {
  try {
    const projected = await s.d.runtime.billingProjected({ tokensEstimate: inputTokens, model })
    return Number.isFinite(projected.credits) && projected.credits >= 0 ? projected.credits : null
  } catch {
    return null
  }
}

/**
 * Prepares side calls for one loop context and resolves them again at send time. `prepare` checks
 * the options, freezes the request exactly as the adapter will receive it, and estimates it; it
 * writes nothing and sends nothing. Only this context can send what it prepared, in the same turn,
 * and only while the route still resolves to the same catalog record and full route description.
 */
export function sideCallRequests(
  s: SessionImpl,
  caller?: string,
  boundary?: import('@agnes/extension-api').SessionWorkBoundary,
) {
  const prepared = new WeakMap<object, SideCallRequest>()
  return {
    async prepare(options: SideCallOptions): Promise<PreparedSideCall> {
      const turn = boundary?.turn ?? s.op()?.meta.turn
      if (turn === undefined) throw noTurn()
      const given: Partial<SideCallOptions> = options ?? {}
      const { deadlineMs = DEFAULT_DEADLINE_MS } = given
      const label = sideCallLabel(given)
      if (
        !Number.isSafeInteger(deadlineMs) ||
        deadlineMs < SIDE_CALL_DEADLINE_MS.min ||
        deadlineMs > SIDE_CALL_DEADLINE_MS.max
      )
        throw envelope('deadline', 'Side call deadlineMs must be 100 to 120000')
      const invocationId = checkInvocationId(given.invocationId ?? s.d.ids.effectId())
      const { output, system, messages, sampling: requested, payload, payloadBytes } = sideCallContent(given)
      const resolved = resolveTarget(s, given.target?.route, given.target?.model)
      if (!resolved)
        throw new CoreError('E_MODEL_UNKNOWN', 'Side call target is not in the model catalog', {
          reason: 'target-unknown',
        })
      const { record } = resolved
      checkSideCallImages(record, messages)

      const target = Object.freeze({ route: record.route, model: record.id })
      const currentTarget = () => resolveTarget(s, target.route, target.model)?.digest === resolved.digest
      const decision = isSystemOne(record.api)
      const priced = typeof s.d.provider.catalogPricing === 'function'
      const limit = Math.min(
        record.maxTokens,
        record.contextWindow,
        contextWindowFor(s, record.route, record.id, record.slot ?? 'primary'),
      )
      const sampling =
        !decision &&
        caller !== 'core:compaction' &&
        (priced || (requested?.maxTokens && requested.maxTokens > limit))
          ? { ...requested, maxTokens: Math.min(requested?.maxTokens ?? limit, limit) }
          : requested
      const subject = { system, messages, payload, sampling }
      const subjectHash = digest(subject)
      const requestHash = digest({ label, target, ...subject, sampling: requested, output, deadlineMs })
      const derivedHash = digest({ purpose: 'side-call', label, target, subjectHash, deadlineMs, output })
      const request: RequestBody = deepFreeze({
        kind: 'inference',
        sessionKey: s.key,
        slot: record.slot ?? 'primary',
        route: target.route,
        model: target.model,
        contractId: record.contract_id,
        derivedHash,
        system,
        messages,
        tools: [],
        ...(payload === undefined ? {} : { payload }),
        ...(sampling ? { sampling } : {}),
        timeoutMs: { firstToken: deadlineMs, total: deadlineMs },
      })
      const quote = decision ? quoteDecision(s, request, resolved, currentTarget) : undefined
      const { inputTokens, source, localCount } =
        decision || (boundary && caller === 'core:compaction')
          ? {
              inputTokens: quote?.inputTokens ?? estimateTokens(canonicalJson(request)),
              source: 'estimate' as const,
            }
          : await inputTokensOf(s, request)
      const projected = quote === null ? null : await projectedCreditsOf(s, inputTokens, target.model)
      const projectedCredits = quote && projected !== null ? Math.max(projected, quote.credits) : projected
      const adapter = adapterOf(resolved.description)
      const call = Object.freeze({
        invocationId,
        label,
        target,
        adapter,
        deadlineMs,
        requestHash,
        estimate: Object.freeze({
          inputTokens,
          source,
          projectedCredits,
          contextWindow: record.contextWindow ?? null,
        }),
      }) as PreparedSideCall
      prepared.set(
        call,
        Object.freeze({
          prepared: call,
          ...(quote === undefined ? {} : { decision: quote }),
          localCount: localCount === true,
          request,
          binding: Object.freeze({
            effectId: sideCallEffectId(invocationId),
            sessionKey: s.key,
            lane: s.lane,
            auditBindingHash: requestHash,
            budgetBindingHash: digest({
              purpose: 'side-call',
              sessionKey: s.key,
              lane: s.lane,
              derivedHash,
              target,
            }),
            subjectHash,
            requestDerivedHash: derivedHash,
            route: target.route,
            model: target.model,
          }),
          audit: Object.freeze({
            requestHashVersion: 2,
            ...(boundary ? { source: boundary } : {}),
            ...(caller === undefined ? {} : { caller }),
            label,
            adapter: adapter && Object.freeze({ id: adapter.id, version: adapter.version }),
            api: adapter?.api ?? null,
            endpointHost: adapter?.endpointHost ?? null,
            deadlineMs,
            output,
            inputTokens,
            estimateSource: source,
            projectedCredits,
            payloadBytes,
          }),
          turnId: turn,
          currentTarget,
        }),
      )
      return call
    },

    /** The call as prepared, once it is known to be this context's, this turn's and still on target. */
    resolve(call: PreparedSideCall): SideCallRequest {
      const known = call && typeof call === 'object' ? prepared.get(call) : undefined
      if (!known)
        throw new CoreError('E_REQUEST_FROZEN', 'Side call was not prepared by this loop context', {
          reason: 'foreign',
        })
      const turn = boundary?.turn ?? s.op()?.meta.turn
      if (turn === undefined) throw noTurn()
      if (known.turnId !== turn)
        throw new CoreError('E_REQUEST_FROZEN', 'Side call was prepared in another turn', { reason: 'turn' })
      if (!known.currentTarget())
        throw new CoreError('E_REQUEST_FROZEN', 'Side call target changed after it was prepared', {
          reason: 'target-changed',
        })
      return known
    },
  }
}
