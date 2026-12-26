import { randomUUID } from 'node:crypto'
import { type Event, Kernel, type SessionDeps, sha256Hex, verifyIntegrityRows } from '@agnes/core'
import type { BoundRefReader, ReadMode, RefReply } from '@agnes/extension-api'
import { jcs, validateAgainst } from '@agnes/protocol'
import { type AuthDep, type RefError, ShortRef } from '@agnes/protocol/gen/context-pipeline'
import {
  type HistoryScope,
  type HistoryWitness,
  pageHistorySnapshot,
  peerHistorySnapshot,
  renewHistorySnapshot,
  snapshotHead,
} from './history-authorizer.js'

type Entry = NonNullable<ReturnType<SessionDeps['log']['contextRef']>>
type Snapshot = Awaited<ReturnType<NonNullable<SessionDeps['resolveAuthSnapshot']>>>
type Page = { code: RefError } | { text: string; end: number; current?(): boolean }
type Reserve = (bytes: number) => boolean

export interface ContextPageStorage {
  /** Check all physical witnesses in one snapshot and reserve variable-size rows before loading them. */
  confirm(rows: HistoryWitness[], reserve: Reserve): boolean
  peerCut?(session: string): number
  peerPrefix?(
    storage: Bound['log']['storage'],
    scope: HistoryScope,
    reserve: Reserve,
    signal?: AbortSignal,
  ): ReturnType<typeof Kernel.contextHistory.readContextPrefix>
  creationSeq(session: string, incarnation: string): number
  /** Size, reserve and select the issued physical block in one storage snapshot. */
  readBlock(entry: Entry, reserve: Reserve): { code: RefError } | { text: string }
  /** The private spill projection's readPage capability. */
  readPage?(
    session: string,
    lane: string,
    ref: string,
    version: string,
    offset: number,
    pageBytes: number,
    authorize: (deps: readonly AuthDep[]) => boolean,
    reserve: Reserve,
    expected: { cut: number; digest: string; incarnation: string; issuance: Entry['issuance'] },
    signal?: AbortSignal,
  ): Promise<Page>
}
type Replay = Pick<Entry, 'viewIncarnation' | 'issuance' | 'version' | 'ref' | 'viewLane'>
type Bound = Pick<SessionDeps, 'log' | 'lane' | 'historyAuthorizer' | 'resolveAuthSnapshot'>
// Part of each intent's 16 MiB pays for fixed-size revocation decisions after payload funds run out.
const statusBudget = 16 * 1024
type Intent = { physical: number; status: number; delivered: number; expires: number }
type Cursor = {
  peer?: { replay: Replay & { viewSession: string }; cut: number }
  snapshot: Snapshot
  caller: Snapshot['ctx']
  entry: Entry
  requested: string
  mode: ReadMode
  epoch: string
  pageBytes: number
  offset: number
  pageNumber: number
  cut: number
  intent: Intent
}
const failed = (code: RefError): RefReply => ({ ok: false, code })
const validSize = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= 8192
const allDeps = (e: Entry): readonly AuthDep[] => [
  ...e.deps,
  { origin: e.origin, requiredSeq: e.origin.seq },
  { origin: e.issuance, requiredSeq: e.issuance.seq },
]
const sameIssued = (a: Replay, b: Entry) =>
  a.ref === b.ref &&
  a.version === b.version &&
  a.issuance.session === b.issuance.session &&
  a.issuance.incarnation === b.issuance.incarnation &&
  a.issuance.lane === b.issuance.lane &&
  a.issuance.seq === b.issuance.seq &&
  a.issuance.eventId === b.issuance.eventId

function authorityError(error: unknown): RefError {
  if (error instanceof Error && error.message === 'history cursor exhausted') return 'INVALID_REF'
  if (error instanceof Error && error.message === 'history binding version changed') return 'VERSION_MISMATCH'
  if (error instanceof Error && error.message === 'history authority unavailable') return 'DENIED'
  return 'UNAVAILABLE'
}

function physicalBudget(intent: Intent): Reserve {
  return (bytes) => {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 16 * 1024 ** 2 - statusBudget - intent.physical)
      return false
    intent.physical += bytes
    return true
  }
}

function ledgerPage(
  storage: ContextPageStorage,
  entry: Entry,
  offset: number,
  size: number,
  reserve: Reserve,
): Page {
  const block = storage.readBlock(entry, reserve)
  if ('code' in block) return block
  const { text } = block
  if (typeof text !== 'string' || entry.codec !== 'utf8' || !entry.mime.startsWith('text/'))
    return { code: 'UNAVAILABLE' }
  const bytes = Buffer.from(text)
  if (bytes.toString('utf8') !== text) return { code: 'UNAVAILABLE' }
  const [lo, hi] = entry.byteBounds
  if (
    (lo < bytes.length && (bytes[lo]! & 0xc0) === 0x80) ||
    (hi < bytes.length && (bytes[hi]! & 0xc0) === 0x80)
  )
    return { code: 'VERSION_MISMATCH' }
  const span = bytes.subarray(lo, hi)
  if (!entry.spanSha) return { code: 'UNVERIFIED' }
  if (bytes.length !== entry.objectSize || hi > bytes.length || sha256Hex(span) !== entry.spanSha)
    return { code: 'VERSION_MISMATCH' }
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  decoder.decode(span)
  let end = Math.min(span.length, offset + size)
  while (end > offset && end < span.length && (span[end]! & 0xc0) === 0x80) end--
  if (end === offset && offset !== span.length) return { code: 'INVALID_REF' }
  return { text: decoder.decode(span.subarray(offset, end)), end }
}

function replayError(
  storage: ContextPageStorage,
  replay: Replay & { viewSession: string },
  requested: string,
  ctx: Snapshot['ctx'],
  check: (deps: readonly AuthDep[]) => boolean,
): RefError | undefined {
  const { lane } = ctx
  if (replay.ref !== requested || replay.viewLane !== lane || replay.issuance.lane !== lane) return 'DENIED'
  if (replay.viewSession === ctx.viewSession && replay.viewIncarnation !== ctx.viewIncarnation)
    return 'VERSION_MISMATCH'
  if (replay.viewSession !== ctx.viewSession) {
    const origin = { session: replay.viewSession, incarnation: replay.viewIncarnation, lane }
    const requiredSeq = storage.creationSeq(origin.session, origin.incarnation)
    if (!requiredSeq || !check([{ origin, requiredSeq }])) return 'DENIED'
  }
  if (!check([{ origin: replay.issuance, requiredSeq: replay.issuance.seq }])) return 'DENIED'
}

function withObservation(entry: Entry, retained: ReturnType<Bound['log']['contextToolRetention']>): Entry {
  const { origin } = entry
  if (
    !retained ||
    retained.origin.session !== origin.session ||
    retained.origin.incarnation !== origin.incarnation
  )
    return entry
  const { observedAt, policy } = retained.stamp
  const deadline =
    policy.maxAgeMs === undefined ? undefined : new Date(Date.parse(observedAt) + policy.maxAgeMs)
  return {
    ...entry,
    expiresAt: deadline && Number.isFinite(deadline.getTime()) ? deadline.toISOString() : entry.expiresAt,
  }
}

/** One pool per Host lifetime. A tool invocation gets only the returned bound methods. */
export function createContextRefReaders(storage: ContextPageStorage, clock = Date.now) {
  const cursors = new Map<string, Cursor>()
  function bind(binding: Bound, attached?: Replay & { viewSession: string }): BoundRefReader {
    const issuedCut = binding.log.lastSeq
    const issuedLane = binding.lane
    async function page(
      requested: string,
      mode: ReadMode,
      pageBytes: number,
      previous?: Cursor,
      signal?: AbortSignal,
    ): Promise<RefReply> {
      signal?.throwIfAborted()
      const { log, lane, historyAuthorizer, resolveAuthSnapshot } = binding
      const incarnation = log.contextIdentity?.incarnation
      if (!incarnation || !historyAuthorizer || !resolveAuthSnapshot) return failed('DENIED')
      if (
        lane !== issuedLane ||
        (previous && previous.entry.viewIncarnation === incarnation && previous.cut > issuedCut)
      )
        return failed('DENIED')
      const cut = Math.min(previous?.cut ?? issuedCut, issuedCut)
      const scope: HistoryScope = { session: log.key, incarnation, lane, cut, purpose: 'model-read' }
      const intent = previous?.intent ?? {
        physical: 0,
        status: statusBudget,
        delivered: 0,
        expires: clock() + 60_000,
      }
      const reserve = physicalBudget(intent)
      const reserveStatus = (bytes: number) => {
        if (bytes > intent.status) {
          intent.expires = 0
          return false
        }
        intent.status -= bytes
        return true
      }
      if (previous && (previous.caller.viewSession !== log.key || previous.caller.lane !== lane))
        return failed('DENIED')
      let snap: Snapshot
      const confirm = (rows: HistoryWitness[]) => storage.confirm(rows, reserve)
      try {
        snap = previous
          ? renewHistorySnapshot(
              historyAuthorizer,
              previous.snapshot,
              confirm,
              reserve,
              reserveStatus,
              incarnation,
            )
          : await pageHistorySnapshot(historyAuthorizer, scope, confirm, reserve)
      } catch (err) {
        return failed(authorityError(err))
      }
      const caller = snap
      const { ctx } = caller
      if (
        ctx.viewSession !== log.key ||
        ctx.lane !== lane ||
        ctx.viewIncarnation !== incarnation ||
        ctx.purpose !== scope.purpose ||
        (previous &&
          (ctx.principal !== previous.caller.principal || ctx.workspace !== previous.caller.workspace))
      )
        return failed('DENIED')
      const check = (deps: readonly AuthDep[]) => {
        if (!snap.current() || snap.refresh?.() === false) return { allow: false } as const
        return historyAuthorizer.authorize(snap.ctx, [...snap.deps, ...deps], snap.snapshot)
      }
      if (!check([]).allow) return failed('DENIED')
      const replay = previous?.peer?.replay ?? attached
      let peerSource = previous?.peer
      let peer: Awaited<ReturnType<typeof Kernel.contextHistory.readContextPrefix>> | undefined
      if (
        replay &&
        replay.viewSession !== log.key &&
        !check([{ origin: replay.issuance, requiredSeq: replay.issuance.seq }]).allow
      ) {
        if (
          !storage.peerCut ||
          !storage.peerPrefix ||
          replay.viewLane !== lane ||
          replay.ref !== requested ||
          replay.issuance.session !== replay.viewSession ||
          replay.issuance.incarnation !== replay.viewIncarnation
        )
          return failed('DENIED')
        const target = {
          ...scope,
          session: replay.viewSession,
          incarnation: replay.viewIncarnation,
          cut: peerSource?.cut ?? storage.peerCut(replay.viewSession),
        }
        const other = await peerHistorySnapshot(historyAuthorizer, caller, target, reserve, confirm)
        if (!other) return failed('DENIED')
        snap = other
        peerSource = { replay, cut: target.cut }
        peer = await storage.peerPrefix(log.storage, target, reserve, signal)
        if (peer.identity.incarnation !== target.incarnation || peer.digest !== snapshotHead(other)?.digest)
          return failed('VERSION_MISMATCH')
      }
      if (replay) {
        const issue = replayError(storage, replay, requested, snap.ctx, (deps) => check(deps).allow)
        if (issue) return failed(issue)
      }
      if (previous) {
        const old = check(allDeps(previous.entry))
        if (!old.allow) return failed('DENIED')
        if (old.authEpoch !== previous.epoch) return failed('VERSION_MISMATCH')
      }
      const resolved = peer ? peer.ref(lane, requested) : log.contextRef(lane, requested)
      const entry =
        resolved &&
        withObservation(
          resolved,
          (peer ?? log).contextToolRetention(lane, resolved.origin.eventId, resolved.origin.seq),
        )
      if (!entry || entry.issuance.seq > (peer?.throughSeq ?? cut)) return failed('NOT_FOUND')
      const deps = allDeps(entry)
      const decision = check(deps)
      if (!decision.allow || entry.viewLane !== lane) return failed('DENIED')
      const expected = previous?.entry ?? replay
      if (entry.viewIncarnation !== snap.ctx.viewIncarnation || (expected && !sameIssued(expected, entry)))
        return failed('VERSION_MISMATCH')
      const offset = previous?.offset ?? 0
      if (previous && (previous.pageNumber > 2 || previous.intent.delivered >= 16384))
        return failed('UNAVAILABLE')
      let readArtifact: (() => Promise<Page>) | undefined
      if (entry.objectKind === 'artifact') {
        const head = snapshotHead(snap)
        if (!storage.readPage || !head) return failed('UNAVAILABLE')
        readArtifact = storage.readPage.bind(
          storage,
          snap.ctx.viewSession,
          lane,
          requested,
          entry.version,
          offset,
          pageBytes,
          (more: readonly AuthDep[]) => check([...deps, ...more]).allow,
          reserve,
          { ...head, issuance: (previous?.entry ?? entry).issuance },
          signal,
        )
      }
      const spanBytes = entry.byteBounds[1] - entry.byteBounds[0]
      let result: Page
      for (let attempt = 0; ; attempt++) {
        try {
          result = readArtifact
            ? await readArtifact()
            : ledgerPage(storage, entry, offset, pageBytes, reserve)
        } catch {
          result = { code: 'UNAVAILABLE' }
        }
        signal?.throwIfAborted()
        let final = check(deps)
        if (!final.allow && !snap.current() && !peer) {
          // Distinguish a revoked grant from a still-authorized reader on a different epoch.
          try {
            snap = renewHistorySnapshot(historyAuthorizer, snap, confirm, reserve, reserveStatus, incarnation)
          } catch (err) {
            return failed(authorityError(err))
          }
          if (
            snap.ctx.principal !== ctx.principal ||
            snap.ctx.workspace !== ctx.workspace ||
            snap.ctx.lane !== lane ||
            snap.ctx.purpose !== ctx.purpose ||
            snap.ctx.viewSession !== log.key ||
            snap.ctx.viewIncarnation !== incarnation
          )
            return failed('DENIED')
          final = check(deps)
        }
        if (!final.allow) return failed('DENIED')
        if (final.authEpoch !== decision.authEpoch) return failed('VERSION_MISMATCH')
        if (
          'code' in result &&
          ['INVALID_REF', 'DENIED', 'UNAVAILABLE', 'NOT_FOUND', 'VERSION_MISMATCH'].includes(result.code)
        )
          return failed(result.code)
        if (entry.expiresAt !== null && Date.parse(entry.expiresAt) <= clock()) return failed('EXPIRED')
        if ('code' in result) return failed(result.code)
        if (mode === 'current' || !entry.version || !entry.spanSha) return failed('UNVERIFIED')
        if ((previous || readArtifact) && intent.expires <= clock()) return failed('INVALID_REF')
        const { end } = result
        if (
          end < offset ||
          end > spanBytes ||
          end - offset > pageBytes ||
          Buffer.byteLength(result.text) !== end - offset ||
          (end === offset && end < spanBytes)
        )
          return failed('UNAVAILABLE')
        if (intent.delivered + end - offset > 16384) return failed('UNAVAILABLE')
        if (result.current?.() !== false) break
        if (!readArtifact || attempt !== 0) return failed('UNAVAILABLE')
      }
      const { end } = result
      const lastPage = end === spanBytes
      const cursor = lastPage ? null : randomUUID()
      if (cursor) {
        if (cursors.size >= 4096) return failed('UNAVAILABLE')
        cursors.set(cursor, {
          caller: ctx,
          ...(peerSource ? { peer: peerSource } : {}),
          snapshot: caller,
          entry,
          requested,
          mode,
          epoch: decision.authEpoch,
          pageBytes,
          offset: end,
          pageNumber: (previous?.pageNumber ?? 1) + 1,
          cut,
          intent,
        })
      }
      intent.delivered += end - offset
      return {
        ok: true,
        requested,
        resolvedRef: entry.ref,
        version: entry.version,
        freshness: 'historical',
        expiresAt: entry.expiresAt,
        spanSha: entry.spanSha,
        spanBytes,
        pageBounds: [offset, end],
        text: result.text,
        lastPage,
        cursor,
      }
    }
    function purge() {
      const now = clock()
      for (const [id, c] of cursors) if (c.intent.expires <= now) cursors.delete(id)
    }
    return Object.freeze({
      async first(ref: string, mode: ReadMode, size = 1024, signal?: AbortSignal) {
        if (
          !validateAgainst(ShortRef, ref).ok ||
          (mode !== 'snapshot' && mode !== 'current') ||
          !validSize(size)
        )
          return failed('INVALID_REF')
        purge()
        return page(ref, mode, size, undefined, signal).catch(() => failed('UNAVAILABLE'))
      },
      async next(cursor: string, size?: number, signal?: AbortSignal) {
        purge()
        const c = cursors.get(cursor)
        if (!c || (size !== undefined && size !== c.pageBytes)) return failed('INVALID_REF')
        return page(c.requested, c.mode, c.pageBytes, c, signal).catch(() => failed('UNAVAILABLE'))
      },
    })
  }
  return { bind }
}

/** Capture a backend-bound query domain before entering the synchronous index transaction. */
export async function resolveContextHistoryView(
  binding: Bound,
  workspaceRoot: string,
  purpose: 'search' | 'audit' = 'search',
  signal?: AbortSignal,
) {
  const { log, lane } = binding
  const incarnation = log.contextIdentity?.incarnation
  if (!incarnation) throw new Error('history authority unavailable')
  const scope = { session: log.key, incarnation, lane, cut: log.lastSeq, purpose }
  await log.fullVerified()
  return readPhysicalHistoryView(
    log.storage,
    scope,
    binding,
    workspaceRoot,
    () => log.historyVerified && log.contextIdentity?.incarnation === incarnation,
    signal,
  )
}

export async function readPhysicalHistoryView(
  storage: Bound['log']['storage'],
  scope: Pick<HistoryScope, 'cut' | 'incarnation' | 'session' | 'lane'> & { purpose: 'search' | 'audit' },
  { historyAuthorizer, resolveAuthSnapshot }: Pick<Bound, 'historyAuthorizer' | 'resolveAuthSnapshot'>,
  workspaceRoot: string,
  active: () => boolean,
  signal?: AbortSignal,
) {
  const { incarnation, lane, purpose } = scope
  if (!resolveAuthSnapshot || !historyAuthorizer) throw new Error('history authority unavailable')
  const port = storage.contextV2
  if (!port) throw new Error('history authority unavailable')
  const types = new Map<number, string>()
  const reader = Object.create(storage, {
    scanIntegrity: {
      value: async (key: string, query: Parameters<typeof storage.scanIntegrity>[1]) => {
        signal?.throwIfAborted()
        if (!active()) throw new Error('history authority unavailable')
        const rows = await storage.scanIntegrity(key, query)
        signal?.throwIfAborted()
        for (const row of rows) types.set(row.event.seq, row.event.type)
        return rows
      },
    },
  }) as typeof storage
  const prefix = await Kernel.contextHistory.readContextPrefix(reader, scope.session, scope.cut, signal)
  const edge = prefix.physicalEvent(scope.cut)
  if (
    prefix.identity.incarnation !== incarnation ||
    prefix.throughSeq !== scope.cut ||
    edge?.digest !== prefix.digest
  )
    throw new Error('history authority unavailable')
  const snap = await resolveAuthSnapshot(scope)
  const { ctx } = snap
  if (
    ctx.viewSession !== scope.session ||
    ctx.viewIncarnation !== incarnation ||
    ctx.lane !== lane ||
    ctx.purpose !== purpose
  )
    throw new Error('history authority unavailable')
  const decision = historyAuthorizer.authorize(ctx, snap.deps, snap.snapshot)
  if (!decision.allow) throw new Error('history authority unavailable')
  const current = () => active() && snap.current() && snap.refresh?.() !== false
  const verifyDelivery = async () => {
    try {
      const boundary = await port.boundary(scope.session, scope.cut)
      const o = boundary.origin
      return (
        current() &&
        jcs(boundary.identity) === jcs(prefix.identity) &&
        boundary.digest === prefix.digest &&
        o?.session === edge.origin.session &&
        o.incarnation === edge.origin.incarnation &&
        o.lane === edge.origin.lane &&
        o.seq === edge.origin.seq &&
        o.eventId === edge.origin.eventId
      )
    } catch {
      return false
    }
  }
  const authorizePhysical = (coord: AuthDep['origin'] & { seq: number; eventId: string }) => {
    const type = types.get(coord.seq)
    if (!type) return false
    if (type === 'tool/result' && !prefix.eventApproval(coord)) return false
    const deps = prefix.eventDependencies(coord)
    if (!deps) return false
    const result = historyAuthorizer.authorize(ctx, [...snap.deps, ...deps], snap.snapshot)
    return result.allow && result.authEpoch === decision.authEpoch
  }
  if (!(await verifyDelivery())) throw new Error('history authority unavailable')
  return {
    ...scope,
    async independent(
      session: string,
      peerIncarnation: string,
      cut: number,
    ): Promise<import('@agnes/extension-api').BoundHistoryView | undefined> {
      if (purpose !== 'search' || !current() || session === scope.session) return
      const target = { session, incarnation: peerIncarnation, lane, purpose, cut } as const
      const peer = await peerHistorySnapshot(historyAuthorizer, snap, target)
      if (!peer) return
      return readPhysicalHistoryView(
        storage,
        target,
        { historyAuthorizer, resolveAuthSnapshot: async () => peer },
        workspaceRoot,
        current,
        signal,
      )
    },
    physicalEvent: prefix.physicalEvent,
    authorizeMessage(coord: Parameters<typeof authorizePhysical>[0]) {
      const type = types.get(coord.seq)
      return (type === 'user/message' || type === 'assistant/message') && authorizePhysical(coord)
    },
    workspace: workspaceRoot,
    authEpoch: decision.authEpoch,
    current,
    verifyDelivery,
    digest: prefix.digest,
    principal: ctx.principal,
    async projectAuthorized(
      project: (
        event: Pick<Event, 'type' | 'ts' | 'origin' | 'trust' | 'data' | 'sourceEventSeqs'>,
      ) => string,
    ) {
      const hashes = new Map<number, string>()
      for (let from = 1; from <= scope.cut; ) {
        if (!current()) throw new Error('history authority unavailable')
        const rows = await storage.scanIntegrity(scope.session, {
          fromSeq: from,
          toSeq: scope.cut,
          limit: 500,
        })
        if (!rows.length || !current()) throw new Error('history authority unavailable')
        for (const row of rows) {
          const { seq, id } = row.event
          if (seq !== from++ || seq > scope.cut) throw new Error('history authority unavailable')
          const seen = prefix.physicalEvent(seq)
          if (!seen || seen.origin.lane !== lane || !authorizePhysical(seen.origin)) continue
          if (
            !row.integrity ||
            row.integrity.digest !== seen.digest ||
            row.sessionKey !== seen.origin.session ||
            seen.origin.eventId !== id ||
            (row.event.lane ?? 'main') !== lane
          )
            throw new Error('history authority unavailable')
          verifyIntegrityRows([row], {
            lastSeq: seq - 1,
            headDigest: row.integrity.previousDigest,
            legacyThroughSeq: row.integrity.mode === 'anchor' ? seq - 1 : 0,
          })
          const { type, ts, origin, trust, data, sourceEventSeqs } = row.event
          hashes.set(
            seq,
            project({ type, ts, origin, trust, data, ...(sourceEventSeqs ? { sourceEventSeqs } : {}) }),
          )
        }
      }
      return hashes
    },
    authorizeEvent(origin: AuthDep['origin'], seq: number, eventId: string, digest: string, type: string) {
      return (
        types.get(seq) === type &&
        prefix.physicalEvent(seq)?.digest === digest &&
        authorizePhysical({ ...origin, seq, eventId })
      )
    },
    authorize(origin: AuthDep['origin'], requiredSeq: number) {
      const current = historyAuthorizer.authorize(ctx, [...snap.deps, { origin, requiredSeq }], snap.snapshot)
      return current.allow && current.authEpoch === decision.authEpoch
    },
  }
}

export { sqliteContextPageStorage } from './context-ref-sqlite.js'
