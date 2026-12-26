import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import { defaultIds, SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import * as physicalHistory from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { expect, it, vi } from 'vitest'
import { ev } from '../../host/test/adapters/events.js'
import { CONTEXT_SPILL_DATABASE, createContextSpillStore } from '../src/context-spill.js'
import { createSpillProjection } from '../src/context-spill-reader.js'

it('distinguishes object absence from database faults, validates empty endpoints and observes head changes without reading new payloads', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-page-'))
  const storage = createSqliteStorage({ file: join(dir, 'sessions.db') })
  const contextPipeline = {
    assembly: 'layered',
    summary: 'structured-sync',
    refs: 'scoped-v1',
    results: 'typed',
  } as const
  const ids = defaultIds(),
    key = 's'
  const log = await SessionLogImpl.open({
    storage,
    key,
    ids,
    clock: Date.now,
    writerRunId: ids.ulid(),
    ttlMs: 60000,
    contextPipeline,
    contextStart: [
      ev(
        'session/start',
        { key, contextPipeline, preset: null, resolvedProfileHash: null, agnesVersion: 'test' },
        { origin: 'system' },
      ),
    ],
  })
  const projection = createSpillProjection(dir, storage)
  try {
    const receipt = ev('tool/result', {
      toolUseId: 't',
      content: [{ type: 'text', text: 'receipt' }],
      isError: false,
      authz: { decisionId: 'ok' },
      enforcement: { level: 'full', scope: [] },
    })
    const staged = await createContextSpillStore(dir).stage(
      {
        session: key,
        incarnation: log.contextIdentity!.incarnation,
        lane: 'main',
        effectId: 'e',
        resultId: receipt.id,
      },
      '😀',
    )
    const evidence = [
      [0, 0],
      [2, 2],
      [4, 4],
      [0, 4],
    ].map(([lo, hi]) => ({
      block: 0,
      spanSha: lo === hi ? sha256Hex('') : staged.objectSha,
      byteBounds: [lo!, hi!] as const,
      deps: [],
      artifact: {
        objectSha: staged.objectSha,
        objectSize: staged.size,
        codec: 'utf8' as const,
        mime: 'text/plain',
      },
    }))
    await log.append(
      [
        receipt,
        ev(
          'x/core/context-ref-batch',
          {
            batch: 1,
            sourceOffset: -1,
            sourceEventId: receipt.id,
            entries: evidence.map(({ block, spanSha, byteBounds }, source) => ({
              source,
              block,
              spanSha,
              byteBounds,
            })),
          },
          { origin: 'system' },
        ),
      ],
      {
        contextAuthority: createContextAppendAuthority(
          log,
          new Map([[receipt.id, { effectId: 'e', evidence }]]),
        ),
      },
    )
    await log.fullVerified()
    await log.append([ev('user/message', { content: [{ type: 'text', text: 'ordinary cut' }] })])
    const expected = {
      cut: log.lastSeq,
      incarnation: log.contextIdentity!.incarnation,
      digest: (await storage.integrityDigestAt(key, log.lastSeq))!,
    }
    const whole = (target = projection, signal?: AbortSignal) =>
      target.read(key, 'main', staged.objectSha, async () => () => true, 4, signal)
    const read = (slot: number, reserve: (n: number) => boolean = (n) => n === 4, target = projection) => {
      const ref = 'r1.1.' + slot
      return target.readPage(
        key,
        'main',
        ref,
        log.contextRef('main', ref)!.version,
        0,
        5,
        () => true,
        reserve,
        { ...expected, issuance: log.contextRef('main', ref)!.issuance },
      )
    }
    const other = await SessionLogImpl.open({
      storage,
      key: 'other',
      ids,
      clock: Date.now,
      writerRunId: ids.ulid(),
      ttlMs: 60000,
    })
    const writeOther = () =>
      other.append([ev('user/message', { content: [{ type: 'text', text: 'other' }] })])
    let duringScan: (() => Promise<unknown>) | undefined
    const cold = createSpillProjection(dir, storage, { refreshPages: true })
    const cancel = new AbortController()
    let pages = 0
    let transaction: DatabaseSync | undefined
    const originalReader = physicalHistory.sqliteHistoryRows
    const reader = vi.spyOn(physicalHistory, 'sqliteHistoryRows').mockImplementation((db) => {
      transaction = db
      const actual = originalReader(db)
      return {
        ...actual,
        prefixStorage(...args) {
          const prefix = actual.prefixStorage(...args)
          return Object.create(prefix, {
            scanIntegrity: {
              value: async (key: string, q: Parameters<typeof prefix.scanIntegrity>[1]) => {
                const rows = await prefix.scanIntegrity(key, { ...q, limit: 1 })
                if (++pages === 2) cancel.abort()
                const write = duringScan
                duringScan = undefined
                await write?.()
                return rows
              },
            },
          })
        },
      }
    })
    try {
      const entry = log.contextRef('main', 'r1.1.1')!
      expect(
        await cold.readPage(
          key,
          'main',
          entry.ref,
          entry.version,
          0,
          5,
          () => true,
          () => true,
          { ...expected, issuance: entry.issuance },
          cancel.signal,
        ),
      ).toEqual({ code: 'UNAVAILABLE' })
      expect(pages).toBe(2)
      expect(transaction?.isOpen).toBe(false)
      expect(await whole(cold, cancel.signal)).toEqual({ code: 'UNAVAILABLE' })

      let spent = 0
      let budget = Infinity
      const reserve = (bytes: number) => {
        spent += bytes
        return spent <= budget
      }
      const prior = await read(4, reserve, cold)
      expect('current' in prior && prior.current()).toBe(true)
      await writeOther()
      expect('current' in prior && prior.current()).toBe(false)
      duringScan = writeOther
      budget = spent
      spent = 0
      expect(await read(4, reserve, cold)).toEqual({ code: 'UNAVAILABLE' })
      expect(spent).toBeGreaterThan(budget)

      cold.clear(key)
      duringScan = writeOther
      expect(await whole(cold)).toHaveProperty('bytes')
      cold.clear(key)
      const concurrent = await Promise.all([whole(cold), whole(cold)])
      for (const result of concurrent) expect(result.caughtUp && (await result.caughtUp())).toBe(true)
      expect('current' in prior && prior.current()).toBe(false)
      cold.clear(key)
      const pending = whole(cold)
      cold.clear(key)
      expect(await pending).toEqual({ code: 'UNAVAILABLE' })
    } finally {
      reader.mockRestore()
      cold.close()
      await other.close()
    }
    expect(await whole()).toEqual({ code: 'UNAVAILABLE' })
    await projection.catchUp(key)
    expect(await read(1)).toMatchObject({ text: '', end: 0 })
    expect(await read(2)).toEqual({ code: 'VERSION_MISMATCH' })
    expect(await read(3)).toMatchObject({ text: '', end: 0 })
    expect(await whole()).toHaveProperty('bytes')
    using ledger = new DatabaseSync(join(dir, 'sessions.db'))
    const entry = log.contextRef('main', 'r1.1.4')!
    const checkFault = async () => {
      expect(await read(4, () => true)).toEqual({ code: 'UNAVAILABLE' })
      expect(await whole()).toEqual({ code: 'UNAVAILABLE' })
    }
    // Both consumers have already read this same authorized fixture. Only a middle row changes.
    ledger
      .prepare('CREATE TEMP TABLE saved_issuance AS SELECT * FROM events WHERE id=?')
      .run(entry.issuance.eventId)
    ledger.prepare('DELETE FROM events WHERE id=?').run(entry.issuance.eventId)
    await checkFault()
    ledger.exec('INSERT INTO events SELECT * FROM saved_issuance')
    expect(await read(4, () => true)).toMatchObject({ text: '😀', end: 4 })
    const approval = ledger
      .prepare('SELECT fields FROM ledger_context_rows_v2 WHERE session_key=? AND seq=?')
      .get(key, entry.origin.seq)!
    const replaceFields = ledger.prepare(
      'UPDATE ledger_context_rows_v2 SET fields=? WHERE session_key=? AND seq=?',
    )
    const fields = JSON.parse(String(approval.fields))
    delete fields.approval
    replaceFields.run(JSON.stringify(fields), key, entry.origin.seq)
    await checkFault()
    replaceFields.run(approval.fields!, key, entry.origin.seq)
    expect(await whole()).toHaveProperty('bytes')
    const path = join(dir, 'artifacts', CONTEXT_SPILL_DATABASE)
    if (process.getuid && process.getuid() !== 0) {
      const protectedDir = join(dir, 'artifacts')
      chmodSync(protectedDir, 0)
      try {
        expect(await read(1)).toEqual({ code: 'UNAVAILABLE' })
      } finally {
        chmodSync(protectedDir, 0o700)
      }
    }
    renameSync(path, path + '.original')
    expect(await read(1)).toEqual({ code: 'UNAVAILABLE' })
    writeFileSync(path, 'damaged database', { mode: 0o600 })
    expect(await read(1)).toEqual({ code: 'UNAVAILABLE' })
    rmSync(path)
    renameSync(path + '.original', path)
    using writer = new DatabaseSync(path)
    writer.exec('PRAGMA journal_mode=WAL')
    const replace = writer.prepare('UPDATE objects SET bytes=? WHERE sha=?')
    const invalid = '界'.repeat(staged.size)
    replace.run(invalid, staged.objectSha)
    const get = StatementSync.prototype.get
    let transferred = 0
    const observed = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (
      this: StatementSync,
      ...args
    ) {
      const row = Reflect.apply(get, this, args)
      for (const value of Object.values(row ?? {})) {
        if (value === invalid) transferred += Buffer.byteLength(value)
        if (value instanceof Uint8Array) transferred += value.byteLength
      }
      return row
    })
    try {
      expect(await read(4)).toEqual({ code: 'UNAVAILABLE' })
      expect(await whole()).toEqual({ code: 'UNAVAILABLE' })
      expect(transferred).toBe(0)
    } finally {
      observed.mockRestore()
      replace.run(Buffer.from('😀'), staged.objectSha)
    }
    const remove = () => writer.prepare('DELETE FROM objects WHERE sha=?').run(staged.objectSha)
    // A different SQLite writer commits between the size probe and object read.
    expect(
      await read(1, (n) => {
        remove()
        return n === 4
      }),
    ).toMatchObject({ text: '', end: 0 })
    expect(await read(1)).toEqual({ code: 'NOT_FOUND' })
    await log.append([ev('user/message', { content: [{ type: 'text', text: 'x'.repeat(1024 ** 2) }] })])
    const reserve = vi.fn(() => true)
    expect(await read(1, reserve)).toEqual({ code: 'UNAVAILABLE' })
    expect(reserve).not.toHaveBeenCalled()
  } finally {
    projection.close()
    await log.close()
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
