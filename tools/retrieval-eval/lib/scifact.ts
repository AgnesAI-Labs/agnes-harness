import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { MemoryFile } from '../../../packages/extension-api/src/memory.js'
import * as lexical from '../../../packages/lexical-search/src/index.js'
import { buildIndexView } from '../../../packages/memory-file/src/consistency.js'
import { file } from '../../../packages/memory-file/src/content.js'
import {
  FILE_MEMORY_DEFAULTS,
  MetaStore,
  readDocuments,
  SearchIndex,
} from '../../../packages/memory-file/src/index.js'
import { MemoryStore } from '../../../packages/memory-file/src/store.js'
import { freshDir, percentile, round, sha256, TOOL_ROOT } from './common.js'
import { historyRecaller, openLedger } from './history.js'

type Manifest = {
  source: { baseUrl: string; revision: string }
  files: Record<string, string>
  corpusDocs: number
  queryIdsFile: string
  queryIdsFileSha256: string
}
type Doc = { id: string; title: string; text: string }
type Query = { id: string; text: string }
export type ArmRun = {
  status: 'ok' | 'env_failure' | 'unavailable'
  note: string
  reason?: string
  buildMs?: number
  diskBytes?: number
  p50LatencyMs?: number
  p95LatencyMs?: number
  rankings: Record<string, string[]>
  perQuery?: Record<string, unknown>
  extra?: Record<string, unknown>
}

export const manifest = (): Manifest =>
  JSON.parse(readFileSync(join(TOOL_ROOT, 'manifests', 'scifact.json'), 'utf8')) as Manifest

/** Download the pinned files into `dir` when missing. Nothing is written into the worktree. */
export async function fetchSciFact(dir: string): Promise<void> {
  const m = manifest()
  for (const [name, expected] of Object.entries(m.files)) {
    const path = join(dir, name)
    if (existsSync(path) && sha256(readFileSync(path)) === expected) continue
    const response = await fetch(`${m.source.baseUrl}/${name}`)
    if (!response.ok) throw new Error(`download ${name}: HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (sha256(bytes) !== expected) throw new Error(`download ${name}: sha256 mismatch`)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, bytes)
  }
}

const jsonl = <T>(bytes: Buffer): T[] =>
  bytes
    .toString('utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T)

export type Loaded =
  | { status: 'env_failure'; reason: string }
  | { status: 'ok'; corpus: Doc[]; queries: Query[]; qrels: Buffer; hashes: Record<string, string> }

/** Verify every pinned hash and the frozen 50-id list; a missing or changed input is an env_failure. */
export function loadSciFact(dir: string): Loaded {
  const m = manifest()
  const hashes: Record<string, string> = {}
  const bytes: Record<string, Buffer> = {}
  for (const [name, expected] of Object.entries(m.files)) {
    const path = join(dir, name)
    if (!existsSync(path)) return { status: 'env_failure', reason: `ENV_CORPUS_MISSING: ${path}` }
    bytes[name] = readFileSync(path)
    hashes[name] = sha256(bytes[name])
    if (hashes[name] !== expected) return { status: 'env_failure', reason: `ENV_SHA256_MISMATCH: ${name}` }
  }
  const idsBytes = readFileSync(join(TOOL_ROOT, m.queryIdsFile))
  hashes[m.queryIdsFile] = sha256(idsBytes)
  if (hashes[m.queryIdsFile] !== m.queryIdsFileSha256)
    return { status: 'env_failure', reason: 'ENV_SHA256_MISMATCH: query id list' }
  const ids = JSON.parse(idsBytes.toString('utf8')) as string[]
  const corpus = jsonl<{ _id: string; title?: string; text?: string }>(
    bytes['corpus.jsonl'] ?? Buffer.alloc(0),
  ).map((d) => ({
    id: String(d._id),
    title: String(d.title ?? ''),
    text: String(d.text ?? ''),
  }))
  if (corpus.length !== m.corpusDocs) return { status: 'env_failure', reason: 'ENV_CORPUS_SIZE' }
  const text = new Map(
    jsonl<{ _id: string; text: string }>(bytes['queries.jsonl'] ?? Buffer.alloc(0)).map((q) => [
      String(q._id),
      q.text,
    ]),
  )
  const missing = ids.filter((id) => !text.has(id))
  if (missing.length) return { status: 'env_failure', reason: `ENV_QUERY_MISSING: ${missing.join(',')}` }
  return {
    status: 'ok',
    corpus,
    queries: ids.map((id) => ({ id, text: text.get(id) ?? '' })),
    qrels: bytes['qrels/test.tsv'] ?? Buffer.alloc(0),
    hashes,
  }
}

/** Build once, run every query once untimed (warm-up), then once timed. */
export function timed(
  queries: readonly Query[],
  run: (q: Query) => string[],
): Pick<ArmRun, 'rankings' | 'p50LatencyMs' | 'p95LatencyMs'> {
  for (const q of queries) run(q)
  const latencies: number[] = []
  const rankings: Record<string, string[]> = {}
  for (const q of queries) {
    const t0 = performance.now()
    rankings[q.id] = run(q)
    latencies.push(performance.now() - t0)
  }
  return { rankings, p50LatencyMs: percentile(latencies, 0.5), p95LatencyMs: percentile(latencies, 0.95) }
}

const TOP = 20

/** Arm R: the #20/#21 report's A2 — bare FTS5 unicode61, OR query, top 20 (run-scifact.ts on the jev-eval branch). */
function toFtsOrQuery(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9一-鿿]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 16)
  if (tokens.length === 0) return ''
  return tokens.map((t) => `"${t.replaceAll('"', '')}"`).join(' OR ')
}

export function armR(corpus: readonly Doc[], queries: readonly Query[]): ArmRun {
  const tmp = freshDir('r')
  const path = join(tmp.dir, 'scifact-fts.db')
  const db = new DatabaseSync(path)
  try {
    const t0 = performance.now()
    db.exec(`
      CREATE TABLE docs (rowid INTEGER PRIMARY KEY, doc_id TEXT UNIQUE NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL);
      CREATE VIRTUAL TABLE docs_fts USING fts5(title, body, content='docs', content_rowid='rowid', tokenize='unicode61');
    `)
    const insDoc = db.prepare('INSERT INTO docs(doc_id, title, body) VALUES (?, ?, ?)')
    const insFts = db.prepare('INSERT INTO docs_fts(rowid, title, body) VALUES (?, ?, ?)')
    db.exec('BEGIN')
    for (const doc of corpus) {
      const r = insDoc.run(doc.id, doc.title, doc.text)
      insFts.run(Number(r.lastInsertRowid), doc.title, doc.text)
    }
    db.exec('COMMIT')
    const buildMs = round(performance.now() - t0, 1)
    const stmt = db.prepare(`SELECT d.doc_id FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
      WHERE docs_fts MATCH ? ORDER BY bm25(docs_fts) ASC LIMIT ${TOP}`)
    const result = timed(queries, (q) => {
      const match = toFtsOrQuery(q.text)
      return match ? (stmt.all(match) as { doc_id: string }[]).map((r) => r.doc_id) : []
    })
    return {
      status: 'ok',
      note: 'bare SQLite FTS5 unicode61 on (title, body), OR of up to 16 tokens, bm25, top 20 — #20/#21 arm A2',
      buildMs,
      diskBytes: statSync(path).size,
      ...result,
    }
  } finally {
    db.close()
    tmp.dispose()
  }
}

/** Which built-in technical aliases a query triggers, by the same test buildQuery uses (query.ts:27-31). */
export function aliasTriggers(input: string, aliases: lexical.AliasMap = lexical.technicalAliases): string[] {
  const normalized = lexical.normalize(input.slice(0, 4096))
  const { english, words } = lexical.tokenize(normalized)
  const phrase = ` ${(normalized.match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(' ')} `
  const en = new Set(english)
  return [...aliases.keys()].filter(
    (term) => phrase.includes(` ${term} `) || en.has(term) || words.includes(term),
  )
}

/**
 * Arm A: @agnes/lexical-search as the plan defines it (3.0): one chunk per document, the title in the
 * title column, `rebuildAll` then `search(..., { aggregate: true })`, default aliases, top 20.
 * `noAliases` is the G9 diagnostic: the same with an empty alias map.
 */
export function armA(
  corpus: readonly Doc[],
  queries: readonly Query[],
  variant: 'default' | 'noalias' | 'noporter' = 'default',
): ArmRun {
  const noAliases = variant === 'noalias'
  const tmp = freshDir(`a-${variant}`)
  const path = join(tmp.dir, 'index.sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL')
    const t0 = performance.now()
    lexical.rebuildAll(
      db,
      corpus.map((d) => ({
        doc: d.id,
        title: d.title,
        fingerprint: '',
        chunks: [{ text: d.text, lineStart: 1, lineEnd: 1 }],
      })),
    )
    if (variant === 'noporter') {
      // G7 diagnostic: the same rows, English channel re-indexed with plain unicode61 (as history uses).
      db.exec(`DROP TABLE fts_en; CREATE VIRTUAL TABLE fts_en USING fts5(title, body, tokenize='unicode61')`)
      const en = db.prepare('INSERT INTO fts_en(rowid,title,body) VALUES(?,?,?)')
      const titles = new Map(corpus.map((d) => [d.id, d.title]))
      db.exec('BEGIN')
      for (const row of db.prepare('SELECT id, doc, text FROM chunks').all() as {
        id: number
        doc: string
        text: string
      }[])
        en.run(
          row.id,
          lexical.tokenize(titles.get(row.doc) ?? row.doc).english.join(' '),
          lexical.tokenize(row.text).english.join(' '),
        )
      db.exec('COMMIT')
    }
    const buildMs = round(performance.now() - t0, 1)
    const aliases = noAliases ? new Map<string, readonly string[]>() : lexical.technicalAliases
    const result = timed(queries, (q) =>
      lexical
        .search(db, q.text, { aliases, aggregate: true })
        .slice(0, TOP)
        .map((hit) => hit.doc),
    )
    const perQuery = Object.fromEntries(
      queries.map((q) => [q.id, { aliases: noAliases ? [] : aliasTriggers(q.text) }]),
    )
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return {
      status: 'ok',
      note: {
        default:
          'lexical-search kernel (develop search()), one chunk per doc, title column, aggregate, default aliases, top 20',
        noalias: 'as A with an empty alias map (G9 diagnostic)',
        noporter: 'as A with fts_en re-indexed by unicode61 without porter (G7 diagnostic)',
      }[variant],
      buildMs,
      diskBytes: statSync(path).size,
      ...result,
      perQuery,
    }
  } finally {
    db.close()
    tmp.dispose()
  }
}

/**
 * Arm A-mem: the memory-file index code path (readDocuments → chunkView → rebuildAll → search with the
 * memory root's aliases, chunk-level, no title: the title column holds the file path). Each SciFact doc
 * is a topic file `<id>.md` = "# title\n\ntext". The product would refuse this corpus in a real memory
 * (128 files, 1 MiB total at most: store.ts:57, content.ts:54), so files are handed to SearchIndex
 * directly. Chunk hits are folded to documents in rank order, top 20.
 */
export function armAMem(corpus: readonly Doc[], queries: readonly Query[]): ArmRun {
  const tmp = freshDir('a-mem')
  try {
    const protectedRoot = join(tmp.dir, 'memory')
    const root = join(protectedRoot, 'workspaces', 'scifact')
    mkdirSync(root, { recursive: true })
    const meta = new MetaStore(new MemoryStore(protectedRoot, root))
    const index = new SearchIndex(meta)
    try {
      const t0 = performance.now()
      const files: MemoryFile[] = corpus.map((d) => file(`${d.id}.md`, `# ${d.title}\n\n${d.text}\n`))
      const views = new Map(files.map((f) => [f.path, buildIndexView(f, [])]))
      const docs = readDocuments(files, views, FILE_MEMORY_DEFAULTS)
      index.rebuildIndex(docs)
      const buildMs = round(performance.now() - t0, 1)
      const chunks = index.inspectIndexedChunks().length
      const result = timed(queries, (q) => {
        const seen = new Set<string>()
        const out: string[] = []
        for (const hit of index.queryIndex(q.text)) {
          const id = hit.doc.replace(/\.md$/, '')
          if (seen.has(id)) continue
          seen.add(id)
          out.push(id)
          if (out.length === TOP) break
        }
        return out
      })
      return {
        status: 'ok',
        note: 'memory-file SearchIndex path (paragraph chunks <=600 chars, title column = file path), docs folded from chunk hits, top 20',
        buildMs,
        diskBytes: statSync(meta.pathOf('index.sqlite')).size,
        ...result,
        extra: { indexedFiles: docs.length, skippedFiles: files.length - docs.length, chunks },
      }
    } finally {
      index.close()
    }
  } finally {
    tmp.dispose()
  }
}

/**
 * Arm A-hist: the history-index recall path (`session_recall`): each doc is one user message in its own
 * session of one workspace; the caller is another session there. unicode61 without porter plus the
 * hand-written English variants (recall.ts:21-62). Event text is capped at 4,000 chars (text.ts:4).
 */
export function armAHist(corpus: readonly Doc[], queries: readonly Query[]): ArmRun {
  const tmp = freshDir('a-hist')
  const workspace = '/eval/scifact'
  try {
    const book = openLedger(tmp.dir)
    const sessions = new Map<string, string>()
    book.bulk(() => {
      for (const d of corpus) {
        const key = `doc-${d.id}`
        sessions.set(key, d.id)
        book.session(key, { workspace })
        book.say(key, `${d.title}\n${d.text}`)
      }
      book.session('asker', { workspace })
    })
    book.close()
    const recaller = historyRecaller(tmp.dir)
    try {
      const t0 = performance.now()
      recaller.sync()
      for (let i = 0; i < 200 && recaller.recall({ session: 'asker', workspace }, 'warm').partial; i++)
        recaller.sync()
      const buildMs = round(performance.now() - t0, 1)
      const errors: Record<string, string> = {}
      const result = timed(queries, (q) => {
        try {
          const page = recaller.recall({ session: 'asker', workspace }, q.text, TOP)
          const ids = page.items.map((item) => sessions.get(item.sessionId) ?? '').filter(Boolean)
          return [...new Set(ids)]
        } catch (error) {
          errors[q.id] = (error as { code?: string }).code ?? String(error)
          return []
        }
      })
      return {
        status: 'ok',
        note: 'history-index recall path (session_recall): unicode61 + hand-written English variants, top 20',
        buildMs,
        diskBytes: statSync(recaller.indexPath).size,
        ...result,
        extra: { queryErrors: errors },
      }
    } finally {
      recaller.close()
    }
  } finally {
    tmp.dispose()
  }
}

type SourceIndexLike = {
  upsertAll(inputs: Iterable<Record<string, unknown>>): number
  search(query: string, access: { principal: string }, limit?: number): Array<{ origin: string }>
  close(): void
}

/**
 * Arm B: the fix branch's source index (plan 2.2: `openSourceIndex` exported from @agnes/lexical-search).
 * On a commit without it the arm is reported unavailable, not scored. Docs are imported as `web`
 * snapshots so no original file is checked on hit; principal null, so every caller sees them.
 */
export async function armB(corpus: readonly Doc[], queries: readonly Query[]): Promise<ArmRun> {
  const open = (lexical as unknown as { openSourceIndex?: (path: string) => SourceIndexLike }).openSourceIndex
  if (typeof open !== 'function')
    return {
      status: 'unavailable',
      note: 'openSourceIndex is not exported by @agnes/lexical-search on this commit',
      rankings: {},
    }
  const tmp = freshDir('b')
  const path = join(tmp.dir, 'sources.sqlite')
  const index = open(path)
  try {
    const origin = (id: string) => `https://scifact.invalid/doc/${id}`
    const t0 = performance.now()
    index.upsertAll(
      corpus.map((d) => ({
        kind: 'web',
        origin: origin(d.id),
        title: d.title,
        text: d.text,
        principal: null,
        capturedAt: '2026-12-05T00:00:00.000Z',
      })),
    )
    const buildMs = round(performance.now() - t0, 1)
    const result = timed(queries, (q) => {
      const seen = new Set<string>()
      const out: string[] = []
      for (const hit of index.search(q.text, { principal: 'eval' }, 200)) {
        const id = hit.origin.slice(origin('').length)
        if (seen.has(id)) continue
        seen.add(id)
        out.push(id)
        if (out.length === TOP) break
      }
      return out
    })
    return {
      status: 'ok',
      note: 'source index (fix branch): chunked import + principal filter, docs folded from hits, top 20',
      buildMs,
      diskBytes: statSync(path).size,
      ...result,
    }
  } finally {
    index.close()
    tmp.dispose()
  }
}
