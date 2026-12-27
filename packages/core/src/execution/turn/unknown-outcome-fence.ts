import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { Event, Seq } from '@agnes/core-common/types'
import { scanPages } from '@agnes/core-ledger/log/scan-pages'
import type { EffectIntent } from '@agnes/core-ledger/reduce/shapes'
import { sessionIdentity } from '../../loop/scope.js'
import {
  hasAuthenticToolPolicyHash,
  hasCompleteToolPolicyEnvelope,
  hasTrustedToolCallProvenance,
  type PersistedToolPolicyFields,
} from '../../registry/tool-policy.js'
import type { SessionImpl } from '../../step/session.js'
import type { PlannedCall } from './tools.js'

const MARKER = 'x/core/uncertain-effect-fence'
type Call = Pick<PlannedCall, 'name' | 'args' | 'toolUseId'> & {
  resolvedPolicy: { isReadOnly: boolean; isDestructive?: boolean; replay: string }
}

function readOnly(call: Call) {
  return call.resolvedPolicy.isReadOnly && !call.resolvedPolicy.isDestructive
}

const targetKeys = ['idempotencyKey', 'paymentId', 'orderId', 'transactionId'] as const
type Targets = Partial<Record<(typeof targetKeys)[number], string>>

function targetsOf(args: unknown) {
  const input = (args ?? {}) as Record<string, unknown>
  const targets: Targets = {}
  for (const key of targetKeys) {
    const value = input[key]
    if ((typeof value === 'string' && value.trim()) || (typeof value === 'number' && Number.isFinite(value)))
      targets[key] = sha256Hex(canonicalJson(value))
  }
  return targets
}

// A known transaction can be retried through another tool. Ordinary calls without a stable
// business identity match only the original tool and its canonical arguments.
function identities(name: string, argsHash: string, targets: Targets) {
  const keys = [canonicalJson(['call', name, argsHash])]
  for (const key of targetKeys) if (targets[key]) keys.push(canonicalJson([key, targets[key]]))
  return keys
}

function pending(sessionKey: string, call: Call, effectId: string) {
  return {
    sessionKey,
    toolName: call.name,
    toolUseId: call.toolUseId,
    effectId,
    argsHash: sha256Hex(canonicalJson(call.args)),
    targets: targetsOf(call.args),
  }
}
export type PendingUncertainEffect = ReturnType<typeof pending> & { recordedAtSeq: Seq }

class Registry {
  through = 0
  entries = new Map<string, PendingUncertainEffect>()
  identities = new Set<string>()
  intents = new Map<string, { intent: EffectIntent; lane: string }>()
  add(entry: PendingUncertainEffect) {
    if (this.entries.has(entry.toolUseId)) return
    this.entries.set(entry.toolUseId, entry)
    for (const key of identities(entry.toolName, entry.argsHash, entry.targets)) this.identities.add(key)
  }
}
const registries = new WeakMap<object, Registry>()

async function apply(s: SessionImpl, registry: Registry, row: Event) {
  if (row.origin !== 'system' || row.trust !== 'trusted') return
  if (row.type === MARKER) {
    // Legacy answers and successful reads lack a binding to the original effect and target.
    // Retain only the pending identity, even when a later marker claimed verification.
    const change = row.data as { kind: string; sessionKey: string; entry?: ReturnType<typeof pending> }
    if (change.kind !== 'pending' || change.sessionKey !== s.key || change.entry?.sessionKey !== s.key) return
    const { sessionKey, toolName, toolUseId, effectId, argsHash, targets = {} } = change.entry
    registry.add({ sessionKey, toolName, toolUseId, effectId, argsHash, targets, recordedAtSeq: row.seq })
    return
  }
  if (row.type === 'effect/intent') {
    const intent = row.data as EffectIntent
    if (intent.kind === 'tool' && intent.tool)
      registry.intents.set(intent.effectId, { intent, lane: row.lane ?? 'main' })
    return
  }

  // A crash can precede the live marker. Bind the recovery settlement through its physical
  // intent to the original call, including nested calls and callers with no current definition.
  const { effectId, outcome } = row.data as { effectId: string; outcome: string }
  const bound = registry.intents.get(effectId)
  if (!bound || bound.lane !== (row.lane ?? 'main')) return
  registry.intents.delete(effectId)
  const { intent, lane } = bound
  if (outcome !== 'unknown' || !intent.tool || registry.entries.has(intent.tool.toolUseId)) return
  const seq = intent.argsSeq ?? s.state.toolCalls.get(intent.tool.toolUseId)?.seq
  if (!seq) return
  const [source] = await s.scan({ type: 'tool/call', fromSeq: seq, toSeq: seq, lane, limit: 1 })
  if (!source || !hasTrustedToolCallProvenance(source)) return
  const call = source.data as Call & PersistedToolPolicyFields
  if (call.toolUseId !== intent.tool.toolUseId || call.name !== intent.tool.name) return
  if (
    hasCompleteToolPolicyEnvelope(call) &&
    hasAuthenticToolPolicyHash(call) &&
    call.resolvedPolicy.replay === intent.replay &&
    readOnly(call)
  )
    return
  registry.add({ ...pending(s.key, call, effectId), recordedAtSeq: row.seq })
}

/** Read only committed markers, including those appended by another execution lane. Caller owns the session lock. */
async function restored(s: SessionImpl) {
  const owner = sessionIdentity(s)
  const registry = registries.get(owner) ?? new Registry()
  registries.set(owner, registry)
  const toSeq = s.lastSeq
  if (registry.through < toSeq) {
    for await (const rows of scanPages((q) => s.scan(q), {
      type: [MARKER, 'effect/intent', 'effect/settled'],
      fromSeq: Math.max(registry.through, s.d.log.parent?.boundarySeq ?? 0) + 1,
      toSeq,
    })) {
      for (const row of rows) await apply(s, registry, row)
    }
    registry.through = toSeq
  }
  return registry
}

export async function recordUncertainEffect(s: SessionImpl, call: Call, effectId: string) {
  if (readOnly(call)) return
  await s.locked(async () => {
    if ((await restored(s)).entries.has(call.toolUseId)) return
    const entry = pending(s.key, call, effectId)
    await s.d.log.append([s.ev(MARKER, { sessionKey: s.key, kind: 'pending', entry }, { ignorable: true })])
  })
}

export async function restoreUncertainEffectFence(s: SessionImpl): Promise<void> {
  await s.locked(() => restored(s))
}

export async function listUncertainEffects(s: SessionImpl) {
  return s.locked(async () => structuredClone([...(await restored(s)).entries.values()]))
}

export async function checkUncertainRetryFence(s: SessionImpl, call: Call) {
  if (readOnly(call)) return
  const keys = identities(call.name, sha256Hex(canonicalJson(call.args)), targetsOf(call.args))
  const blocked = await s.locked(async () => {
    const registry = await restored(s)
    return keys.some((key) => registry.identities.has(key))
  })
  if (!blocked) return
  return {
    blocked: true,
    code: 'E_VERIFICATION_REQUIRED',
    message: 'A previous action may have taken effect. Do not repeat it or make dependent changes.',
  } as const
}
