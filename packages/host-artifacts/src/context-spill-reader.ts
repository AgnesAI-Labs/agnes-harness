import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Kernel, type StorageAdapter, sha256Hex } from '@agnes/core'
import { type ArtifactRef, sessionArtifactRoots } from '@agnes/protocol'
import type { AuthDep, RefError } from '@agnes/protocol/gen/context-pipeline'
import { CONTEXT_SPILL_DATABASE } from './context-spill.js'
import { openPrivateArtifactDatabase } from './private-artifact-store.js'

type Approved = { artifact: ArtifactRef; deps: AuthDep[] }
export type ProjectionHead = { cut: number; digest: string; incarnation: string }
export function createSpillProjection(dataDir: string, storage: StorageAdapter) {
  type Prefix = Awaited<ReturnType<typeof Kernel.contextHistory.readContextPrefix>>
  const views = new Map<
    string,
    {
      head: ProjectionHead
      entries: Map<string, Approved[]>
      ref: Prefix['ref']
      receipts: Map<string, string>
    }
  >()
  const path = join(dataDir, 'artifacts', CONTEXT_SPILL_DATABASE)
  async function head(session: string) {
    const row = (await storage.scan(session, { order: 'desc', limit: 1 }))[0]
    if (!row || !storage.contextV2) throw new Error('UNAVAILABLE')
    const { identity, digest } = await storage.contextV2.boundary(session, row.seq)
    return { cut: row.seq, digest, incarnation: identity.incarnation }
  }
  const same = (a: ProjectionHead, b: ProjectionHead) =>
    a.cut === b.cut && a.digest === b.digest && a.incarnation === b.incarnation
  async function catchUp(session: string, signal?: AbortSignal) {
    const cut = await head(session)
    const entries = new Map<string, Approved[]>()
    const receipts = new Map<string, string>()
    const owners = new Map<string, string>()
    // Observe the very pages replayed by the private batch verifier. A second independent scan
    // could observe a replacement instance or private rows not covered by the verified digest.
    const reader = Object.create(storage, {
      scanIntegrity: {
        value: async (key: string, query: Parameters<StorageAdapter['scanIntegrity']>[1]) => {
          const rows = await storage.scanIntegrity(key, query)
          for (const { event, sessionKey, integrity } of rows) {
            if (event.type === 'session/start') owners.set(sessionKey, event.id)
            if (event.type !== 'tool/result') continue
            if (integrity) receipts.set(JSON.stringify([sessionKey, event.seq]), integrity.digest)
            const incarnation = owners.get(sessionKey)
            if (!incarnation) throw new Error('UNAVAILABLE')
            const lane = event.lane ?? 'main'
            for (const root of sessionArtifactRoots(event, 'committed-spill')) {
              const k = JSON.stringify([lane, root.artifact.sha256])
              const records = entries.get(k) ?? []
              records.push({
                artifact: root.artifact,
                deps: [
                  ...root.deps,
                  { origin: { session: sessionKey, incarnation, lane }, requiredSeq: event.seq },
                ],
              })
              entries.set(k, records)
            }
          }
          return rows
        },
      },
    }) as StorageAdapter
    const { ref } = await Kernel.contextHistory.readContextPrefix(reader, session, cut.cut, signal)
    if (!same(cut, await head(session))) throw new Error('UNAVAILABLE')
    views.set(session, { head: cut, entries, ref, receipts })
  }
  function contains(sha: string) {
    if (!existsSync(path)) return false
    const db = openPrivateArtifactDatabase(dataDir, CONTEXT_SPILL_DATABASE, 'Context spill storage')
    try {
      return !!db.prepare('SELECT 1 FROM objects WHERE sha=?').get(sha)
    } finally {
      db.close()
    }
  }
  async function resolve(session: string, lane: string, sha: string) {
    const view = views.get(session)
    const observed = await head(session)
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
      if (root.artifact.size > maxBytes) throw new RangeError('context spill exceeds byte limit')
      const current = await authorize(result.head, root.deps)
      if (!current()) continue
      const db = openPrivateArtifactDatabase(dataDir, CONTEXT_SPILL_DATABASE, 'Context spill storage')
      try {
        const bytes = db
          .prepare('SELECT bytes FROM objects WHERE sha=? AND length(bytes)=?')
          .get(sha, root.artifact.size)?.bytes
        if (!(bytes instanceof Uint8Array) || sha256Hex(bytes) !== sha) throw new Error('UNAVAILABLE')
        if (!same(result.head, await head(session))) return { code: 'UNAVAILABLE' } as const
        if (current())
          return {
            artifact: root.artifact,
            bytes,
            current,
            caughtUp: async () => same(result.head, await head(session)),
          } as const
      } finally {
        db.close()
      }
    }
    return { code: 'DENIED' } as const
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
    if (!view || !same(view.head, await head(session))) return { code: 'UNAVAILABLE' }
    const entry = view.ref(lane, ref)
    if (!entry) return { code: 'NOT_FOUND' }
    if (!authorize([...entry.deps, { origin: entry.issuance, requiredSeq: entry.issuance.seq }]))
      return { code: 'DENIED' }
    const origin = entry.origin
    const [source] = await storage.scanIntegrity(origin.session, {
      fromSeq: origin.seq,
      toSeq: origin.seq,
      limit: 1,
    })
    if (!source) return { code: 'NOT_FOUND' }
    if (!source.integrity) return { code: 'UNVERIFIED' }
    if (
      source.sessionKey !== origin.session ||
      source.event.id !== origin.eventId ||
      (source.event.lane ?? 'main') !== lane ||
      source.integrity.digest !== view.receipts.get(JSON.stringify([origin.session, origin.seq])) ||
      entry.objectKind !== 'artifact' ||
      entry.version !== version
    )
      return { code: 'VERSION_MISMATCH' }
    if (!reserve(entry.objectSize)) return { code: 'UNAVAILABLE' }
    if (!existsSync(path)) return { code: 'NOT_FOUND' }
    const db = openPrivateArtifactDatabase(dataDir, CONTEXT_SPILL_DATABASE, 'Context spill storage')
    try {
      // The size predicate prevents loading a replaced, larger object against the original reservation.
      const row = db
        .prepare(
          'SELECT length(bytes) AS size, CASE WHEN length(bytes)=? THEN bytes END AS object FROM objects WHERE sha=?',
        )
        .get(entry.objectSize, entry.objectDigest)
      if (!row) return { code: 'NOT_FOUND' }
      if (!(row.object instanceof Uint8Array) || sha256Hex(row.object) !== entry.objectDigest)
        return { code: 'VERSION_MISMATCH' }
      const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
      let bytes = row.object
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
      const span = bytes.subarray(lo, hi)
      if (hi > bytes.length || sha256Hex(span) !== entry.spanSha) return { code: 'VERSION_MISMATCH' }
      decode.decode(span)
      if (offset > span.length || (offset < span.length && (span[offset]! & 0xc0) === 0x80))
        return { code: 'INVALID_REF' }
      let end = Math.min(span.length, offset + pageBytes)
      while (end > offset && end < span.length && (span[end]! & 0xc0) === 0x80) end--
      if (end === offset && offset !== span.length) return { code: 'INVALID_REF' }
      if (!same(view.head, await head(session))) return { code: 'UNAVAILABLE' }
      if (!authorize([...entry.deps, { origin: entry.issuance, requiredSeq: entry.issuance.seq }]))
        return { code: 'DENIED' }
      return { text: decode.decode(span.subarray(offset, end)), end }
    } catch {
      return { code: 'UNAVAILABLE' }
    } finally {
      db.close()
    }
  }
  return {
    readPage,
    contains,
    catchUp,
    read,
    clear(session: string) {
      views.delete(session)
    },
  }
}
