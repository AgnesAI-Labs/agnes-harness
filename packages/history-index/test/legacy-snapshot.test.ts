import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { HISTORY_DENIED, type HistoryQuery, openHistoryIndex } from '../src/index.js'

function ledger(path: string, journal: 'DELETE' | 'WAL', incarnation: string) {
  using db = new DatabaseSync(path)
  db.exec(`PRAGMA journal_mode = ${journal}`)
  db.exec(`
    CREATE TABLE sessions (session_key TEXT PRIMARY KEY, parent_key TEXT, created_at TEXT NOT NULL);
    CREATE TABLE events (
      session_key TEXT NOT NULL, seq INTEGER NOT NULL, ts TEXT NOT NULL, id TEXT NOT NULL,
      type TEXT NOT NULL, origin TEXT NOT NULL, trust TEXT NOT NULL, source_event_seqs TEXT, data TEXT NOT NULL,
      PRIMARY KEY (session_key, seq)
    );
    INSERT INTO sessions VALUES ('one', NULL, 't');
    INSERT INTO events VALUES ('one',2,'t','message','user/message','user','untrusted',NULL,'{"text":"bridge repair"}');
  `)
  db.prepare(
    "INSERT INTO events VALUES ('one',1,'t',?,'session/start','system','trusted',NULL,'{\"key\":\"one\"}')",
  ).run(incarnation)
}

const query: HistoryQuery = {
  kind: 'recall',
  query: 'bridge',
  access: { kind: 'local', principal: '' },
  sessionId: '',
  workspace: '',
  title: '',
  omitSelf: false,
}

it.each(['DELETE', 'WAL'] as const)('revalidates a warm history snapshot after a %s commit', (journal) => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-history-snapshot-'))
  const path = join(dir, 'sessions.db')
  const index = openHistoryIndex(join(dir, 'history.db'))
  try {
    ledger(path, journal, 'original')
    index.sync(dir)
    expect(index.query(query).items).toMatchObject([{ sessionId: 'one', seq: 2 }])
    expect(index.query(query).items).toMatchObject([{ sessionId: 'one', seq: 2 }])
    using writer = new DatabaseSync(path)
    const replace = writer.prepare("UPDATE events SET id=? WHERE session_key='one' AND seq=1")
    if (journal === 'WAL') {
      expect(() =>
        index.readSnapshot(() => {
          const page = index.query(query)
          replace.run('replaced')
          return page
        }),
      ).toThrowError(HISTORY_DENIED)
    } else {
      replace.run('replaced')
    }
    // Query the same indexed bytes without syncing. The replacement must hide the old instance.
    expect(index.query(query).items).toEqual([])
    replace.run('original')
    expect(index.query(query).items).toMatchObject([{ sessionId: 'one', seq: 2 }])
  } finally {
    index.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.skipIf(process.platform === 'win32')('rereads identities after a POSIX ledger replacement', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-history-snapshot-'))
  const path = join(dir, 'sessions.db')
  const index = openHistoryIndex(join(dir, 'history.db'))
  try {
    ledger(path, 'DELETE', 'original')
    index.sync(dir)
    expect(index.query(query).items).toMatchObject([{ sessionId: 'one', seq: 2 }])
    const replacement = join(dir, 'replacement.db')
    ledger(replacement, 'DELETE', 'replaced')
    renameSync(replacement, path)
    expect(index.query(query).items).toEqual([])
  } finally {
    index.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
