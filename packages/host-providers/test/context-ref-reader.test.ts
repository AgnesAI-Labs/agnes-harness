import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, Kernel, SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { HistoryIndex } from '@agnes/history-index'
import { createContextSpillStore, createSpillProjection } from '@agnes/host-artifacts'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { AuthDep } from '@agnes/protocol/gen/context-pipeline'
import { expect, it, vi } from 'vitest'
import { ev } from '../../host/test/adapters/events.js'
import {
  createContextRefReaders,
  resolveContextHistoryView,
  sqliteContextPageStorage,
} from '../src/assemble/context-ref-reader.js'
import { createHistoryAuthority, historyBinding } from '../src/assemble/history-authorizer.js'
import { referencePrefix } from '../src/assemble/reference-prefix.js'
import { issuePhysicalSummary } from './context-ref-summary.js'

const pins = { refs: 'scoped-v1', results: 'typed', assembly: 'layered', summary: 'structured-sync' } as const
const key = 'main-session',
  ref = 'r1.1.1',
  artifact = 'r1.1.2'
const text = '😀e\u0301"\r\n'
const evidence = {
  block: 0,
  spanSha: sha256Hex(text),
  byteBounds: [0, Buffer.byteLength(text)] as const,
  deps: [],
}

async function fixture(dir: string, deps: AuthDep[] = [], objectPadding = '') {
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const ids = defaultIds()
  const log = await SessionLogImpl.open({
    storage,
    key,
    ids,
    writerRunId: ids.ulid(),
    clock: Date.now,
    ttlMs: 60000,
    contextPipeline: pins,
    contextStart: [
      ev(
        'session/start',
        {
          key,
          contextPipeline: pins,
          resolvedProfileHash: null,
          preset: null,
          agnesVersion: 'test',
        },
        { origin: 'system' },
      ),
    ],
  })
  const logs = [log]
  const db = new DatabaseSync(join(dir, 'sessions.db'), { readOnly: true })
  const bindings = new DatabaseSync(':memory:')
  bindings.exec(
    'CREATE TABLE context_active_owners(session_id,principal_id,parent_session_id); CREATE TABLE context_workspace_bindings(session_key,workspace_id,canonical_root,roots)',
  )
  const bound = new Map<string, { parent: string | null; forkAt: number | null }>()
  let principal = 'owner'
  let revision = 1,
    allowed = true,
    now = 1
  bound.set(key, { parent: null, forkAt: null })
  const history = createHistoryAuthority({
    storage,
    epoch: Kernel.contextHistory.authEpoch,
    binding(id) {
      const edge = bound.get(id)
      return (
        edge &&
        historyBinding({
          key: id,
          principal,
          workspace: 'w',
          root: dir,
          revision,
          extraRoots: [],
          ...edge,
        })
      )
    },
    admitView: () => allowed,
    audit: () => allowed,
  })
  const receipt = ev('tool/result', {
    toolUseId: 't',
    isError: false,
    content: [{ type: 'text', text }],
    authz: { decisionId: 'ok' },
    enforcement: { level: 'full', scope: [] },
  })
  const object = JSON.stringify([
    { type: 'text', text: 'unauthorized' + objectPadding },
    { type: 'text', text: 'X' + text + 'Y' },
  ])
  const hold = await createContextSpillStore(dir).stage(
    {
      session: key,
      incarnation: log.contextIdentity!.incarnation,
      lane: 'main',
      effectId: 'e',
      resultId: receipt.id,
    },
    object,
  )
  const json = {
    ...evidence,
    block: 1,
    byteBounds: [1, 1 + Buffer.byteLength(text)] as const,
    artifact: {
      objectSha: hold.objectSha,
      objectSize: hold.size,
      codec: 'content-json-v1' as const,
      mime: 'application/json',
    },
  }
  const entries = [evidence, json].map((e, source) => ({
    source,
    block: e.block,
    spanSha: e.spanSha,
    byteBounds: e.byteBounds,
  }))
  const authority = createContextAppendAuthority(
    log,
    new Map([
      [
        receipt.id,
        {
          effectId: 'e',
          evidence: [
            { ...evidence, deps },
            { ...json, deps },
          ],
        },
      ],
    ]),
  )
  await log.append(
    [
      receipt,
      ev(
        'x/core/context-ref-batch',
        { batch: 1, sourceEventId: receipt.id, sourceOffset: -1, entries },
        { origin: 'system' },
      ),
    ],
    { contextAuthority: authority },
  )
  await log.fullVerified()
  const projection = createSpillProjection(dir, storage)
  const pages = sqliteContextPageStorage(db, bindings, projection.readPage)
  const pool = createContextRefReaders(pages, () => now)
  const binding = (log: SessionLogImpl) => ({ log, lane: 'main', ...history })
  async function fork(id: string, cut: number, parent = log) {
    if (!bound.has(parent.key)) bound.set(parent.key, { parent: null, forkAt: null })
    const child = await parent.forkInto(cut, id, {
      contextPipeline: pins,
      actor: receipt.actor,
      agnesVersion: 'test',
      preset: null,
      resolvedProfileHash: null,
      writerRunId: ids.ulid(),
      lane: 'main',
    })
    logs.push(child)
    bound.set(id, { parent: parent.key, forkAt: cut })
    await child.fullVerified()
    return binding(child)
  }
  return {
    log,
    pages,
    storage,
    projection,
    pool,
    bound: binding(log),
    fork,
    reader: pool.bind(binding(log)),
    changePrincipal: () => {
      principal = 'another'
    },
    revoke: () => {
      allowed = false
    },
    renew: () => {
      revision++
    },
    resume: () => {
      allowed = true
    },
    expire: () => {
      now += 61000
    },
    async close() {
      db.close()
      bindings.close()
      for (const l of logs.reverse()) await l.close()
      await storage.close()
    },
  }
}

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
    expect(
      await f.projection.read(
        'child',
        'main',
        f.log.contextRef('main', artifact)!.objectDigest,
        async () => () => true,
        16384,
      ),
    ).toEqual({ code: 'DENIED' })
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
      expect(bytes).toBeGreaterThan(entry.objectSize)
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

it('masks an unapproved dependency across exact reads, coordinates, snippets, summaries, titles and reference history', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-derived-domain-'))
  const f = await fixture(dir, [
    { origin: { session: 'restricted', incarnation: 'other', lane: 'main' }, requiredSeq: 2 },
  ])
  try {
    await issuePhysicalSummary(f.log, 'restrictedkeyword')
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
      expect(await f.pool.bind(child).first(ref, 'snapshot')).toEqual(error('DENIED'))
      for (const seq of [2, 4, 5, 7, 8]) {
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
})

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

it('meters concurrent cursor retries against one physical budget and reauthorizes a depleted cursor before decoding', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-ref-budget-'))
  const f = await fixture(dir, [], 'x'.repeat(6 * 1024 ** 2))
  try {
    const transferred: number[] = []
    const physical = f.pages.readPage!
    const reader = createContextRefReaders({
      ...f.pages,
      readPage(session, lane, ref, version, offset, pageBytes, authorize, reserve, head) {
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
    }).bind(f.bound)
    await f.projection.catchUp(key)
    const first = await reader.first(artifact, 'snapshot', 6)
    if (!first.ok || !first.cursor) throw new Error('missing first page')
    const retries = await Promise.all([reader.next(first.cursor), reader.next(first.cursor)])
    expect(retries.filter((p) => p.ok)).toHaveLength(1)
    expect(retries.filter((p) => !p.ok)).toEqual([error('UNAVAILABLE')])
    const object = f.log.contextRef('main', artifact)!
    expect(transferred).toEqual([object.objectSize, object.objectSize])
    expect(first.pageBounds).toEqual([0, 5])
    expect(retries.find((p) => p.ok)).toMatchObject({ pageBounds: [5, 10], lastPage: true })
    f.projection.clear(key)
    f.renew()
    expect(await reader.next(first.cursor)).toEqual(error('VERSION_MISMATCH'))
    f.revoke()
    expect(await reader.next(first.cursor)).toEqual(error('DENIED'))
    f.resume()
    const confirm = f.pages.confirm
    const concurrent = createContextRefReaders({
      ...f.pages,
      confirm(witness) {
        const result = confirm(witness)
        f.changePrincipal()
        return result
      },
    }).bind(f.bound)
    const page = await concurrent.first(ref, 'snapshot', 6)
    if (!page.ok || !page.cursor) throw new Error('missing ledger cursor')
    expect(await concurrent.next(page.cursor)).toEqual(error('DENIED'))
  } finally {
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
        { origin: 'system' },
      ),
      ev('user/message', { content: [{ type: 'text', text: 'physical legacy message' }] }),
    ])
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
