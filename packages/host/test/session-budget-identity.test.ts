import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { presetDefaults } from '@agnes/core'
import { actor, fakeProvider, fakeSeams, openSession, textTurn } from '@agnes/core/testkit'
import { sessionKeyFor } from '@agnes/extension-api/channel-contract'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestHost } from '../testkit/index.js'

const keyFor = (id: string) =>
  sessionKeyFor({ tenant: 't', agent: 'a', channel: 'c', chat: { type: 'dm', id } })
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agh-budget-key-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

it.each(['chat\uFFFE', 'chat\uFFFF'])('resumes an unbudgeted channel across Host restarts', async (chat) => {
  for (let i = 0; i < 2; i++) {
    const { host } = await createTestHost({ dataDir: dir })
    try {
      const session = await host.createSession({ key: keyFor(chat), cwd: dir })
      expect(await session.resume()).toEqual({ state: 'idle', actions: [] })
    } finally {
      await host.close()
    }
  }
})

it.each(['UTF-8', 'UTF-16le', 'UTF-16be', 'legacy UTF-8'])(
  'recovers a priced hold for a noncharacter channel key in %s',
  async (format) => {
    const key = keyFor('chat\uFFFF')
    const file = join(dir, 'sessions.db')
    const config = { file, tablesDir: join(dir, 'tables') }
    const db = new DatabaseSync(file)
    db.exec(`PRAGMA encoding = '${format.replace('legacy ', '')}'; CREATE TABLE seed (n); DROP TABLE seed`)
    db.close()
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
    const options = { key, provider, preset: { ...presetDefaults(), treeBudgetCredits: 2 } }
    const storage = createSqliteStorage(config)
    const first = await openSession({
      ...options,
      storage,
      seams: fakeSeams({
        billing: { projected: async () => ({ credits: 2, creditSource: 'estimated' }) },
      }),
    })
    let root: string
    try {
      vi.spyOn(storage, 'settleOrigin').mockRejectedValue(new Error('settlement unavailable'))
      await first.session.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
      await first.session
        .run({ until: 'turn-end', signal: new AbortController().signal })
        .catch((error: Error) => expect(error.message).toBe('settlement unavailable'))
      const [start] = await first.log.scan({ type: 'turn/start', limit: 1 })
      root = `${key}:main:${start!.seq}`
      expect(await storage.projectTree(root)).toMatchObject({ heldMicro: 2_000_000n, settledMicro: 0n })
      const [cost] = await first.log.scan({ type: 'cost/ledger', limit: 1 })
      expect(cost?.data).toMatchObject({ credits: 0.5 })
      const raw = new DatabaseSync(file)
      try {
        const held = raw
          .prepare(
            "SELECT permit_id, effect_id, typeof(effect_id) AS kind FROM budget_reservations WHERE status='held'",
          )
          .all()
        expect(held).toMatchObject([
          { kind: 'text', effect_id: expect.stringMatching(/^preflight-u16:[0-9a-f]+:/) },
        ])
        if (format === 'legacy UTF-8') {
          // Format 2 used the raw key. The ledger binding carries the same durable permit ID.
          const row = held[0]!
          raw
            .prepare('UPDATE budget_reservations SET effect_id = ? WHERE permit_id = ?')
            .run(
              String(row.effect_id).replace(/^preflight-u16:[0-9a-f]+:/, `preflight:${key}:`),
              row.permit_id!,
            )
        }
      } finally {
        raw.close()
      }
    } finally {
      await first.log.close()
      await storage.close()
    }
    for (const writerRunId of ['takeover', 'repeat']) {
      const store = createSqliteStorage(config)
      const { session, log } = await openSession({ ...options, storage: store, writerRunId })
      try {
        expect(await session.resume()).toEqual({ state: 'idle', actions: [] })
        expect(await store.projectTree(root)).toMatchObject({ heldMicro: 0n, settledMicro: 500_000n })
      } finally {
        await log.close()
        await store.close()
      }
    }
  },
)
