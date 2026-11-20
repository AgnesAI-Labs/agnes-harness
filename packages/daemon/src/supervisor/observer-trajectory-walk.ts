import { createHash } from 'node:crypto'
import type { ObserverReadPort, ObserverReadSnapshot } from '@agnes/observability/contract'
import {
  type ObserverPrivacy,
  observerEventTaint,
  type TrajectorySourceRow,
} from '@agnes/observability/observer'
import {
  type EventEnvelope,
  isPrivateControlEvent,
  jcs,
  type ObserverGrant,
  sha256Hex,
} from '@agnes/protocol'

/** Bounded attribution maps: an evicted reference is history, never a guess. */
const CAP = 1024
const LANES = 64
export type TrajectoryTarget = Readonly<{ seq: number; digest: string }>
/** Logical-turn attribution after the grant cut. Everything starts unproven: nothing older is eligible. */
export type TrajectoryAttribution = {
  rulesDigest: string
  rules: Map<string, number>
  ended: boolean
  lanes: Map<string, { start: number; eligible: boolean }>
  physical: Map<number, boolean>
  effects: Map<string, boolean>
  tools: Map<string, boolean>
  originals: Map<number, boolean>
}
export function trajectoryAttribution(grant: ObserverGrant): TrajectoryAttribution {
  return {
    rulesDigest: grant.rulesDigest,
    rules: new Map(),
    ended: false,
    lanes: new Map(),
    physical: new Map(),
    effects: new Map(),
    tools: new Map(),
    originals: new Map(),
  }
}
export function cloneAttribution(state: TrajectoryAttribution): TrajectoryAttribution {
  return {
    ...state,
    rules: new Map(state.rules),
    lanes: new Map(state.lanes),
    physical: new Map(state.physical),
    effects: new Map(state.effects),
    tools: new Map(state.tools),
    originals: new Map(state.originals),
  }
}
function put<K, V>(map: Map<K, V>, key: K, value: V, cap = CAP) {
  map.delete(key)
  if (map.size >= cap) map.delete(map.keys().next().value as K)
  map.set(key, value)
}
const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/**
 * Applies one committed row after the grant cut and returns whether it belongs to an eligible logical
 * turn: one whose first physical start follows the cut under the grant's stream and rules. Approval
 * resumes, settlements, tool results and adjustments follow their original turn; anything not proven
 * eligible (an older turn, an evicted reference, a row outside a turn) is history.
 */
export function attributeTrajectoryRow(
  state: TrajectoryAttribution,
  grant: ObserverGrant,
  event: Readonly<EventEnvelope>,
): boolean {
  const data = (event.data ?? {}) as Record<string, unknown>,
    lane = event.lane ?? 'main',
    trusted = event.origin === 'system' && event.trust === 'trusted'
  if (trusted && event.lane === 'main') {
    if (event.type === 'x/observer/rules' && text(data.rulesDigest))
      put(state.rules, String(data.rulesDigest), event.seq)
    if (event.type === 'x/observer/rules-boundary' && text(data.rulesDigest))
      state.rulesDigest = String(data.rulesDigest)
    // A new stream or a revoke of this grant ends it: no later row is sendable under it.
    if (event.type === 'x/observer/identity') state.ended = true
    if (
      event.type === 'x/observer/revoke' &&
      data.channel === grant.channel &&
      data.streamId === grant.streamId &&
      typeof data.epoch === 'number' &&
      data.epoch > grant.epoch
    )
      state.ended = true
  }
  const current = state.lanes.get(lane)
  let eligible = current?.eligible === true
  switch (event.type) {
    case 'turn/start': {
      if (data.trigger === 'approval-resume') {
        const parent = (data.continues as { turn?: unknown } | undefined)?.turn
        eligible = trusted && typeof parent === 'number' && state.physical.get(parent) === true
      } else
        eligible =
          trusted &&
          event.seq > grant.grantCut &&
          state.rulesDigest === grant.rulesDigest &&
          (state.rules.get(grant.rulesDigest) ?? grant.rulesEventSeq) === grant.rulesEventSeq
      if (typeof data.turn === 'number') put(state.physical, data.turn, eligible)
      put(state.lanes, lane, { start: event.seq, eligible }, LANES)
      break
    }
    case 'turn/end':
      state.lanes.delete(lane)
      break
    case 'effect/intent':
      if (text(data.effectId)) put(state.effects, String(data.effectId), eligible)
      break
    case 'effect/settled':
      eligible = text(data.effectId) !== undefined && state.effects.get(String(data.effectId)) === true
      break
    case 'tool/call':
      if (text(data.toolUseId)) put(state.tools, String(data.toolUseId), eligible)
      break
    case 'tool/result':
      eligible = text(data.toolUseId) !== undefined && state.tools.get(String(data.toolUseId)) === true
      break
    case 'cost/ledger': {
      const adjustment = (data.adjustment as { of?: unknown } | undefined)?.of
      if (typeof adjustment === 'number') eligible = state.originals.get(adjustment) === true
      else if (text(data.effectId) && state.effects.has(String(data.effectId)))
        eligible = state.effects.get(String(data.effectId)) === true
      else if (typeof data.sourceTurn === 'number') eligible = state.physical.get(data.sourceTurn) === true
      else if (typeof data.invocationSeq === 'number')
        eligible = !!current?.eligible && data.invocationSeq >= current.start
      else eligible = false
      if (adjustment === undefined) put(state.originals, event.seq, eligible)
      break
    }
  }
  return eligible && !state.ended && event.seq > grant.grantCut
}

export function trajectoryExclusion(event: Readonly<EventEnvelope>): TrajectorySourceRow['exclusion'] {
  if (!isPrivateControlEvent(event)) return null
  const type =
    event.type === 'x/agnes/import/unmapped'
      ? String((event.data as { originalType?: unknown }).originalType)
      : event.type
  return type.startsWith('x/feedback/') ? 'feedback' : 'control'
}

/** Original private projection context: never wire content; its digest binds every staged batch. */
export function trajectoryContextDigest(input: {
  rulesDigest: string
  privacy: ObserverPrivacy
  tainted: boolean
  secrets: readonly string[]
}) {
  return sha256Hex(
    jcs({
      version: 1,
      implementation: 'observer-mandatory-v1',
      rulesDigest: input.rulesDigest,
      privacy: {
        memory: input.privacy.memory,
        workspace: input.privacy.workspace ?? null,
        privateRoots: [...input.privacy.privateRoots].sort(),
      },
      tainted: input.tainted,
      // Order-independent secret-set digest: no secret value is retained in the digest input.
      secrets: [...new Set(input.secrets.map((s) => createHash('sha256').update(s).digest('hex')))].sort(),
    }),
  )
}

/**
 * The forward source walk of one grant. It verifies its page's prefix, keeps the bounded attribution
 * ahead of coverage for lookahead, folds private-root taint from sequence 1 and family links
 * conservatively, and retains attribution snapshots only at the coverage points it is asked for.
 */
export function createTrajectoryWalk(options: {
  grant: ObserverGrant
  privacy: ObserverPrivacy
  secrets: readonly string[]
  /** Coverage points to retain the attribution after (each seq's state, after applying it). */
  retain: Iterable<number>
}) {
  const { grant, privacy, secrets } = options
  let through = 0,
    tainted = false
  const ahead = trajectoryAttribution(grant)
  const retained = new Map<number, TrajectoryAttribution>()
  const wanted = new Set(options.retain)
  if (wanted.has(grant.grantCut) || wanted.size === 0) retained.set(grant.grantCut, cloneAttribution(ahead))
  const walk = {
    /** First private-root access or family link: content from here on is structural only. */
    taintSeq: undefined as number | undefined,
    /** The last eligible execution before taint, so earlier content keeps its own context. */
    preTaint: undefined as TrajectoryTarget | undefined,
    latest: undefined as TrajectoryTarget | undefined,
    /** First eligible execution row and the attribution just before it (first coverage). */
    first: undefined as { seq: number; before: TrajectoryAttribution } | undefined,
    get through() {
      return through
    },
    retained(seq: number) {
      const state = retained.get(seq)
      return state && cloneAttribution(state)
    },
    tainted(seq: number) {
      return walk.taintSeq !== undefined && walk.taintSeq <= seq
    },
    /** Deterministic target after coverage C: never past a taint boundary that C has not crossed. */
    target(coverage: number): TrajectoryTarget | undefined {
      const chosen = walk.preTaint && walk.preTaint.seq > coverage ? walk.preTaint : walk.latest
      return chosen && chosen.seq > coverage ? chosen : undefined
    },
    apply(event: Readonly<EventEnvelope>, digest: string | null) {
      if (event.seq !== through + 1) throw Error('trajectorySourceOrderInvalid')
      through = event.seq
      if (!isPrivateControlEvent(event)) {
        const data = event.data as Record<string, unknown> | undefined
        const family =
          (event.type.startsWith('subagent/') && typeof data?.childKey === 'string') ||
          (event.type === 'session/start' && !!data?.parent)
        tainted = observerEventTaint(event, privacy, tainted, secrets) === true || tainted || family
        if (tainted && walk.taintSeq === undefined) {
          walk.taintSeq = event.seq
          walk.preTaint = walk.latest
        }
      }
      if (event.seq <= grant.grantCut) {
        if (wanted.has(event.seq)) retained.set(event.seq, cloneAttribution(ahead))
        return
      }
      const before = walk.first ? undefined : cloneAttribution(ahead)
      const eligible = attributeTrajectoryRow(ahead, grant, event)
      if (eligible && trajectoryExclusion(event) === null && digest) {
        walk.latest = { seq: event.seq, digest }
        if (!walk.first && before) walk.first = { seq: event.seq, before }
      }
      if (wanted.has(event.seq)) retained.set(event.seq, cloneAttribution(ahead))
    },
    /** One verified pass from the current position through `head`, then the lease closes. */
    async advance(read: ObserverReadPort, id: string, head: number, signal: AbortSignal) {
      if (head <= through) return
      if (!read.snapshot) throw Error('observerSourceUnsupported')
      const lease = await read.snapshot(id, head, signal)
      try {
        if (through > 0) await lease.integrityAt(through, signal)
        await scanRows(lease, through + 1, head, signal, (event, digest) => walk.apply(event, digest))
      } finally {
        await lease.close()
      }
    },
  }
  return walk
}
export type TrajectoryWalk = ReturnType<typeof createTrajectoryWalk>

/** Bounded verified pages of one lease: events with their aligned chained row digests. */
export async function scanRows(
  lease: ObserverReadSnapshot,
  fromSeq: number,
  toSeq: number,
  signal: AbortSignal,
  visit: (event: Readonly<EventEnvelope>, digest: string | null) => void | Promise<void>,
) {
  for (let seq = fromSeq; seq <= toSeq; ) {
    const page = await lease.scan(
      { fromSeq: seq, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
      signal,
    )
    if (!Number.isSafeInteger(page.nextSeq) || page.nextSeq <= seq) throw Error('observerSourceUnsupported')
    for (const [index, event] of page.events.entries()) {
      if (event.seq > toSeq) return
      const proof = page.rowIntegrity?.[index]
      await visit(event, proof?.seq === event.seq ? proof.digest : null)
    }
    seq = page.nextSeq
  }
}

/** Exact verified single row: a fresh lease verifies its prefix through `seq` before reading it. */
export async function readVerifiedRow(read: ObserverReadPort, id: string, seq: number, signal: AbortSignal) {
  if (!read.snapshot || !Number.isSafeInteger(seq) || seq < 1) throw Error('observerSourceUnsupported')
  const lease = await read.snapshot(id, seq, signal)
  try {
    // The scan verifies its prefix and the row it returns; the digest is that same verified cut.
    let row: Readonly<EventEnvelope> | undefined
    await scanRows(lease, seq, seq, signal, (event) => {
      row = event
    })
    if (!row || row.seq !== seq) throw Error('observerSourceUnsupported')
    return { event: row, digest: await lease.integrityAt(seq, signal) }
  } finally {
    await lease.close()
  }
}
