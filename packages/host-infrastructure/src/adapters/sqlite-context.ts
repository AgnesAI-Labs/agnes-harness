import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from '@agnes/core'
import {
  assertContextFormat,
  assertLegalContextCut,
  type ContextIdentity,
  type ContextParent,
  checkCreation,
  checkPhysicalRow,
  checkRetentionCut,
  contextFailure,
  type IntegrityRow,
  optedIn,
} from '@agnes/core-ledger'
import { jcs, validateAgainst } from '@agnes/protocol'
import type { ContextPipelinePins } from '@agnes/protocol/gen/context-pipeline'
import { ContextMetadataV2 } from '@agnes/protocol/gen/context-pipeline'

type Session = { format_version: number; parent_key: string | null; boundary_seq: number | null }

export function sqliteContext(
  db: DatabaseSync,
  read: (key: string, seq: number) => IntegrityRow | undefined,
  beforeHeader?: (key: string) => void,
) {
  const session = db.prepare(
    'SELECT format_version, parent_key, boundary_seq FROM sessions WHERE session_key = ?',
  )
  const context = db.prepare('SELECT metadata FROM ledger_context_sessions_v2 WHERE session_key = ?')
  const sealed = db.prepare('SELECT 1 FROM ledger_integrity_failure_v1 WHERE session_key = ?')
  const insert = db.prepare('INSERT INTO ledger_context_sessions_v2(session_key,metadata) VALUES (?,?)')

  function metadata(key: string) {
    const raw = context.get(key)?.metadata
    if (typeof raw !== 'string') contextFailure('missing v2 session metadata')
    const value: unknown = JSON.parse(raw)
    if (!validateAgainst(ContextMetadataV2, value).ok) contextFailure('invalid v2 session metadata')
    return value as ContextMetadataV2
  }

  function cut(key: string, seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 1) throw new CoreError('E_SURFACE_RANGE', 'invalid parent cut')
    const row = read(key, seq)
    if (!row || row.event.seq !== seq) contextFailure('parent boundary row is missing')
    checkPhysicalRow(row)
    assertLegalContextCut(row.event)
    checkRetentionCut(row, read)
    return row
  }

  function inspect(key: string, seen = new Set<string>(), allowShell = false): ContextIdentity | undefined {
    if (seen.has(key) || seen.size >= 64) contextFailure('invalid context ancestry')
    seen.add(key)
    beforeHeader?.(key)
    const s = session.get(key) as Session | undefined
    assertContextFormat(s?.format_version, key)
    if (s?.format_version !== 2) {
      if (context.get(key) || (s?.parent_key && inspect(s.parent_key, seen)))
        contextFailure('v2 lineage requires format 2')
      return undefined
    }
    if (sealed.get(key)) contextFailure('context lineage contains a sealed session')
    const m = metadata(key)
    const anchor = m.parentAnchor
    if (
      (s.parent_key ?? undefined) !== (anchor?.delegationKind === 'fresh' ? undefined : anchor?.parentKey) ||
      (s.boundary_seq ?? undefined) !== (anchor?.delegationKind === 'fresh' ? undefined : anchor?.boundarySeq)
    )
      contextFailure('context parent header and anchor disagree')
    if (anchor) {
      const id = incarnation(anchor.parentKey, seen)
      if (
        id !== anchor.parentIncarnation ||
        cut(anchor.parentKey, anchor.boundarySeq).event.id !== anchor.boundaryEventId
      )
        contextFailure('context parent incarnation or cut has changed')
    }
    const seq = (s.boundary_seq ?? 0) + 1
    const row = read(key, seq)
    if (!row && allowShell) return undefined
    if (!row) throw new CoreError('E_FORMAT', 'v2 session creation is incomplete')
    return checkCreation(key, seq, row, m)
  }

  function incarnation(key: string, seen = new Set<string>()) {
    if (sealed.get(key)) contextFailure('context lineage contains a sealed parent')
    const v2 = inspect(key, seen)
    if (v2) return v2.incarnation
    beforeHeader?.(key)
    const s = session.get(key) as Session
    const seq = (s.boundary_seq ?? 0) + 1
    const row = read(key, seq)
    const data = row?.event.data as { key?: string } | undefined
    if (
      !row ||
      row.sessionKey !== key ||
      row.event.seq !== seq ||
      row.event.type !== 'session/start' ||
      data?.key !== key
    )
      contextFailure('parent physical creation is missing')
    checkPhysicalRow(row)
    return row.event.id
  }

  function child(
    parentKey: string,
    boundarySeq: number,
    delegationKind: ContextParent['delegationKind'],
    pins?: ContextPipelinePins,
  ): ContextMetadataV2 | undefined {
    const parent = inspect(parentKey)
    if (parent && delegationKind === 'fresh' && !pins)
      throw new CoreError('E_FORMAT', 'fresh child requires explicit context pins')
    if (!parent && !optedIn(pins)) return undefined
    const boundary = cut(parentKey, boundarySeq)
    if (delegationKind === 'fresh' && !optedIn(pins)) return undefined
    const contextPipeline = pins ?? parent!.metadata.contextPipeline
    optedIn(contextPipeline)
    return {
      formatVersion: 2,
      contextPipeline,
      parentAnchor: {
        parentKey,
        parentIncarnation: parent?.incarnation ?? incarnation(parentKey),
        boundarySeq,
        boundaryEventId: boundary.event.id,
        delegationKind,
      },
    }
  }

  function match(key: string, value: ContextMetadataV2 | undefined) {
    const stored = context.get(key)?.metadata
    if ((stored ?? null) !== (value ? jcs(value) : null))
      throw new CoreError('E_FORMAT', 'context creation pins or ancestry conflict')
  }

  function save(key: string, value: ContextMetadataV2 | undefined) {
    if (value) insert.run(key, jcs(value))
  }
  function boundary(key: string, seq: number) {
    const identity = inspect(key)
    if (!identity) throw new CoreError('E_FORMAT', 'context prefix requires a v2 view')
    const row = cut(key, seq)
    const origin = {
      session: row.sessionKey,
      incarnation: row.sessionKey === key ? identity.incarnation : incarnation(row.sessionKey),
      lane: row.event.lane ?? 'main',
      seq,
      eventId: row.event.id,
    }
    return { identity, digest: row.integrity!.digest, origin }
  }
  return { inspect, child, match, save, metadata, boundary, cut }
}

export type SqliteContext = ReturnType<typeof sqliteContext>
