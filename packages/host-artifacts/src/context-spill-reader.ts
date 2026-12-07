import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { Kernel, type StorageAdapter, sha256Hex } from '@agnes/core'
import { type ArtifactRef, sessionArtifactRoots } from '@agnes/protocol'
import type { AuthDep } from '@agnes/protocol/gen/context-pipeline'
import { CONTEXT_SPILL_DATABASE } from './context-spill.js'
import { openPrivateArtifactDatabase } from './private-artifact-store.js'

type Approved = { artifact: ArtifactRef; deps: AuthDep[] }
export type ProjectionHead = { cut: number; digest: string; incarnation: string }
export function createSpillProjection(dataDir: string, storage: StorageAdapter) {
  const views = new Map<string, { head: ProjectionHead; entries: Map<string, Approved[]> }>()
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
    await Kernel.contextHistory.readContextPrefix(reader, session, cut.cut, signal)
    if (!same(cut, await head(session))) throw new Error('UNAVAILABLE')
    views.set(session, { head: cut, entries })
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
  return {
    contains,
    catchUp,
    read,
    clear(session: string) {
      views.delete(session)
    },
  }
}
