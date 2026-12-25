import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listChildCandidates, sessionsDbPath } from '../src/runtime/children/child-maintenance.js'

describe('child maintenance', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agnes-maint-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists candidates without opening a session and reports a dirty keep phase', async () => {
    const dbPath = sessionsDbPath(dir)
    const storage = createSqliteStorage({ file: dbPath, tablesDir: join(dir, 'tables') })
    await storage.open('parent', { writerRunId: 'r1', ttlMs: 1000 })
    await storage.ensureRootScope('root', 10_000_000n)
    await storage.createDelegatedChild({
      childKey: 'parent/safe',
      parentKey: 'parent',
      boundarySeq: 1,
      creationId: 'c1',
      kind: 'spawn',
      rootTaskId: 'root',
      runtimeOwnerSessionKey: 'parent',
      generationDepth: 1,
      generationLimit: 2,
      maxFanOut: 4,
      inputHash: 'h',
      inputText: 'safe',
      cwd: '/tmp/safe',
      actorId: 'u',
      isolation: 'shared',
      workspaceId: 'ws-safe',
      treeCapMicro: 10_000_000n,
      childCapMicro: null,
      writerRunId: 'w',
    })
    await storage.createDelegatedChild({
      childKey: 'parent/dirty',
      parentKey: 'parent',
      boundarySeq: 1,
      creationId: 'c2',
      kind: 'spawn',
      rootTaskId: 'root',
      runtimeOwnerSessionKey: 'parent',
      generationDepth: 1,
      generationLimit: 2,
      maxFanOut: 4,
      inputHash: 'h2',
      inputText: 'dirty',
      cwd: '/tmp/dirty',
      actorId: 'u',
      isolation: 'worktree',
      workspaceId: 'ws-dirty',
      treeCapMicro: 10_000_000n,
      childCapMicro: null,
      writerRunId: 'w',
    })
    await storage.casState('parent/safe', 1, 'completed')
    await storage.casState('parent/dirty', 1, 'completed')
    const db = (await import('node:sqlite')).DatabaseSync
    const raw = new db(dbPath)
    raw.prepare(`UPDATE child_workspaces SET phase = 'kept_dirty' WHERE workspace_id = 'ws-dirty'`).run()
    raw.close()
    await storage.close()

    const listed = listChildCandidates(dbPath)
    expect(listed.map((c) => c.childKey).sort()).toEqual(['parent/dirty', 'parent/safe'])
    expect(listed.find((c) => c.childKey === 'parent/dirty')?.keepReason).toBe('kept_dirty')
  })
})
