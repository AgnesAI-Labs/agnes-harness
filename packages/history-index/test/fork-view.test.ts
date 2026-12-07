import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { type HistoryAccess, HistoryIndex, type HistoryView } from '../src/index.js'

it('uses a single physical document for nested forks, bounds all event reads and refuses the 65th node', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-fork-index-'))
  try {
    using db = new DatabaseSync(join(dir, 'sessions.db'))
    db.exec(`CREATE TABLE sessions(session_key PRIMARY KEY,parent_key,boundary_seq,format_version,created_at);
      CREATE TABLE ledger_context_sessions_v2(session_key PRIMARY KEY,metadata);
      CREATE TABLE events(session_key,seq INTEGER,id,lane,ts,type,origin,trust,source_event_seqs,data,PRIMARY KEY(session_key,seq))`)
    const put = db.prepare("INSERT INTO events VALUES(?,?,?,?,'t',?,'system','trusted',NULL,?)")
    const id = (k: string, seq: number) => k + '-' + seq
    function event(key: string, seq: number, type: string, data: unknown, lane = 'main') {
      put.run(key, seq, id(key, seq), Buffer.from(lane), type, JSON.stringify(data))
    }
    function start(key: string, parent: string | null, cut: number, kind = 'fork') {
      const header = kind === 'fresh' ? null : parent
      db.prepare("INSERT INTO sessions VALUES(?,?,?,2,'t')").run(key, header, header ? cut : null)
      const start = header ? cut + 1 : 1
      event(key, start, 'session/start', { key })
      const parentSeq = parent
        ? Number(
            db.prepare("SELECT seq FROM events WHERE session_key=? AND type='session/start'").get(parent)
              ?.seq,
          )
        : 0
      const anchor = parent
        ? {
            delegationKind: kind,
            parentKey: parent,
            parentIncarnation: id(parent, parentSeq),
            boundarySeq: cut,
            boundaryEventId: id(parent, cut),
          }
        : undefined
      db.prepare('INSERT INTO ledger_context_sessions_v2 VALUES(?,?)').run(
        key,
        JSON.stringify({ parentAnchor: anchor }),
      )
      return start
    }
    start('root', null, 0)
    event('root', 2, 'user/message', { text: 'forkneedle shared evidence' })
    event('root', 3, 'user/message', { text: 'forkneedle wrong lane' }, 'other')
    event('root', 4, 'user/message', { text: 'forkneedle cut boundary' })
    event('root', 5, 'user/message', { text: 'forkneedle outside cut' })
    start('spawn', 'root', 4, 'spawn')
    start('fresh', 'root', 4, 'fresh')
    let parent = 'root',
      cut = 4
    for (let n = 2; n <= 65; n++) {
      const key = 'fork-' + n
      cut = start(key, parent, cut)
      parent = key
    }
    const idx = HistoryIndex.openV2(dir)
    try {
      idx.sync(dir)
      function scope(key: string, start: number): HistoryView {
        return {
          session: key,
          incarnation: id(key, start),
          lane: 'main',
          cut: start,
          workspace: dir,
          purpose: 'search',
          authEpoch: 'epoch',
          current: () => true,
          authorize: () => true,
        }
      }
      const access: HistoryAccess = { kind: 'caller', self: 'fork-64', workspace: dir, principal: '' }
      const view = scope(access.self, 67)
      for (const kind of ['search', 'recall'] as const) {
        const query = () =>
          idx.query({
            access,
            kind,
            query: 'forkneedle',
            sessionId: access.self,
            workspace: '',
            title: '',
            omitSelf: false,
          })
        expect(
          idx
            .withView(view, access.self, query)
            .items.map((x) => x.seq)
            .sort(),
        ).toEqual([2, 4])
      }
      expect(
        idx.withView(view, 'root', () => idx.readEvent(access, 'root', 2, 0, 20)).after.map((e) => e.seq),
      ).toEqual([4])
      expect(() => idx.withView(view, 'root', () => true, 5)).toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      for (const [key, seq] of [
        ['spawn', 5],
        ['fresh', 1],
      ] as const)
        expect(() => idx.withView(scope(key, seq), 'root', () => true)).toThrow(
          expect.objectContaining({ code: 'DENIED' }),
        )
      expect(() => idx.withView(scope('fork-65', 68), '', () => true)).toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      expect(() => idx.withView({ ...view, authorize: (o) => o.session !== 'root' }, '', () => true)).toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      const redacted = { ...view, authorize: (_: unknown, seq: number) => seq !== 2 }
      expect(
        idx.withView(redacted, 'root', () => idx.readEvent(access, 'root', 4, 4, 0)).before.map((e) => e.seq),
      ).toEqual([1])
      expect(() => idx.withView(redacted, 'root', () => true, 2)).toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      using projection = new DatabaseSync(HistoryIndex.v2Path(dir), { readOnly: true })
      expect(
        projection
          .prepare("SELECT count(*) AS n FROM docs WHERE text='forkneedle shared evidence' AND seq>0")
          .get()?.n,
      ).toBe(1)
    } finally {
      idx.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
