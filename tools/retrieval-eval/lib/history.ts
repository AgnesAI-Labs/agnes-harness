import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  type HistoryIndex,
  type HistoryPage,
  openHistoryIndex,
} from '../../../packages/history-index/src/index.js'

/**
 * A ledger shaped like the daemon's (keyed events, a sessions row per session, daemon side tables),
 * following packages/history-index/test/sync.test.ts:24-122. `journal` picks the ledger's journal mode.
 */
export function openLedger(dataDir: string, journal: 'WAL' | 'DELETE' = 'WAL') {
  mkdirSync(join(dataDir, 'tables'), { recursive: true })
  const db = new DatabaseSync(join(dataDir, 'sessions.db'))
  db.exec(`PRAGMA journal_mode = ${journal}`)
  db.exec(`CREATE TABLE IF NOT EXISTS events (
    session_key TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, id TEXT NOT NULL, type TEXT NOT NULL,
    origin TEXT NOT NULL, trust TEXT NOT NULL, source_event_seqs TEXT, data TEXT NOT NULL,
    PRIMARY KEY (session_key, seq))`)
  db.exec(`CREATE TABLE IF NOT EXISTS sessions (
    session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT NOT NULL)`)
  const side = new DatabaseSync(join(dataDir, 'tables', 'daemon.db'))
  side.exec(
    'CREATE TABLE IF NOT EXISTS session_workspaces (session_key TEXT PRIMARY KEY, cwd TEXT NOT NULL, title TEXT)',
  )
  side.exec(
    'CREATE TABLE IF NOT EXISTS session_principal_ownership (session_id TEXT PRIMARY KEY, principal_id TEXT NOT NULL)',
  )
  side.exec('CREATE TABLE IF NOT EXISTS session_preferences (session_key TEXT PRIMARY KEY, title TEXT)')
  const insert = db.prepare(
    `INSERT INTO events (session_key, seq, ts, id, type, origin, trust, source_event_seqs, data)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const tail = db.prepare('SELECT MAX(seq) AS seq FROM events WHERE session_key = ?')
  const next = (key: string) => ((tail.get(key) as { seq: number | null }).seq ?? 0) + 1
  let clock = 0
  const ts = () => new Date(Date.UTC(2026, 1, 1) + ++clock * 1000).toISOString()
  const add = (key: string, type: string, origin: string, text: string, id?: string) => {
    const seq = next(key)
    insert.run(
      key,
      seq,
      ts(),
      id ?? `${key}:${seq}`,
      type,
      origin,
      'untrusted',
      null,
      JSON.stringify({ content: [{ type: 'text', text }] }),
    )
    return seq
  }
  return {
    db,
    session(key: string, options: { workspace: string; principal?: string; title?: string }) {
      db.prepare(
        'INSERT OR REPLACE INTO sessions (session_key, parent_key, created_at) VALUES (?, ?, ?)',
      ).run(key, null, ts())
      // A real ledger opens every session with its creation row; the index takes the session's identity from it.
      if (next(key) === 1)
        insert.run(
          key,
          1,
          ts(),
          `${key}:start:${clock}`,
          'session/start',
          'system',
          'trusted',
          null,
          JSON.stringify({ key }),
        )
      side
        .prepare('INSERT OR REPLACE INTO session_workspaces VALUES (?, ?, ?)')
        .run(key, options.workspace, null)
      if (options.principal)
        side
          .prepare('INSERT OR REPLACE INTO session_principal_ownership VALUES (?, ?)')
          .run(key, options.principal)
      if (options.title)
        side.prepare('INSERT OR REPLACE INTO session_preferences VALUES (?, ?)').run(key, options.title)
    },
    say: (key: string, text: string, id?: string) => add(key, 'user/message', 'user', text, id),
    reply: (key: string, text: string) => add(key, 'assistant/message', 'model', text),
    /** Remove a session's events and rows, as discarding a session does. */
    discard(key: string) {
      db.prepare('DELETE FROM events WHERE session_key = ?').run(key)
      db.prepare('DELETE FROM sessions WHERE session_key = ?').run(key)
    },
    bulk(run: () => void) {
      db.exec('BEGIN')
      try {
        run()
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close() {
      db.close()
      side.close()
    },
  }
}

export type Ledger = ReturnType<typeof openLedger>

/**
 * `session_recall` as packages/base/extensions/session-query/src/runtime.ts:58-75,131-147 runs it:
 * sync the index to the ledger first, then recall from the caller's session with omitSelf.
 */
export function historyRecaller(dataDir: string) {
  let index: HistoryIndex | undefined
  const ready = () => {
    index ??= openHistoryIndex(join(dataDir, 'history-index.db'))
    index.sync(dataDir)
    return index
  }
  const find = (
    kind: 'recall' | 'search',
    caller: { session: string; workspace: string },
    query: string,
    limit: number,
  ): HistoryPage => {
    const live = ready()
    return live.query({
      access: {
        kind: 'caller',
        self: caller.session,
        workspace: caller.workspace,
        principal: live.principalOf(caller.session),
      },
      kind,
      query,
      title: '',
      workspace: '',
      sessionId: '',
      omitSelf: true,
      limit,
    })
  }
  return {
    indexPath: join(dataDir, 'history-index.db'),
    recall: (caller: { session: string; workspace: string }, query: string, limit = 8) =>
      find('recall', caller, query, limit),
    /** `session_search` as runtime.ts:141-143 runs it: the literal search, limit 20. */
    search: (caller: { session: string; workspace: string }, query: string) =>
      find('search', caller, query, 20),
    /** Query without syncing first, to see what the index alone holds. */
    queryOnly(caller: { session: string; workspace: string }, query: string, limit = 8): HistoryPage {
      index ??= openHistoryIndex(join(dataDir, 'history-index.db'))
      return index.query({
        access: {
          kind: 'caller',
          self: caller.session,
          workspace: caller.workspace,
          principal: index.principalOf(caller.session),
        },
        kind: 'recall',
        query,
        title: '',
        workspace: '',
        sessionId: '',
        omitSelf: true,
        limit,
      })
    },
    sync: () => ready(),
    close() {
      index?.close()
      index = undefined
    },
  }
}
