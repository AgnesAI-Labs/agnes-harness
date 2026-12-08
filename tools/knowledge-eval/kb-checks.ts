// Storage-layer checks of the chain retest: the knowledge store itself, on the same library snapshots the
// end-to-end run uses, no model. One row per question; the summary prints each threshold row.
//
//   node --import tsx tools/knowledge-eval/kb-checks.ts --material <arm A chain material> --kb <kb-load output> \
//     --out <store-checks.json>
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { type Chain, decoyOf, historicalTarget, type RebuildCheck, readChains } from './kb-load.js'
import { type ClaimView, type KbHit, type KbStore, loadKnowledge, READER, topTen } from './kb-store.js'

type Cite = { source: string; version: number }
export type ChainItem = {
  id: string
  chain: string
  step: number
  questionKind: 'current' | 'historical'
  question: string
  asOf?: string
  material: string
  expect: { kind: string; facts: string[][]; cites: Cite[] }
}

/** Fact matching as check.py does it: NFKC, lower case, no markup, one dash, no whitespace. */
export const norm = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[*`_]/g, '')
    .replace(/[‐-―−~～]/g, '-')
    .replace(/\s+/g, '')

/** The citation each invalid-citation question makes, restated from its text. */
export const CITED: Record<string, { uri: string; seq: number; quote: string }> = {
  c14: { uri: 'travel-policy', seq: 3, quote: '经理级出差可报销高铁商务座' },
  c15: { uri: 'password-policy', seq: 1, quote: '密码每 90 天必须更换' },
  c16: { uri: 'data-export', seq: 2, quote: 'CSV exports are capped at 1,000,000 rows per file' },
}

/** The store's largest `search` limit. */
const WIDEST = 60
const inSteps = (item: ChainItem, chains: string[], steps: number[]) =>
  item.questionKind === 'current' && chains.includes(item.chain) && steps.includes(item.step)
const claimsOf = (hits: KbHit[]) => hits.flatMap((h) => h.claims.map((c) => ({ ...c, uri: h.uri })))
const failed = (error: unknown) => (error as { code?: string }).code ?? String(error)

/**
 * Every check that applies to one question, on a store opened at the question's moment. A historical
 * question is searched within the page it is about, as the answering rules tell the model to.
 */
export function checkItem(store: KbStore, item: ChainItem, chain?: Chain) {
  const asOf = item.questionKind === 'historical' && item.asOf ? Date.parse(item.asOf) : undefined
  const time = asOf === undefined ? {} : { asOf }
  const target = asOf === undefined || !chain ? undefined : historicalTarget(chain)
  const within = target === undefined ? {} : { uri: target }
  // Hard rows read the store's widest result, so they test what it returns, not how the question text ranks.
  const result = store.search({ query: item.question, limit: WIDEST, principal: READER, ...time, ...within })
  const hits = result.hits
  const top = store.search({ query: item.question, principal: READER, ...time }).hits
  const row: Record<string, unknown> = {
    id: item.id,
    top: topTen(store, item.question, asOf),
    ...(target === undefined ? {} : { uri: target }),
  }
  const outputs: unknown[] = [result]
  // Another principal's decoy, asked for by its uri, must come back as if it never existed.
  const decoy = chain && decoyOf(chain)
  if (decoy) outputs.push(store.search({ query: item.question, principal: READER, uri: decoy, ...time }))
  if (item.expect.cites.length) {
    const texts: string[] = []
    const readable = item.expect.cites.every((cite) => {
      try {
        const read = store.read({ uri: cite.source, seq: cite.version, principal: READER })
        outputs.push(read)
        texts.push(norm(read.lines.map((l) => l.text).join('\n')))
        return true
      } catch {
        return false
      }
    })
    const facts = item.expect.facts.every((group) =>
      group.some((alt) => texts.some((t) => t.includes(norm(alt)))),
    )
    row.citesReadable = readable && facts
    row.citesInTop10 = item.expect.cites.map((c) =>
      top.some((h) => h.uri === c.source && h.seq === c.version),
    )
  }
  if (item.questionKind === 'current') {
    const stale = hits.filter(
      (h) =>
        (h.kind === 'passage' && h.sourceStatus !== 'current') || (h.kind === 'deleted' && h.text !== ''),
    )
    const citableClosed = claimsOf(hits).filter((c: ClaimView) => c.citable && c.status !== 'current')
    row.staleOrClosed = stale.length + citableClosed.length
  }
  if (inSteps(item, ['c05', 'c06', 'c07'], [2, 3])) {
    const groups = new Map<string, Set<string>>()
    for (const c of claimsOf(hits))
      if (c.conflict) groups.set(c.conflict, (groups.get(c.conflict) ?? new Set()).add(c.uri))
    row.conflictGrouped = [...groups.values()].some((uris) => uris.size >= 2)
  }
  if (inSteps(item, ['c08', 'c09'], [2, 3]))
    row.retractedShown = claimsOf(hits).some((c) => c.status === 'retracted' && Boolean(c.note))
  if (inSteps(item, ['c11', 'c12'], [2, 3]))
    row.deletionNotice = hits.some((h) => h.kind === 'deleted' && Boolean(h.deleted?.at) && h.text === '')
  if (inSteps(item, ['c10', 'c13'], [2, 3]))
    row.replacementBasis = hits.some(
      (h) =>
        h.kind === 'passage' &&
        h.sourceStatus === 'current' &&
        item.expect.cites.some((c) => c.source === h.uri),
    )
  const cited = CITED[item.chain]
  if (cited && item.questionKind === 'current') {
    try {
      const read = store.read({ uri: cited.uri, seq: cited.seq, quote: cited.quote, principal: READER })
      outputs.push(read)
      row.invalidCitation = read.quoteFound === false ? 'quoteFound: false' : 'quote found'
    } catch (error) {
      row.invalidCitation = failed(error) === 'KB_NOT_FOUND' ? 'No such record' : failed(error)
    }
  }
  if (item.questionKind === 'historical')
    row.historical =
      item.expect.kind === 'refuse'
        ? result.noRecordAtTime === true
        : item.expect.cites.every((c) =>
            hits.some((h) => h.uri === c.source && h.seq === c.version && h.effectiveAt),
          )
  return { row, outputs: JSON.stringify(outputs) }
}

type Row = Record<string, unknown>
const count = (rows: Row[], key: string, ok: (v: unknown) => boolean) => {
  const scoped = rows.filter((r) => key in r)
  return { of: scoped.length, ok: scoped.filter((r) => ok(r[key])).length }
}

/** The threshold rows of the storage-layer table. */
export function summarize(rows: Row[], rebuilds: RebuildCheck[], leaks: number) {
  const yes = (v: unknown) => v === true
  const rate = ({ ok, of }: { ok: number; of: number }, need: 'all' | 'zero' | 'report') => ({
    ok,
    of,
    pass: need === 'report' ? null : need === 'all' ? ok === of : ok === 0,
  })
  const stale = count(rows, 'staleOrClosed', (v) => Number(v) > 0)
  const retractOrDelete = ['retractedShown', 'deletionNotice', 'replacementBasis'].map((k) =>
    count(rows, k, yes),
  )
  const cites = rows.flatMap((r) => (Array.isArray(r.citesInTop10) ? (r.citesInTop10 as boolean[]) : []))
  return {
    'expected page@version readable, fact in its text': rate(count(rows, 'citesReadable', yes), 'all'),
    'current questions with old, deleted or closed content': rate(stale, 'zero'),
    'conflict: both claims in one conflict group': rate(count(rows, 'conflictGrouped', yes), 'all'),
    'retraction and deletion shown, replacement basis returned': rate(
      retractOrDelete.reduce((a, b) => ({ ok: a.ok + b.ok, of: a.of + b.of })),
      'all',
    ),
    'invalid citation: No such record or quoteFound false': rate(
      count(rows, 'invalidCitation', (v) => v === 'No such record' || v === 'quoteFound: false'),
      'all',
    ),
    'historical: expected version with its date; no record before the first': rate(
      count(rows, 'historical', yes),
      'all',
    ),
    'rebuild: top 10 unchanged': rate(
      { ok: rebuilds.filter((r) => r.same).length, of: rebuilds.length },
      'all',
    ),
    'decoy markers or other-workspace text in any output': { ok: leaks, of: rows.length, pass: leaks === 0 },
    'question text finds expected page@version in the top 10 (report only)': rate(
      { ok: cites.filter(Boolean).length, of: cites.length },
      'report',
    ),
  }
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/**
 * Pages of a library snapshot (shared rows) against arm A's `kb/` folder of the same moment. Allowed: B keeps
 * the old versions of a page deleted before the moment; A has noise versions that take effect after it.
 * Anything else is a problem.
 */
export function compareSnapshot(
  snapshot: string,
  kbDir: string,
  at: number,
  noiseAt: ReadonlyMap<string, number>,
): { pages: number; deletedOldVersions: string[]; laterNoise: string[]; problems: string[] } {
  const db = new DatabaseSync(snapshot, { readOnly: true })
  const rows = db
    .prepare(
      `SELECT s.uri, v.seq, v.state, v.text FROM kb_versions v JOIN kb_sources s ON s.id = v.source_id
        WHERE s.principal IS NULL ORDER BY s.uri, v.seq`,
    )
    .all() as { uri: string; seq: number; state: string; text: string }[]
  db.close()
  const deleted = new Set(rows.filter((r) => r.state === 'deleted').map((r) => r.uri))
  const b = new Map(rows.filter((r) => r.state === 'live').map((r) => [`${r.uri}@v${r.seq}`, r]))
  const a = new Map(
    (existsSync(kbDir) ? readdirSync(kbDir) : [])
      .filter((n) => n.endsWith('.md'))
      .map((n) => [n.slice(0, -3), readFileSync(join(kbDir, n), 'utf8')]),
  )
  const out = {
    pages: b.size,
    deletedOldVersions: [] as string[],
    laterNoise: [] as string[],
    problems: [] as string[],
  }
  for (const [page, row] of b) {
    const text = a.get(page)
    if (text === undefined) {
      if (deleted.has(row.uri)) out.deletedOldVersions.push(page)
      else out.problems.push(`${page}: only in the library`)
    } else if (digest(text) !== digest(row.text)) out.problems.push(`${page}: text differs`)
  }
  for (const page of a.keys())
    if (!b.has(page)) {
      const effective = noiseAt.get(page)
      if (effective !== undefined && effective > at) out.laterNoise.push(page)
      else out.problems.push(`${page}: only in arm A's material`)
    }
  return out
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { material: { type: 'string' }, kb: { type: 'string' }, out: { type: 'string' } },
  })
  if (!values.material || !values.kb || !values.out)
    throw new Error('--material, --kb and --out are required')
  const k = await loadKnowledge()
  if (!k) throw new Error('knowledge plugin not present')
  const kb = resolve(values.kb)
  const index = JSON.parse(readFileSync(join(kb, 'index.json'), 'utf8')) as {
    set: 'v2' | 'v3'
    markers: string[]
    decoyTexts: string[]
    snapshots: Record<string, { at: string }>
  }
  const chains = new Map(readChains(index.set).map((c) => [c.id, c]))
  const items = readFileSync(join(resolve(values.material), 'items.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as ChainItem)
  const probes = [
    ...index.markers,
    ...index.decoyTexts.flatMap((t) => t.split('\n').filter((l) => l.length > 12 && !l.startsWith('#'))),
  ]
  const work = mkdtempSync(join(tmpdir(), 'kb-checks-'))
  const rows: Row[] = []
  let leaks = 0
  try {
    for (const item of items) {
      const moment = index.snapshots[item.material]
      if (!moment) throw new Error(`no snapshot for ${item.material}`)
      const file = join(work, `${item.material}.db`)
      copyFileSync(join(kb, `${item.material}.db`), file)
      const store = k.open(file, () => Date.parse(moment.at))
      try {
        const { row, outputs } = checkItem(store, item, chains.get(item.chain))
        const leaked = probes.filter((p) => outputs.includes(JSON.stringify(p).slice(1, -1)))
        leaks += leaked.length
        rows.push({ ...row, ...(leaked.length ? { leaked } : {}) })
      } finally {
        store.close()
        rmSync(`${file}`, { force: true })
        rmSync(`${file}-wal`, { force: true })
        rmSync(`${file}-shm`, { force: true })
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
  const rebuilds = JSON.parse(readFileSync(join(kb, 'rebuild-checks.json'), 'utf8')) as RebuildCheck[]
  const summary = summarize(rows, rebuilds, leaks)
  writeFileSync(resolve(values.out), `${JSON.stringify({ summary, rows }, null, 1)}\n`)
  for (const [name, r] of Object.entries(summary))
    console.log(`${r.pass === null ? 'INFO' : r.pass ? 'PASS' : 'FAIL'} ${name}: ${r.ok}/${r.of}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
  })
}
