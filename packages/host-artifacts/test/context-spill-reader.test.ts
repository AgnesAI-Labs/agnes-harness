import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { defaultIds, SessionLogImpl, sha256Hex } from '@agnes/core'
import { createContextAppendAuthority } from '@agnes/core-ledger'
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
    const evidence = [0, 2, 4].map((at) => ({
      block: 0,
      spanSha: sha256Hex(''),
      byteBounds: [at, at] as const,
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
    const projection = createSpillProjection(dir, storage)
    await projection.catchUp(key)
    const expected = {
      cut: log.lastSeq,
      incarnation: log.contextIdentity!.incarnation,
      digest: (await storage.integrityDigestAt(key, log.lastSeq))!,
    }
    const read = (slot: number, reserve: (n: number) => boolean = (n) => n === 4) => {
      const ref = 'r1.1.' + slot
      return projection.readPage(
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
    expect(await read(1)).toEqual({ text: '', end: 0 })
    expect(await read(2)).toEqual({ code: 'VERSION_MISMATCH' })
    expect(await read(3)).toEqual({ text: '', end: 0 })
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
    const remove = () => writer.prepare('DELETE FROM objects WHERE sha=?').run(staged.objectSha)
    // A different SQLite writer commits between the size probe and object read.
    expect(
      await read(1, (n) => {
        remove()
        return n === 4
      }),
    ).toEqual({ text: '', end: 0 })
    expect(await read(1)).toEqual({ code: 'NOT_FOUND' })
    await log.append([ev('user/message', { content: [{ type: 'text', text: 'x'.repeat(1024 ** 2) }] })])
    const reserve = vi.fn(() => true)
    expect(await read(1, reserve)).toEqual({ code: 'UNAVAILABLE' })
    expect(reserve).not.toHaveBeenCalled()
  } finally {
    await log.close()
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
