import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  MemoryFilePort,
  MemoryRecallQuery,
  MemoryRecallResult,
} from '../../../packages/extension-api/src/memory.js'
import {
  createDefaultPipeline,
  fileMemoryRoots,
  MetaStore,
  openMemory,
  rebuildMemoryIndex,
} from '../../../packages/memory-file/src/index.js'
import { MemoryStore } from '../../../packages/memory-file/src/store.js'

const outside = async (): Promise<never> => {
  throw new Error('outside memory')
}
const fallback: MemoryFilePort = { read: outside, list: outside, stat: outside, write: outside }

/**
 * A memory session wired as the Host wires it (default pipeline, which registers retrieval), with the
 * same tool-facing port `memory_recall` calls. Mirrors packages/memory-file/test/recall.test.ts:31-64.
 */
export async function openMemoryFixture(home: string, workspaceRoot: string, sessionKey = 'eval') {
  const pipeline = createDefaultPipeline()
  const session = openMemory({ home, workspaceRoot, sessionKey, pipeline })
  await session.configure({ mode: 'auto' })
  const port = (turn: number) =>
    session.files(
      fallback,
      { sessionKey, turn, toolUseId: `eval-${turn}` },
      new AbortController().signal,
      async () => ({ status: 'approved' }),
    )
  const { root, protectedRoot, userRoot } = fileMemoryRoots(home, workspaceRoot)
  const recall = (turn: number, query: string, options: Partial<MemoryRecallQuery> = {}) => {
    const search = port(turn).recall
    if (!search) throw new Error('memory recall handler missing')
    return search({ query, ...options }) as Promise<MemoryRecallResult>
  }
  return {
    session,
    port,
    recall,
    root,
    userRoot,
    protectedRoot,
    pathOf: (name: string) => join(root, name),
    indexPath: join(root, 'meta', 'index.sqlite'),
    meta: () => new MetaStore(new MemoryStore(protectedRoot, root)),
    rebuild: () => rebuildMemoryIndex(session),
    close: () => session.close?.(),
  }
}

export type MemoryFixture = Awaited<ReturnType<typeof openMemoryFixture>>

export async function memoryHits(m: MemoryFixture, turn: number, query: string, options = {}) {
  return (await m.recall(turn, query, { limit: 32, maxBytes: 16384, ...options })).hits
}

export function metaOf(path: string): Record<string, string> {
  using db = new DatabaseSync(path)
  return Object.fromEntries(
    (db.prepare('SELECT key, value FROM meta').all() as { key: string; value: string }[]).map((r) => [
      r.key,
      r.value,
    ]),
  )
}

export function setMeta(path: string, key: string, value: string) {
  using db = new DatabaseSync(path)
  db.exec('PRAGMA busy_timeout=2000')
  db.prepare('UPDATE meta SET value=? WHERE key=?').run(value, key)
}
