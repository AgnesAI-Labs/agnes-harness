import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { openMemory } from '../../../packages/memory-file/src/index.js'
import { assertPlannedKeys, requireQueries } from '../lib/env-failures.js'
import { cachePath, external, python } from '../lib/paths.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const scifactDir = () => cachePath('datasets', 'scifact')
const QUERY_IDS_PATH = join(
  REPO_ROOT,
  'tools',
  'prompt-harness-eval',
  'manifests',
  'scifact-50-query-ids.json',
)
const SCORER_PY = join(REPO_ROOT, 'tools', 'prompt-harness-eval', 'scorers', 'score-scifact.py')

interface CorpusDoc {
  id: string
  title: string
  text: string
}

function parseJsonl<T>(bytes: Buffer): T[] {
  return bytes
    .toString('utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T)
}

function toFtsOrQuery(raw: string): string {
  const tokens = raw
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length >= 2)
    .slice(0, 16)
  if (tokens.length === 0) return ''
  return tokens.map((t) => `"${t.replaceAll('"', '')}"`).join(' OR ')
}

function approxTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 3.5)
}

function percentile(arr: number[], q: number): number {
  if (arr.length === 0) return 0
  const s = [...arr].sort((a, b) => a - b)
  return Number((s[Math.min(s.length - 1, Math.floor(s.length * q))] ?? 0).toFixed(3))
}

type FrozenSciFact = {
  corpusSha256: string
  queriesSha256: string
  qrelsTestSha256: string
  queryIds: string[]
}
export function verifySciFact(
  bytes: { corpus: Buffer; queries: Buffer; qrels: Buffer },
  ids: string[],
  frozen: FrozenSciFact,
) {
  if (JSON.stringify(ids) !== JSON.stringify(frozen.queryIds))
    throw new Error('Frozen SciFact query selection changed')
  for (const [name, expected] of [
    ['corpus', frozen.corpusSha256],
    ['queries', frozen.queriesSha256],
    ['qrels', frozen.qrelsTestSha256],
  ] as const)
    if (createHash('sha256').update(bytes[name]).digest('hex') !== expected)
      throw new Error('Frozen SciFact input changed: ' + name)
}
async function runRetrievalPipeline(
  corpusDir: string,
  allIds: string[],
  frozen: FrozenSciFact,
  limit?: number,
) {
  const queryIds = limit ? allIds.slice(0, limit) : allIds
  const corpusPath = join(corpusDir, 'corpus.jsonl')
  const queriesPath = join(corpusDir, 'queries.jsonl')
  if (!existsSync(corpusPath) || !existsSync(queriesPath)) {
    return {
      status: 'env_failure' as const,
      plannedQueries: queryIds.length,
      scoredQueries: 0,
      envFailureCount: queryIds.length,
      reason: `ENV_CORPUS_MISSING: missing ${corpusPath}`,
    }
  }

  const bytes = {
    corpus: readFileSync(corpusPath),
    queries: readFileSync(queriesPath),
    qrels: readFileSync(join(corpusDir, 'qrels', 'test.tsv')),
  }
  verifySciFact(bytes, allIds, frozen)
  const rawCorpus = parseJsonl<{ _id: string; title?: string; text?: string }>(bytes.corpus)
  const corpus: CorpusDoc[] = rawCorpus.map((d) => ({
    id: String(d._id),
    title: String(d.title ?? ''),
    text: String(d.text ?? ''),
  }))
  const rawQueries = parseJsonl<{ _id: string; text: string }>(bytes.queries)
  const qMap = new Map(rawQueries.map((q) => [String(q._id), q.text]))
  const qrelIds = new Set(
    bytes.qrels
      .toString('utf8')
      .trim()
      .split('\n')
      .slice(1)
      .map((line) => line.split('\t')[0]!),
  )
  requireQueries(queryIds, new Set(qMap.keys()), qrelIds)
  const testQueries = queryIds.map((id) => ({ id, text: qMap.get(id) ?? '' }))

  // Arm A1: Current origin/main @agnes/memory-file openMemory() behavior (16KiB/200-line cap, 8KiB prefix, no query retrieval)
  const a1Dir = mkdtempSync(join(tmpdir(), 'agh-phe-sf-a1-'))
  let a1BuildMs = 0
  const a1Rankings: Record<string, string[]> = {}
  let a1TokensSum = 0
  try {
    const t0 = performance.now()
    const m = openMemory({ home: join(a1Dir, 'home'), workspaceRoot: join(a1Dir, 'ws'), sessionKey: 'sf-a1' })
    await m.configure({ mode: 'auto' })
    const lines: string[] = []
    let bytes = 0
    for (const doc of corpus) {
      const line = `[DOC:${doc.id}] ${doc.title.replace(/\s+/g, ' ')}: ${doc.text.replace(/\s+/g, ' ').slice(0, 160)}`
      const add = Buffer.byteLength(line + '\n')
      if (lines.length >= 198 || bytes + add > 15800) break
      lines.push(line)
      bytes += add
    }
    await m.editFile('MEMORY.md', lines.join('\n') + '\n', (await m.readFile('MEMORY.md')).hash)
    const snap = await m.snapshot(1)
    a1BuildMs = Number((performance.now() - t0).toFixed(2))
    const visibleIds = [...(snap?.content.matchAll(/\[DOC:([^\]]+)\]/g) ?? [])].map((x) => x[1]!)
    const snapTokens = approxTokens(snap?.content ?? '')
    for (const q of testQueries) {
      a1Rankings[q.id] = visibleIds
      a1TokensSum += snapTokens
    }
  } finally {
    rmSync(a1Dir, { recursive: true, force: true })
  }

  // Arm A2: SQLite FTS5 unicode61 lexical engine baseline (same engine family as packages/history-index)
  const a2Dir = mkdtempSync(join(tmpdir(), 'agh-phe-sf-a2-'))
  const dbPath = join(a2Dir, 'scifact-fts.db')
  const db = new DatabaseSync(dbPath)
  let a2BuildMs = 0
  let a2DiskBytes = 0
  const a2Latencies: number[] = []
  const a2Rankings: Record<string, string[]> = {}
  let a2TokensSum = 0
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
    a2BuildMs = Number((performance.now() - t0).toFixed(2))
    a2DiskBytes = statSync(dbPath).size

    const searchStmt = db.prepare(`
      SELECT d.doc_id, d.title, d.body, bm25(docs_fts) AS score
      FROM docs_fts JOIN docs d ON d.rowid = docs_fts.rowid
      WHERE docs_fts MATCH ?
      ORDER BY score ASC
      LIMIT 20
    `)
    for (const q of testQueries) {
      const q0 = performance.now()
      const ftsQ = toFtsOrQuery(q.text)
      const rows = ftsQ
        ? (searchStmt.all(ftsQ) as Array<{ doc_id: string; title: string; body: string; score: number }>)
        : []
      a2Latencies.push(performance.now() - q0)
      a2Rankings[q.id] = rows.map((r) => r.doc_id)
      const top5Text = rows
        .slice(0, 5)
        .map((r) => `${r.title}\n${r.body}`)
        .join('\n\n')
      a2TokensSum += approxTokens(top5Text)
    }
  } finally {
    db.close()
    rmSync(a2Dir, { recursive: true, force: true })
  }

  return {
    status: 'ok' as const,
    verifiedQrels: bytes.qrels,
    corpusSize: corpus.length,
    queryCount: testQueries.length,
    a1_memoryFilePrefix: {
      status: 'ok' as const,
      note: 'origin/main @agnes/memory-file openMemory() (empty A1 rankings are a file-memory limitation; no query retrieval API; 16KiB/200-line limit, 8KiB prefix snapshot)',
      buildMs: a1BuildMs,
      avgBodyTokensPerQuery: Math.round(a1TokensSum / testQueries.length),
      rankings: a1Rankings,
    },
    a2_sqliteFts5: {
      status: 'ok' as const,
      note: 'SQLite FTS5 unicode61 lexical baseline across full 5,183-doc corpus',
      buildMs: a2BuildMs,
      diskBytes: a2DiskBytes,
      p50LatencyMs: percentile(a2Latencies, 0.5),
      p95LatencyMs: percentile(a2Latencies, 0.95),
      avgTop5BodyTokensPerQuery: Math.round(a2TokensSum / testQueries.length),
      rankings: a2Rankings,
    },
  }
}

export async function runSciFactEval(outDir: string, limit?: number) {
  mkdirSync(outDir, { recursive: true })
  const allIds = JSON.parse(readFileSync(QUERY_IDS_PATH, 'utf8')) as string[]
  const frozen = JSON.parse(readFileSync(join(dirname(QUERY_IDS_PATH), 'frozen-20-21-v1.json'), 'utf8'))
    .benchmarks.scifact
  const queryIds = limit ? allIds.slice(0, limit) : allIds

  const normal = await runRetrievalPipeline(scifactDir(), allIds, frozen, limit)
  if (normal.status !== 'ok') throw new Error(`Unexpected SciFact failure: ${normal.reason}`)

  for (const [arm, rankings] of [
    ['a1', normal.a1_memoryFilePrefix.rankings],
    ['a2', normal.a2_sqliteFts5.rankings],
  ] as const) {
    const key = (taskId: string) => ({ arm, model: 'non-LLM', benchmark: 'scifact', taskId, rep: 1 })
    assertPlannedKeys(queryIds.map(key), Object.keys(rankings).map(key))
  }
  // TC-21-02: Missing corpus directory fault injection — must return explicit env_failure without silent query deletion
  const missingDir = join(tmpdir(), 'nonexistent-scifact-corpus-tc2102')
  const envInjection = await runRetrievalPipeline(missingDir, allIds, frozen, limit)

  const rawPath = join(outDir, 'scifact-50-raw.json')
  const scoredPath = join(outDir, 'scifact-50.json')
  writeFileSync(
    rawPath,
    `${JSON.stringify(
      {
        corpusSize: normal.corpusSize,
        queryCount: normal.queryCount,
        a1_memoryFilePrefix: normal.a1_memoryFilePrefix,
        a2_sqliteFts5: normal.a2_sqliteFts5,
        envFailureInjectionTest: envInjection,
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  const proc = spawnSync(python(), [SCORER_PY, '--input', rawPath, '--qrels', '-', '--output', scoredPath], {
    encoding: 'utf8',
    input: normal.verifiedQrels,
  })
  if (proc.status !== 0) throw new Error(`score-scifact.py failed: ${proc.stderr || proc.stdout}`)
  console.log('SCIFACT_SCORED:', proc.stdout.trim())
  return JSON.parse(readFileSync(scoredPath, 'utf8'))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outDir = external(process.argv[2])
  const limit = process.argv[3] ? Number(process.argv[3]) : undefined
  await runSciFactEval(outDir, limit)
}
