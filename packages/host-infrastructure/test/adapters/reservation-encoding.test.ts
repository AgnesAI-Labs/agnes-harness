import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { presetDefaults } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, textTurn } from '@agnes/core/testkit'
import { verifyHeldReservationPrefixes } from '@agnes/extension-api/testkit/persistence-contract'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

describe('SQLite reservation identity encodings', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agh-reservation-'))
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))
  function open(encoding: string) {
    const file = join(dir, 'encoded.db')
    const seed = new DatabaseSync(file)
    seed.exec(`PRAGMA encoding = '${encoding}'; CREATE TABLE seed (id); DROP TABLE seed`)
    seed.close()
    const check = new DatabaseSync(file)
    expect(check.prepare('PRAGMA encoding').get()?.encoding).toBe(encoding)
    check.close()
    const s = createSqliteStorage({ file, tablesDir: join(dir, 'encoded-tables') })
    return { file, s }
  }

  it.each(['UTF-16le', 'UTF-16be'])('refuses to split a legacy session key in %s', async (encoding) => {
    const { file, s } = open(encoding)
    const claim = { writerRunId: 'old', ttlMs: 1000 }
    const physical = new DatabaseSync(file)
    const snapshot = () =>
      ['sessions', 'events'].map((table) =>
        physical.prepare(`SELECT hex(session_key), count(*) FROM ${table} GROUP BY session_key`).all(),
      )
    try {
      // Format-2 bound these keys through SQLite's UTF-8 conversion. Even a
      // legacy session without events is sufficient evidence of an ambiguous key.
      physical
        .prepare('INSERT INTO sessions (session_key, format_version, created_at) VALUES (?,1,?)')
        .run('empty\uFFFE', new Date(0).toISOString())
      await expect(s.open('empty\uFFFF', claim)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
      for (const key of ['legacy\uFFFE', 'other\uFFFF']) {
        const alias = key.slice(0, -1) + '\uFFFD'
        const { session, log } = await openSession({
          storage: s,
          key: alias,
          provider: fakeProvider([textTurn('original reply')]),
        })
        await session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
        await session.run({ until: 'turn-end', signal: new AbortController().signal })
        const rows = await log.scan({ limit: 100 })
        expect(rows).toHaveLength(20)
        expect(JSON.stringify(rows.find((row) => row.type === 'assistant/message')?.data)).toContain(
          'original reply',
        )
        await log.close()
        const before = snapshot()
        for (let attempt = 0; attempt < 2; attempt++) {
          await expect(s.open(key, claim)).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
          await expect(s.scan(key, { limit: 1 })).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
        }
        expect(snapshot()).toEqual(before)
        expect(await s.scan(alias, { limit: 100 })).toEqual(rows)
      }
      await s.open('exact\uFFFF', claim)
      await s.open('exact\uFFFD', claim)
      expect(await s.open('exact\uFFFF', claim)).toMatchObject({ lastSeq: 0 })
    } finally {
      physical.close()
      await s.close()
    }
  })

  const encodings = ['UTF-8', 'UTF-16le', 'UTF-16be']
  // Format 2 programs bind JS strings as SQL TEXT for reserve replay, identity lookup and ordinals.
  function legacyLookup(db: DatabaseSync, root: string, id: string, hash: string) {
    return db
      .prepare(
        'SELECT permit_id, typeof(effect_id) AS kind FROM budget_reservations WHERE root_task_id = ? AND effect_id = ? AND request_hash = ?',
      )
      .get(root, id, hash)
  }

  it.each(encodings)('replays format 2 TEXT reservations and ordinals in %s', async (encoding) => {
    const { file, s } = open(encoding)
    const rootTaskId = 'r'
    const effectId = 'preflight:legacy:7'
    const scope = await s.ensureRootScope(rootTaskId, 100n)
    const req = {
      rootTaskId,
      effectId,
      scopeIds: [scope.scopeId],
      requestHash: 'hash',
      qMicro: 7n,
      writerGeneration: 1,
    }
    expect(await s.reserve(req)).toMatchObject({ ok: true, existing: false, permitId: 'p1' })
    expect(await s.nextOrdinal(rootTaskId, effectId)).toBe(1)
    await s.close()

    const old = new DatabaseSync(file)
    try {
      expect(old.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
      expect(legacyLookup(old, rootTaskId, effectId, req.requestHash)).toMatchObject({
        permit_id: 'p1',
        kind: 'text',
      })
      old
        .prepare(
          'INSERT INTO child_ordinals VALUES (?, ?, 1) ON CONFLICT(parent_key, effect_id) DO UPDATE SET n = n + 1',
        )
        .run(rootTaskId, effectId)
      expect(
        old
          .prepare(
            'SELECT n, typeof(effect_id) AS kind FROM child_ordinals WHERE parent_key = ? AND effect_id = ?',
          )
          .get(rootTaskId, effectId),
      ).toMatchObject({ n: 2, kind: 'text' })
    } finally {
      old.close()
    }

    const reopened = createSqliteStorage({ file, tablesDir: join(dir, 'encoded-tables') })
    try {
      expect(await reopened.reserve(req)).toMatchObject({ existing: true, permitId: 'p1' })
      expect(await reopened.lookupReservationByIdentity!(rootTaskId, effectId, 'hash')).toMatchObject({
        permitId: 'p1',
        effectId,
      })
      expect(await reopened.projectTree(rootTaskId)).toMatchObject({ heldMicro: 7n })
      expect(await reopened.nextOrdinal(rootTaskId, effectId)).toBe(3)
      await verifyHeldReservationPrefixes(reopened)
    } finally {
      await reopened.close()
    }
  })

  it.each(encodings)(
    'reconciles a format 2 reservation during two idle takeovers in %s',
    async (encoding) => {
      const { file, s } = open(encoding)
      try {
        await verifyHeldReservationPrefixes(s)
        const preset = { ...presetDefaults(), treeBudgetCredits: 2 }
        const provider = fakeProvider([
          [
            ...textTurn('priced').slice(0, 2),
            {
              type: 'usage',
              tokens: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 },
              credits: 0.5,
              creditSource: 'gateway',
            },
            { type: 'done', reason: 'stop' },
          ],
        ])
        const first = await openSession({
          storage: s,
          preset,
          provider,
          seams: fakeSeams({
            billing: { projected: async () => ({ credits: 2, creditSource: 'estimated' }) },
          }),
        })
        const outage = vi.spyOn(s, 'settleOrigin').mockRejectedValue(new Error('settlement unavailable'))
        await first.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
        await first.session
          .run({ until: 'turn-end', signal: new AbortController().signal })
          .catch((e) => expect(e.message).toBe('settlement unavailable'))
        const [start] = await first.log.scan({ type: 'turn/start', limit: 1 })
        const root = 'k:main:' + start!.seq
        const costs = await first.log.scan({ type: 'cost/ledger', limit: 2 })
        expect(costs).toHaveLength(1)
        expect(costs[0]?.data).toMatchObject({ credits: 0.5 })
        expect(first.session.op()).toBeFalsy()
        expect(await s.projectTree(root)).toMatchObject({ heldMicro: 2_000_000n, settledMicro: 0n })
        const held = await s.listHeldReservations!('preflight:k:')
        expect(held).toHaveLength(1)
        const raw = new DatabaseSync(file)
        try {
          const { effectId, permitId } = held[0]!
          const row = await s.peekReservation!(permitId)
          expect(legacyLookup(raw, root, effectId, row!.requestHash)).toMatchObject({
            permit_id: permitId,
            kind: 'text',
          })
        } finally {
          raw.close()
        }

        expect(await s.listHeldReservations!('')).toEqual(held)
        expect(await s.listHeldReservations!('preflight:missing:')).toEqual([])
        outage.mockRestore()
        await first.log.close()
        for (const writerRunId of ['takeover', 'repeat']) {
          const { session, log } = await openSession({ storage: s, preset, provider, writerRunId })
          expect(await session.resume()).toEqual({ state: 'idle', actions: [] })
          expect(await s.projectTree(root)).toMatchObject({ heldMicro: 0n, settledMicro: 500_000n })
          expect(await log.scan({ type: 'cost/ledger', limit: 2 })).toEqual(costs)
          await log.close()
        }
      } finally {
        await s.close()
      }
    },
  )
})
