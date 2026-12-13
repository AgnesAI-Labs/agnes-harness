import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { type HistoryAccess, HistoryIndex, type HistoryView } from '../src/index.js'

it('uses a single physical document for nested forks, bounds all event reads and refuses the 65th node', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-fork-index-'))
  try {
    using db = new DatabaseSync(join(dir, 'sessions.db'))
    db.exec(`CREATE TABLE sessions(session_key PRIMARY KEY,parent_key,boundary_seq,format_version,created_at);
      CREATE TABLE ledger_context_sessions_v2(session_key PRIMARY KEY,metadata);
      CREATE TABLE events(session_key,seq INTEGER,id,lane,integrity_digest,ts,type,origin,trust,source_event_seqs,data,PRIMARY KEY(session_key,seq))`)
    const put = db.prepare("INSERT INTO events VALUES(?,?,?,?,'digest','t',?,'system','trusted',NULL,?)")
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
    put.run(
      'root',
      6,
      id('root', 6),
      Buffer.from([0xed, 0xa0, 0x80]),
      'user/message',
      JSON.stringify({ text: 'surrogate' }),
    )
    event('root', 7, 'user/message', { text: 'replacement' }, '�')
    start('independent', null, 0)
    event('independent', 2, 'user/message', { text: 'Earlier notes' })
    const message = { text: 'peerneedle historical observation' }
    event('independent', 3, 'inbox', { items: [message] })
    event('independent', 4, 'user/message', message)
    mkdirSync(join(dir, 'tables'))
    using ownership = new DatabaseSync(join(dir, 'tables', 'owners.db'))
    ownership.exec(
      'CREATE TABLE session_workspaces(session_key PRIMARY KEY,cwd); CREATE TABLE session_principal_ownership(session_id PRIMARY KEY,principal_id)',
    )
    ownership.prepare('INSERT INTO session_workspaces VALUES(?,?)').run('independent', dir)
    ownership.prepare('INSERT INTO session_principal_ownership VALUES(?,?)').run('independent', 'owner')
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
          principal: 'owner',
          digest: 'digest',
          current: () => true,
          verifyDelivery: async () => true,
          async projectAuthorized(project) {
            const hashes = new Map<number, string>()
            let owner: string | null = key,
              last = start
            while (owner) {
              const rows = db
                .prepare('SELECT seq,type,data FROM events WHERE session_key=? AND seq<=?')
                .all(owner, last)
              for (const row of rows)
                hashes.set(
                  Number(row.seq),
                  project({
                    type: String(row.type),
                    data: JSON.parse(String(row.data)),
                    ts: 't',
                    origin: 'system',
                    trust: 'trusted',
                  }),
                )
              const parent: Record<string, import('node:sqlite').SQLOutputValue> = db
                .prepare('SELECT parent_key,boundary_seq FROM sessions WHERE session_key=?')
                .get(owner)!
              owner = typeof parent.parent_key === 'string' ? parent.parent_key : null
              last = Number(parent.boundary_seq)
            }
            return hashes
          },
          authorizeEvent: () => true,
          authorize: () => true,
        }
      }
      const access: HistoryAccess = { kind: 'caller', self: 'fork-64', workspace: dir, principal: '' }
      const view = scope(access.self, 67)
      const caller = scope('root', 1)
      const peer = { ...scope('independent', 4), incarnation: id('independent', 1) }
      const proof: HistoryView = {
        ...caller,
        independent: async (key, incarnation, cut) =>
          key === peer.session && incarnation === peer.incarnation && cut === peer.cut ? peer : undefined,
      }
      for (const kind of ['search', 'recall'] as const) {
        const read = () =>
          idx.query({
            access: { ...access, self: 'root' },
            kind,
            query: 'peerneedle',
            workspace: '',
            title: '',
            sessionId: '',
            omitSelf: true,
          })
        expect((await idx.withView(caller, '', read)).items).toEqual([])
        const hits = (await idx.withView(proof, '', read)).items
        if (kind === 'search')
          expect(hits).toMatchObject([{ sessionId: 'independent', seq: 4, type: 'user/message' }])
        else expect(hits.map((row) => row.seq).sort()).toEqual([3, 4])
      }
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
        expect((await idx.withView(view, access.self, query)).items.map((x) => x.seq).sort()).toEqual([2, 4])
      }
      expect(
        (await idx.withView(view, 'root', () => idx.readEvent(access, 'root', 2, 0, 20))).after.map(
          (e) => e.seq,
        ),
      ).toEqual([4])
      await expect(idx.withView(view, 'root', () => true, 5)).rejects.toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      for (const [key, seq] of [
        ['spawn', 5],
        ['fresh', 1],
      ] as const)
        await expect(idx.withView(scope(key, seq), 'root', () => true)).rejects.toThrow(
          expect.objectContaining({ code: 'DENIED' }),
        )
      await expect(idx.withView(scope('fork-65', 68), '', () => true)).rejects.toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      await expect(
        idx.withView({ ...view, authorize: (o) => o.session !== 'root' }, '', () => true),
      ).rejects.toThrow(expect.objectContaining({ code: 'DENIED' }))
      const redacted = { ...view, authorize: (_: unknown, seq: number) => seq !== 2 }
      expect(
        (await idx.withView(redacted, 'root', () => idx.readEvent(access, 'root', 4, 4, 0))).before.map(
          (e) => e.seq,
        ),
      ).toEqual([1])
      await expect(idx.withView(redacted, 'root', () => true, 2)).rejects.toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      const pageQuery = () =>
        idx.query({
          access,
          kind: 'list',
          query: '',
          title: '',
          workspace: '',
          sessionId: '',
          omitSelf: false,
          limit: 1,
        })
      const firstPage = await idx.withView(view, '', pageQuery)
      const otherCut = { ...view, cut: view.cut - 1 }
      await expect(
        idx.withView(otherCut, '', () =>
          idx.query({
            access,
            kind: 'list',
            query: '',
            title: '',
            workspace: '',
            sessionId: '',
            omitSelf: false,
            limit: 1,
            cursor: firstPage.next!,
          }),
        ),
      ).rejects.toMatchObject({ code: 'STALE_CURSOR' })
      using projection = new DatabaseSync(HistoryIndex.v2Path(dir), { readOnly: true })
      expect(
        projection
          .prepare("SELECT hex(lane) AS lane FROM docs WHERE session_id='root' AND seq IN (6,7) ORDER BY seq")
          .all(),
      ).toEqual([{ lane: 'EDA080' }, { lane: 'EFBFBD' }])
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
