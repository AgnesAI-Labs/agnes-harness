import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { freshDir, round, sha256, TOOL_ROOT } from './common.js'
import { historyRecaller, openLedger } from './history.js'
import { openMemoryFixture } from './memory.js'

type Corpus = {
  version: string
  memory: Record<string, string>
  history: Array<{ session: string; title: string; events: Array<[string, string]> }>
}
type Item = {
  id: string
  set: 'main' | 'g7' | 'g8' | 'g9'
  query: string
  source: 'memory' | 'history'
  path?: string
  contains?: string
  session?: string
  tags: string[]
  boundary?: boolean
}
/** One returned result, for reading the top 10 of a main-set query by hand. */
export type ZhHit = {
  rank: number
  path?: string
  lines?: string
  session?: string
  seq?: number
  text: string
}
export type ZhRow = Item & {
  rank: number | null
  top: string[]
  /** Main set only: the top 10 as returned, text cut to 200 characters. */
  top10?: ZhHit[]
  error?: string
  partial?: boolean
}

export const WORKSPACE = '/work/zh'
const LIMIT = 10
const SNIPPET = 200
const cut = (text: string) => [...text].slice(0, SNIPPET).join('')

export function loadZh() {
  const corpusBytes = readFileSync(join(TOOL_ROOT, 'manifests', 'zh-corpus.json'))
  const queryBytes = readFileSync(join(TOOL_ROOT, 'manifests', 'zh-queries.jsonl'))
  return {
    corpus: JSON.parse(corpusBytes.toString('utf8')) as Corpus,
    items: queryBytes
      .toString('utf8')
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Item),
    hashes: { 'zh-corpus.json': sha256(corpusBytes), 'zh-queries.jsonl': sha256(queryBytes) },
  }
}

/** Seed the corpus's history sessions into a ledger at `dataDir`, plus the asking session. */
export function seedHistory(dataDir: string, corpus: Corpus) {
  const book = openLedger(dataDir)
  for (const s of corpus.history) {
    book.session(s.session, { workspace: WORKSPACE, principal: 'owner-a', title: s.title })
    for (const [role, text] of s.events) {
      if (role === 'user') book.say(s.session, text)
      else book.reply(s.session, text)
    }
  }
  book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
  book.say('asker', '我想找之前的讨论')
  return book
}

const metrics = (rows: readonly ZhRow[]) => {
  const n = rows.length
  const hit = (k: number) => rows.filter((r) => r.rank !== null && r.rank <= k).length
  return {
    n,
    hit1: hit(1),
    hit5: hit(5),
    hit10: hit(10),
    mrr10: n ? round(rows.reduce((sum, r) => sum + (r.rank ? 1 / r.rank : 0), 0) / n) : 0,
  }
}

/**
 * The Chinese set through the product recall paths: memory via the memory tool port (written in turn 1,
 * recalled in turn 2, limit 10, 16 KiB), history via session_recall's sync-then-recall from 'asker'.
 */
export async function runChinese() {
  const { corpus, items, hashes } = loadZh()
  const tmp = freshDir('zh')
  const rows: ZhRow[] = []
  try {
    const memory = await openMemoryFixture(join(tmp.dir, 'home'), join(tmp.dir, 'ws'))
    for (const [name, content] of Object.entries(corpus.memory))
      await memory.port(1).write(memory.pathOf(name), content)
    seedHistory(join(tmp.dir, 'ledger'), corpus).close()
    const history = historyRecaller(join(tmp.dir, 'ledger'))
    try {
      for (const item of items) {
        if (item.source === 'memory') {
          const result = await memory.recall(2, item.query, { limit: LIMIT, maxBytes: 16384 })
          const at = result.hits.findIndex(
            (h) => h.path === item.path && h.text.includes(item.contains ?? ''),
          )
          rows.push({
            ...item,
            rank: at < 0 ? null : at + 1,
            top: result.hits.slice(0, 5).map((h) => `${h.path}:${h.lineStart} ${h.text.slice(0, 40)}`),
            ...(item.set === 'main'
              ? {
                  top10: result.hits.slice(0, LIMIT).map((h, i) => ({
                    rank: i + 1,
                    path: h.path,
                    lines: `${h.lineStart}-${h.lineEnd}`,
                    text: cut(h.text),
                  })),
                }
              : {}),
          })
        } else {
          try {
            const page = history.recall({ session: 'asker', workspace: WORKSPACE }, item.query, LIMIT)
            const at = page.items.findIndex((h) => h.sessionId === item.session)
            rows.push({
              ...item,
              rank: at < 0 ? null : at + 1,
              top: page.items.slice(0, 5).map((h) => `${h.sessionId}#${h.seq} ${h.snippet.slice(0, 40)}`),
              ...(item.set === 'main'
                ? {
                    top10: page.items.slice(0, LIMIT).map((h, i) => ({
                      rank: i + 1,
                      session: h.sessionId,
                      seq: h.seq,
                      text: cut(h.snippet),
                    })),
                  }
                : {}),
              ...(page.partial ? { partial: true } : {}),
            })
          } catch (error) {
            rows.push({
              ...item,
              rank: null,
              top: [],
              error: (error as { code?: string }).code ?? String(error),
            })
          }
        }
      }
    } finally {
      history.close()
      await memory.close()
    }
  } finally {
    tmp.dispose()
  }
  const main = rows.filter((r) => r.set === 'main')
  const regular = main.filter((r) => !r.boundary)
  const summary = {
    corpus: corpus.version,
    hashes,
    main: metrics(main),
    regular: metrics(regular),
    regularMemory: metrics(regular.filter((r) => r.source === 'memory')),
    regularHistory: metrics(regular.filter((r) => r.source === 'history')),
    boundary: main.filter((r) => r.boundary).map((r) => ({ id: r.id, rank: r.rank })),
    gate: { regularHit5: metrics(regular).hit5, of: regular.length, need: regular.length - 2 },
    byTag: Object.fromEntries(
      [...new Set(main.flatMap((r) => r.tags))].map((tag) => [
        tag,
        metrics(main.filter((r) => r.tags.includes(tag))),
      ]),
    ),
    probes: Object.fromEntries(
      (['g7', 'g8', 'g9'] as const).map((set) => [
        set,
        rows.filter((r) => r.set === set).map((r) => ({ id: r.id, query: r.query, rank: r.rank })),
      ]),
    ),
  }
  return { summary, rows }
}
