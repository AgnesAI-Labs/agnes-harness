import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { watchLocalPlugins } from '../src/local-watcher.js'

vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return { ...actual, watch: vi.fn(actual.watch) }
})

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// On Windows libuv aborts the process when a recursively watched directory was named by an alias of
// its long path (an 8.3 short name such as RUNNER~1); a directory link stands in for that alias here.
it('watches each root by its native real path, not the spelling it was configured with', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-watch-alias-'))
  roots.push(root)
  const real = join(root, 'real')
  mkdirSync(real)
  const alias = join(root, 'alias')
  symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const watcher = watchLocalPlugins({
    roots: { home: alias, workspace: join(root, 'workspace') },
    scan: async () => [],
  })
  try {
    expect(vi.mocked(fs.watch).mock.calls.map(([path]) => path)).toEqual([
      realpathSync.native(real),
      realpathSync.native(join(root, 'workspace')),
    ])
  } finally {
    await watcher.close()
  }
})

it('lazyWorkspace avoids creating or locking an absent workspace root and releases handles on unwatchWorkspace', async () => {
  vi.mocked(fs.watch).mockClear()
  const root = mkdtempSync(join(tmpdir(), 'agnes-watch-lazy-'))
  roots.push(root)
  const home = join(root, 'home')
  const workspaceDir = join(root, 'project')
  mkdirSync(workspaceDir)
  const workspacePlugins = join(workspaceDir, '.agh', 'plugins')
  const watcher = watchLocalPlugins({
    roots: { home, workspace: workspacePlugins },
    scan: async () => [],
    lazyWorkspace: true,
  })
  try {
    expect(existsSync(workspacePlugins)).toBe(false)
    expect(vi.mocked(fs.watch).mock.calls.map(([path]) => path)).toEqual([realpathSync.native(home)])
    const moved = join(root, 'project-renamed')
    renameSync(workspaceDir, moved)
    renameSync(moved, workspaceDir)
    mkdirSync(workspacePlugins, { recursive: true })
    const watcher2 = watchLocalPlugins({
      roots: { home, workspace: workspacePlugins },
      scan: async () => [],
      lazyWorkspace: true,
    })
    try {
      watcher2.unwatchWorkspace?.()
      rmSync(workspaceDir, { recursive: true, force: true })
      expect(existsSync(workspaceDir)).toBe(false)
      mkdirSync(workspacePlugins, { recursive: true })
      watcher2.rewatchWorkspace?.()
      watcher2.unwatchWorkspace?.()
      rmSync(workspaceDir, { recursive: true, force: true })
      expect(existsSync(workspaceDir)).toBe(false)
    } finally {
      await watcher2.close()
    }
  } finally {
    await watcher.close()
  }
})
