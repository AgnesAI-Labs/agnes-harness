import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { McpStatus } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { McpResourceStore } from '../src/mcp.js'

const staging = vi.hoisted(() => ({ afterSync: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args)
      const afterSync = staging.afterSync
      if (args[1] === 'wx' && afterSync) {
        staging.afterSync = undefined
        const sync = handle.sync.bind(handle)
        vi.spyOn(handle, 'sync').mockImplementationOnce(async () => {
          await sync()
          await afterSync()
        })
      }
      return handle
    },
  }
})

it('discards a staged observation when its link retires before journal replacement', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agnes-mcp-worker-observation-'))
  const profile = 'local-dev'
  const store = new McpResourceStore(directory, { allowedProfiles: [profile] })
  const definition = {
    serverId: 'example',
    displayName: 'Example',
    transport: { kind: 'http' as const, url: 'https://mcp.example.test/api' },
    secretBinding: { kind: 'none' as const },
  }
  let release = () => {}
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let staged = () => {}
  const synced = new Promise<void>((resolve) => {
    staged = resolve
  })
  let writing: Promise<void> | undefined
  try {
    await store.seedLegacyPreset(profile, [definition])
    const [managed] = await store.workerManaged(profile)
    if (!managed) throw new Error('MCP server was not seeded')
    const observed = () => store.observedStatus(profile, definition.serverId)
    const before = await observed()
    const status: McpStatus = {
      serverId: definition.serverId,
      connectionState: 'ready',
      observedRevision: managed.revision,
      catalogRevision: 'a'.repeat(64),
      toolCount: 1,
      observedAt: new Date().toISOString(),
    }
    staging.afterSync = () => {
      staged()
      return released
    }
    let generation = 1
    writing = store.observeWorker(profile, [status], () => generation === 1)
    await synced
    generation = 2
    release()
    await writing
    expect(await observed()).toEqual(before)
    expect(await readdir(directory)).toEqual([`${profile}.mcp.json`])

    const newStatus = { ...status, catalogRevision: 'b'.repeat(64) }
    await store.observeWorker(profile, [newStatus], () => generation === 2)
    expect(await observed()).toEqual(newStatus)
  } finally {
    staging.afterSync = undefined
    release()
    await writing?.catch(() => undefined)
    await rm(directory, { recursive: true, force: true })
  }
})
