import { lstatSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Kernel, type StorageAdapter, sha256Hex } from '@agnes/core'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
import { sqliteHistoryRows } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { type ArtifactRef, sessionArtifactRoots } from '@agnes/protocol'
import type { AuthDep, Coord, RefError } from '@agnes/protocol/gen/context-pipeline'
import { hasPrivateDaclSync } from '@agnes/system-node'
import { CONTEXT_SPILL_DATABASE } from './context-spill.js'

function openReadOnlySpill(path: string) {
  const safe = (p: string, directory: boolean) => {
    const stat = lstatSync(p)
    const privateMode =
      createPlatform().os === 'win32'
        ? hasPrivateDaclSync(p)
        : stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0
    if (!privateMode || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1))
      throw new Error('UNAVAILABLE')
    return stat
  }
  safe(dirname(path), true)
  const before = safe(path, false)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const after = safe(path, false)
    if (before.ino !== after.ino || before.dev !== after.dev) throw new Error('UNAVAILABLE')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

type Approved = { artifact: ArtifactRef; deps: AuthDep[]; origin: Coord }
export type ProjectionHead = { cut: number; digest: string; incarnation: string }
type Prefix = Awaited<ReturnType<typeof Kernel.contextHistory.readContextPrefix>>
type Page = { code: RefError } | { text: string; end: number }
function sameCoordinate(a: Coord, b: Coord) {
  return (
    a.session === b.session &&
    a.incarnation === b.incarnation &&
    a.lane === b.lane &&
    a.seq === b.seq &&
    a.eventId === b.eventId
  )
}

function decodePage(
  db: DatabaseSync,
  entry: NonNullable<ReturnType<Prefix['ref']>>,
  bytes: Uint8Array,
  offset: number,
  pageBytes: number,
): Page {
  const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const mime = entry.mime.split(';')[0]?.trim().toLowerCase()
  const raw = decode.decode(bytes)
  if (entry.codec === 'content-json-v1' && mime === 'application/json') {
    const content: unknown = JSON.parse(raw)
    // JSON.parse keeps the last duplicate property. The selected block must have one
    // unambiguous type and text in the original object, even when the keys were escaped.
    if (
      db
        .prepare("SELECT count(*) AS n FROM json_each(?, ?) WHERE key IN ('type','text')")
        .get(raw, `$[${entry.block}]`)?.n !== 2
    )
      return { code: 'UNAVAILABLE' }
    const block = Array.isArray(content) && content[entry.block]
    if (block?.type !== 'text' || typeof block.text !== 'string') return { code: 'UNAVAILABLE' }
    bytes = new TextEncoder().encode(block.text)
    if (decode.decode(bytes) !== block.text) return { code: 'UNAVAILABLE' }
  } else if (entry.codec !== 'utf8' || entry.block !== 0 || !mime?.startsWith('text/'))
    return { code: 'UNAVAILABLE' }
  const [lo, hi] = entry.byteBounds
  if (
    (lo < bytes.length && (bytes[lo]! & 0xc0) === 0x80) ||
    (hi < bytes.length && (bytes[hi]! & 0xc0) === 0x80)
  )
    return { code: 'VERSION_MISMATCH' }
  const span = bytes.subarray(lo, hi)
  if (hi > bytes.length || sha256Hex(span) !== entry.spanSha) return { code: 'VERSION_MISMATCH' }
  decode.decode(span)
  if (offset > span.length || (offset < span.length && (span[offset]! & 0xc0) === 0x80))
    return { code: 'INVALID_REF' }
  let end = Math.min(span.length, offset + pageBytes)
  while (end > offset && end < span.length && (span[end]! & 0xc0) === 0x80) end--
  if (end === offset && offset !== span.length) return { code: 'INVALID_REF' }
  return { text: decode.decode(span.subarray(offset, end)), end }
}

function objectSize(db: DatabaseSync, sha: string) {
  return db
    .prepare("SELECT typeof(bytes)='blob' AS blob, octet_length(bytes) AS size FROM objects WHERE sha=?")
    .get(sha)
}

function objectBytes(db: DatabaseSync, sha: string) {
  return db.prepare("SELECT bytes FROM objects WHERE sha=? AND typeof(bytes)='blob'").get(sha)?.bytes
}

export function createSpillProjection(
  dataDir: string,
  storage: StorageAdapter,
  options: { refreshPages?: boolean } = {},
) {
  const views = new Map<
    string,
    {
      head: ProjectionHead
      revision: string
      entries: Map<string, Approved[]>
      ref: Prefix['ref']
      physicalEvent: Prefix['physicalEvent']
      eventApproval: Prefix['eventApproval']
    }
  >()
  const path = join(dataDir, 'artifacts', CONTEXT_SPILL_DATABASE)
  const ledgerPath =
    'file' in storage && typeof storage.file === 'string' ? storage.file : join(dataDir, 'sessions.db')
  let monitor: DatabaseSync | undefined
  let fileId = ''
  let closed = false
  const builds = new Map<string, { active: number }>()
  function revision() {
    if (closed) throw new Error('UNAVAILABLE')
    const file = statSync(ledgerPath, { bigint: true })
    const id = file.dev + '/' + file.ino
    if (!monitor || id !== fileId) {
      monitor?.close()
      monitor = new DatabaseSync(ledgerPath, { readOnly: true })
      fileId = id
      builds.clear()
      views.clear()
    }
    return id + '/' + monitor.prepare('PRAGMA data_version').get()?.data_version
  }
  function head(db: DatabaseSync, session: string): ProjectionHead {
    const row = db
      .prepare(`SELECT s.head_seq AS cut, s.head_digest AS digest, start.id AS incarnation
      FROM sessions s JOIN events start ON start.session_key=s.session_key AND start.seq=coalesce(s.boundary_seq,0)+1
      JOIN events tail ON tail.session_key=s.session_key AND tail.seq=s.head_seq AND tail.integrity_digest=s.head_digest
      WHERE s.session_key=? AND s.format_version=2 AND s.head_version=1 AND start.type='session/start'
      AND octet_length(start.id)<=256 AND octet_length(s.head_digest)=64
      AND s.head_seq=(SELECT max(seq) FROM events WHERE session_key=s.session_key)
      AND NOT EXISTS(SELECT 1 FROM ledger_integrity_failure_v1 f WHERE f.session_key=s.session_key)`)
      .get(session)
    if (
      !row ||
      typeof row.cut !== 'number' ||
      typeof row.digest !== 'string' ||
      typeof row.incarnation !== 'string'
    )
      throw new Error('UNAVAILABLE')
    return { cut: row.cut, digest: row.digest, incarnation: row.incarnation }
  }
  const same = (a: ProjectionHead, b: ProjectionHead) =>
    a.cut === b.cut && a.digest === b.digest && a.incarnation === b.incarnation
  async function replay(
    session: string,
    version: string,
    reserve: (bytes: number) => boolean,
    signal?: AbortSignal,
  ) {
    using db = new DatabaseSync(ledgerPath, { readOnly: true })
    db.exec('BEGIN')
    const cut = head(db, session)
    const entries = new Map<string, Approved[]>()
    const owners = new Map<string, string>()
    let through = 0
    const reader = sqliteHistoryRows(db).prefixStorage(storage, reserve, ({ event, sessionKey }) => {
      // Source-block validation can revisit a row already folded into the projection.
      if (event.seq <= through) return
      through = event.seq
      if (event.type === 'session/start' && (event.data as { key?: string })?.key === sessionKey)
        owners.set(sessionKey, event.id)
      if (event.type !== 'tool/result') return
      const incarnation = owners.get(sessionKey)
      if (!incarnation) throw new Error('UNAVAILABLE')
      const lane = event.lane ?? 'main'
      for (const root of sessionArtifactRoots(event, 'committed-spill')) {
        const k = JSON.stringify([lane, root.artifact.sha256])
        const records = entries.get(k) ?? []
        records.push({
          artifact: root.artifact,
          origin: { session: sessionKey, incarnation, lane, seq: event.seq, eventId: event.id },
          deps: root.deps,
        })
        entries.set(k, records)
      }
    })
    const prefix = await Kernel.contextHistory.readContextPrefix(reader, session, cut.cut, signal)
    db.exec('ROLLBACK')
    if (prefix.identity.incarnation !== cut.incarnation || prefix.digest !== cut.digest)
      throw new Error('UNAVAILABLE')
    for (const roots of entries.values()) {
      for (const root of roots) {
        const deps = prefix.eventDependencies(root.origin)
        if (!deps) throw new Error('UNAVAILABLE')
        const { session, incarnation, lane, seq } = root.origin
        root.deps = [...root.deps, { origin: { session, incarnation, lane }, requiredSeq: seq }, ...deps]
      }
    }
    return {
      head: cut,
      revision: version,
      entries,
      ref: prefix.ref,
      physicalEvent: prefix.physicalEvent,
      eventApproval: prefix.eventApproval,
    }
  }
  async function verifiedView(
    session: string,
    reserve: (bytes: number) => boolean,
    signal?: AbortSignal,
    force = false,
  ) {
    signal?.throwIfAborted()
    let version = revision()
    const prior = force ? undefined : views.get(session)
    if (!monitor) throw new Error('UNAVAILABLE')
    const current = head(monitor, session)
    const cached = prior && same(prior.head, current) ? prior : undefined
    if (!cached && !force && !options.refreshPages) return
    const build = builds.get(session) ?? { active: 0 }
    builds.set(session, build)
    build.active++
    try {
      let view = cached?.revision === version ? cached : undefined
      for (let attempt = 0; attempt < 2; attempt++) {
        view ??= await replay(session, version, reserve, signal)
        signal?.throwIfAborted()
        const latest = revision()
        if (builds.get(session) !== build || !same(view.head, current)) break
        if (latest === version) {
          // Equivalent concurrent replays must not invalidate each other's freshness closures.
          const published = views.get(session)
          if (published?.revision === version && same(published.head, current)) return published
          views.set(session, view)
          return view
        }
        if (force || attempt === 1 || !same(head(monitor, session), current)) break
        version = latest
        view = undefined
      }
      throw new Error('UNAVAILABLE')
    } finally {
      if (--build.active === 0 && builds.get(session) === build) builds.delete(session)
    }
  }
  /** Bytes are reachable only through a fresh approval and a caller-bound authorization closure. */
  async function read(
    session: string,
    lane: string,
    sha: string,
    authorize: (head: ProjectionHead, deps: AuthDep[]) => Promise<() => boolean>,
    maxBytes: number,
    signal?: AbortSignal,
  ) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) return { code: 'UNAVAILABLE' } as const
    let remaining = 16 * 1024 ** 2
    const reserve = (bytes: number) => {
      if (bytes > remaining) return false
      remaining -= bytes
      return true
    }
    const view = await verifiedView(session, reserve, signal).catch(() => undefined)
    if (!view || signal?.aborted) return { code: 'UNAVAILABLE' } as const
    const roots = view.entries.get(JSON.stringify([lane, sha])) ?? []
    const caughtUp = () => views.get(session) === view && view.revision === revision()
    let payloadBudget = maxBytes
    for (const root of roots) {
      const current = await authorize(view.head, root.deps)
      if (signal?.aborted) return { code: 'UNAVAILABLE' } as const
      if (!current()) continue
      if (root.artifact.size > maxBytes) return { code: 'UNAVAILABLE' } as const
      try {
        using db = openReadOnlySpill(path)
        db.exec('BEGIN')
        const size = objectSize(db, sha)
        if (!size?.blob || size.size !== root.artifact.size || size.size > payloadBudget)
          return { code: 'UNAVAILABLE' } as const
        payloadBudget -= size.size
        const bytes = objectBytes(db, sha)
        if (!(bytes instanceof Uint8Array) || sha256Hex(bytes) !== sha)
          return { code: 'UNAVAILABLE' } as const
        if (current()) {
          if (!caughtUp()) return { code: 'UNAVAILABLE' } as const
          return {
            artifact: root.artifact,
            bytes,
            current,
            caughtUp: async () => caughtUp(),
          } as const
        }
      } catch {
        return { code: 'UNAVAILABLE' } as const
      }
    }
    return { code: roots.length ? 'DENIED' : 'NOT_FOUND' } as const
  }
  /** Resolve the alias in the verified publication prefix. This port can release only one approved page. */
  async function readPage(
    session: string,
    lane: string,
    ref: string,
    version: string,
    offset: number,
    pageBytes: number,
    authorize: (deps: readonly AuthDep[]) => boolean,
    reserve: (bytes: number) => boolean,
    expected: ProjectionHead & { issuance: Coord },
    signal?: AbortSignal,
  ): Promise<{ code: RefError } | { text: string; end: number; current(): boolean }> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(pageBytes) ||
      pageBytes < 1 ||
      pageBytes > 8192
    )
      return { code: 'INVALID_REF' }
    if (!authorize([])) return { code: 'DENIED' }
    const view = await verifiedView(session, reserve, signal).catch(() => undefined)
    if (!view) return { code: 'UNAVAILABLE' }
    if (
      view.head.incarnation !== expected.incarnation ||
      view.physicalEvent(expected.cut)?.digest !== expected.digest
    )
      return { code: 'VERSION_MISMATCH' }
    const entry = view.ref(lane, ref)
    if (entry && !authorize([...entry.deps, { origin: entry.issuance, requiredSeq: entry.issuance.seq }]))
      return { code: 'DENIED' }
    if (
      !entry ||
      entry.issuance.seq > expected.cut ||
      !sameCoordinate(entry.issuance, expected.issuance) ||
      entry.version !== version
    )
      return { code: 'VERSION_MISMATCH' }
    const { origin } = entry
    const source = view.physicalEvent(origin.seq)
    if (!source || !view.eventApproval(origin)) return { code: 'UNVERIFIED' }
    if (origin.lane !== lane || entry.objectKind !== 'artifact') return { code: 'VERSION_MISMATCH' }
    try {
      using db = openReadOnlySpill(path)
      db.exec('BEGIN')
      const size = objectSize(db, entry.objectDigest)
      if (!size) return { code: 'NOT_FOUND' }
      if (!size.blob) return { code: 'UNAVAILABLE' }
      if (size.size !== entry.objectSize) return { code: 'VERSION_MISMATCH' }
      if (!reserve(entry.objectSize)) return { code: 'UNAVAILABLE' }
      const object = objectBytes(db, entry.objectDigest)
      if (!(object instanceof Uint8Array) || sha256Hex(object) !== entry.objectDigest)
        return { code: 'VERSION_MISMATCH' }
      const result = decodePage(db, entry, object, offset, pageBytes)
      if (!authorize([...entry.deps, { origin: entry.issuance, requiredSeq: entry.issuance.seq }]))
        return { code: 'DENIED' }
      const current = () => views.get(session) === view && view.revision === revision()
      if (!current()) return { code: 'UNAVAILABLE' }
      return 'code' in result ? result : { ...result, current }
    } catch {
      return { code: 'UNAVAILABLE' }
    }
  }
  return {
    readPage,
    async catchUp(session: string, signal?: AbortSignal) {
      await verifiedView(session, () => true, signal, true)
    },
    read,
    clear(session: string) {
      builds.delete(session)
      views.delete(session)
    },
    close() {
      closed = true
      builds.clear()
      views.clear()
      monitor?.close()
      monitor = undefined
    },
  }
}
