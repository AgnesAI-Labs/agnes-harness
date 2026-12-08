import { lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Kernel, type StorageAdapter, sha256Hex } from '@agnes/core'
import { createPlatform } from '@agnes/host-infrastructure/adapters/platform'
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

export function createSpillProjection(dataDir: string, storage: StorageAdapter) {
  const views = new Map<
    string,
    {
      head: ProjectionHead
      entries: Map<string, Approved[]>
      ref: Prefix['ref']
      physicalEvent: Prefix['physicalEvent']
      eventApproval: Prefix['eventApproval']
    }
  >()
  const path = join(dataDir, 'artifacts', CONTEXT_SPILL_DATABASE)
  const ledgerPath =
    'file' in storage && typeof storage.file === 'string' ? storage.file : join(dataDir, 'sessions.db')
  function head(session: string): ProjectionHead {
    using db = new DatabaseSync(ledgerPath, { readOnly: true })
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
  async function catchUp(session: string, signal?: AbortSignal) {
    const cut = head(session)
    const entries = new Map<string, Approved[]>()
    const owners = new Map<string, string>()
    // Observe the very pages replayed by the private batch verifier. A second independent scan
    // could observe a replacement instance or private rows not covered by the verified digest.
    const reader = Object.create(storage, {
      scanIntegrity: {
        value: async (key: string, query: Parameters<StorageAdapter['scanIntegrity']>[1]) => {
          const rows = await storage.scanIntegrity(key, query)
          for (const { event, sessionKey } of rows) {
            if (event.type === 'session/start') owners.set(sessionKey, event.id)
            if (event.type !== 'tool/result') continue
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
          }
          return rows
        },
      },
    }) as StorageAdapter
    const prefix = await Kernel.contextHistory.readContextPrefix(reader, session, cut.cut, signal)
    if (
      prefix.identity.incarnation !== cut.incarnation ||
      prefix.digest !== cut.digest ||
      !same(cut, head(session))
    )
      throw new Error('UNAVAILABLE')
    for (const roots of entries.values()) {
      for (const root of roots) {
        const deps = prefix.eventDependencies(root.origin)
        if (!deps) throw new Error('UNAVAILABLE')
        const { session, incarnation, lane, seq } = root.origin
        root.deps = [...root.deps, { origin: { session, incarnation, lane }, requiredSeq: seq }, ...deps]
      }
    }
    views.set(session, {
      head: cut,
      entries,
      ref: prefix.ref,
      physicalEvent: prefix.physicalEvent,
      eventApproval: prefix.eventApproval,
    })
  }
  async function resolve(session: string, lane: string, sha: string) {
    const view = views.get(session)
    const observed = head(session)
    if (!view || !same(view.head, observed)) return { code: 'UNAVAILABLE' } as const
    return { head: observed, roots: view.entries.get(JSON.stringify([lane, sha])) ?? [] } as const
  }
  /** Bytes are reachable only through a fresh approval and a caller-bound authorization closure. */
  async function read(
    session: string,
    lane: string,
    sha: string,
    authorize: (head: ProjectionHead, deps: AuthDep[]) => Promise<() => boolean>,
    maxBytes: number,
  ) {
    const result = await resolve(session, lane, sha)
    if (result.code) return { code: result.code }
    for (const root of result.roots) {
      const current = await authorize(result.head, root.deps)
      if (!current()) continue
      if (root.artifact.size > maxBytes) return { code: 'UNAVAILABLE' } as const
      try {
        using db = openReadOnlySpill(path)
        const bytes = db
          .prepare('SELECT bytes FROM objects WHERE sha=? AND length(bytes)=?')
          .get(sha, root.artifact.size)?.bytes
        if (!(bytes instanceof Uint8Array) || sha256Hex(bytes) !== sha)
          return { code: 'UNAVAILABLE' } as const
        if (!same(result.head, head(session))) return { code: 'UNAVAILABLE' } as const
        if (current())
          return {
            artifact: root.artifact,
            bytes,
            current,
            caughtUp: async () => same(result.head, head(session)),
          } as const
      } catch {
        return { code: 'UNAVAILABLE' } as const
      }
    }
    return { code: result.roots.length ? 'DENIED' : 'NOT_FOUND' } as const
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
  ): Promise<{ code: RefError } | { text: string; end: number }> {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(pageBytes) ||
      pageBytes < 1 ||
      pageBytes > 8192
    )
      return { code: 'INVALID_REF' }
    if (!authorize([])) return { code: 'DENIED' }
    const view = views.get(session)
    try {
      if (!view || !same(view.head, head(session))) return { code: 'UNAVAILABLE' }
    } catch {
      return { code: 'UNAVAILABLE' }
    }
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
    try {
      using ledger = new DatabaseSync(ledgerPath, { readOnly: true })
      const physical = ledger
        .prepare(`SELECT e.id=evidence.id AND e.integrity_digest=evidence.digest AS matches
        FROM events e JOIN (SELECT ? AS id, ? AS digest) evidence
        WHERE e.session_key=? AND e.seq=?`)
        .get(origin.eventId, source.digest, origin.session, origin.seq)
      if (!physical) return { code: 'NOT_FOUND' }
      if (!physical.matches || origin.lane !== lane || entry.objectKind !== 'artifact')
        return { code: 'VERSION_MISMATCH' }
      using db = openReadOnlySpill(path)
      db.exec('BEGIN')
      const size = db.prepare('SELECT length(bytes) AS size FROM objects WHERE sha=?').get(entry.objectDigest)
      if (!size) return { code: 'NOT_FOUND' }
      if (size.size !== entry.objectSize) return { code: 'VERSION_MISMATCH' }
      if (!reserve(entry.objectSize)) return { code: 'UNAVAILABLE' }
      const row = db.prepare('SELECT bytes AS object FROM objects WHERE sha=?').get(entry.objectDigest)
      if (!(row?.object instanceof Uint8Array) || sha256Hex(row.object) !== entry.objectDigest)
        return { code: 'VERSION_MISMATCH' }
      const result = decodePage(db, entry, row.object, offset, pageBytes)
      if (views.get(session) !== view || !same(view.head, head(session))) return { code: 'UNAVAILABLE' }
      if (!authorize([...entry.deps, { origin: entry.issuance, requiredSeq: entry.issuance.seq }]))
        return { code: 'DENIED' }
      return result
    } catch {
      return { code: 'UNAVAILABLE' }
    }
  }
  return {
    readPage,
    catchUp,
    read,
    clear(session: string) {
      views.delete(session)
    },
  }
}
