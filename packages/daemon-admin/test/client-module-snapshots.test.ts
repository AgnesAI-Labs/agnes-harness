import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { clientAssetRecords, publishSnapshot } from '../src/packages/client-module-snapshots.js'

const hooks = vi.hoisted(() => ({ beforeRename: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (load) => {
  const actual = await load<typeof import('node:fs/promises')>()
  return {
    ...actual,
    async rename(...args: Parameters<typeof actual.rename>) {
      const before = hooks.beforeRename
      hooks.beforeRename = undefined
      await before?.()
      return actual.rename(...args)
    },
  }
})

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'agnes-client-snapshots-'))
})
afterEach(async () => {
  hooks.beforeRename = undefined
  await rm(root, { recursive: true, force: true })
})

function publish(source: string) {
  const files = new Map([['client.mjs', Buffer.from(source)]])
  return publishSnapshot({
    root,
    tree: { packageId: '@fixture/panel', integrity: `sha256-${'a'.repeat(64)}` },
    declarations: [
      {
        rowId: 'web:@fixture/panel:panel',
        moduleName: 'panel',
        entry: 'client.mjs',
        styles: [],
        client: {},
      },
    ],
    files,
    records: clientAssetRecords(files),
    quotaBytes: 1024 * 1024,
    quotaUsed: async () => 0,
  })
}

it('accepts the snapshot that a service being replaced published first', async () => {
  let first: string | undefined
  hooks.beforeRename = async () => {
    first = await publish('export const panel = 1')
  }
  expect(await publish('export const panel = 1')).toBe('present')
  expect(first).toBe('published')
  expect((await readdir(root)).filter((name) => name.startsWith('_staging-'))).toEqual([])
})

it('refuses a different snapshot that appeared in its place', async () => {
  hooks.beforeRename = async () => {
    await publish('export const panel = 2')
  }
  expect(await publish('export const panel = 1')).toBe('invalid')
})
