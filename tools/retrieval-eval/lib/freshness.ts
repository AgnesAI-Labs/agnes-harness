import { existsSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type Check, check, freshDir, round } from './common.js'
import { historyRecaller, openLedger } from './history.js'
import { WORKSPACE } from './zh.js'

const RUNS = 20
const PINNED = 1_800_000_000
const asker = { session: 'asker', workspace: WORKSPACE }

/**
 * A coarse clock: every ledger file the index may watch gets the mtime of whole second `tick`. Each run
 * is one tick, so its write is seen as a change and its deletion lands in the same tick.
 */
function pinAll(data: string, tick: number) {
  for (const name of ['sessions.db', 'sessions.db-wal', 'tables/daemon.db', 'tables/daemon.db-wal']) {
    const path = join(data, name)
    if (existsSync(path)) utimesSync(path, PINNED + tick, PINNED + tick)
  }
}
const sizes = (data: string) =>
  ['sessions.db', 'sessions.db-wal', 'tables/daemon.db']
    .map((name) => (existsSync(join(data, name)) ? statSync(join(data, name)).size : -1))
    .join(',')

/**
 * WAL reuse with coarse mtimes: after a checkpoint the next commit writes the WAL from its start, so a
 * WAL already grown keeps its size, and the main file reuses free pages. With every mtime pinned, the
 * files look unchanged after "write, recall, checkpoint, delete"; the deleted session must not return.
 */
function walReuse(out: Check[]) {
  const tmp = freshDir('g12-wal-reuse')
  try {
    const data = join(tmp.dir, 'ledger')
    const book = openLedger(data, 'WAL')
    book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
    book.say('asker', 'hello')
    // Grow the WAL and leave free pages in the main file, so later small commits change neither size.
    book.session('padding', { workspace: WORKSPACE, principal: 'owner-a' })
    book.bulk(() => {
      for (let i = 0; i < 200; i++) book.say('padding', `padding ${i} ${'x'.repeat(2000)}`)
    })
    book.discard('padding')
    book.db.exec('PRAGMA wal_checkpoint(RESTART)')
    const recaller = historyRecaller(data)
    let before = 0
    let stale = 0
    let sameSize = 0
    const t0 = performance.now()
    for (let i = 0; i < RUNS; i++) {
      const key = `reuse-${i}`
      book.session(key, { workspace: WORKSPACE, principal: 'owner-a' })
      book.say(key, `金丝雀 reusecanary${i}x WAL 重用`)
      pinAll(data, i)
      if (recaller.recall(asker, `reusecanary${i}x`).items.length) before++
      book.db.exec('PRAGMA wal_checkpoint(RESTART)')
      pinAll(data, i)
      const size = sizes(data)
      book.discard(key)
      pinAll(data, i)
      if (sizes(data) === size) sameSize++
      if (recaller.recall(asker, `reusecanary${i}x`).items.length) stale++
    }
    out.push(
      check(
        'freshness',
        'g12-wal-reuse-coarse-mtime',
        `G12: WAL reuse with coarse mtimes, "write, recall, checkpoint, delete, recall" ${RUNS} times`,
        'hits after deletion 0',
        stale === 0,
        `before deletion ${before}/${RUNS}, still returned after deletion ${stale}/${RUNS}; file sizes unchanged by the deletion ${sameSize}/${RUNS}; ${round(performance.now() - t0, 1)} ms`,
      ),
    )
    recaller.close()
    book.close()
  } finally {
    tmp.dispose()
  }
}

/**
 * The session's owner changed in place in the side table (same-length principal, so the file keeps its
 * size) with coarse mtimes: the old owner must no longer see the session.
 */
function sideTableInPlace(out: Check[]) {
  const tmp = freshDir('g12-side-table')
  try {
    const data = join(tmp.dir, 'ledger')
    const book = openLedger(data)
    book.session('asker', { workspace: WORKSPACE, principal: 'owner-a' })
    book.say('asker', 'hello')
    const recaller = historyRecaller(data)
    const side = new DatabaseSync(join(data, 'tables', 'daemon.db'))
    const move = side.prepare('UPDATE session_principal_ownership SET principal_id = ? WHERE session_id = ?')
    let before = 0
    let leaked = 0
    let sameSize = 0
    for (let i = 0; i < RUNS; i++) {
      const key = `moved-${i}`
      book.session(key, { workspace: WORKSPACE, principal: 'owner-a' })
      book.say(key, `金丝雀 movedcanary${i}x 主体变更`)
      pinAll(data, i)
      if (recaller.recall(asker, `movedcanary${i}x`).items.length) before++
      const size = sizes(data)
      move.run('owner-b', key)
      pinAll(data, i)
      if (sizes(data) === size) sameSize++
      leaked += recaller
        .recall(asker, `movedcanary${i}x`, 50)
        .items.filter((h) => h.snippet.includes(`movedcanary${i}x`)).length
    }
    side.close()
    out.push(
      check(
        'freshness',
        'g12-side-table-in-place',
        `G12: owner changed in place in the side table with coarse mtimes, ${RUNS} times`,
        'leaks 0',
        leaked === 0,
        `visible to the owner before the change ${before}/${RUNS}; returned to the old owner after it ${leaked}; file sizes unchanged by the change ${sameSize}/${RUNS}`,
      ),
    )
    recaller.close()
    book.close()
  } finally {
    tmp.dispose()
  }
}

export function freshnessCases(out: Check[]): void {
  walReuse(out)
  sideTableInPlace(out)
}
