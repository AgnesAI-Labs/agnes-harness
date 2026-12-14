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
    event('independent', 2, 'user/message', {
      content: [{ type: 'text', text: `${'Earlier notes. '.repeat(3000)}river crossing A45` }],
    })
    db.exec("UPDATE events SET origin='principal' WHERE session_key='independent' AND seq=2")
    const message = { text: 'peerneedle historical observation' }
    event('independent', 3, 'inbox', { items: [message] })
    event('independent', 4, 'user/message', message)
    // The indexed 4,000-unit prefix ends inside a surrogate pair.
    const lead = '报告 🌳 '.repeat(6100)
    const body = (tail: string) => ({ content: [{ type: 'text', text: lead + tail + lead }] })
    // A long original, an independent tool receipt, an earlier search, a
    // later correction and repeated user input all contain the same term.
    start('record', null, 0)
    const prompt = { kind: 'prompt', content: [{ type: 'text', text: 'Find the quartz entry.' }] }
    event('record', 2, 'user/message', body('Quartz observed at the first site.'))
    event('record', 3, 'tool/result', { text: 'Quartz instrument reading.' })
    event('record', 4, 'tool/result', { text: 'Quartz retrieved previously.' })
    event('record', 5, 'inbox', prompt)
    event('record', 6, 'user/message', prompt)
    event('record', 7, 'turn/start', { turn: 1, trigger: 'prompt' })
    event('record', 8, 'turn/end', { turn: 1 })
    event('record', 9, 'user/message', { text: 'Quartz now at the second site.' })
    event('record', 10, 'turn/start', { turn: 2, trigger: 'prompt' })
    event('record', 11, 'turn/end', { turn: 2 })
    event('record', 12, 'inbox', prompt)
    event('record', 13, 'user/message', prompt)
    event('record', 14, 'request/header', {})
    event('record', 15, 'turn/start', { turn: 3, trigger: 'prompt' })
    for (let i = 16; i <= 40; i++) event('record', i, 'inbox', prompt)
    event('record', 41, 'user/message', { text: 'Quartz private lane.' }, 'other')
    event('record', 42, 'user/message', { text: 'Quartz after cut.' })
    event('record', 43, 'user/message', {
      content: [{ type: 'text', text: 'Citrine old.' + lead + 'Citrine new.' }],
    })
    event('record', 44, 'user/message', {
      content: [{ type: 'text', text: `Citrine draft.${lead}Citrine estimate.${lead}Citrine final.` }],
    })
    start('record-check', 'record', 44)
    event('record', 45, 'user/message', {
      content: [
        { type: 'text', text: `${lead}Agate first. Agate interim.${lead}` },
        { type: 'text', text: 'Agate reference.', reference: { id: 'x' } },
        { type: 'text', text: `Agate update. Agate last.${lead}` },
      ],
    })
    event('record', 46, 'user/message', body('Beryl replaces legacy Beryl config.'))
    for (let i = 47; i <= 71; i++) event('record', i, 'user/message', { text: `Topaz update ${i}.` })
    db.exec(`UPDATE events SET origin='principal' WHERE session_key='record' AND type='user/message';
      UPDATE events SET origin='tool:measure' WHERE session_key='record' AND seq=3;
      UPDATE events SET origin='tool:session_event_search' WHERE session_key='record' AND seq=4`)
    start('reports', null, 0)
    event('reports', 2, 'user/message', body('北站 复核地点 样本柜 A12'))
    event('reports', 3, 'user/message', body('南站 交接地点 样本柜 B13'))
    event('reports', 4, 'user/message', body('wronglane'), 'elsewhere')
    event('reports', 5, 'user/message', { ...body('systemnote'), kind: 'runtime_context' })
    event('reports', 6, 'tool/result', body('toolrecord'))
    event('reports', 7, 'user/message', {
      content: [
        { type: 'text', text: `${lead}outsidequote`, reference: { id: 'x', title: 'hidden title' } },
        { type: 'text', text: '  后续说明 本周移交至南站。' },
      ],
    })
    event('reports', 8, 'x/core/compaction-begin', {})
    event('reports', 9, 'assistant/message', {
      content: [
        { type: 'thinking', text: 'unpublishedneedle', signature: 'opaqueproof' },
        { type: 'text', text: 'Earlier reports' },
      ],
    })
    event('reports', 10, 'x/core/compaction-end', {})
    event('reports', 11, 'user/message', { ...body('stillvisible'), privateField: 'internalonly' })
    start('inspection', 'reports', 11)
    event('inspection', 13, 'x/core/compaction-begin', {})
    event('inspection', 14, 'assistant/message', { text: 'Inspection report' })
    event('inspection', 15, 'x/core/compaction-end', {})
    event('reports', 12, 'user/message', body('afterfork'))
    event('reports', 13, 'user/message', {
      content: Array.from({ length: 129 }, () => ({ type: 'text', text: 'overlimit' })),
    })
    event('reports', 14, 'user/message', {
      content: [
        { type: 'text', text: 'abc', reference: { title: 'x'.repeat(3993) } },
        { type: 'text', text: '  shelf B24 is open' },
      ],
    })
    event('reports', 15, 'user/message', {
      content: [{ type: 'text', text: '查找「交接地点」的原始记录。' }],
    })
    db.exec(`UPDATE events SET origin='principal' WHERE session_key='reports' AND type='user/message';
      UPDATE events SET source_event_seqs='[11]' WHERE session_key='inspection' AND seq=14;
      UPDATE events SET source_event_seqs='[2,3,4,5,6,7]' WHERE session_key='reports' AND seq=9`)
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
                .prepare(
                  'SELECT seq,type,data,origin,source_event_seqs FROM events WHERE session_key=? AND seq<=?',
                )
                .all(owner, last)
              for (const row of rows)
                hashes.set(
                  Number(row.seq),
                  project({
                    type: String(row.type),
                    data: JSON.parse(String(row.data)),
                    ts: 't',
                    origin: String(row.origin),
                    trust: 'trusted',
                    sourceEventSeqs: JSON.parse(String(row.source_event_seqs ?? '[]')),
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
      const reports = { ...scope('reports', 11), incarnation: id('reports', 1) }
      const inspection = scope('inspection', 12)
      const search = (
        query: string,
        v: HistoryView = reports,
        target = '',
        beforeSeq?: number,
        seq?: number,
      ) =>
        idx.withView(v, target, () =>
          idx.query({
            access: { ...access, self: v.session },
            kind: 'search',
            query,
            title: '',
            workspace: '',
            sessionId: target,
            omitSelf: !target,
            compactedSelfLane: v.lane,
            ...(beforeSeq ? { beforeSeq } : {}),
            ...(seq !== undefined ? { seq } : {}),
          }),
        )
      // Same timestamp, same indexed text and same entire stored body, but different physical tails.
      const original = await search('交接地点')
      expect(original.items).toMatchObject([{ sessionId: 'reports', seq: 3, type: 'user/message' }])
      expect(original.items[0]?.snippet).toContain('南站 [交接地点] 样本柜 B13')
      expect(original.items[0]?.snippet).not.toMatch(/�|A12/u)
      expect(original.items[0]?.snippet.length).toBeLessThan(300)
      // The same text may occur in two deep originals and in a newer question.
      expect((await search('样本柜', inspection, 'inspection', undefined, 3)).items).toMatchObject([
        { seq: 3, snippet: expect.stringContaining('B13') },
      ])
      expect((await search('交接地点', reports, 'reports', undefined, 2)).items).toEqual([])
      expect((await search('afterfork', inspection, 'reports', undefined, 12)).items).toEqual([])
      expect((await search('样本柜', reports, 'reports', 3, 3)).items).toEqual([])
      await expect(search('样本柜', reports, '', undefined, 3)).rejects.toMatchObject({
        code: 'INVALID_QUERY',
      })
      const lateNote = await search('本周移交')
      expect(lateNote.items).toMatchObject([
        { sessionId: 'reports', seq: 7, snippet: expect.stringContaining('后续说明 [本周移交]至南站') },
      ])
      expect(JSON.stringify(lateNote)).not.toMatch(/outsidequote|hidden title/)
      const partial = { ...scope('reports', 14), incarnation: id('reports', 1) }
      expect((await search('shelf B24', partial, 'reports')).items).toMatchObject([
        { seq: 14, snippet: expect.stringContaining('[shelf B24] is open') },
      ])
      // The block limit on #13 does not truncate a search confined to #14.
      expect((await search('shelf B24', partial, 'reports', undefined, 14)).truncated).toBe(false)
      expect((await search('复核地点', inspection, 'inspection')).items).toMatchObject([
        { sessionId: 'inspection', seq: 2 },
      ])
      expect((await search('交接地点', inspection, 'reports')).items).toMatchObject([
        { sessionId: 'reports', seq: 3 },
      ])
      for (const hidden of [
        'wronglane',
        'systemnote',
        'toolrecord',
        'outsidequote',
        'hidden title',
        'afterfork',
        'internalonly',
      ])
        expect((await search(hidden, inspection, 'inspection')).items).toEqual([])
      expect((await search('stillvisible')).items).toEqual([])
      // A fork inherits visible messages and compaction edges, not an independent peer.
      expect((await search('stillvisible', inspection)).items).toEqual([])
      expect((await search('forkneedle', view)).items).toEqual([])
      expect((await search('stillvisible', inspection, 'reports')).items).toMatchObject([
        { sessionId: 'reports', seq: 11 },
      ])
      const afterCompact = { ...scope('inspection', 15), incarnation: inspection.incarnation }
      expect((await search('stillvisible', afterCompact)).items).toMatchObject([
        { sessionId: 'reports', seq: 11 },
      ])
      expect((await search('unpublishedneedle', reports, 'reports')).items).toEqual([])
      const visibleAnswer = await search('Earlier reports', reports, 'reports')
      expect(visibleAnswer.items).toMatchObject([{ seq: 9 }])
      expect(visibleAnswer.items[0]?.snippet).not.toContain('unpublishedneedle')
      expect(
        (await search('Earlier reports', { ...reports, authorizeEvent: (_, seq) => seq !== 9 }, 'reports'))
          .items,
      ).toEqual([])
      await expect(
        search('Earlier reports', { ...reports, verifyDelivery: async () => false }, 'reports'),
      ).rejects.toMatchObject({ code: 'DENIED' })
      expect((await search('交接地点', inspection)).items).toMatchObject([{ seq: 3 }])
      expect((await search('交接地点', inspection, '', 3)).items).toEqual([])
      expect((await search('交接地点', reports, '', 3)).items).toEqual([])
      expect((await search('交接地点', { ...reports, authorizeEvent: (_, seq) => seq !== 3 })).items).toEqual(
        [],
      )
      expect((await search('交接地点', { ...reports, purpose: 'audit' })).items).toEqual([])
      await expect(
        search('交接地点', { ...reports, verifyDelivery: async () => false }),
      ).rejects.toMatchObject({ code: 'DENIED' })
      const eventPrefix = await idx.withView(
        reports,
        'reports',
        () => idx.readEvent({ ...access, self: 'reports' }, 'reports', 3, 0, 0),
        3,
      )
      expect(eventPrefix.event.truncated).toBe(true)
      expect(eventPrefix.event.body).not.toContain('交接地点')
      const later = { ...scope('reports', 13), incarnation: id('reports', 1) }
      expect((await search('afterfork', later, 'reports')).items).toMatchObject([{ seq: 12 }])
      expect(await search('absent', later, 'reports')).toMatchObject({ items: [], truncated: true })
      const question = { ...scope('reports', 15), incarnation: id('reports', 1) }
      const combined = await search('交接地点', question, 'reports')
      expect(combined.items.map((r) => r.seq)).toEqual(expect.arrayContaining([3, 15]))
      expect(combined.items).toHaveLength(2)
      expect(combined.items.find((r) => r.seq === 3)?.snippet).toContain('样本柜 B13')
      expect((await search('交接地点', question, 'reports', undefined, 15)).items).toMatchObject([
        { seq: 15 },
      ])
      const record = (cut: number) => ({ ...scope('record', cut), incarnation: id('record', 1) })
      const events = (v: HistoryView, extra: Partial<import('../src/index.js').HistoryQuery> = {}) =>
        idx.withView(v, v.session, () =>
          idx.query({
            access: { ...access, self: v.session },
            kind: 'search',
            query: 'Quartz',
            title: '',
            workspace: '',
            sessionId: v.session,
            omitSelf: false,
            eventTurn: 3,
            ...extra,
          }),
        )
      const [plain, crowded, direct] = await Promise.all([
        events(record(15)),
        events(record(40)),
        events(record(41), { seq: 4 }),
      ])
      expect(plain.items.map((x) => x.seq)).toEqual([2, 3, 9, 13, 6, 4, 12, 5])
      const source = Buffer.from(lead + 'Quartz observed at the first site.' + lead)
      const passage = plain.items[0]!
      expect(passage.sourceSpan?.block).toBe(0)
      const { startByte, endByte } = passage.sourceSpan!
      expect(passage.snippet).toContain('Quartz observed at the first site.')
      expect(passage.snippet).toBe(source.subarray(startByte, endByte).toString())
      expect(passage.snippet).not.toContain('�')
      expect(plain.items.slice(1).every((item) => !item.sourceSpan)).toBe(true)
      expect((await events(record(15), { seq: 2 })).items[0]?.sourceSpan).toBeUndefined()
      expect(plain.items.filter((x) => x.group === 'wording').map((x) => x.seq)).toEqual([13, 6])
      expect(plain.items.find((x) => x.seq === 4)?.group).toBe('derived')
      expect(crowded.truncated).toBe(true)
      expect(crowded.items).toHaveLength(20)
      expect(crowded.items.slice(0, 3).map((x) => x.seq)).toEqual([2, 3, 9])
      expect(crowded.items.every((item) => item.seq! < 41)).toBe(true)
      expect(direct.items).toMatchObject([{ seq: 4 }])
      expect(direct.items[0]?.group).toBeUndefined()
      expect((await events(record(41), { seq: 41 })).items).toEqual([])
      expect((await events(record(41))).items.every((hit) => hit.seq! < 41)).toBe(true)
      const merged = await events(record(43), { query: 'Citrine' })
      expect(merged.items[0]?.sourceSpan).toBeUndefined()
      expect(merged.items).toMatchObject([{ seq: 43, snippet: expect.stringMatching(/old.*\n.*new/) }])
      const focused = (v: HistoryView, seq: number) => search('Citrine', v, 'record', undefined, seq)
      const pair = await focused(record(44), 43)
      expect(pair.truncated).toBe(false)
      expect(pair.items).toMatchObject([{ seq: 43, snippet: expect.stringMatching(/old.*\n.*new/) }])
      expect(pair.items[0]?.sourceSpan).toBeUndefined()
      expect(pair.items[0]?.group).toBeUndefined()
      for (const result of [await focused(record(44), 44), await events(record(44), { query: 'Citrine' })]) {
        expect(result.truncated).toBe(true)
        const update = result.items.find((item) => item.seq === 44)
        expect(update?.snippet).toMatch(/draft.*\n.*omitted.*final/)
        expect(update?.sourceSpan).toBeUndefined()
      }
      expect((await focused({ ...record(44), authorizeEvent: (_, seq) => seq !== 43 }, 43)).items).toEqual([])
      expect((await focused(record(43), 44)).items).toEqual([])
      const inherited = await focused(scope('record-check', 45), 44)
      expect(inherited.items).toMatchObject([{ seq: 44, snippet: expect.stringContaining('draft') }])
      expect(inherited.items[0]?.snippet).not.toContain('final')
      const blocks = await events(record(45), { query: 'Agate' })
      expect(blocks.truncated).toBe(false)
      expect(blocks.items).toMatchObject([
        { seq: 45, snippet: expect.stringMatching(/first.*interim.*\n.*update.*last/) },
      ])
      expect(blocks.items[0]?.snippet).not.toContain('reference')
      expect(blocks.items[0]?.sourceSpan).toBeUndefined()
      const nearby = await events(record(46), { query: 'Beryl' })
      expect(nearby.truncated).toBe(false)
      expect(nearby.items).toHaveLength(1)
      expect(nearby.items[0]?.sourceSpan).toBeDefined()
      expect(nearby.items[0]?.snippet).toContain('Beryl replaces legacy Beryl config.')
      expect(nearby.items[0]?.snippet).not.toContain('additional match')
      const many = await events(record(71), { query: 'Topaz' })
      expect(many.truncated).toBe(true)
      expect(many.items).toHaveLength(20)
      expect(many.items[0]?.seq).toBe(47)
      expect(many.items.at(-1)?.seq).toBe(71)
      const denied = await events({ ...record(41), authorizeEvent: (_, seq) => seq !== 2 })
      expect(denied.items.some((hit) => hit.seq === 2)).toBe(false)
      await expect(events({ ...record(41), verifyDelivery: async () => false })).rejects.toMatchObject({
        code: 'DENIED',
      })
      // Generic pagination and explicitly limited requests stay on their normal order.
      const pages = (cursor?: string) =>
        idx.withView(record(41), 'record', () =>
          idx.query({
            access: { ...access, self: 'record' },
            kind: 'search',
            query: 'Quartz',
            title: '',
            workspace: '',
            sessionId: 'record',
            omitSelf: false,
            limit: 2,
            ...(cursor ? { cursor } : {}),
          }),
        )
      const eventFirst = await pages()
      expect(eventFirst.next).toBeTruthy()
      const second = await pages(eventFirst.next!)
      expect(second.items).toHaveLength(2)
      expect(new Set([...eventFirst.items, ...second.items].map((item) => item.seq)).size).toBe(4)
      expect(eventFirst.items.every((item) => item.group === undefined)).toBe(true)
      // The cached projection still has to match the Host proof before a tail may be used.
      {
        using cache = new DatabaseSync(HistoryIndex.v2Path(dir))
        cache.exec("UPDATE docs SET body='altered' WHERE session_id='reports' AND seq=3")
      }
      expect((await search('交接地点')).items).toEqual([])
      expect((await search('交接地点', question, 'reports')).items).toMatchObject([{ seq: 15 }])
      const caller = scope('root', 1)
      const peer = { ...scope('independent', 4), incarnation: id('independent', 1) }
      const proof: HistoryView = {
        ...caller,
        independent: async (key, incarnation, cut) =>
          key === peer.session && incarnation === peer.incarnation && cut === peer.cut ? peer : undefined,
      }
      expect((await search('RIVER CROSSING', caller)).items).toEqual([])
      expect((await search('RIVER CROSSING', proof)).items).toMatchObject([
        { sessionId: 'independent', seq: 2, snippet: expect.stringContaining('[river crossing] A45') },
      ])
      await expect(
        search('RIVER CROSSING', {
          ...proof,
          independent: async () => ({ ...peer, verifyDelivery: async () => false }),
        }),
      ).rejects.toMatchObject({ code: 'DENIED' })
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
      const messages = () => idx.readEvent(access, 'root', 2, 0, 20, 'messages')
      expect((await idx.withView(view, 'root', messages)).after.map((e) => e.seq)).toEqual([4])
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
      const earlier = () => idx.readEvent(access, 'root', 4, 4, 0, 'messages')
      expect((await idx.withView(redacted, 'root', earlier)).before).toEqual([])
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
