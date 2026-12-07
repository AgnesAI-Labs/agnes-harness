import { randomUUID } from 'node:crypto'
import { type SessionDeps, sha256Hex } from '@agnes/core'
import type { BoundRefReader, ReadMode, RefReply } from '@agnes/extension-api'
import { validateAgainst } from '@agnes/protocol'
import { type AuthDep, type RefError, ShortRef } from '@agnes/protocol/gen/context-pipeline'
import type { HistoryScope } from './history-authorizer.js'

type Entry = NonNullable<ReturnType<SessionDeps['log']['contextRef']>>
type Snapshot = Awaited<ReturnType<NonNullable<SessionDeps['resolveAuthSnapshot']>>>
type Page = { code: RefError } | { text: string; end: number }
type Reserve = (bytes: number) => boolean

export interface ContextPageStorage {
  /** Conservative physical bytes for the authority/metadata queries, including both spill head checks.
   * Supplied by the trusted storage adapter. Unknown or over budget refuses the read before I/O. */
  authorityBytes(scope: HistoryScope): number
  /** Upper bound for one complete physical integrity row, including its private metadata. */
  rowBytes(entry: Entry): number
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
  ): Promise<Page>
}
type Replay = Pick<Entry, 'viewIncarnation' | 'issuance' | 'version' | 'ref'>
type Bound = Pick<SessionDeps, 'log' | 'lane' | 'historyAuthorizer' | 'resolveAuthSnapshot'>
type Intent = { physical: number; delivered: number; expires: number }
type Cursor = {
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
  a.viewIncarnation === b.viewIncarnation &&
  a.ref === b.ref &&
  a.version === b.version &&
  a.issuance.session === b.issuance.session &&
  a.issuance.incarnation === b.issuance.incarnation &&
  a.issuance.lane === b.issuance.lane &&
  a.issuance.seq === b.issuance.seq &&
  a.issuance.eventId === b.issuance.eventId

async function ledgerPage(binding: Bound, entry: Entry, offset: number, size: number): Promise<Page> {
  const { origin } = entry
  const [row] = await binding.log.storage.scanIntegrity(origin.session, {
    fromSeq: origin.seq,
    toSeq: origin.seq,
    limit: 1,
  })
  if (!row) return { code: 'NOT_FOUND' }
  if (
    row.sessionKey !== origin.session ||
    row.event.id !== origin.eventId ||
    row.event.seq !== origin.seq ||
    (row.event.lane ?? 'main') !== origin.lane
  )
    return { code: 'VERSION_MISMATCH' }
  if (!row.integrity?.digest) return { code: 'UNVERIFIED' }
  if (!entry.objectDigest) return { code: 'UNVERIFIED' }
  if (row.integrity.digest !== entry.objectDigest) return { code: 'VERSION_MISMATCH' }
  const data = row.event.data as {
    summary?: { modelBlock: { text: string } }
    content?: { type: string; text?: string }[]
  }
  const block = data.content?.[entry.block]
  const text =
    row.event.type === 'x/core/context-summary' && entry.block === 0
      ? data.summary?.modelBlock.text
      : block?.type === 'text'
        ? block.text
        : undefined
  if (typeof text !== 'string' || entry.codec !== 'utf8' || !entry.mime.startsWith('text/'))
    return { code: 'UNAVAILABLE' }
  const bytes = Buffer.from(text)
  if (bytes.toString('utf8') !== text) return { code: 'UNAVAILABLE' }
  const [lo, hi] = entry.byteBounds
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

/** One pool per Host lifetime. A tool invocation gets only the returned bound methods. */
export function createContextRefReaders(storage: ContextPageStorage, clock = Date.now) {
  const cursors = new Map<string, Cursor>()
  function bind(binding: Bound, replay?: Replay & { viewSession: string }): BoundRefReader {
    const issuedCut = binding.log.lastSeq
    const issuedLane = binding.lane
    async function page(
      requested: string,
      mode: ReadMode,
      pageBytes: number,
      previous?: Cursor,
    ): Promise<RefReply> {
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
      const intent = previous?.intent ?? { physical: 0, delivered: 0, expires: clock() + 60_000 }
      const reserve: Reserve = (bytes) => {
        if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 16 * 1024 ** 2 - intent.physical)
          return false
        intent.physical += bytes
        return true
      }
      if (previous && (previous.caller.viewSession !== log.key || previous.caller.lane !== lane))
        return failed('DENIED')
      if (!reserve(storage.authorityBytes(scope))) return failed('UNAVAILABLE')
      let snap: Snapshot
      try {
        snap = await resolveAuthSnapshot(scope)
      } catch (err) {
        return failed(
          err instanceof Error && err.message === 'history authority unavailable' ? 'DENIED' : 'UNAVAILABLE',
        )
      }
      const { ctx } = snap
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
      if (!check([]).allow || (replay && replay.viewSession !== ctx.viewSession)) return failed('DENIED')
      if (
        replay &&
        replay.issuance.session !== ctx.viewSession &&
        !check([{ origin: replay.issuance, requiredSeq: replay.issuance.seq }]).allow
      )
        return failed('DENIED')
      // A saved handle must retain its original domain even if a new alias now occupies the slot.
      if (previous && previous.entry.viewIncarnation === incarnation && !check(allDeps(previous.entry)).allow)
        return failed('DENIED')
      const entry = log.contextRef(lane, requested)
      if (!entry || entry.issuance.seq > cut) return failed('NOT_FOUND')
      const deps = allDeps(entry)
      const decision = check(deps)
      if (!decision.allow || entry.viewLane !== lane) return failed('DENIED')
      const expected = previous?.entry ?? replay
      const mismatch =
        entry.viewIncarnation !== incarnation ||
        (expected && !sameIssued(expected, entry)) ||
        (previous && previous.epoch !== decision.authEpoch)
      const offset = previous?.offset ?? 0
      if (previous && (previous.pageNumber > 2 || previous.intent.delivered >= 16384))
        return failed('UNAVAILABLE')
      if (!reserve(storage.rowBytes(entry))) return failed('UNAVAILABLE')
      let result: Page
      try {
        if (entry.objectKind === 'artifact') {
          if (!storage.readPage) return failed('UNAVAILABLE')
          result = await storage.readPage(
            log.key,
            lane,
            requested,
            entry.version,
            offset,
            pageBytes,
            (more) => check([...deps, ...more]).allow,
            reserve,
          )
        } else {
          result = await ledgerPage(binding, entry, offset, pageBytes)
        }
      } catch {
        result = { code: 'UNAVAILABLE' }
      }
      let final = check(deps)
      if (!final.allow && !snap.current()) {
        // A binding changed during the physical read. Decide against fresh evidence before
        // distinguishing a revoked grant from a still-authorized reader on a different epoch.
        if (!reserve(storage.authorityBytes(scope))) return failed('UNAVAILABLE')
        try {
          snap = await resolveAuthSnapshot(scope)
        } catch (err) {
          return failed(
            err instanceof Error && err.message === 'history authority unavailable'
              ? 'DENIED'
              : 'UNAVAILABLE',
          )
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
        if (
          final.allow &&
          'code' in result &&
          result.code === 'DENIED' &&
          final.authEpoch !== decision.authEpoch
        )
          return failed('VERSION_MISMATCH')
      }
      if (!final.allow) return failed('DENIED')
      if ('code' in result && ['INVALID_REF', 'DENIED', 'UNAVAILABLE', 'NOT_FOUND'].includes(result.code))
        return failed(result.code)
      if (
        mismatch ||
        final.authEpoch !== decision.authEpoch ||
        ('code' in result && result.code === 'VERSION_MISMATCH')
      )
        return failed('VERSION_MISMATCH')
      if (entry.expiresAt !== null && Date.parse(entry.expiresAt) <= clock()) return failed('EXPIRED')
      if ('code' in result) return failed(result.code)
      if (mode === 'current' || !entry.version || !entry.spanSha) return failed('UNVERIFIED')
      if (previous && intent.expires <= clock()) return failed('INVALID_REF')
      const end = result.end
      const spanBytes = entry.byteBounds[1] - entry.byteBounds[0]
      if (
        end < offset ||
        end > spanBytes ||
        end - offset > pageBytes ||
        Buffer.byteLength(result.text) !== end - offset ||
        (end === offset && end < spanBytes)
      )
        return failed('UNAVAILABLE')
      if (intent.delivered + end - offset > 16384) return failed('UNAVAILABLE')
      intent.delivered += end - offset
      const lastPage = end === spanBytes
      const cursor = lastPage ? null : randomUUID()
      if (cursor) {
        if (cursors.size >= 4096) return failed('UNAVAILABLE')
        cursors.set(cursor, {
          caller: ctx,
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
      async first(ref: string, mode: ReadMode, size = 1024) {
        if (
          !validateAgainst(ShortRef, ref).ok ||
          (mode !== 'snapshot' && mode !== 'current') ||
          !validSize(size)
        )
          return failed('INVALID_REF')
        purge()
        return page(ref, mode, size).catch(() => failed('UNAVAILABLE'))
      },
      async next(cursor: string, size?: number) {
        purge()
        const c = cursors.get(cursor)
        if (!c || (size !== undefined && size !== c.pageBytes)) return failed('INVALID_REF')
        return page(c.requested, c.mode, c.pageBytes, c).catch(() => failed('UNAVAILABLE'))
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
) {
  const { log, lane, resolveAuthSnapshot, historyAuthorizer } = binding
  const incarnation = log.contextIdentity?.incarnation
  if (!incarnation || !resolveAuthSnapshot || !historyAuthorizer)
    throw new Error('history authority unavailable')
  const scope = { session: log.key, incarnation, lane, cut: log.lastSeq, purpose }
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
  return {
    ...scope,
    workspace: workspaceRoot,
    authEpoch: decision.authEpoch,
    current: () => snap.current() && snap.refresh?.() !== false,
    authorize(origin: AuthDep['origin'], requiredSeq: number) {
      const current = historyAuthorizer.authorize(ctx, [...snap.deps, { origin, requiredSeq }], snap.snapshot)
      return current.allow && current.authEpoch === decision.authEpoch
    },
  }
}

export { sqliteContextPageStorage } from './context-ref-sqlite.js'
