import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { defaultIds, SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { HistoryIndex } from '@agnes/history-index'
import { expect, it, vi } from 'vitest'
import { ev } from '../../host/test/adapters/events.js'
import { createContextRefReaders, resolveContextHistoryView } from '../src/assemble/context-ref-reader.js'
import { referencePrefix } from '../src/assemble/reference-prefix.js'
import { artifact, evidence, fixture, issueSuccessor, key, ref, text } from './context-ref-fixture.js'
import { issuePhysicalSummary } from './context-ref-summary.js'

const error = (code: string) => ({ ok: false, code })
it('reads only the issued span across the real SQLite fork, ledger and restricted spill projection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-ref-'))
  const f = await fixture(dir)
  try {
    const original = f.log.contextRef('main', ref)!
    expect(original.objectDigest).toBe(await f.storage.integrityDigestAt(key, 2))
    const child = await f.fork('child', 3)
    await f.log.append([ev('user/message', { content: [{ type: 'text', text: 'after cut' }] })])
    const grandchild = await f.fork('grandchild', child.log.lastSeq, child.log)
    const saved = { ...original, viewSession: key }
    expect(await f.pool.bind(grandchild, saved).first(ref, 'snapshot')).toMatchObject({
      text,
      version: original.version,
    })
    expect(await f.pool.bind({ ...child, lane: 'other' }, saved).first(ref, 'snapshot')).toEqual(
      error('DENIED'),
    )
    const sibling = await f.fork('sibling', 3)
    const childMapping = { ...child.log.contextRef('main', ref)!, viewSession: 'child' }
    expect(await f.pool.bind(sibling, childMapping).first(ref, 'snapshot')).toEqual(error('DENIED'))
    expect(await f.pool.bind(grandchild, childMapping).first(ref, 'snapshot')).toMatchObject({ text })
    const reader = f.pool.bind(child)
    const first = await reader.first(ref, 'snapshot', 6)
    expect(first).toEqual({
      ok: true,
      requested: ref,
      resolvedRef: ref,
      version: original.version,
      freshness: 'historical',
      expiresAt: null,
      spanSha: evidence.spanSha,
      spanBytes: 10,
      pageBounds: [0, 5],
      text: '😀e',
      lastPage: false,
      cursor: expect.any(String),
    })
    if (!first.ok || !first.cursor) throw new Error('missing cursor')
    expect(await reader.next(first.cursor)).toMatchObject({
      ok: true,
      pageBounds: [5, 10],
      text: '\u0301"\r\n',
      lastPage: true,
      cursor: null,
    })
    expect(await reader.first(ref, 'current')).toEqual(error('UNVERIFIED'))
    expect(await reader.first(ref, 'snapshot', 3)).toEqual(error('INVALID_REF'))
    expect(await reader.first(artifact, 'snapshot')).toEqual(error('UNAVAILABLE'))
    await f.projection.catchUp('child')
    expect(await reader.first(artifact, 'snapshot', 6)).toMatchObject({ text: '😀e', pageBounds: [0, 5] })
    const freshness: Array<() => boolean> = []
    let commits = 1
    const interleaved = createContextRefReaders({
      ...f.pages,
      async readPage(...args) {
        if (!f.pages.readPage) throw new Error('missing readPage')
        const page = await f.pages.readPage(...args)
        if ('code' in page || !page.current?.()) return page
        freshness.push(page.current)
        if (commits > 0) {
          commits--
          await sibling.log.append([ev('user/message', { content: [{ type: 'text', text: 'unrelated' }] })])
        }
        return page
      },
    }).bind(child)
    const recovered = await interleaved.first(artifact, 'snapshot', 6)
    expect(freshness.map((current) => current())).toEqual([false, true])
    expect(recovered).toMatchObject({ ok: true, text: text.slice(0, 3), pageBounds: [0, 5] })
    if (!recovered.ok || !recovered.cursor) throw new Error('missing artifact cursor')
    commits = 2
    expect(await interleaved.next(recovered.cursor)).toEqual(error('UNAVAILABLE'))
    expect(await interleaved.next(recovered.cursor)).toMatchObject({
      ok: true,
      text: text.slice(3),
      pageBounds: [5, 10],
      lastPage: true,
    })
    expect(
      await f.projection.read(
        'child',
        'main',
        f.log.contextRef('main', artifact)!.objectDigest,
        async () => () => true,
        16384,
      ),
    ).toEqual({ code: 'NOT_FOUND' })
    const { sessionRefReadTool } = await import(
      createRequire(new URL('../../base/extensions/session-query/package.json', import.meta.url)).resolve(
        '@agnes/session-query',
      )
    )
    const tool = async (args: Record<string, unknown>) => {
      const result = await sessionRefReadTool.execute(args, { refReader: f.pool.bind(child) })
      return JSON.parse(result.content[0].text)
    }
    const opened = await tool({ ref: artifact, mode: 'snapshot', pageBytes: 6 })
    expect(opened).toMatchObject({ ok: true, text: '😀e' })
    await child.log.append([
      ev('tool/result', {
        toolUseId: 'page-one',
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(opened) }],
        authz: { decisionId: 'ok' },
        enforcement: { level: 'full', scope: [] },
      }),
    ])
    expect(await tool({ cursor: opened.cursor })).toEqual(error('UNAVAILABLE'))
    await f.projection.catchUp(child.log.key)
    expect(await tool({ cursor: opened.cursor })).toMatchObject({
      ok: true,
      pageBounds: [5, 10],
      lastPage: true,
    })
    const view = await resolveContextHistoryView(child, dir)
    const idx = HistoryIndex.openV2(dir)
    try {
      idx.sync(dir)
      const access = { kind: 'caller', self: 'child', workspace: dir, principal: '' } as const
      const read = () => idx.readEvent(access, 'child', 2, 0, 5)
      expect((await idx.withView(view, 'child', read)).event.body).toContain('😀')
      expect(JSON.stringify(await idx.withView(view, 'child', read))).not.toContain('after cut')
      for (const kind of ['recall', 'search'] as const) {
        const query = () =>
          idx.query({
            access,
            kind,
            query: 'after cut',
            workspace: '',
            title: '',
            sessionId: '',
            omitSelf: false,
          })
        expect((await idx.withView(view, '', query)).items).toEqual([])
      }
      await expect(idx.withView(view, key, read, 4)).rejects.toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
      await expect(idx.withView(view, 'sibling', read)).rejects.toThrow(
        expect.objectContaining({ code: 'DENIED' }),
      )
    } finally {
      idx.close()
    }
    rmSync(HistoryIndex.v2Path(dir))
    const rebuilt = HistoryIndex.openV2(dir)
    try {
      rebuilt.sync(dir)
    } finally {
      rebuilt.close()
    }
    expect(await reader.first(ref, 'snapshot')).toMatchObject({ text, version: original.version })
    expect(await reader.first('r1.z.1', 'snapshot')).toEqual(error('NOT_FOUND'))
    const earlier = await f.fork('earlier', 1)
    expect(await f.pool.bind(earlier, saved).first(ref, 'snapshot')).toEqual(error('DENIED'))
    expect(await f.pool.bind(earlier).first(ref, 'snapshot')).toEqual(error('NOT_FOUND'))
    expect(await f.pool.bind(earlier).next(first.cursor)).toEqual(error('DENIED'))
    expect(await createContextRefReaders(f.pages).bind(child).next(first.cursor)).toEqual(
      error('INVALID_REF'),
    )
    f.renew()
    expect(await reader.next(first.cursor)).toEqual(error('VERSION_MISMATCH'))
    f.revoke()
    expect(await reader.next(first.cursor)).toEqual(error('DENIED'))
    expect(await reader.first('r1.zz.1', 'snapshot')).toEqual(error('DENIED'))
    expect(await reader.first('child#2', 'snapshot')).toEqual(error('INVALID_REF'))
    f.expire()
    expect(await f.reader.next(first.cursor)).toEqual(error('INVALID_REF'))
  } finally {
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('checks storage, missing sources, pinned versions and expiry before returning a current observation', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-ref-precedence-'))
  const f = await fixture(dir)
  try {
    const entry = f.log.contextRef('main', ref)!
    expect(
      await f.pool
        .bind(f.bound, { ...entry, viewSession: key, viewIncarnation: 'removed-instance' })
        .first(ref, 'snapshot'),
    ).toEqual(error('VERSION_MISMATCH'))
    const observation = ev('tool/result', {
      toolUseId: 'time',
      isError: false,
      content: [{ type: 'text', text }],
      authz: { decisionId: 'ok' },
      enforcement: { level: 'full', scope: [] },
    })
    const retained = ev(
      'x/core/tool-retention',
      {
        sourceEventId: observation.id,
        sourceOffset: -2,
        decision: 'inline',
        archiveState: 'absent',
        archiveEvidenceIndex: null,
        captureComplete: true,
        viewComplete: true,
        spanComplete: true,
        stamp: {
          policy: { volatility: 'volatile', rereadCost: 'cheap', maxAgeMs: 1 },
          observedAt: new Date(0).toISOString(),
          sourceVersion: null,
          sourceKey: null,
          refresh: null,
          deps: [],
          archive: null,
          evidence: [{ block: 0, bytes: evidence.byteBounds, spanSha: evidence.spanSha }],
        },
      },
      { origin: 'system', ignorable: true },
    )
    await f.log.append(
      [
        observation,
        ev(
          'x/core/context-ref-batch',
          {
            sourceOffset: -1,
            sourceEventId: observation.id,
            batch: 2,
            entries: [{ source: 0, block: 0, byteBounds: evidence.byteBounds, spanSha: evidence.spanSha }],
          },
          { origin: 'system' },
        ),
        retained,
      ],
      {
        contextAuthority: createContextAppendAuthority(
          f.log,
          new Map([[observation.id, { effectId: 'clock', evidence: [evidence] }]]),
        ),
      },
    )
    await f.log.fullVerified()
    const expired = f.pool.bind(f.bound)
    const timedRef = 'r1.2.1'
    expect(await expired.first(timedRef, 'current')).toEqual(error('EXPIRED'))
    expect(await expired.first(timedRef, 'snapshot')).toEqual(error('EXPIRED'))
    const exact = vi.spyOn(f.pages, 'readBlock')
    exact.mockImplementationOnce(() => {
      throw new Error('storage failed')
    })
    expect(await expired.first(timedRef, 'current')).toEqual(error('UNAVAILABLE'))
    exact.mockReturnValueOnce({ code: 'NOT_FOUND' })
    expect(await expired.first(timedRef, 'current')).toEqual(error('NOT_FOUND'))
    exact.mockRestore()
    const reader = createContextRefReaders({
      ...f.pages,
      readBlock(entry, reserve) {
        return reserve(9 * 1024 ** 2) ? f.pages.readBlock(entry, reserve) : { code: 'UNAVAILABLE' }
      },
    }).bind(f.bound)
    vi.restoreAllMocks()
    const first = await reader.first(ref, 'snapshot', 6)
    if (!first.ok || !first.cursor) throw new Error('missing cursor')
    expect(await reader.next(first.cursor, 5)).toEqual(error('INVALID_REF'))
    expect(await reader.next(first.cursor)).toEqual(error('UNAVAILABLE'))
  } finally {
    vi.restoreAllMocks()
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('rejects saved issuance and cursors after a same-key, same-text instance is deleted and rebuilt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-ref-rebuild-'))
  try {
    const first = await fixture(dir)
    const issued = first.log.contextRef('main', ref)!
    const page = await first.reader.first(ref, 'snapshot', 6)
    await first.close()
    rmSync(join(dir, 'sessions.db'))
    const replacement = await fixture(dir)
    try {
      const fresh = await replacement.reader.first(ref, 'snapshot')
      expect(fresh).toMatchObject({ ok: true, text })
      if (!page.ok || !page.cursor || !fresh.ok) throw new Error('missing reference')
      expect(fresh.version).not.toBe(issued.version)
      expect(
        await replacement.pool
          .bind(replacement.bound, { ...issued, viewSession: key })
          .first(ref, 'snapshot'),
      ).toEqual(error('VERSION_MISMATCH'))
      expect(await replacement.reader.next(page.cursor)).toEqual(error('INVALID_REF'))
    } finally {
      await replacement.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('binds the rewritten summary marker to the original physical message and both UTF-8 endpoints', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-summary-ref-'))
  const f = await fixture(dir)
  try {
    const { entry, companion, rewrite } = await issuePhysicalSummary(f.log, '原句😀')
    const reader = f.pool.bind(f.bound)
    expect(await reader.first(entry.ref, 'snapshot')).toMatchObject({
      text: '原句😀',
      spanSha: sha256Hex('原句😀'),
      version: entry.version,
    })
    const cut = f.log.lastSeq
    const fake = vi.spyOn(f.log, 'contextRef')
    const physical = { ...entry.origin, eventId: companion.id, seq: cut - 2 }
    fake.mockReturnValue({
      ...entry,
      origin: physical,
      objectDigest: (await f.storage.integrityDigestAt(key, physical.seq))!,
      byteBounds: [0, Buffer.byteLength(rewrite)],
      spanSha: sha256Hex(rewrite),
      objectSize: Buffer.byteLength(rewrite),
    })
    expect(await reader.first(entry.ref, 'snapshot')).toEqual(error('UNVERIFIED'))
    for (const [at, ok] of [
      [1, false],
      [2, true],
    ] as const) {
      fake.mockReturnValue({ ...entry, byteBounds: [at, at], spanSha: sha256Hex('') })
      const value = await reader.first(entry.ref, 'snapshot')
      expect(value).toMatchObject(ok ? { ok: true, text: '', lastPage: true } : error('VERSION_MISMATCH'))
    }
    fake.mockRestore()
    using changed = new DatabaseSync(join(dir, 'sessions.db'))
    const before = f.pages.readBlock(entry, (bytes) => {
      // Interleave the writer after SQLite measured the row and before its variable-size read.
      if (bytes >= entry.objectSize + 128)
        changed
          .prepare(
            "UPDATE events SET data=json_set(data,'$.stopReason','length') WHERE session_key=? AND seq=?",
          )
          .run(key, entry.origin.seq)
      return true
    })
    expect(before).toEqual({ text: '«原句😀»' })
    expect(await reader.first(entry.ref, 'snapshot')).toEqual(error('UNAVAILABLE'))
  } finally {
    vi.restoreAllMocks()
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it.each(['approval', 'retention'])(
  'masks a restricted %s dependency across exact reads, coordinates, spill roots, snippets, summaries, titles and reference history',
  async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-derived-domain-'))
    const restriction = [
      { origin: { session: 'restricted', incarnation: 'other', lane: 'main' }, requiredSeq: 2 },
    ]
    const f = await fixture(
      dir,
      kind === 'approval' ? restriction : [],
      '',
      kind === 'retention' ? restriction : undefined,
    )
    try {
      const direct = await issueSuccessor(f.log)
      const { entry } = await issuePhysicalSummary(f.log, 'restrictedkeyword')
      await f.log.append([
        ev('x/host/session-title', { status: 'generated', title: 'restrictedkeyword' }, { origin: 'system' }),
        ev(
          'user/message',
          { content: [{ type: 'text', text: 'restrictedkeyword' }] },
          { sourceEventSeqs: [1] },
        ),
      ])
      const child = await f.fork('child', f.log.lastSeq)
      const view = await resolveContextHistoryView(child, dir)
      const idx = HistoryIndex.openV2(dir)
      const access = { kind: 'caller', self: 'child', workspace: dir, principal: 'owner' } as const
      try {
        idx.sync(dir)
        const hot = f.bound
        for (const state of ['issued', 'replayed']) {
          const caller = state === 'issued' ? hot : await f.reopen(hot.log)
          const scope = await resolveContextHistoryView(caller, dir)
          const reader = f.pool.bind(caller)
          expect(await reader.first(entry.ref, 'snapshot')).toEqual(error('DENIED'))
          expect(await reader.first(ref, 'snapshot')).toEqual(error('DENIED'))
          expect(await reader.first('r1.1.3', 'snapshot')).toEqual(error('DENIED'))
          expect(await reader.first(direct.ref, 'snapshot')).toEqual(error('DENIED'))
          await expect(
            idx.withView(
              scope,
              key,
              () => idx.readEvent({ ...access, self: key }, key, direct.origin.seq, 0, 0),
              direct.origin.seq,
            ),
          ).rejects.toMatchObject({ code: 'DENIED' })
          await expect(
            idx.withView(
              scope,
              key,
              () => idx.readEvent({ ...access, self: key }, key, entry.origin.seq, 0, 0),
              entry.origin.seq,
            ),
          ).rejects.toMatchObject({ code: 'DENIED' })
          await f.projection.catchUp(key)
          expect(
            await f.projection.read(
              key,
              'main',
              sha256Hex(text),
              async (_head, dependencies) => {
                const snap = await caller.resolveAuthSnapshot({
                  session: key,
                  lane: 'main',
                  incarnation: entry.origin.incarnation,
                  cut: caller.log.lastSeq,
                  purpose: 'model-read',
                })
                return () => caller.historyAuthorizer.authorize(snap.ctx, dependencies, snap.snapshot).allow
              },
              1024,
            ),
          ).toEqual({ code: 'DENIED' })
        }
        for (const seq of [
          2,
          entry.origin.seq - 1,
          entry.origin.seq,
          entry.origin.seq + 2,
          entry.origin.seq + 3,
        ]) {
          await expect(
            idx.withView(view, 'child', () => idx.readEvent(access, 'child', seq, 1, 1), seq),
          ).rejects.toMatchObject({ code: 'DENIED' })
        }
        expect(
          (await idx.withView(view, 'child', () => idx.readEvent(access, 'child', 1, 0, 20))).after,
        ).toEqual([])
        expect((await idx.withView(view, 'child', () => idx.traceEvent(access, 'child', 1))).citedBy).toEqual(
          [],
        )
        for (const kind of ['search', 'recall', 'list'] as const) {
          const q = {
            access,
            kind,
            query: kind === 'list' ? '' : 'restrictedkeyword',
            title: '',
            workspace: '',
            sessionId: '',
            omitSelf: false,
          }
          expect(JSON.stringify(await idx.withView(view, '', () => idx.query(q)))).not.toContain(
            'restrictedkeyword',
          )
        }
        const refs = referencePrefix(child, { maxBytes: 1024, maxSourceBytes: 2048, headFraction: 0.5 })
        expect((await refs.search('restrictedkeyword')).items).toEqual([])
        await expect(refs.read(key)).rejects.toThrow()
      } finally {
        idx.close()
      }
    } finally {
      await f.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.each(['cold', 'warm'])(
  'withholds search and audit while verifying a %s log and refuses a corrupt middle row or closed issuer',
  async (state) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-verified-search-'))
    const f = await fixture(dir)
    let cold: SessionLogImpl | undefined
    try {
      await f.log.append([
        ev('user/message', { content: [{ type: 'text', text: 'middle' }] }),
        ev('user/message', { content: [{ type: 'text', text: 'intact tail' }] }),
      ])
      const issued = await resolveContextHistoryView(f.bound, dir)
      if (state === 'cold') {
        await f.log.close()
        const ids = defaultIds()
        cold = await SessionLogImpl.open({
          storage: f.storage,
          key,
          ids,
          writerRunId: ids.ulid(),
          clock: Date.now,
          ttlMs: 60000,
        })
        expect(cold.historyVerified).toBe(false)
      }
      const bound = { ...f.bound, log: cold ?? f.log }
      const scan = f.storage.scanIntegrity.bind(f.storage)
      let resume!: () => void
      const barrier = new Promise<void>((done) => {
        resume = done
      })
      let started!: () => void
      const waiting = new Promise<void>((done) => {
        started = done
      })
      vi.spyOn(f.storage, 'scanIntegrity').mockImplementation(async (key, query) => {
        started()
        await barrier
        return scan(key, query)
      })
      let delivered = false
      const pending = Promise.allSettled(
        (['search', 'audit'] as const).map((purpose) =>
          resolveContextHistoryView(bound, dir, purpose).then((v) => {
            delivered = true
            return v
          }),
        ),
      )
      await waiting
      expect(delivered).toBe(false)
      using writer = new DatabaseSync(join(dir, 'sessions.db'))
      writer
        .prepare('UPDATE events SET data=? WHERE session_key=? AND seq=4')
        .run(JSON.stringify({ content: [{ type: 'text', text: 'changed' }] }), key)
      resume()
      expect((await pending).map((result) => result.status)).toEqual(['rejected', 'rejected'])
      expect(delivered).toBe(false)
      await f.log.close()
      expect(issued.current()).toBe(false)
      expect(await issued.verifyDelivery()).toBe(false)
    } finally {
      vi.restoreAllMocks()
      await cold?.close()
      await f.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)

it.each(['audit', 'search'] as const)(
  'stops physical %s verification between pages on cancellation',
  async (purpose) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-prefix-cancel-'))
    const f = await fixture(dir)
    try {
      await f.log.fullVerified()
      const ac = new AbortController()
      const scan = f.storage.scanIntegrity.bind(f.storage)
      let pages = 0
      vi.spyOn(f.storage, 'scanIntegrity').mockImplementation(async (key, q) => {
        const rows = await scan(key, { ...q, limit: 1 })
        if (++pages === 2) ac.abort()
        return rows
      })
      await expect(resolveContextHistoryView(f.bound, dir, purpose, ac.signal)).rejects.toThrow()
      expect(pages).toBe(2)
      expect((await resolveContextHistoryView(f.bound, dir, purpose)).current()).toBe(true)
      expect(pages).toBeGreaterThan(2)
    } finally {
      vi.restoreAllMocks()
      await f.close()
      rmSync(dir, { recursive: true, force: true })
    }
  },
)
it('meters concurrent cursor retries against one physical budget and reauthorizes a depleted cursor before decoding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-ref-budget-'))
  const f = await fixture(dir, [], 'x'.repeat(6 * 1024 ** 2), [], 'retention'.repeat(32768))
  mkdirSync(join(dir, 'tables'), { recursive: true })
  const ownerDb = new DatabaseSync(join(dir, 'tables', 'meter.db'))
  ownerDb.exec(`CREATE TABLE context_active_owners(session_id,principal_id,parent_session_id,boundary_seq);
    CREATE TABLE context_workspace_bindings(session_key,workspace_id,revision,canonical_root,roots)`)
  ownerDb.prepare('INSERT INTO context_active_owners VALUES(?,?,NULL,NULL)').run(key, 'owner')
  ownerDb
    .prepare('INSERT INTO context_workspace_bindings VALUES(?,?,1,?,?)')
    .run(key, 'w', dir, JSON.stringify(['large root'.repeat(32768)]))
  const { openHistoryBindings } = await import(
    createRequire(new URL('../../host/package.json', import.meta.url)).resolve('@agnes/host')
  )
  const measured = openHistoryBindings(dir, 'meter', f.storage, () => true)
  try {
    const child = await f.fork('meter-child', f.log.lastSeq)
    ownerDb
      .prepare('INSERT INTO context_active_owners VALUES(?,?,?,?)')
      .run(child.log.key, 'owner', key, f.log.lastSeq)
    ownerDb
      .prepare('INSERT INTO context_workspace_bindings VALUES(?,?,1,?,?)')
      .run(child.log.key, 'w', dir, '[]')
    const transferred: number[] = []
    let reserveIntent!: (bytes: number) => boolean
    const physical = f.pages.readPage!
    const reader = createContextRefReaders({
      ...f.pages,
      readPage(session, lane, ref, version, offset, pageBytes, authorize, reserve, head) {
        reserveIntent = reserve
        return physical(
          session,
          lane,
          ref,
          version,
          offset,
          pageBytes,
          authorize,
          (bytes) => {
            if (!reserve(bytes)) return false
            transferred.push(bytes)
            return true
          },
          head,
        )
      },
    }).bind({ ...child, ...measured })
    await f.projection.catchUp(child.log.key)
    const first = await reader.first(artifact, 'snapshot', 6)
    if (!first.ok || !first.cursor) throw new Error('missing first page')
    const retries = await Promise.all([reader.next(first.cursor), reader.next(first.cursor)])
    expect(retries.filter((p) => p.ok)).toHaveLength(1)
    expect(retries.filter((p) => !p.ok)).toEqual([error('UNAVAILABLE')])
    const object = f.log.contextRef('main', artifact)!
    expect(transferred).toEqual([object.objectSize, object.objectSize])
    expect(first.pageBounds).toEqual([0, 5])
    expect(retries.find((p) => p.ok)).toMatchObject({ pageBounds: [5, 10], lastPage: true })
    // Reserve the remaining funds for a competing read on the same intent.
    for (let n = 16 * 1024 ** 2; n >= 1; n /= 2) reserveIntent(n)
    expect(reserveIntent(1)).toBe(false)
    // Count the values SQLite actually returns across every query on repeated zero-balance reads.
    let bytes = 0
    function count(row: ReturnType<StatementSync['get']>) {
      for (const value of Object.values(row ?? {}))
        bytes +=
          typeof value === 'string'
            ? Buffer.byteLength(value)
            : value instanceof Uint8Array
              ? value.byteLength
              : 8
    }
    const { get, all } = StatementSync.prototype
    const single = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (
      this: StatementSync,
      ...args
    ) {
      const row = Reflect.apply(get, this, args)
      count(row)
      return row
    })
    const multiple = vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (
      this: StatementSync,
      ...args
    ) {
      const rows = Reflect.apply(all, this, args)
      for (const row of rows) count(row)
      return rows
    })
    try {
      for (let n = 0; n < 8; n++) expect(await reader.next(first.cursor)).toEqual(error('UNAVAILABLE'))
      ownerDb.prepare('UPDATE context_workspace_bindings SET revision=2 WHERE session_key=?').run(key)
      expect(await reader.next(first.cursor)).toEqual(error('VERSION_MISMATCH'))
      ownerDb
        .prepare('UPDATE context_active_owners SET principal_id=? WHERE session_id=?')
        .run('another', key)
      expect(await reader.next(first.cursor)).toEqual(error('DENIED'))
      for (let n = 0; n < 1024; n++) {
        const result = await reader.next(first.cursor)
        if (!result.ok && result.code === 'INVALID_REF') break
        expect(result).toEqual(error('DENIED'))
      }
      expect(bytes).toBeLessThanOrEqual(16 * 1024)
      const exhausted = bytes
      expect(await reader.next(first.cursor)).toEqual(error('INVALID_REF'))
      expect(bytes).toBe(exhausted)
    } finally {
      single.mockRestore()
      multiple.mockRestore()
    }
    const confirm = f.pages.confirm
    let changeOnRenew = false
    const concurrent = createContextRefReaders({
      ...f.pages,
      confirm(witness, reserve) {
        const result = confirm(witness, reserve)
        if (changeOnRenew) f.changePrincipal()
        return result
      },
    }).bind(f.bound)
    const page = await concurrent.first(ref, 'snapshot', 6)
    if (!page.ok || !page.cursor) throw new Error('missing ledger cursor')
    changeOnRenew = true
    expect(await concurrent.next(page.cursor)).toEqual(error('DENIED'))
  } finally {
    measured.close()
    ownerDb.close()
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

it('admits a verified physical v1 parent inside its fork cut and fails closed on a cycle or changed anchor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-legacy-parent-'))
  const f = await fixture(dir)
  const ids = defaultIds()
  const legacy = await SessionLogImpl.open({
    storage: f.storage,
    key: 'legacy',
    ids,
    writerRunId: ids.ulid(),
    clock: Date.now,
    ttlMs: 60000,
  })
  const idx = HistoryIndex.openV2(dir)
  try {
    await legacy.append([
      ev(
        'session/start',
        { key: 'legacy', agnesVersion: 'test', preset: null, resolvedProfileHash: null },
        { origin: 'system', lane: 'archive' },
      ),
      ev('user/message', { content: [{ type: 'text', text: 'physical legacy message' }] }),
    ])
    const nested = await f.fork('legacy-fork', 1, legacy, true)
    const message = ev(
      'assistant/message',
      { content: [{ type: 'text', text: 'nested legacy original' }], stopReason: 'end_turn' },
      { origin: 'model' },
    )
    const { firstSeq: originalSeq } = await nested.log.append([
      message,
      ev('user/message', { content: [{ type: 'text', text: 'fork boundary' }] }),
    ])
    const cut = nested.log.lastSeq
    const upgraded = await f.fork('nested-upgrade', cut, nested.log)
    const [start] = await nested.log.scan({ type: 'session/start', order: 'desc', limit: 1 })
    const { entry } = await issuePhysicalSummary(upgraded.log, 'new quote', [], {
      id: 2,
      origin: {
        session: nested.log.key,
        incarnation: start!.id,
        lane: 'main',
        seq: originalSeq,
        eventId: message.id,
      },
      role: 'assistant',
      trust: 'trusted',
      purpose: 'owner-task',
      objectDigest: (await f.storage.integrityDigestAt(nested.log.key, originalSeq))!,
      block: 0,
      bytes: [0, 22],
      spanSha: sha256Hex('nested legacy original'),
      deps: [],
    })
    const reader = f.pool.bind(upgraded)
    const first = await reader.first(entry.ref, 'snapshot', 6)
    if (!first.ok || !first.cursor) throw new Error(JSON.stringify(first))
    expect(await reader.next(first.cursor)).toMatchObject({ ok: true, text: ' legac' })
    using alter = new DatabaseSync(join(dir, 'sessions.db'))
    alter
      .prepare('INSERT INTO ledger_context_sessions_v2(session_key,metadata) VALUES(?,?)')
      .run(legacy.key, '{}')
    expect(await reader.next(first.cursor)).toEqual(error('DENIED'))
    alter.prepare('DELETE FROM ledger_context_sessions_v2 WHERE session_key=?').run(legacy.key)
    expect(await reader.next(first.cursor)).toMatchObject({ ok: true, text: ' legac' })
    const boundary = alter
      .prepare('SELECT data FROM events WHERE session_key=? AND seq=?')
      .get(nested.log.key, cut)!
    alter
      .prepare(
        "UPDATE events SET data=json_set(data,'$.content[0].text','changed boundary') WHERE session_key=? AND seq=?",
      )
      .run(nested.log.key, cut)
    expect(await reader.next(first.cursor)).toEqual(error('DENIED'))
    alter
      .prepare('UPDATE events SET data=? WHERE session_key=? AND seq=?')
      .run(boundary.data!, nested.log.key, cut)
    expect(await reader.next(first.cursor)).toMatchObject({ ok: true, text: ' legac' })
    alter
      .prepare('UPDATE events SET id=? WHERE session_key=? AND seq=?')
      .run('invalidated-cut', nested.log.key, cut)
    expect(await reader.next(first.cursor)).toEqual(error('DENIED'))
    const child = await f.fork('upgrade', 2, legacy)
    await legacy.append([
      ev('user/message', { content: [{ type: 'text', text: 'beyond the inherited cut' }] }),
    ])
    const v = await resolveContextHistoryView(child, dir)
    idx.sync(dir)
    const access = { kind: 'caller', self: 'upgrade', workspace: dir, principal: 'owner' } as const
    const read = () => idx.readEvent(access, 'upgrade', 2, 0, 1)
    expect((await idx.withView(v, 'upgrade', read, 2)).event.text).toBe('physical legacy message')
    await expect(idx.withView(v, 'legacy', read, 3)).rejects.toMatchObject({ code: 'DENIED' })
    await expect(resolveContextHistoryView({ ...child, lane: 'other' }, dir)).rejects.toThrow()
    using cached = new DatabaseSync(HistoryIndex.v2Path(dir))
    const forged = cached.prepare("UPDATE docs SET body=? WHERE session_id='legacy' AND seq=2")
    forged.run('stale body from an unrelated snapshot')
    await expect(idx.withView(v, 'upgrade', read, 2)).rejects.toMatchObject({ code: 'DENIED' })
    cached.exec(
      `UPDATE sessions SET basis=json_set(basis,'$.edge.parentKey','upgrade','$.edge.parentIncarnation',json_extract(basis,'$.incarnation')), parent_id='upgrade' WHERE session_id='upgrade'`,
    )
    await expect(idx.withView(v, 'upgrade', read, 2)).rejects.toMatchObject({ code: 'DENIED' })
    using writer = new DatabaseSync(join(dir, 'sessions.db'))
    writer.exec(
      `UPDATE ledger_context_sessions_v2 SET metadata=json_set(metadata,'$.parentAnchor.boundaryEventId','changed') WHERE session_key='upgrade'`,
    )
    expect(await v.verifyDelivery()).toBe(false)
    await expect(resolveContextHistoryView(child, dir)).rejects.toThrow()
  } finally {
    idx.close()
    await legacy.close()
    await f.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
