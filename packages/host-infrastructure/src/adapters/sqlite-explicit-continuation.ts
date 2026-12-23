import type { DatabaseSync } from 'node:sqlite'
import type { StorageAdapter } from '@agnes/core'
import { verifyIntegrityRows } from '@agnes/core-ledger/log/integrity'
import { validateAgainst, validateOpState } from '@agnes/protocol'
import {
  DecisionSnapshot,
  StepEnd,
  StepStart,
  ToolCall,
  TurnEnd,
  TurnStart,
} from '@agnes/protocol/gen/session-v1'
import { preparedStatement } from './prepared-statements.js'
import { keyBytes, keyText, type Row, rowToIntegrity } from './sqlite-event-codec.js'
import { assertStoredHead } from './storage-sqlite-head.js'

type ExplicitContinuation = 'clear' | 'open' | 'unknown'
export type SnapshotReader = (sessionKey: string) => ExplicitContinuation
const readers = new WeakMap<StorageAdapter, SnapshotReader>()

export function bindExplicitContinuationReader(storage: StorageAdapter, read: SnapshotReader): void {
  readers.set(storage, read)
}

/**
 * Evidence about the committed snapshot of a built-in ledger. The caller owns managed-session
 * identity, writer fencing and worker admission.
 */
export function inspectSqliteExplicitContinuation(
  storage: StorageAdapter,
  sessionKey: string,
): ExplicitContinuation {
  if (!sessionKey || sessionKey.includes('\0') || /[\uD800-\uDFFF]/u.test(sessionKey)) return 'unknown'
  return readers.get(storage)?.(sessionKey) ?? 'unknown'
}

const MAX_OP_CELLS = 64
const MAX_TURN_LANES = 64
const MAX_LANE_BYTES = 64 * 4
const MAX_MARKER_BYTES = 32 * 1024
const MAX_EVIDENCE_BYTES = 256 * 1024

type LaneBoundaries = {
  lane_key: Uint8Array | null
  starts: number
  ends: number
  last_start: number | null
  last_end: number | null
  invalid: number
}
type OpCell = { key: Uint8Array; seq: number; data: string | null }
type Start = { seq: number; data: TurnStart; sources: number[] }
type OpenTurn = Start & { previousEnd: number }
type ClosedTurn = { turn: number; end: number; reason: TurnEnd['reason'] }

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function laneName(bytes: unknown): string | undefined {
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_LANE_BYTES) return
  const lane = keyText(bytes)
  const roundTrip = keyBytes(lane)
  if (!lane || lane.length > 64 || roundTrip.length !== bytes.length) return
  if (roundTrip.every((byte, index) => byte === bytes[index])) return lane
}

function trustedSystem(row: { v?: number; origin: string; trust: string }): boolean {
  return row.v === 1 && row.origin === 'system' && row.trust === 'trusted'
}

/** Check the persisted envelope at each classification boundary with its immediate predecessor. */
function verifyEventAt(db: DatabaseSync, key: string, seq: number, maxBytes = MAX_EVIDENCE_BYTES) {
  const row = preparedStatement(
    db,
    `SELECT e.*, c.fields, p.seq AS predecessor_seq, p.integrity_digest AS predecessor_digest
      FROM events AS e
      LEFT JOIN events AS p ON p.session_key = e.session_key AND p.seq = e.seq - 1
      LEFT JOIN ledger_context_rows_v2 AS c ON c.session_key = e.session_key AND c.seq = e.seq
      WHERE e.session_key = ? AND e.seq = ? AND
        octet_length(e.data) + octet_length(e.actor) + COALESCE(octet_length(e.surface_op), 0) +
        COALESCE(octet_length(e.source_event_seqs), 0) + COALESCE(octet_length(c.fields), 0) <= ?`,
  ).get(key, seq, maxBytes) as unknown as
    | (Row & { predecessor_seq: number | null; predecessor_digest: string | null })
    | undefined
  if (!row || !laneName(row.lane) || row.predecessor_seq !== (seq === 1 ? null : seq - 1))
    throw new Error('Event evidence is missing or exceeds the snapshot limit')
  const integrity = rowToIntegrity(row)
  verifyIntegrityRows([integrity], {
    lastSeq: seq - 1,
    legacyThroughSeq: row.predecessor_digest === null ? seq - 1 : 0,
    headDigest: row.predecessor_digest,
  })
  return integrity.event
}

function laneBoundaries(db: DatabaseSync, key: string): LaneBoundaries[] {
  // The type index keeps unrelated events out of this scan. Group only envelope metadata and
  // bound the number of lanes whose evidence reaches JS. Counts expose missing or extra boundaries
  // even when the latest boundary in another lane is closed and the operation cell is gone.
  return preparedStatement(
    db,
    `SELECT CASE WHEN typeof(lane) = 'blob' AND length(lane) BETWEEN 1 AND ${MAX_LANE_BYTES}
          THEN lane END AS lane_key,
        count(CASE WHEN type = 'turn/start' THEN 1 END) AS starts,
        count(CASE WHEN type = 'turn/end' THEN 1 END) AS ends,
        max(CASE WHEN type = 'turn/start' THEN seq END) AS last_start,
        max(CASE WHEN type = 'turn/end' THEN seq END) AS last_end,
        max(CASE WHEN typeof(seq) != 'integer' OR seq <= 0 OR seq > ${Number.MAX_SAFE_INTEGER} OR
          v != 1 OR origin != 'system' OR trust != 'trusted' THEN 1 ELSE 0 END) AS invalid
      FROM events INDEXED BY events_type WHERE session_key = ? AND type IN ('turn/start', 'turn/end')
      GROUP BY lane_key LIMIT ?`,
  ).all(key, MAX_TURN_LANES + 1) as unknown as LaneBoundaries[]
}

function boundarySeq(
  db: DatabaseSync,
  key: string,
  lane: string,
  type: 'turn/start' | 'turn/end' | 'step/start' | 'step/end',
  from: number,
  to: number,
  order: 'ASC' | 'DESC' = 'DESC',
): number | undefined {
  const row = preparedStatement(
    db,
    `SELECT seq FROM events INDEXED BY events_type
      WHERE session_key = ? AND type = ? AND seq > ? AND seq < ? AND lane = ?
      ORDER BY seq ${order} LIMIT 1`,
  ).get(key, type, from, to, keyBytes(lane))
  if (!row) return
  if (!positiveInteger(row.seq)) throw new Error('Invalid boundary sequence')
  return row.seq
}

function markerAt(db: DatabaseSync, key: string, lane: string, seq: number, type: string) {
  const row = verifyEventAt(db, key, seq, MAX_MARKER_BYTES)
  const sources = row.sourceEventSeqs === undefined ? [] : row.sourceEventSeqs
  if (
    row.type !== type ||
    row.lane !== lane ||
    !trustedSystem(row) ||
    !Array.isArray(sources) ||
    !sources.every((source) => positiveInteger(source) && source < seq)
  )
    throw new Error('Invalid boundary evidence')
  return { data: row.data, sources }
}

function readStart(db: DatabaseSync, key: string, lane: string, seq: number): Start {
  const { data, sources } = markerAt(db, key, lane, seq, 'turn/start')
  const parsed = validateAgainst<TurnStart>(TurnStart, data)
  if (!parsed.ok || !positiveInteger(parsed.value.turn)) throw new Error('Invalid turn start')
  return { seq, data: parsed.value, sources }
}

function hasClosedStep(db: DatabaseSync, key: string, lane: string, start: Start, end: number): boolean {
  const opened = boundarySeq(db, key, lane, 'step/start', start.seq, end)
  const ended = boundarySeq(db, key, lane, 'step/end', start.seq, end)
  // Opening an explicit continuation commits its first step with the turn start.
  if (opened === undefined || ended === undefined || ended < opened) return false
  const step = validateAgainst<StepStart>(StepStart, markerAt(db, key, lane, opened, 'step/start').data)
  const close = validateAgainst<StepEnd>(StepEnd, markerAt(db, key, lane, ended, 'step/end').data)
  return (
    step.ok &&
    close.ok &&
    step.value.turn === start.data.turn &&
    close.value.turn === step.value.turn &&
    close.value.step === step.value.step
  )
}

function readClosedTurn(db: DatabaseSync, key: string, lane: string, start: Start, end: number): ClosedTurn {
  const { data, sources } = markerAt(db, key, lane, end, 'turn/end')
  const parsed = validateAgainst<TurnEnd>(TurnEnd, data)
  if (
    !parsed.ok ||
    start.seq >= end ||
    (sources.length > 0 && (sources.length !== 1 || sources[0] !== start.seq)) ||
    boundarySeq(db, key, lane, 'turn/start', start.seq, end) !== undefined ||
    boundarySeq(db, key, lane, 'turn/end', start.seq, end) !== undefined ||
    (start.data.trigger === 'approval-resume' &&
      start.sources.length >= 3 &&
      !hasClosedStep(db, key, lane, start, end))
  )
    throw new Error('Turn end does not close its start')
  return { turn: start.data.turn, end, reason: parsed.value.reason }
}

function readOpenTurns(db: DatabaseSync, key: string): Map<string, OpenTurn> | undefined {
  const lanes = laneBoundaries(db, key)
  if (lanes.length > MAX_TURN_LANES) return
  const open = new Map<string, OpenTurn>()
  for (const row of lanes) {
    const lane = laneName(row.lane_key)
    const { last_start: startSeq, last_end: end, starts, ends } = row
    if (row.invalid || !lane || !positiveInteger(startSeq) || (end !== null && !positiveInteger(end))) return
    const start = readStart(db, key, lane, startSeq)
    if (starts === ends) {
      if (end === null || end <= startSeq) return
      readClosedTurn(db, key, lane, start, end)
      continue
    }
    if (starts !== ends + 1 || (end !== null && end >= startSeq)) return
    if (end !== null) {
      const previous = boundarySeq(db, key, lane, 'turn/start', 0, startSeq)
      if (previous === undefined || previous >= end) return
      readClosedTurn(db, key, lane, readStart(db, key, lane, previous), end)
    }
    open.set(lane, { ...start, previousEnd: end ?? 0 })
  }
  return open
}

function eventAt(db: DatabaseSync, key: string, seq: number) {
  return preparedStatement(db, 'SELECT lane, type FROM events WHERE session_key = ? AND seq = ?').get(
    key,
    seq,
  )
}

function originalTurn(
  db: DatabaseSync,
  key: string,
  lane: string,
  originalSeq: number,
  resumeSeq: number,
): ClosedTurn | undefined {
  const end = boundarySeq(db, key, lane, 'turn/end', originalSeq, resumeSeq, 'ASC')
  if (end !== undefined) return readClosedTurn(db, key, lane, readStart(db, key, lane, originalSeq), end)
}

function hasOriginalCall(
  db: DatabaseSync,
  key: string,
  lane: string,
  turn: OpenTurn,
  original: ClosedTurn | undefined,
  originalSeq: number,
  callSeq: number,
) {
  const target = turn.data.continues
  if (
    !target?.toolUseId ||
    !original ||
    original.turn !== target.turn ||
    !(originalSeq < callSeq && callSeq < original.end && original.end < turn.seq)
  )
    return false
  const call = verifyEventAt(db, key, callSeq)
  if (
    call.type !== 'tool/call' ||
    call.v !== 1 ||
    call.origin !== 'model' ||
    call.trust !== 'trusted' ||
    call.lane !== lane
  )
    return false
  const parsed = validateAgainst<ToolCall>(ToolCall, call.data)
  if (!parsed.ok || parsed.value.toolUseId !== target.toolUseId) return false
  const stepSeq = boundarySeq(db, key, lane, 'step/start', originalSeq, callSeq)
  const endedSeq = boundarySeq(db, key, lane, 'step/end', originalSeq, callSeq)
  if (stepSeq === undefined || (endedSeq ?? 0) > stepSeq) return false
  const started = validateAgainst<StepStart>(StepStart, markerAt(db, key, lane, stepSeq, 'step/start').data)
  return started.ok && started.value.turn === target.turn && started.value.step === target.step
}

function hasExplicitAnswer(db: DatabaseSync, key: string, lane: string, turn: OpenTurn, answerSeq: number) {
  const target = turn.data.continues
  const answer = verifyEventAt(db, key, answerSeq)
  if (
    !target?.requestId ||
    answer.type !== 'decision/state' ||
    answer.register !== 'decision/state' ||
    answer.lane !== lane ||
    !trustedSystem(answer)
  )
    return false
  const parsed = validateAgainst<DecisionSnapshot>(DecisionSnapshot, answer.data)
  if (!parsed.ok) return false
  const { handle, request, result, answerCommand, revision, consumption, invalidation } = parsed.value
  if (result?.reason !== 'answered') return false
  const by = result.answeredBy
  return (
    handle.id === target.requestId &&
    handle.sessionId === key &&
    handle.profileId == null &&
    request.lane === lane &&
    request.operationId === target.toolUseId &&
    request.owner === 'core/tool-permission' &&
    request.sourcePackage === '@agnes/core' &&
    request.category === 'permission' &&
    request.spec.purpose === 'tool.permission' &&
    answerCommand?.seq === answerSeq &&
    answerCommand.revision === revision &&
    !consumption &&
    !invalidation &&
    result.code !== 'full-access' &&
    !result.authorization &&
    (by?.role === 'owner' || by?.role === 'user') &&
    by.attrs?.permissionPolicy === undefined &&
    by.attrs?.confirmationMode === undefined
  )
}

function legacyDecisionOwner(db: DatabaseSync, key: string, lane: string, turn: OpenTurn) {
  const target = turn.data.continues
  if (!target?.requestId) return
  const row = preparedStatement(
    db,
    `SELECT seq FROM registers WHERE session_key = ? AND register = 'decision/state' AND key = ?`,
  ).get(key, keyBytes(target.requestId))
  if (!positiveInteger(row?.seq)) return
  const event = verifyEventAt(db, key, row.seq)
  if (
    event.type !== 'decision/state' ||
    event.register !== 'decision/state' ||
    event.lane !== lane ||
    !trustedSystem(event)
  )
    return
  const parsed = validateAgainst<DecisionSnapshot>(DecisionSnapshot, event.data)
  if (!parsed.ok) return
  const { handle, request } = parsed.value
  if (
    handle.id === target.requestId &&
    handle.sessionId === key &&
    handle.profileId == null &&
    request.lane === lane &&
    request.sourcePackage === '@agnes/core' &&
    (request.owner === 'core/gate' || request.operationId === target.toolUseId)
  )
    return request.owner
}

function classifyApprovalStart(
  db: DatabaseSync,
  key: string,
  lane: string,
  turn: OpenTurn,
): ExplicitContinuation {
  const [first, second, answerSeq] = turn.sources
  if (first === undefined) return 'clear'
  if (answerSeq === undefined) {
    const owner = legacyDecisionOwner(db, key, lane, turn)
    if (turn.data.continues?.requestId && owner === undefined) return 'unknown'
    if (owner === 'core/gate' || owner === 'core/unknown-outcome' || (second === undefined && !owner)) {
      // Other legacy categories retained their own lineage shape.
      return turn.sources.every((seq) => laneName(eventAt(db, key, seq)?.lane) === lane) ? 'clear' : 'unknown'
    }
    if (second === undefined || (owner !== undefined && owner !== 'core/tool-permission')) return 'unknown'
    const original = originalTurn(db, key, lane, first, turn.seq)
    return hasOriginalCall(db, key, lane, turn, original, first, second) ? 'clear' : 'unknown'
  }
  if (turn.sources.length !== 3 || second === undefined || second >= answerSeq) return 'unknown'
  const original = originalTurn(db, key, lane, first, turn.seq)
  return original?.reason === 'parked' &&
    hasOriginalCall(db, key, lane, turn, original, first, second) &&
    hasExplicitAnswer(db, key, lane, turn, answerSeq)
    ? 'open'
    : 'unknown'
}

/** Inspect only inside the active connection's guarded read transaction. */
export function readExplicitContinuation(db: DatabaseSync, key: string): ExplicitContinuation {
  const session = preparedStatement(
    db,
    `SELECT format_version, parent_key, boundary_seq,
      EXISTS (SELECT 1 FROM child_tasks WHERE child_key = s.session_key) AS child,
      EXISTS (SELECT 1 FROM ledger_integrity_failure_v1 WHERE session_key = s.session_key) AS sealed
      FROM sessions AS s WHERE session_key = ?`,
  ).get(key)
  const cells = preparedStatement(
    db,
    `SELECT key, seq, CASE WHEN octet_length(data) <= ${MAX_EVIDENCE_BYTES} THEN data END AS data
      FROM registers WHERE session_key = ? AND register = 'op.state' LIMIT ?`,
  ).all(key, MAX_OP_CELLS + 1) as unknown as OpCell[]
  if (!session) {
    const remaining = preparedStatement(
      db,
      `SELECT 1 FROM events WHERE session_key = ?
        UNION ALL SELECT 1 FROM child_tasks WHERE child_key = ?
        UNION ALL SELECT 1 FROM ledger_integrity_failure_v1 WHERE session_key = ? LIMIT 1`,
    ).get(key, key, key)
    return remaining || cells.length ? 'unknown' : 'clear'
  }
  if (
    (session.format_version !== 1 && session.format_version !== 2) ||
    session.parent_key !== null ||
    session.boundary_seq !== null ||
    session.child !== 0 ||
    session.sealed !== 0 ||
    cells.length > MAX_OP_CELLS
  )
    return 'unknown'
  assertStoredHead(db, key)
  const turns = readOpenTurns(db, key)
  if (!turns || turns.size !== cells.length) return 'unknown'
  let result: ExplicitContinuation = 'clear'
  for (const cell of cells) {
    const lane = laneName(cell.key)
    const turn = lane && turns.get(lane)
    if (!lane || !turn || !cell.data || !positiveInteger(cell.seq) || cell.seq < turn.seq) return 'unknown'
    const op = validateOpState(JSON.parse(cell.data))
    if (!op.ok || !op.value || !eventAt(db, key, cell.seq)) return 'unknown'
    const { triggerSeq, turn: opTurn, lane: opLane } = op.value.meta
    if (
      opLane !== lane ||
      opTurn !== turn.data.turn ||
      !positiveInteger(triggerSeq) ||
      triggerSeq <= turn.previousEnd ||
      triggerSeq > cell.seq
    )
      return 'unknown'
    if (turn.data.trigger !== 'approval-resume') {
      const trigger = eventAt(db, key, triggerSeq)
      if (
        turn.data.continues ||
        triggerSeq >= turn.seq ||
        trigger?.type !== 'user/message' ||
        laneName(trigger.lane) !== lane
      )
        return 'unknown'
      continue
    }
    if (triggerSeq !== turn.seq) return 'unknown'
    const classification = classifyApprovalStart(db, key, lane, turn)
    if (classification === 'unknown') return 'unknown'
    if (classification === 'open') result = 'open'
  }
  return result
}
