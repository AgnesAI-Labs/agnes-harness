import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as lexical from '../../../packages/lexical-search/src/index.js'
import { type Check, check, codeOf, freshDir } from './common.js'
import { historyRecaller } from './history.js'
import { loadZh, seedHistory, WORKSPACE } from './zh.js'

/**
 * Complete outputs that must be byte-identical across the two arms, one JSON line per query under
 * `<out>/full/`. `compare.ts` compares the files byte for byte.
 */
export function writeFull(out: string, name: string, rows: readonly unknown[]): void {
  mkdirSync(join(out, 'full'), { recursive: true })
  writeFileSync(join(out, 'full', `${name}.jsonl`), rows.map((row) => `${JSON.stringify(row)}\n`).join(''))
}

/** The Chinese memory corpus as kernel documents, one chunk per paragraph. */
function zhDocuments() {
  const { corpus } = loadZh()
  return Object.entries(corpus.memory).map(([doc, text]) => ({
    doc,
    fingerprint: '',
    chunks: text
      .split('\n\n')
      .map((t, i) => ({ text: t.trim(), lineStart: i * 2 + 1, lineEnd: i * 2 + 1 }))
      .filter((c) => c.text),
  }))
}

/** Queries of more than eight distinct isolated Han characters: no single-character channel, so A = B. */
export const ISOLATED_HAN = [
  '部 署 测 试 环 境 数 据 库',
  '发 布 窗 口 固 定 每 周 四 晚',
  '连 接 池 缓 存 令 牌 过 期 重 置 提 交',
]

/** The kernel over the Chinese corpus: full output of the isolated-Han queries, and the 4,096-character edges. */
export function kernelIsolatedHan(out: string): Check[] {
  const tmp = freshDir('isolated-han')
  const db = new DatabaseSync(join(tmp.dir, 'index.sqlite'))
  try {
    lexical.rebuildAll(db, zhDocuments())
    writeFull(
      out,
      'kernel-isolated-han',
      ISOLATED_HAN.map((query) => ({ query, hits: lexical.search(db, query) })),
    )
    // 2,048 isolated Han characters in 4,096 characters: all distinct, and eight distinct ones repeated.
    const distinct = Array.from({ length: 2048 }, (_, i) => String.fromCodePoint(0x4e00 + i * 7)).join(' ')
    const eight = Array.from({ length: 2048 }, (_, i) => '部署测试环境数据'[i % 8]).join(' ')
    const observed: string[] = []
    let failed = false
    for (const [label, query] of [
      ['2,048 distinct', `${distinct} `],
      ['8 distinct x 256', `${eight} `],
    ] as const) {
      const t0 = performance.now()
      try {
        const hits = lexical.search(db, query)
        observed.push(
          `${label}: ${query.length} chars, ${hits.length} hits, ${Math.round(performance.now() - t0)} ms`,
        )
      } catch (error) {
        failed = true
        observed.push(`${label}: error ${codeOf(error)}`)
      }
    }
    return [
      check(
        'kernel',
        'kernel-single-char-long-query',
        'Kernel: 4,096-character queries with 2,048 isolated Han characters',
        'no error',
        !failed,
        observed.join('; '),
      ),
    ]
  } finally {
    db.close()
    tmp.dispose()
  }
}

/**
 * `where` crowding: 300 better-matching decoy chunks per channel (English, CJK, single character), more
 * than the per-channel limit of 200, and one valid chunk. The filter must drop the decoys inside each
 * channel, so the valid chunk ranks first and no decoy is returned. A kernel without `where` ignores it.
 */
export function kernelWhereCrowding(): Check[] {
  const tmp = freshDir('where')
  const db = new DatabaseSync(join(tmp.dir, 'index.sqlite'))
  try {
    const cases = [
      { channel: 'english', query: 'crowdterm', strong: 'crowdterm crowdterm crowdterm', weak: 'crowdterm' },
      { channel: 'cjk', query: '拥挤词', strong: '拥挤词 拥挤词 拥挤词', weak: '拥挤词' },
      { channel: 'single', query: '曌', strong: '曌 曌 曌', weak: '曌' },
    ] as const
    const docs = cases.flatMap((c) => [
      ...Array.from({ length: 300 }, (_, i) => ({
        doc: `decoy-${c.channel}-${i}`,
        fingerprint: '',
        chunks: [{ text: `${c.strong} ${i}`, lineStart: 1, lineEnd: 1 }],
      })),
      {
        doc: `valid-${c.channel}`,
        fingerprint: '',
        chunks: [
          {
            text: `${c.weak} appears once in this longer valid passage 有效段落 第一条`,
            lineStart: 1,
            lineEnd: 1,
          },
        ],
      },
    ])
    lexical.rebuildAll(db, docs)
    const where = { sql: 'c.doc NOT LIKE ?', params: ['decoy-%'] }
    return cases.map((c) => {
      const hits = lexical.search(db, c.query, { where } as Parameters<typeof lexical.search>[2])
      const decoys = hits.filter((h) => h.doc.startsWith('decoy-')).length
      const first = hits[0]?.doc ?? 'none'
      return check(
        'kernel',
        `kernel-where-crowding-${c.channel}`,
        `Kernel where: 300 decoys over the channel limit of 200 (${c.channel})`,
        'the valid chunk ranks 1, 0 decoys',
        first === `valid-${c.channel}` && decoys === 0,
        `first ${first}; ${hits.length} hits, ${decoys} decoys`,
      )
    })
  } finally {
    db.close()
    tmp.dispose()
  }
}

/** `session_search` full pages (items, truncated) for the 15 history questions and the 10 history probes. */
export function historySearchPages(out: string): void {
  const { corpus, items } = loadZh()
  const tmp = freshDir('history-search')
  try {
    const data = join(tmp.dir, 'ledger')
    seedHistory(data, corpus).close()
    const recaller = historyRecaller(data)
    try {
      const rows = items
        .filter((i) => i.source === 'history' && (i.set === 'main' || i.set === 'g7'))
        .map((i) => {
          try {
            const page = recaller.search({ session: 'asker', workspace: WORKSPACE }, i.query)
            return { id: i.id, query: i.query, items: page.items, truncated: page.truncated }
          } catch (error) {
            return { id: i.id, query: i.query, error: codeOf(error) }
          }
        })
      writeFull(out, 'history-search', rows)
    } finally {
      recaller.close()
    }
  } finally {
    tmp.dispose()
  }
}
