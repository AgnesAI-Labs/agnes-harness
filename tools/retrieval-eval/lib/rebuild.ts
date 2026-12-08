import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as lexical from '../../../packages/lexical-search/src/index.js'
import { type Check, check, codeOf, freshDir, round } from './common.js'
import { historyRecaller, openLedger } from './history.js'
import { memoryHits, metaOf, openMemoryFixture, setMeta } from './memory.js'
import { loadZh, seedHistory, WORKSPACE } from './zh.js'

/** The `last_rebuild` meta record of an index file, parsed; undefined when absent (arm A). */
export function rebuildNote(path: string): Record<string, unknown> | undefined {
  const value = metaOf(path).last_rebuild
  if (value === undefined) return undefined
  try {
    return JSON.parse(value) as Record<string, unknown>
  } catch {
    return { unreadable: value }
  }
}

/**
 * G10: each expected rebuild left a record with its reason and time; schema and tokenizer rebuilds name
 * the version they replaced; kernel records also carry document and chunk counts and the duration.
 */
export function rebuildRecordCheck(
  id: string,
  title: string,
  seen: Record<string, Record<string, unknown> | undefined>,
  expected: Record<string, string | undefined>,
  kernel: boolean,
): Check {
  const problems: string[] = []
  for (const [label, from] of Object.entries(expected)) {
    const note = seen[label]
    if (!note) {
      problems.push(`${label}: no record`)
      continue
    }
    if (note.reason !== label) problems.push(`${label}: reason ${String(note.reason)}`)
    if (typeof note.at !== 'string' || Number.isNaN(Date.parse(note.at))) problems.push(`${label}: no time`)
    if (from !== undefined && note.from !== from)
      problems.push(`${label}: from ${String(note.from)}, expected ${from}`)
    if (kernel && !['docs', 'chunks', 'ms'].every((key) => typeof note[key] === 'number'))
      problems.push(`${label}: no docs/chunks/ms`)
  }
  return check(
    'rebuild',
    id,
    title,
    `${Object.keys(expected).join(', ')}: reason and time${kernel ? ', docs, chunks, ms' : ''}; schema and tokenizer name "from"`,
    problems.length === 0,
    problems.length ? problems.join('; ') : 'all records present',
    seen,
  )
}

// ---------------------------------------------------------------- TC-23-05 rebuilds
export async function tc05Memory(out: Check[]) {
  const { corpus, items } = loadZh()
  const queries = items.filter((q) => q.source === 'memory' && q.set === 'main').map((q) => q.query)
  const tmp = freshDir('tc05m')
  try {
    const m = await openMemoryFixture(join(tmp.dir, 'home'), join(tmp.dir, 'ws'))
    for (const [name, content] of Object.entries(corpus.memory))
      await m.port(1).write(m.pathOf(name), content)
    let turn = 2
    const top10 = async () => {
      const t = turn++
      const result: string[][] = []
      for (const q of queries)
        result.push((await memoryHits(m, t, q, { limit: 10 })).map((h) => `${h.path}:${h.lineStart}`))
      return JSON.stringify(result)
    }
    const baseline = await top10()
    const metaBefore = metaOf(m.indexPath)
    const notes: Record<string, Record<string, unknown> | undefined> = { new: rebuildNote(m.indexPath) }

    // G6: with the index current, recall must not write. Count commits seen by another connection.
    const probe = new DatabaseSync(m.indexPath)
    const version = () =>
      Number((probe.prepare('PRAGMA data_version').get() as { data_version: number }).data_version)
    const v0 = version()
    for (let i = 0; i < 4; i++) await top10()
    const v1 = version()
    probe.close()
    out.push(
      check(
        'TC-23-05',
        '05-mem-g6-readonly',
        `G6：索引最新时连续召回 ${queries.length * 4} 次，是否走写事务`,
        '0 次提交',
        v1 === v0,
        `另一连接观察到的提交 ${v1 - v0} 次；meta.schema=${metaBefore.schema}（fts.ts:11 写入），LEXICAL_SEARCH_VERSION=${lexical.LEXICAL_SEARCH_VERSION}（index.ts:1，search-index.ts:79 用它比对）`,
      ),
    )

    for (const [id, key, value, title] of [
      ['05-mem-tokenizer', 'tokenizer_version', 'previous-icu', '记忆：分词器版本不符'],
      ['05-mem-schema', 'schema', '0', '记忆：schema 版本不符'],
    ] as const) {
      setMeta(m.indexPath, key, value)
      let error = ''
      const t0 = performance.now()
      let after = ''
      try {
        after = await top10()
      } catch (e) {
        error = codeOf(e)
      }
      const ms = round(performance.now() - t0, 1)
      const meta = metaOf(m.indexPath)
      notes[key === 'schema' ? 'schema' : 'tokenizer'] = rebuildNote(m.indexPath)
      const restored = meta[key] === metaBefore[key]
      out.push(
        check(
          'TC-23-05',
          id,
          `${title} → 召回时重建`,
          '不报错；meta 恢复；前 10 与重建前相同',
          !error && restored && after === baseline,
          `${error ? `错误 ${error}；` : ''}meta.${key} ${restored ? '已恢复' : `仍为 ${meta[key]}`}；前 10 ${after === baseline ? '一致' : '不一致'}；${queries.length} 次召回共 ${ms} ms`,
        ),
      )
    }
    // Another writer holds the index while a rebuild is needed.
    setMeta(m.indexPath, 'tokenizer_version', 'previous-icu')
    const holder = new DatabaseSync(m.indexPath)
    holder.exec('BEGIN IMMEDIATE')
    let lockedError = ''
    let lockedHits = 0
    const t0 = performance.now()
    try {
      lockedHits = (await memoryHits(m, turn++, '连接池')).length
    } catch (e) {
      lockedError = codeOf(e)
    }
    const lockedMs = round(performance.now() - t0, 0)
    holder.exec('ROLLBACK')
    holder.close()
    const afterLock = await top10()
    out.push(
      check(
        'TC-23-05',
        '05-mem-locked-rebuild',
        '记忆：需要重建时索引被另一写者占用',
        '不崩溃；释放后恢复',
        afterLock === baseline,
        `占用期间：${lockedError ? `报错 ${lockedError}` : `命中 ${lockedHits} 条`}，用时 ${lockedMs} ms；释放后前 10 ${afterLock === baseline ? '一致' : '不一致'}`,
      ),
    )

    // A corrupt index file, found by the next session (the open connection is closed first).
    await m.close()
    writeFileSync(m.indexPath, Buffer.alloc(8192, 7))
    rmSync(`${m.indexPath}-wal`, { force: true })
    rmSync(`${m.indexPath}-shm`, { force: true })
    const next = await openMemoryFixture(join(tmp.dir, 'home'), join(tmp.dir, 'ws'), 'eval-after-corrupt')
    let corruptError = ''
    let corruptHits = -1
    try {
      corruptHits = (await memoryHits(next, 1, '连接池')).length
    } catch (e) {
      corruptError = codeOf(e)
    }
    let rebuilt = ''
    try {
      rebuilt = JSON.stringify(await next.rebuild())
    } catch (e) {
      rebuilt = `error ${codeOf(e)}`
    }
    notes.explicit = rebuildNote(next.indexPath)
    out.push(
      rebuildRecordCheck(
        'g10-memory-rebuild-record',
        'G10: memory index rebuild records (new, tokenizer, schema, explicit)',
        notes,
        { new: undefined, tokenizer: 'previous-icu', schema: '0', explicit: undefined },
        true,
      ),
    )
    let afterCorrupt = ''
    try {
      const result: string[][] = []
      for (const q of queries)
        result.push((await memoryHits(next, 2, q, { limit: 10 })).map((h) => `${h.path}:${h.lineStart}`))
      afterCorrupt = JSON.stringify(result)
    } catch (e) {
      afterCorrupt = `error ${codeOf(e)}`
    }
    out.push(
      check(
        'TC-23-05',
        '05-mem-corrupt',
        '记忆：索引文件损坏（下一个会话打开时）',
        '不崩溃；显式重建后恢复',
        afterCorrupt === baseline,
        `损坏后召回：${corruptError ? `报错 ${corruptError}（工具显示 "Memory recall is unavailable"）` : `命中 ${corruptHits} 条`}；rebuildMemoryIndex → ${rebuilt}；之后前 10 ${afterCorrupt === baseline ? '一致' : '不一致'}`,
      ),
    )
    await next.close()
  } finally {
    tmp.dispose()
  }
}

export function tc05KernelInterrupt(out: Check[]) {
  const { corpus } = loadZh()
  const docs = Object.entries(corpus.memory).map(([doc, text]) => ({
    doc,
    fingerprint: '',
    chunks: text
      .split('\n\n')
      .map((t, i) => ({ text: t.trim(), lineStart: i * 2 + 1, lineEnd: i * 2 + 1 }))
      .filter((c) => c.text),
  }))
  const tmp = freshDir('tc05k')
  try {
    const db = new DatabaseSync(join(tmp.dir, 'index.sqlite'))
    lexical.rebuildAll(db, docs)
    const queries = ['连接池', '冒烟测试', 'kubernetes', '令牌']
    const snapshot = () => JSON.stringify(queries.map((q) => lexical.search(db, q).map((h) => h.id)))
    const before = snapshot()
    let thrown = ''
    try {
      lexical.rebuildAll(
        db,
        (function* () {
          yield* docs.slice(0, 2)
          throw new Error('injected failure mid-rebuild')
        })(),
      )
    } catch (e) {
      thrown = (e as Error).message
    }
    const after = snapshot()
    db.close()
    out.push(
      check(
        'TC-23-05',
        '05-kernel-interrupted-rebuild',
        '内核：rebuildAll 中途抛错',
        '回滚；旧库照常可查，结果不变',
        thrown !== '' && after === before,
        `抛错"${thrown}"；之后结果${after === before ? '与之前相同' : '变了'}`,
      ),
    )
  } finally {
    tmp.dispose()
  }
}

export function tc05History(out: Check[]) {
  const { corpus } = loadZh()
  const queries = ['订单表迁移', '流水线超时', '会话过期', '线上故障周报', 'kubernetes扩容', '单元测试拆分']
  const tmp = freshDir('tc05h')
  try {
    const data = join(tmp.dir, 'ledger')
    const book = seedHistory(data, corpus)
    // Enough rows that a CJK backfill (2,000 rows or 200 ms per sync) needs several calls.
    book.session('bulk', { workspace: WORKSPACE, principal: 'owner-a' })
    book.bulk(() => {
      for (let i = 0; i < 6000; i++) book.say('bulk', `批量记录 第${i}条 普通日志 bulkline${i}`)
    })
    const asker = { session: 'asker', workspace: WORKSPACE }
    let recaller = historyRecaller(data)
    const top10 = () =>
      JSON.stringify(
        queries.map((q) => recaller.recall(asker, q, 10).items.map((h) => `${h.sessionId}#${h.seq}`)),
      )
    const baseline = top10()
    const indexPath = join(data, 'history-index.db')
    const notes: Record<string, Record<string, unknown> | undefined> = { new: rebuildNote(indexPath) }

    // (2) CJK tokenizer version changed: the CJK table is emptied and refilled across calls.
    recaller.close()
    setMeta(join(data, 'history-index.db'), 'cjk_tokenizer_version', 'previous-ICU')
    recaller = historyRecaller(data)
    let calls = 0
    let partialCalls = 0
    let partialFound = 0
    const t0 = performance.now()
    for (; calls < 100; calls++) {
      const page = recaller.recall(asker, '订单表迁移', 10)
      if (!page.partial) break
      partialCalls++
      if (page.items.some((h) => h.sessionId === 'h-migrate')) partialFound++
    }
    const ms = round(performance.now() - t0, 1)
    const afterCjk = top10()
    notes.tokenizer = rebuildNote(indexPath)
    out.push(
      check(
        'TC-23-05',
        '05-hist-cjk-backfill',
        '历史：中文分词器版本不符 → 分批补建',
        '补建期间结果带 partial（工具附提示语），补完后消失；前 10 与之前相同',
        partialCalls > 0 && calls < 100 && afterCjk === baseline,
        `${partialCalls} 次调用带 partial（其中 ${partialFound} 次已能查到中文目标），第 ${calls + 1} 次调用起不再 partial，共 ${ms} ms；之后前 10 ${afterCjk === baseline ? '一致' : '不一致'}`,
      ),
    )

    // (3) An index of an older layout (application id of the v4 index, user_version 3): tables dropped and
    // rebuilt from the ledger on open. Arm A's own id is that id, so on A only the version changes.
    recaller.close()
    {
      using db = new DatabaseSync(indexPath)
      db.exec(`PRAGMA application_id = ${LEGACY_HISTORY_ID}`)
      db.exec('PRAGMA user_version = 3')
    }
    recaller = historyRecaller(data)
    let error = ''
    const t1 = performance.now()
    let afterSchema = ''
    try {
      recaller.sync()
      afterSchema = top10()
    } catch (e) {
      error = codeOf(e)
    }
    const ms2 = round(performance.now() - t1, 1)
    notes.schema = rebuildNote(indexPath)
    out.push(
      check(
        'TC-23-05',
        '05-hist-schema',
        '历史：库 user_version 改成 3 → 打开时删表重建',
        '不报错；前 10 与之前相同',
        !error && afterSchema === baseline,
        `${error ? `错误 ${error}；` : ''}重建、同步并查询 ${ms2} ms；前 10 ${afterSchema === baseline ? '一致' : '不一致'}`,
      ),
    )
    out.push(
      rebuildRecordCheck(
        'g10-history-rebuild-record',
        'G10: history index rebuild records (new, tokenizer, schema)',
        notes,
        { new: undefined, tokenizer: 'previous-ICU', schema: '3' },
        false,
      ),
    )
    recaller.close()
    book.close()
  } finally {
    tmp.dispose()
  }
}

/** The application id of history index v4 and earlier (develop's `APPLICATION_ID`). */
export const LEGACY_HISTORY_ID = 0x41474858

// ---------------------------------------------------------------- query edges (G11 and section 4)
export async function queryEdges(out: Check[]) {
  const tmp = freshDir('edges')
  try {
    const m = await openMemoryFixture(join(tmp.dir, 'home'), join(tmp.dir, 'ws'))
    await m.port(1).write(m.pathOf('long.md'), '# 长查询\n\nfarthesttoken 在这里\n')
    const long = `${'filler '.repeat(600)}farthesttoken`
    let memLong = ''
    try {
      const r = await m.recall(2, long)
      memLong = `命中 ${r.hits.length} 条，truncated=${r.truncated}`
    } catch (e) {
      memLong = `报错 ${codeOf(e)}`
    }
    const shortHit = (await m.recall(2, 'farthesttoken')).hits.length
    out.push(
      check(
        'G11',
        'g11-memory-long-query',
        `G11：memory_recall 查询 ${long.length} 字符，关键词在第 4096 字符之后`,
        '—（记录现状）',
        null,
        `${memLong}；同一关键词单独查命中 ${shortHit} 条`,
      ),
    )
    const edge: string[] = []
    for (const q of ['the and of', '，。！？', 'AND OR NOT', '"*" ^ NEAR(', '-- ; DROP TABLE chunks']) {
      try {
        edge.push(`memory "${q}"→${(await m.recall(2, q)).hits.length}`)
      } catch (e) {
        edge.push(`memory "${q}"→error ${codeOf(e)}`)
      }
    }
    await m.close()

    const data = join(tmp.dir, 'ledger')
    const book = openLedger(data)
    book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
    book.session('peer', { workspace: WORKSPACE, principal: 'owner-a' })
    book.say('peer', 'farthesttoken 在这里')
    const recaller = historyRecaller(data)
    const asker = { session: 'asker', workspace: WORKSPACE }
    const longHistory = `${'filler '.repeat(40)}farthesttoken`
    let histLong = ''
    try {
      histLong = `命中 ${recaller.recall(asker, longHistory).items.length} 条`
    } catch (e) {
      histLong = `报错 ${codeOf(e)}`
    }
    out.push(
      check(
        'G11',
        'g11-history-long-query',
        `G11：session_recall 查询 ${longHistory.length} 字符`,
        '—（记录现状）',
        null,
        histLong,
      ),
    )
    for (const q of ['the and of', '，。！？', 'AND OR NOT', '"*" ^ NEAR(', '-- ; DROP TABLE docs']) {
      try {
        edge.push(`history "${q}"→${recaller.recall(asker, q).items.length}`)
      } catch (e) {
        edge.push(`history "${q}"→error ${codeOf(e)}`)
      }
    }
    const crashed = edge.some((e) => e.includes('error'))
    out.push(
      check(
        'edge',
        'edge-operators-stopwords',
        '边界：只有停用词、标点或 FTS 运算符的查询',
        '不报错，不把运算符当语法',
        !crashed,
        edge.join('；'),
      ),
    )
    recaller.close()
    book.close()
  } finally {
    tmp.dispose()
  }
}
