import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, Kernel, SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { HistoryIndex } from '@agnes/history-index'
import { createContextSpillStore, createSpillProjection } from '@agnes/host-artifacts'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { expect, it, vi } from 'vitest'
import { ev } from '../../host/test/adapters/events.js'
import {
  createContextRefReaders,
  resolveContextHistoryView,
  sqliteContextPageStorage,
} from '../src/assemble/context-ref-reader.js'
import { createHistoryAuthority, historyBinding } from '../src/assemble/history-authorizer.js'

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

async function fixture(dir: string) {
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
          principal: 'owner',
          workspace: 'w',
          root: dir,
          revision,
          extraRoots: [],
          ...edge,
        })
      )
    },
    admitView: () => allowed,
  })
  const receipt = ev('tool/result', {
    toolUseId: 't',
    isError: false,
    content: [{ type: 'text', text }],
    authz: { decisionId: 'ok' },
    enforcement: { level: 'full', scope: [] },
  })
  const object = JSON.stringify([
    { type: 'text', text: 'unauthorized' },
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
    new Map([[receipt.id, { effectId: 'e', evidence: [evidence, json] }]]),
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
  async function fork(id: string, cut: number) {
    const child = await log.forkInto(cut, id, {
      actor: receipt.actor,
      agnesVersion: 'test',
      preset: null,
      resolvedProfileHash: null,
      writerRunId: ids.ulid(),
      lane: 'main',
    })
    logs.push(child)
    bound.set(id, { parent: key, forkAt: cut })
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
      expect(idx.withView(view, 'child', read).event.body).toContain('😀')
      expect(JSON.stringify(idx.withView(view, 'child', read))).not.toContain('after cut')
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
        expect(idx.withView(view, '', query).items).toEqual([])
      }
      expect(() => idx.withView(view, key, read, 4)).toThrow(expect.objectContaining({ code: 'DENIED' }))
      expect(() => idx.withView(view, 'sibling', read)).toThrow(expect.objectContaining({ code: 'DENIED' }))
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
    vi.spyOn(f.log, 'contextRef').mockReturnValue({ ...entry, expiresAt: new Date(0).toISOString() })
    expect(await f.reader.first(ref, 'current')).toEqual(error('EXPIRED'))
    const exact = vi.spyOn(f.storage, 'scanIntegrity')
    exact.mockRejectedValueOnce(new Error('storage failed'))
    expect(await f.reader.first(ref, 'current')).toEqual(error('UNAVAILABLE'))
    exact.mockResolvedValueOnce([])
    expect(await f.reader.first(ref, 'current')).toEqual(error('NOT_FOUND'))
    exact.mockRestore()
    const reader = createContextRefReaders({ ...f.pages, rowBytes: () => 9 * 1024 ** 2 }).bind(f.bound)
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
