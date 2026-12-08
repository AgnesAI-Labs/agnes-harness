import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openHistoryIndex } from '../../../packages/history-index/src/index.js'
import * as lexical from '../../../packages/lexical-search/src/index.js'
import { type Check, check, codeOf, freshDir, round } from './common.js'
import { historyRecaller } from './history.js'
import { memoryHits, openMemoryFixture } from './memory.js'
import { LEGACY_HISTORY_ID, rebuildNote } from './rebuild.js'
import { loadZh, seedHistory, WORKSPACE } from './zh.js'

/**
 * Cases across the two arms. Every run leaves two indexes built by its own code under `<out>/artifacts/`:
 * the Chinese memory corpus (the memory root, files and index) and the Chinese history with 6,000 more
 * events (ledger and index). A run given `--peer <other out>` opens the peer's indexes with its own code:
 * arm B opening arm A's memory index (old fingerprints) and history index (v4), and arm A opening
 * arm B's history index (v5), which arm A must refuse without dropping anything.
 */
const HISTORY_QUERIES = [
  '订单表迁移',
  '流水线超时',
  '会话过期',
  '线上故障周报',
  'kubernetes扩容',
  '单元测试拆分',
]
const RECALLS = 60

async function memoryCorpus(home: string, ws: string, sessionKey = 'eval') {
  const { corpus, items } = loadZh()
  const m = await openMemoryFixture(home, ws, sessionKey)
  return { m, corpus, queries: items.filter((q) => q.source === 'memory').map((q) => q.query) }
}

function seedBulkHistory(data: string) {
  const book = seedHistory(data, loadZh().corpus)
  book.session('bulk', { workspace: WORKSPACE, principal: 'owner-a' })
  book.bulk(() => {
    for (let i = 0; i < 6000; i++) book.say('bulk', `批量记录 第${i}条 普通日志 bulkline${i}`)
  })
  book.close()
}

/** Syncs until the CJK backfill is done, then the top 10 of the fixed history queries. */
function historyTop10(data: string) {
  const recaller = historyRecaller(data)
  try {
    const asker = { session: 'asker', workspace: WORKSPACE }
    for (let i = 0; i < 200 && recaller.recall(asker, '订单表迁移', 10).partial; i++) recaller.sync()
    return JSON.stringify(
      HISTORY_QUERIES.map((q) => recaller.recall(asker, q, 10).items.map((h) => `${h.sessionId}#${h.seq}`)),
    )
  } finally {
    recaller.close()
  }
}

export async function writeArtifacts(out: string): Promise<void> {
  const dir = join(out, 'artifacts')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const tmp = freshDir('artifacts')
  try {
    const { m, corpus, queries } = await memoryCorpus(join(tmp.dir, 'home'), join(tmp.dir, 'ws'))
    for (const [name, content] of Object.entries(corpus.memory))
      await m.port(1).write(m.pathOf(name), content)
    for (const q of queries) await memoryHits(m, 2, q)
    await m.close()
    cpSync(m.root, join(dir, 'memory-root'), { recursive: true })
  } finally {
    tmp.dispose()
  }
  const history = join(dir, 'history')
  seedBulkHistory(history)
  historyTop10(history)
}

const chunksOf = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return JSON.stringify(lexical.listChunks(db).map(({ id: _id, ...chunk }) => chunk))
  } finally {
    db.close()
  }
}

/** The memory index built by the peer, opened here: first recall, chunks, then 60 recalls and their commits. */
async function memoryUpgrade(peer: string, peerArm: string): Promise<Check> {
  const tmp = freshDir('cross-memory')
  try {
    const fresh = await memoryCorpus(join(tmp.dir, 'fresh-home'), join(tmp.dir, 'fresh-ws'))
    for (const [name, content] of Object.entries(fresh.corpus.memory))
      await fresh.m.port(1).write(fresh.m.pathOf(name), content)
    await memoryHits(fresh.m, 2, fresh.queries[0] ?? '部署')
    await fresh.m.close()
    const freshChunks = chunksOf(fresh.m.indexPath)

    const probe = await memoryCorpus(join(tmp.dir, 'home'), join(tmp.dir, 'ws'))
    await probe.m.close()
    rmSync(probe.m.root, { recursive: true, force: true })
    cpSync(join(peer, 'artifacts', 'memory-root'), probe.m.root, { recursive: true })
    const peerNote = rebuildNote(probe.m.indexPath)
    const { m, queries } = await memoryCorpus(join(tmp.dir, 'home'), join(tmp.dir, 'ws'), 'eval-upgrade')
    try {
      const t0 = performance.now()
      await memoryHits(m, 1, queries[0] ?? '部署')
      const firstMs = round(performance.now() - t0, 1)
      const same = chunksOf(m.indexPath) === freshChunks
      const watcher = new DatabaseSync(m.indexPath)
      const version = () =>
        Number((watcher.prepare('PRAGMA data_version').get() as { data_version: number }).data_version)
      const v0 = version()
      for (let i = 0; i < RECALLS; i++)
        await memoryHits(m, 2 + Math.floor(i / queries.length), queries[i % queries.length] ?? '')
      const commits = version() - v0
      watcher.close()
      return check(
        'cross',
        'cross-memory-upgrade',
        `Memory index built by arm ${peerArm}, opened here: chunks after the first recall, then ${RECALLS} recalls`,
        'chunks equal to a fresh index of this code; 0 commits',
        same && commits === 0,
        `chunks ${same ? 'equal' : 'differ'} (first recall ${firstMs} ms); commits seen by another connection ${commits}`,
        { peerRebuildNote: peerNote ?? null, afterRebuildNote: rebuildNote(m.indexPath) ?? null },
      )
    } finally {
      await m.close()
    }
  } finally {
    tmp.dispose()
  }
}

const pragma = (db: DatabaseSync, name: string) =>
  Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name])

/** Tables, row counts and version pragmas of an index file, without changing it. */
function describeIndex(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const tables = (
      db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`).all() as {
        name: string
      }[]
    ).map((t) => t.name)
    const rows = Object.fromEntries(
      tables
        .filter((t) => ['docs', 'sessions', 'meta'].includes(t))
        .map((t) => [t, (db.prepare(`SELECT count(*) AS n FROM ${t}`).get() as { n: number }).n]),
    )
    return {
      applicationId: pragma(db, 'application_id'),
      userVersion: pragma(db, 'user_version'),
      tables,
      rows,
    }
  } finally {
    db.close()
  }
}

/**
 * The history index built by the peer, opened by this code. A newer index than this code knows must be
 * refused with `INDEX` and left intact; an older one is upgraded and answers like a fresh index here.
 */
function historyAcross(peer: string, peerArm: string): Check {
  const tmp = freshDir('cross-history')
  try {
    const data = join(tmp.dir, 'ledger')
    cpSync(join(peer, 'artifacts', 'history'), data, { recursive: true })
    const indexPath = join(data, 'history-index.db')
    const before = describeIndex(indexPath)
    const ownData = join(tmp.dir, 'own')
    seedBulkHistory(ownData)
    const freshTop = historyTop10(ownData)
    const own = describeIndex(join(ownData, 'history-index.db'))
    if (before.applicationId === own.applicationId && before.userVersion === own.userVersion)
      return check(
        'cross',
        'cross-history-open-peer',
        `History index built by arm ${peerArm}, opened here`,
        'a different index version on the two arms',
        null,
        `both arms write application_id ${own.applicationId}, user_version ${own.userVersion}: nothing to test`,
      )
    const peerIsNewer = before.applicationId !== LEGACY_HISTORY_ID && own.applicationId === LEGACY_HISTORY_ID
    let error = ''
    const t0 = performance.now()
    try {
      const index = openHistoryIndex(indexPath)
      try {
        index.sync(data)
      } finally {
        index.close()
      }
    } catch (e) {
      error = codeOf(e)
    }
    const ms = round(performance.now() - t0, 1)
    if (peerIsNewer) {
      const after = describeIndex(indexPath)
      const intact = JSON.stringify(after) === JSON.stringify(before)
      return check(
        'cross',
        'cross-history-newer-index',
        `History index v${before.userVersion} built by arm ${peerArm}, opened by this older code`,
        'INDEX; tables and rows intact',
        error === 'INDEX' && intact,
        `${error ? `error ${error}` : 'opened without error'}; tables and rows ${intact ? 'intact' : 'changed'}`,
        { before, after },
      )
    }
    const top = error ? '' : historyTop10(data)
    const note = rebuildNote(indexPath)
    return check(
      'cross',
      'cross-history-upgrade',
      `History index v${before.userVersion} built by arm ${peerArm} (${before.rows.docs ?? 0} events), upgraded by this code`,
      'no error; top 10 equal to a fresh index of this code; last_rebuild schema from the old version',
      !error && top === freshTop && note?.reason === 'schema' && note.from === String(before.userVersion),
      `${error ? `error ${error}; ` : ''}upgrade and sync ${ms} ms; top 10 ${top === freshTop ? 'equal' : 'differ'}; last_rebuild ${JSON.stringify(note ?? null)}`,
      { before, after: describeIndex(indexPath) },
    )
  } finally {
    tmp.dispose()
  }
}

export async function peerCases(peer: string): Promise<Check[]> {
  const env = JSON.parse(readFileSync(join(peer, 'environment.json'), 'utf8')) as {
    arm?: string
    commit?: string
  }
  const peerArm = `${env.arm ?? '?'} ${String(env.commit ?? '').slice(0, 9)}`
  const out: Check[] = []
  const guard = async (id: string, run: () => Check | Promise<Check>) => {
    try {
      out.push(await run())
    } catch (error) {
      out.push(
        check(
          'cross',
          `${id}-crashed`,
          `${id} crashed`,
          '0 uncaught errors',
          false,
          String((error as Error).stack ?? error),
        ),
      )
    }
  }
  if (existsSync(join(peer, 'artifacts', 'memory-root')))
    await guard('cross-memory-upgrade', () => memoryUpgrade(peer, peerArm))
  if (existsSync(join(peer, 'artifacts', 'history')))
    await guard('cross-history', () => historyAcross(peer, peerArm))
  return out
}
