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
  /** The weekly 100-query set; its first 50 ids are `queryIdsFile`. */
  queryIds100File: string
  queryIds100FileSha256: string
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
  /** Timed calls behind p50/p95: one warm-up pass, then every query `REPEATS` times. */
  samples?: number
  unstable?: string[]
  rankings: Record<string, string[]>
  /** Ranking depth kept per query when it is not the default 20 (Recall@100 needs 100). */
  depth?: number
  /** Size of the text the product path hands the model for one query (see `returnedSize`). */
  returned?: Returned
  /** Incremental update after the build: changed documents and the time to make them searchable. */
  update?: { docs: number; totalMs: number; perDocMs: number; how: string }
  perQuery?: Record<string, unknown>
  extra?: Record<string, unknown>
}

export type Returned = {
  /** Results per query, the product tool's default where there is one. */
  k: number
  unit: string
  queries: number
  charsMean: number
  charsP95: number
  charsMax: number
  /** Estimated tokens: characters / 4 (the corpus is English prose). */
  tokensEstMean: number
}

/** Characters returned per query for `k` results; tokens estimated as characters / 4. */
export function returnedSize(k: number, unit: string, perQuery: readonly number[]): Returned {
  const mean = perQuery.length ? perQuery.reduce((a, b) => a + b, 0) / perQuery.length : 0
  return {
    k,
    unit,
    queries: perQuery.length,
    charsMean: round(mean, 1),
    charsP95: percentile(perQuery, 0.95),
    charsMax: perQuery.length ? Math.max(...perQuery) : 0,
    tokensEstMean: Math.round(mean / 4),
  }
}

/** The documents the update step changes: the first ten by number, each with one sentence appended. */
export const UPDATED = ' This abstract was updated.'
export const updatedIds = (corpus: readonly Doc[]) =>
  corpus
    .map((d) => d.id)
    .sort((a, b) => Number(a) - Number(b))
    .slice(0, 10)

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
  | {
      status: 'ok'
      corpus: Doc[]
      queries: Query[]
      /** Every query of the test split (qrels/test.tsv), in id order: the memory path runs all of them. */
      testQueries: Query[]
      /** The weekly 100-query set (first 100 test queries by number). */
      queries100: Query[]
      qrels: Buffer
      hashes: Record<string, string>
    }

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
  const ids100Bytes = readFileSync(join(TOOL_ROOT, m.queryIds100File))
  hashes[m.queryIds100File] = sha256(ids100Bytes)
  if (hashes[m.queryIds100File] !== m.queryIds100FileSha256)
    return { status: 'env_failure', reason: 'ENV_SHA256_MISMATCH: 100-query id list' }
  const ids100 = JSON.parse(ids100Bytes.toString('utf8')) as string[]
  if (ids100.slice(0, ids.length).join() !== ids.join())
    return { status: 'env_failure', reason: 'ENV_QUERY_LIST: the 100-query list must start with the 50' }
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
  const missing = ids100.filter((id) => !text.has(id))
  if (missing.length) return { status: 'env_failure', reason: `ENV_QUERY_MISSING: ${missing.join(',')}` }
  const qrels = bytes['qrels/test.tsv'] ?? Buffer.alloc(0)
  const testIds = [
    ...new Set(
      qrels
        .toString('utf8')
        .split('\n')
        .slice(1)
        .map((line) => line.split('\t')[0]?.trim() ?? '')
        .filter(Boolean),
    ),
  ].sort((a, b) => Number(a) - Number(b))
  const absent = testIds.filter((id) => !text.has(id))
  if (absent.length) return { status: 'env_failure', reason: `ENV_QUERY_MISSING: ${absent.join(',')}` }
  return {
    status: 'ok',
    corpus,
    queries: ids.map((id) => ({ id, text: text.get(id) ?? '' })),
    testQueries: testIds.map((id) => ({ id, text: text.get(id) ?? '' })),
    queries100: ids100.map((id) => ({ id, text: text.get(id) ?? '' })),
    qrels,
    hashes,
  }
}

export const REPEATS = 20

/** One untimed pass over the queries (warm-up), then the whole set `REPEATS` times; p50/p95 over all samples. */
export function samples<T>(queries: readonly T[], run: (q: T) => unknown): number[] {
  for (const q of queries) run(q)
  const latencies: number[] = []
  for (let r = 0; r < REPEATS; r++)
    for (const q of queries) {
      const t0 = performance.now()
      run(q)
      latencies.push(performance.now() - t0)
    }
  return latencies
}

/**
 * Rankings from the warm-up pass, then timings as `samples`. A ranking that changes between passes is
 * reported in `unstable` (retrieval is deterministic, so this stays empty).
 */
export function timed(
  queries: readonly Query[],
  run: (q: Query) => string[],
): Pick<ArmRun, 'rankings' | 'p50LatencyMs' | 'p95LatencyMs' | 'samples' | 'unstable'> {
  const rankings: Record<string, string[]> = {}
  for (const q of queries) rankings[q.id] = run(q)
  const unstable = new Set<string>()
  const latencies = samples(queries, (q) => {
    if (JSON.stringify(run(q)) !== JSON.stringify(rankings[q.id])) unstable.add(q.id)
  })
  return {
    rankings,
    p50LatencyMs: percentile(latencies, 0.5),
    p95LatencyMs: percentile(latencies, 0.95),
    samples: latencies.length,
    ...(unstable.size ? { unstable: [...unstable] } : {}),
  }
}

const TOP = 20
/** Ranking depth of the 100-query arms, for Recall@100. */
export const DEEP = 100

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

export function armR(corpus: readonly Doc[], queries: readonly Query[], top = TOP): ArmRun {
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
      WHERE docs_fts MATCH ? ORDER BY bm25(docs_fts) ASC LIMIT ${top}`)
    const result = timed(queries, (q) => {
      const match = toFtsOrQuery(q.text)
      return match ? (stmt.all(match) as { doc_id: string }[]).map((r) => r.doc_id) : []
    })
    return {
      status: 'ok',
      note: `bare SQLite FTS5 unicode61 on (title, body), OR of up to 16 tokens, bm25, top ${top} — #20/#21 arm A2`,
      buildMs,
      diskBytes: statSync(path).size,
      ...result,
      ...(top === TOP ? {} : { depth: top }),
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
  /** Receives every `search()` hit of every query (all fields, not only the top 20 docs). */
  full?: (rows: { query: string; hits: unknown[] }[]) => void,
  top = TOP,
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
        .slice(0, top)
        .map((hit) => hit.doc),
    )
    full?.(
      queries.map((q) => ({ query: q.id, hits: lexical.search(db, q.text, { aliases, aggregate: true }) })),
    )
    const perQuery = Object.fromEntries(
      queries.map((q) => [q.id, { aliases: noAliases ? [] : aliasTriggers(q.text) }]),
    )
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const diskBytes = statSync(path).size
    // The plain 50-query arm also records the returned text and an incremental update, after every
    // ranking and the size above are taken, so neither changes.
    const measured = variant === 'default' && top === TOP
    const returned = measured
      ? returnedSize(
          10,
          'chunk text of the top 10 documents (kernel search(), aggregate); no product tool calls the kernel directly',
          queries.map((q) =>
            lexical
              .search(db, q.text, { aliases, aggregate: true })
              .slice(0, 10)
              .reduce((n, hit) => n + hit.text.length, 0),
          ),
        )
      : undefined
    let update: ArmRun['update']
    if (measured) {
      const byId = new Map(corpus.map((d) => [d.id, d]))
      const ids = updatedIds(corpus)
      const t1 = performance.now()
      for (const id of ids) {
        const d = byId.get(id) as Doc
        lexical.upsertDoc(db, {
          doc: d.id,
          title: d.title,
          fingerprint: 'updated',
          chunks: [{ text: d.text + UPDATED, lineStart: 1, lineEnd: 1 }],
        })
      }
      const totalMs = round(performance.now() - t1, 1)
      update = {
        docs: ids.length,
        totalMs,
        perDocMs: round(totalMs / ids.length, 2),
        how: 'upsertDoc per changed document',
      }
    }
    return {
      status: 'ok',
      note: {
        default: `lexical-search kernel (develop search()), one chunk per doc, title column, aggregate, default aliases, top ${top}`,
        noalias: 'as A with an empty alias map (G9 diagnostic)',
        noporter: 'as A with fts_en re-indexed by unicode61 without porter (G7 diagnostic)',
      }[variant],
      buildMs,
      diskBytes,
      ...result,
      ...(top === TOP ? {} : { depth: top }),
      ...(returned ? { returned } : {}),
      ...(update ? { update } : {}),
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
export function armAMem(
  corpus: readonly Doc[],
  queries: readonly Query[],
  top = TOP,
  measure = false,
): ArmRun {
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
          if (out.length === top) break
        }
        return out
      })
      const diskBytes = statSync(meta.pathOf('index.sqlite')).size
      let returned: Returned | undefined
      let update: ArmRun['update']
      if (measure) {
        // memory_recall's defaults: 8 hits, 6,144 bytes, cut by the product's fitHits (memory-file recall.ts).
        returned = returnedSize(
          8,
          'chunk text of memory_recall hits at its defaults (8 hits, 6,144 bytes, fitHits)',
          queries.map((q) =>
            lexical
              .fitHits(index.queryIndex(q.text), 8, 6144)
              .hits.reduce((n, hit) => n + hit.text.length, 0),
          ),
        )
        const changed = new Set(updatedIds(corpus))
        const files2: MemoryFile[] = corpus.map((d) =>
          file(`${d.id}.md`, `# ${d.title}\n\n${d.text}${changed.has(d.id) ? UPDATED : ''}\n`),
        )
        const views2 = new Map(files2.map((f) => [f.path, buildIndexView(f, [])]))
        const docs2 = readDocuments(files2, views2, FILE_MEMORY_DEFAULTS)
        const t1 = performance.now()
        index.committed(docs2)
        const totalMs = round(performance.now() - t1, 1)
        update = {
          docs: changed.size,
          totalMs,
          perDocMs: round(totalMs / changed.size, 2),
          how: 'SearchIndex.committed (compares every file fingerprint, re-indexes the changed ones)',
        }
      }
      return {
        status: 'ok',
        note: `memory-file SearchIndex path (paragraph chunks <=600 chars, title column = file path), docs folded from chunk hits, top ${top}`,
        buildMs,
        diskBytes,
        ...result,
        ...(top === TOP ? {} : { depth: top }),
        ...(returned ? { returned } : {}),
        ...(update ? { update } : {}),
        extra: { indexedFiles: docs.length, skippedFiles: files.length - docs.length, chunks },
      }
    } finally {
      index.close()
    }
  } finally {
    tmp.dispose()
  }
}

/** Ten rare Han characters, each a query of its own. */
export const RARE_CHARS = ['曌', '龘', '爨', '彧', '翀', '犇', '淼', '焱', '垚', '鑫']
const COMMON =
  '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自'
/** Ten queries of eight distinct common Han characters, spaced apart so they form no bigram. */
export const COMMON_EIGHT = Array.from({ length: 10 }, (_, i) =>
  [...COMMON.slice(i * 8, i * 8 + 8)].join(' '),
)

/**
 * Single-character timing on an index with no Han text, so every row is scanned: the two query groups,
 * each with one warm-up pass and `REPEATS` timed passes; hits are counted on the warm-up pass.
 */
function singleCharProbe(run: (query: string) => { items: unknown[] }) {
  const group = (queries: readonly string[]) => {
    let hits = 0
    for (const q of queries) hits += run(q).items.length
    const latencies = samples(queries, run)
    return {
      queries: queries.length,
      hits,
      samples: latencies.length,
      p50LatencyMs: percentile(latencies, 0.5),
      p95LatencyMs: percentile(latencies, 0.95),
    }
  }
  return { rare: group(RARE_CHARS), commonEight: group(COMMON_EIGHT) }
}

/**
 * Arm A-hist: the history-index recall path (`session_recall`): each doc is one user message in its own
 * session of one workspace; the caller is another session there. unicode61 without porter plus the
 * hand-written English variants (recall.ts:21-62). Event text is capped at 4,000 chars (text.ts:4).
 */
export function armAHist(
  corpus: readonly Doc[],
  queries: readonly Query[],
  top = TOP,
  measure = false,
): ArmRun {
  // The history page holds at most 50 items (HISTORY_PAGE_MAX), so a deeper ranking stops at 50.
  const limit = Math.min(top, 50)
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
      const singleChar = measure
        ? singleCharProbe((q) => recaller.recall({ session: 'asker', workspace }, q, TOP))
        : undefined
      const result = timed(queries, (q) => {
        try {
          const page = recaller.recall({ session: 'asker', workspace }, q.text, limit)
          const ids = page.items.map((item) => sessions.get(item.sessionId) ?? '').filter(Boolean)
          return [...new Set(ids)]
        } catch (error) {
          errors[q.id] = (error as { code?: string }).code ?? String(error)
          return []
        }
      })
      const diskBytes = statSync(recaller.indexPath).size
      let returned: Returned | undefined
      let update: ArmRun['update']
      if (measure) {
        returned = returnedSize(
          8,
          'snippets of session_recall items at its default limit (8)',
          queries.map((q) =>
            recaller
              .recall({ session: 'asker', workspace }, q.text, 8)
              .items.reduce((n, item) => n + item.snippet.length, 0),
          ),
        )
        // Ten changed documents arrive as new messages in their sessions; the next recall syncs them in.
        const byId = new Map(corpus.map((d) => [d.id, d]))
        const ids = updatedIds(corpus)
        const more = openLedger(tmp.dir)
        more.bulk(() => {
          for (const id of ids) {
            const d = byId.get(id) as Doc
            more.say(`doc-${id}`, `${d.title}\n${d.text}${UPDATED}`)
          }
        })
        more.close()
        const t1 = performance.now()
        recaller.sync()
        for (let i = 0; i < 200 && recaller.recall({ session: 'asker', workspace }, 'warm').partial; i++)
          recaller.sync()
        const totalMs = round(performance.now() - t1, 1)
        update = {
          docs: ids.length,
          totalMs,
          perDocMs: round(totalMs / ids.length, 2),
          how: 'one new message per changed document, then the sync session_recall runs before a query',
        }
      }
      return {
        status: 'ok',
        note: `history-index recall path (session_recall): unicode61 + hand-written English variants, top ${limit}`,
        buildMs,
        diskBytes,
        ...result,
        ...(top === TOP ? {} : { depth: limit }),
        ...(returned ? { returned } : {}),
        ...(update ? { update } : {}),
        extra: { queryErrors: errors, ...(singleChar ? { singleChar } : {}) },
      }
    } finally {
      recaller.close()
    }
  } finally {
    tmp.dispose()
  }
}
