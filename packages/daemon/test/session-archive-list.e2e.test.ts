import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SessionWorkspaceIndex } from '@agnes/daemon-foundation/storage/lister'
import { SessionPrincipalOwnershipIndex } from '@agnes/daemon-foundation/storage/session-ownership'
import { SessionPreferencesStore } from '@agnes/daemon-foundation/storage/session-preferences'
import {
  canonicalJson,
  createPlatform,
  createSqliteStorage,
  DEFAULT_COMPUTER_USE,
  hashInput,
  type ResolvedProfile,
  sha256hex,
} from '@agnes/host'
import { META_KEY, type SessionListParams } from '@agnes/protocol'
import { createClient, memoryJournal } from '@agnes/sdk'
import { describe, expect, it, vi } from 'vitest'
import { buildConfig, DEFAULT_LIMITS } from '../src/supervisor/config.js'
import { adaptHostTables } from '../src/supervisor/storage-adapters.js'
import { startProductionSupervisor } from '../src/supervisor/supervisor.js'
import { localSdkTransport } from './local-socket-path.js'

vi.mock('@agnes/host-infrastructure/documents-directory', async (original) => ({
  ...(await original<typeof import('@agnes/host-infrastructure/documents-directory')>()),
  resolveDocumentsDirectory: (await import('./managed-documents-fixture.js')).fixtureDocumentsDirectory,
}))

const at = '2026-11-20T00:00:00Z'
const capabilities = ['_meta', META_KEY, 'sessionArchivedList']
const ids = 'WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM ids WHERE i < ?)'
const key = (id: number) => `session-${String(id).padStart(5, '0')}`

function options(dataDir: string) {
  const body = {
    name: 'local-dev',
    dataDir,
    transports: [],
    approvals: { mode: 'manual' },
    computerUse: DEFAULT_COMPUTER_USE,
    presets: { default: 'standard', allowed: ['standard'] },
  } as unknown as Omit<ResolvedProfile, 'hash'>
  const profile = { ...body, hash: `sha256-${sha256hex(canonicalJson(hashInput(body)))}` }
  return {
    config: {
      ...buildConfig({
        args: { profile: 'local-dev' },
        profile,
        home: dataDir,
        ipc: createPlatform().snapshot().os === 'win32' ? 'pipe' : 'unix',
      }),
      limits: { ...DEFAULT_LIMITS, jobsTickMs: 60_000 },
    },
    profile,
    profileDir: join(dataDir, 'profiles', 'local-dev'),
    profileFile: join(dataDir, 'profile.json'),
    workerEntry: fileURLToPath(new URL('./fake-worker-entry.ts', import.meta.url)),
    workerExecArgv: ['--import', 'tsx'],
  }
}

function connect(socketPath: string) {
  return createClient({
    journal: memoryJournal('archive-fixture'),
    auth: { kind: 'local' },
    transport: localSdkTransport(socketPath),
  })
}

describe('default SQLite archive pagination over the daemon socket', () => {
  it.each([500, 5_000, 50_000])(
    'pages %i rows in ownership and archive scope',
    async (size) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-arc-')))
      const storage = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
      const table = adaptHostTables(storage.tables('@agnes/daemon')).table('session_workspaces')
      const workspace = new SessionWorkspaceIndex(table)
      const ownership = new SessionPrincipalOwnershipIndex(table)
      const preferences = new SessionPreferencesStore(table)
      try {
        table.exec(
          `${ids} INSERT INTO session_workspaces (session_key, cwd, created_at)
        SELECT printf('session-%05d', i), ?, ? FROM ids`,
          [size, dir, at],
        )
        table.exec(
          `${ids} INSERT INTO session_principal_ownership
        SELECT printf('session-%05d', i), CASE WHEN i % 100 = 0 THEN 'other' ELSE 'local' END,
                'new', 'active', NULL, NULL FROM ids`,
          [size],
        )
        const daemon = await startProductionSupervisor(options(dir))
        const rpc = connect(daemon.socketPath)
        try {
          expect((await rpc.initialize()).capabilities).toHaveProperty(capabilities, true)
          const list = (params: SessionListParams) => rpc.request('_agnes/v1/session.list', params)
          const archive = (params: { cursor?: string; limit?: number; includePromptTitles?: boolean } = {}) =>
            list({ ...params, q: { archivedOnly: true } })
          const foreign = key(size)
          const tail = key(size - 1)
          await expect(archive()).resolves.toEqual({ items: [] })
          preferences.archive(foreign, true)
          await expect(archive()).resolves.toEqual({ items: [] })
          preferences.archive(tail, true)
          table.exec('INSERT INTO session_preferences (session_key, archived) VALUES (?, 2)', [key(1)])
          expect(await archive()).toMatchObject({ items: [{ sessionId: tail, archived: true }] })
          expect(await archive()).not.toHaveProperty('next')
          await expect(archive({ cursor: 'broken' })).rejects.toMatchObject({
            data: { code: 'INVALID_PARAMS' },
          })

          table.exec('DELETE FROM session_preferences')
          table.exec(
            `${ids} INSERT INTO session_preferences (session_key, archived)
          SELECT printf('session-%05d', i), 1 FROM ids WHERE i % 2 = 0`,
            [size],
          )
          const owned = Array.from({ length: size }, (_, i) => i + 1).filter((i) => i % 100 !== 0)
          const scan = async (only: boolean) => {
            const limit = 50
            const expected = (only ? owned.filter((i) => i % 2 === 0) : owned).map(key)
            const maxPages = Math.ceil(expected.length / limit)
            let cursor: string | undefined
            let firstMs = 0
            let firstHeap = 0
            let returned = 0
            const seen = new Set<string>()
            for (let page = 0; page < maxPages; page++) {
              const request = { limit, ...(cursor !== undefined ? { cursor } : {}) }
              const start = performance.now()
              const heap = process.memoryUsage().heapUsed
              const result = await (only ? archive(request) : list(request))
              if (page === 0) {
                firstMs = performance.now() - start
                firstHeap = process.memoryUsage().heapUsed - heap
              }
              const offset = page * limit
              expect(result.items.map((row) => row.sessionId)).toEqual(expected.slice(offset, offset + limit))
              if (only) expect(result.items.every((row) => row.archived === true)).toBe(true)
              returned += result.items.length
              cursor = result.next
              if (page === maxPages - 1) expect(cursor).toBeUndefined()
              else {
                if (cursor === undefined) throw new Error('missing continuation cursor')
                expect(seen.has(cursor)).toBe(false)
                seen.add(cursor)
              }
            }
            if (process.env.AGH_ARCHIVE_DAEMON_METRICS === '1')
              process.stdout.write(
                `${JSON.stringify({ size, only, pages: maxPages, returned, firstMs, firstHeap })}\n`,
              )
          }
          await scan(false)
          await scan(true)

          const archivedKeys = owned.filter((i) => i % 2 === 0).map(key)
          const full = await archive({ limit: 500 })
          expect(full.items.map((row) => row.sessionId)).toEqual(archivedKeys.slice(0, 500))
          expect(full.next).toBe(
            archivedKeys.length > 500 ? JSON.stringify([at, archivedKeys[499]]) : undefined,
          )

          const first = await archive({ limit: 1 })
          const cursor = first.next
          if (cursor === undefined) throw new Error('missing archive cursor')
          const revoked = key(4)
          const restored = key(6)
          expect(ownership.withdraw(revoked, 'local')).toBe(true)
          preferences.archive(restored, false)
          await expect(archive({ cursor, limit: 1 })).resolves.toMatchObject({
            items: [{ sessionId: key(8) }],
          })
          expect(ownership.activateNew(revoked, 'local')).toBe(true)
          preferences.archive(restored, true)
          await expect(archive({ cursor, limit: 2 })).resolves.toMatchObject({
            items: [{ sessionId: revoked }, { sessionId: restored }],
          })

          if (size === 500) {
            const pair = ['tie-%_\u{10000}', 'tie-%_\ue000']
            for (const id of pair) {
              workspace.put(id, dir)
              table.exec('UPDATE session_workspaces SET created_at = ? WHERE session_key = ?', [at, id])
              ownership.bindNew(id, 'local')
              ownership.activateNew(id, 'local')
              preferences.archive(id, true)
            }
            const filter = { archivedOnly: true as const, prefix: '%_', cwd: dir }
            const unicode = await list({ q: filter, limit: 1, includePromptTitles: true })
            expect(unicode.items.map((row) => row.sessionId)).toEqual(pair.slice(0, 1))
            if (unicode.next === undefined) throw new Error('missing Unicode cursor')
            await expect(list({ q: filter, limit: 1, cursor: unicode.next })).resolves.toMatchObject({
              items: [{ sessionId: pair[1] }],
            })
            await expect(list({ q: { ...filter, text: 'no matches' } })).resolves.toEqual({ items: [] })
            await expect(list({ q: { exactSessionId: key(1) } })).resolves.toMatchObject({
              items: [{ sessionId: key(1) }],
            })
            table.exec(
              "UPDATE session_principal_ownership SET reservation_kind = 'invalid' WHERE session_id = ?",
              [key(1)],
            )
            await expect(list({ q: { archivedOnly: true, text: 'no matches' } })).rejects.toMatchObject({
              data: { code: 'CAPABILITY_DENIED' },
            })
          }
        } finally {
          await rpc.close()
          await daemon.close()
        }
      } finally {
        await storage.close()
        rmSync(dir, { recursive: true, force: true })
      }
    },
    90_000,
  )

  it.each(['lister', 'storage'] as const)('omits archive negotiation with injected %s', async (injection) => {
    const dir = mkdtempSync(join(tmpdir(), 'agh-arc-'))
    try {
      const base = options(dir)
      const daemon = await (injection === 'lister'
        ? startProductionSupervisor({ ...base, ports: { lister: { list: async () => ({ items: [] }) } } })
        : startProductionSupervisor(base, { createStorage: createSqliteStorage }))
      const rpc = connect(daemon.socketPath)
      try {
        expect((await rpc.initialize()).capabilities).not.toHaveProperty(capabilities)
        await expect(
          rpc.request('_agnes/v1/session.list', { q: { archivedOnly: true } }),
        ).rejects.toMatchObject({
          data: { code: 'SESSION_ARCHIVED_LIST_UNAVAILABLE' },
        })
      } finally {
        await rpc.close()
        await daemon.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
