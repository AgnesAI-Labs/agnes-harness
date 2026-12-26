import { createHash } from 'node:crypto'
import { type BigIntStats, lstatSync, renameSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, realpath, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGH_DIR } from '@agnes/protocol'
import {
  createResourceControlService,
  createSkillResourceStore,
  type ResourceControlService,
} from '@agnes/resource-control-store'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemorySessionWorkspaces } from '../src/storage/lister.js'
import { MemoryWorkspaceStore, WorkspaceCatalog } from '../src/storage/workspaces.js'
import {
  createSkillWatcher,
  isSkillChange,
  refreshThroughService,
  type SkillRefreshTarget,
  type SkillWatcher,
  startSkillWatcher,
  type WatchFn,
  watchedPath,
} from '../src/supervisor/skill-watcher.js'

const contextIo = vi.hoisted(() => ({
  file: '',
  exists: 0,
  opens: 0,
  probes: 0,
  watchPaths: new Set<string>(),
  reading: undefined as number | undefined,
  duringRead: undefined as (() => void) | undefined,
  probe: undefined as ((read: () => BigIntStats) => BigIntStats | Promise<BigIntStats>) | undefined,
}))

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    existsSync: (path: Parameters<typeof fs.existsSync>[0]) => {
      if (path === contextIo.file) contextIo.exists++
      return fs.existsSync(path)
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args)
      if (args[0] === contextIo.file) {
        contextIo.opens++
        contextIo.reading = fd
        // Windows refuses to replace a file while it is open; there the replacement lands right after
        // the read closes, which is still before the watcher confirms what it read.
        if (process.platform !== 'win32') contextIo.duringRead?.()
      }
      return fd
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd)
      if (fd !== contextIo.reading) return
      contextIo.reading = undefined
      if (process.platform === 'win32') contextIo.duringRead?.()
    },
    watch: (...args: Parameters<typeof fs.watch>) => {
      if (typeof args[0] === 'string' && contextIo.watchPaths.has(args[0]))
        return { on: () => undefined, close: () => undefined }
      return fs.watch(...args)
    },
  }
})

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => {
      const [path] = args
      if (path === contextIo.file) {
        contextIo.probes++
        if (contextIo.probe) return contextIo.probe(() => lstatSync(path, { bigint: true }))
      }
      return fs.lstat(...args)
    },
  }
})

type FakeHandle = {
  path: string
  recursive: boolean
  emit(file: string | null): void
  fail(error: unknown): void
  closed: boolean
}

function fakeFs(initial: string[] = []) {
  const existing = new Set(initial)
  const handles: FakeHandle[] = []
  const watch: WatchFn = (path, recursive, onEvent, onError) => {
    const handle: FakeHandle = {
      path,
      recursive,
      closed: false,
      // Tests can also deliver callbacks queued before the handle was closed.
      emit: onEvent,
      fail: onError,
    }
    handles.push(handle)
    return {
      close: () => {
        handle.closed = true
      },
    }
  }
  const live = (path: string) => handles.filter((handle) => handle.path === path && !handle.closed)
  return { existing, handles, watch, exists: (path: string) => existing.has(path), live }
}

function recorder() {
  const calls: SkillRefreshTarget[] = []
  let release: (() => void) | undefined
  let hold = false
  const refresh = async (target: SkillRefreshTarget) => {
    calls.push(target)
    if (hold) await new Promise<void>((resolve) => (release = resolve))
  }
  return {
    calls,
    refresh,
    holdNext: () => {
      hold = true
    },
    releaseNow: () => {
      hold = false
      release?.()
    },
  }
}

const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

describe('watchedPath', () => {
  it('hands the platform watcher the long spelling of a Windows path and POSIX paths as given', () => {
    const expand = (path: string) => path.replace('RUNNER~1', 'runneradmin')
    expect(watchedPath('C:\\Users\\RUNNER~1\\home\\skills', true, expand)).toBe(
      'C:\\Users\\runneradmin\\home\\skills',
    )
    expect(watchedPath('/srv/agh/skills', false, expand)).toBe('/srv/agh/skills')
    const missing = () => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' })
    }
    expect(watchedPath('C:\\gone', true, missing)).toBe('C:\\gone')
  })
})

describe('isSkillChange', () => {
  it('accepts Skill entries and attachments but not dot folders, node_modules, or deep paths', () => {
    expect(isSkillChange(null)).toBe(true)
    expect(isSkillChange('demo')).toBe(true)
    expect(isSkillChange('solo.md')).toBe(true)
    expect(isSkillChange('demo/SKILL.md')).toBe(true)
    expect(isSkillChange('demo/reference.md')).toBe(true)
    expect(isSkillChange('demo/templates/a/b/c.md')).toBe(true)
    expect(isSkillChange(join('demo', 'scripts', 'run.py'))).toBe(true)
    expect(isSkillChange('.DS_Store')).toBe(false)
    expect(isSkillChange('demo/.git/HEAD')).toBe(false)
    expect(isSkillChange('demo/node_modules/x/index.md')).toBe(false)
    expect(isSkillChange('demo/assets/a/b/c/d/e.png')).toBe(false)
  })
})

describe('createSkillWatcher', () => {
  it('coalesces a burst of changes into one refresh of that target', async () => {
    const fs = fakeFs(['/u'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 20,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchRoot({ rootKey: 'user-agnes' }, '/u')
    const [handle] = fs.live('/u')
    expect(handle?.recursive).toBe(true)
    handle?.emit('demo/SKILL.md')
    handle?.emit('demo/SKILL.md')
    handle?.emit('demo/references/a.md')
    await settle()
    expect(rec.calls).toEqual([{ rootKey: 'user-agnes' }])
    await watcher.close()
  })

  it('ignores changes that cannot alter a Skill revision', async () => {
    const fs = fakeFs(['/u'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchRoot({ rootKey: 'user-agnes' }, '/u')
    fs.live('/u')[0]?.emit('demo/.git/HEAD')
    await settle()
    expect(rec.calls).toEqual([])
    await watcher.close()
  })

  it('runs exactly one follow-up refresh for changes seen while a refresh is running', async () => {
    const fs = fakeFs(['/u'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchRoot({ rootKey: 'user-agnes' }, '/u')
    const handle = fs.live('/u')[0]
    rec.holdNext()
    handle?.emit('demo/SKILL.md')
    await settle(40)
    expect(rec.calls).toHaveLength(1)
    handle?.emit('demo/SKILL.md')
    handle?.emit('other/SKILL.md')
    await settle(40)
    expect(rec.calls).toHaveLength(1)
    rec.releaseNow()
    await settle(60)
    expect(rec.calls).toHaveLength(2)
    await watcher.close()
  })

  it('watches the nearest existing ancestor until the Skill root appears, then refreshes', async () => {
    const fs = fakeFs(['/ws'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchWorkspace('w1', '/ws/.agnes/skills')
    const ancestor = fs.live('/ws')[0]
    expect(ancestor?.recursive).toBe(false)
    fs.existing.add('/ws/.agnes')
    ancestor?.emit('.agnes')
    expect(fs.live('/ws/.agnes')).toHaveLength(1)
    fs.existing.add('/ws/.agnes/skills')
    fs.live('/ws/.agnes')[0]?.emit('skills')
    expect(fs.live('/ws/.agnes/skills')[0]?.recursive).toBe(true)
    await settle()
    expect(rec.calls).toEqual([{ rootKey: 'workspace-agnes', workspaceId: 'w1' }])
    await watcher.close()
  })

  describe('missing built-in user Skill root', () => {
    const target = { rootKey: 'user-agnes' }
    const fixtureRoot = '/fixture-root'
    const skills = `${fixtureRoot}/skills`
    const custom = `${fixtureRoot}/custom`
    let watcher: SkillWatcher

    afterEach(async () => {
      await watcher.close()
      vi.useRealTimers()
    })

    function start(
      initial: string[],
      existsOverride?: (fs: ReturnType<typeof fakeFs>, path: string) => boolean,
    ) {
      vi.useFakeTimers()
      const fs = fakeFs(initial)
      const exists = vi.fn((path: string) => (existsOverride ? existsOverride(fs, path) : fs.exists(path)))
      const rec = recorder()
      watcher = createSkillWatcher({
        refresh: rec.refresh,
        debounceMs: 10,
        retryMs: 100,
        watch: fs.watch,
        exists,
        log: { warn: vi.fn() },
      })
      return { fs, exists, calls: rec.calls }
    }

    it('recovers a missed create despite ancestor noise and stops probing once present', async () => {
      const { fs, exists, calls } = start([fixtureRoot, '/workspace'])
      watcher.watchRoot(target, [skills, custom])
      watcher.watchWorkspace('w', '/workspace/skills', { refresh: false })

      for (let elapsed = 0; elapsed < 180; elapsed += 30) {
        await vi.advanceTimersByTimeAsync(30)
        for (const handle of fs.live(fixtureRoot)) handle.emit('unrelated')
      }
      expect(calls).toEqual([])
      fs.existing.add(skills)
      fs.existing.add(custom)
      fs.existing.add('/workspace/skills')
      await vi.advanceTimersByTimeAsync(19)
      expect(fs.live(skills)).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(fs.live(skills)[0]?.recursive).toBe(true)
      expect(calls).toEqual([])
      await vi.advanceTimersByTimeAsync(10)
      expect(calls).toEqual([target])
      expect(fs.live(custom)).toHaveLength(0)
      expect(fs.live('/workspace/skills')).toHaveLength(0)
      exists.mockClear()
      await vi.advanceTimersByTimeAsync(500)
      expect(exists).not.toHaveBeenCalled()
      expect(calls).toEqual([target])
    })

    it('refreshes when the root appears between the ancestor event probe and rearm', async () => {
      let appearOnProbe = false
      const { fs, calls } = start(['/'], (fs, path) => {
        const exists = fs.exists(path)
        if (appearOnProbe && path === skills) {
          appearOnProbe = false
          fs.existing.add(path)
        }
        return exists
      })
      watcher.watchRoot(target, skills)
      fs.existing.add(fixtureRoot)
      appearOnProbe = true
      fs.live('/')[0]?.emit('fixture-root')
      expect(fs.live(skills)[0]?.recursive).toBe(true)
      await vi.advanceTimersByTimeAsync(10)
      expect(calls).toEqual([target])
    })

    it('detects the new root during error recovery and ignores late ancestor callbacks', async () => {
      const { fs, calls } = start([fixtureRoot])
      watcher.watchRoot(target, skills)
      const [ancestor] = fs.live(fixtureRoot)
      ancestor?.fail(new Error('EMFILE'))
      fs.existing.add(skills)
      await vi.advanceTimersByTimeAsync(110)
      expect(calls).toEqual([target])
      ancestor?.emit('skills')
      ancestor?.fail(new Error('late'))
      expect(fs.live(skills)).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(500)
      expect(calls).toEqual([target])
    })

    it.each(['close', 'replace'])('stops probing the old root on %s', async (action) => {
      const { fs, exists, calls } = start([fixtureRoot, '/replacement'])
      watcher.watchRoot(target, skills)
      const [ancestor] = fs.live(fixtureRoot)
      if (action === 'close') await watcher.close()
      else watcher.watchRoot(target, '/replacement')
      fs.existing.add(skills)
      exists.mockClear()
      ancestor?.emit('skills')
      ancestor?.fail(new Error('late'))
      await vi.advanceTimersByTimeAsync(500)
      expect(exists).not.toHaveBeenCalled()
      expect(fs.live(skills)).toHaveLength(0)
      expect(calls).toEqual([])
    })

    it('drops a queued discovery when the root is replaced during debounce', async () => {
      const { fs, calls } = start([fixtureRoot, '/replacement'])
      watcher.watchRoot(target, skills)
      fs.existing.add(skills)
      await vi.advanceTimersByTimeAsync(100)
      expect(fs.live(skills)[0]?.recursive).toBe(true)
      expect(calls).toEqual([])
      watcher.watchRoot(target, '/replacement')
      await vi.advanceTimersByTimeAsync(500)
      expect(calls).toEqual([])
      fs.live('/replacement')[0]?.emit('new/SKILL.md')
      await vi.advanceTimersByTimeAsync(10)
      expect(calls).toEqual([target])
    })
  })

  it('falls back to the ancestor and refreshes when the Skill root is deleted', async () => {
    const fs = fakeFs(['/u', '/'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchRoot({ rootKey: 'user-agnes' }, '/u')
    const root = fs.live('/u')[0]
    fs.existing.delete('/u')
    root?.emit(null)
    expect(root?.closed).toBe(true)
    expect(fs.live('/')[0]?.recursive).toBe(false)
    await settle()
    expect(rec.calls).toEqual([{ rootKey: 'user-agnes' }])
    await watcher.close()
  })

  it('re-arms after a watcher error', async () => {
    const fs = fakeFs(['/u'])
    const rec = recorder()
    const warn = vi.fn()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      retryMs: 10,
      watch: fs.watch,
      exists: fs.exists,
      log: { warn },
    })
    watcher.watchRoot({ rootKey: 'user-agnes' }, '/u')
    const first = fs.live('/u')[0]
    first?.fail(new Error('EMFILE'))
    expect(first?.closed).toBe(true)
    expect(warn).toHaveBeenCalled()
    await settle(40)
    expect(fs.live('/u')).toHaveLength(1)
    await watcher.close()
  })

  it('refreshes a workspace when first watched, evicts the least recently bound, and refreshes it on return', async () => {
    const fs = fakeFs(['/a', '/b', '/c'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      maxWorkspaces: 2,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchWorkspace('a', '/a')
    watcher.watchWorkspace('b', '/b')
    watcher.watchWorkspace('a', '/a')
    watcher.watchWorkspace('c', '/c')
    expect(fs.live('/b')).toHaveLength(0)
    expect(fs.live('/a')).toHaveLength(1)
    await settle()
    expect(rec.calls.map((call) => call.workspaceId)).toEqual(['a', 'b', 'c'])
    rec.calls.length = 0
    watcher.watchWorkspace('b', '/b')
    await settle()
    expect(rec.calls).toEqual([{ rootKey: 'workspace-agnes', workspaceId: 'b' }])
    await watcher.close()
  })

  it('watches every project directory of a workspace under one refresh target', async () => {
    const fs = fakeFs(['/ws/.agh/skills', '/ws/.claude/skills', '/ws'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchWorkspace('w1', ['/ws/.agh/skills', '/ws/.agents/skills', '/ws/.claude/skills'], {
      refresh: false,
    })
    expect(fs.live('/ws/.agh/skills')).toHaveLength(1)
    expect(fs.live('/ws/.claude/skills')).toHaveLength(1)
    fs.live('/ws/.claude/skills')[0]?.emit('new/SKILL.md')
    await settle()
    expect(rec.calls).toEqual([{ rootKey: 'workspace-agnes', workspaceId: 'w1' }])
    await watcher.close()
    expect(fs.handles.every((handle) => handle.closed)).toBe(true)
  })

  it('also watches the targets of linked user Skills and drops them when the link goes away', async () => {
    const fs = fakeFs(['/u'])
    const rec = recorder()
    let links = [
      { path: '/elsewhere/linked', dir: true },
      { path: '/elsewhere/solo.md', dir: false },
    ]
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 10,
      watch: fs.watch,
      exists: fs.exists,
      links: () => links,
    })
    watcher.watchRoot({ rootKey: 'user-claude' }, '/u', { followLinks: true })
    const [linked] = fs.live('/elsewhere/linked')
    expect(linked?.recursive).toBe(true)
    expect(fs.live('/elsewhere/solo.md')[0]?.recursive).toBe(false)
    linked?.emit('.git/HEAD')
    await settle()
    expect(rec.calls).toEqual([])
    linked?.emit('SKILL.md')
    await settle()
    expect(rec.calls).toEqual([{ rootKey: 'user-claude' }])
    links = []
    fs.live('/u')[0]?.emit('linked')
    expect(fs.live('/elsewhere/linked')).toHaveLength(0)
    expect(fs.live('/elsewhere/solo.md')).toHaveLength(0)
    await settle()
    linked?.emit('SKILL.md')
    await settle()
    expect(rec.calls).toHaveLength(2)
    await watcher.close()
  })

  it('drops pending refreshes and closes every handle on close', async () => {
    const fs = fakeFs(['/u'])
    const rec = recorder()
    const watcher = createSkillWatcher({
      refresh: rec.refresh,
      debounceMs: 20,
      watch: fs.watch,
      exists: fs.exists,
    })
    watcher.watchRoot({ rootKey: 'user-agnes' }, '/u')
    fs.live('/u')[0]?.emit('demo/SKILL.md')
    await watcher.close()
    await settle()
    expect(rec.calls).toEqual([])
    expect(fs.handles.every((handle) => handle.closed)).toBe(true)
    watcher.watchRoot({ rootKey: 'user-agents' }, '/u')
    expect(fs.live('/u')).toHaveLength(0)
  })
})

describe('refreshThroughService', () => {
  let directory = ''
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = ''
  })

  it('submits a schema-valid refresh as the watcher principal and waits for it to finish', async () => {
    directory = await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-service-'))
    const workspaceId = createHash('sha256').update('/ws').digest('hex')
    const seen: Array<{ rootKey?: string; workspaceId?: string }> = []
    let finish: (() => void) | undefined
    const service = createResourceControlService(
      createSkillResourceStore({
        directory,
        scope: { allowedProfiles: ['p'] },
        adapter: {
          refresh: async ({ rootKey, workspaceId }) => {
            seen.push({ ...(rootKey ? { rootKey } : {}), ...(workspaceId ? { workspaceId } : {}) })
            await new Promise<void>((resolve) => (finish = resolve))
            return { candidates: [], failedRoots: [], roots: [] }
          },
          reconcile: async () => [],
        },
      }),
    )
    const refresh = refreshThroughService(service, 'p', { pollMs: 5 })
    let done = false
    const running = refresh({ rootKey: 'workspace-agnes', workspaceId }, new AbortController().signal).then(
      () => {
        done = true
      },
    )
    await vi.waitFor(() => expect(seen).toEqual([{ rootKey: 'workspace-agnes', workspaceId }]))
    await settle(30)
    expect(done).toBe(false)
    finish?.()
    await running
    expect(done).toBe(true)
  })

  it('returns early when aborted while the refresh is still running', async () => {
    directory = await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-abort-'))
    let finish: (() => void) | undefined
    const service = createResourceControlService(
      createSkillResourceStore({
        directory,
        scope: { allowedProfiles: ['p'] },
        adapter: {
          refresh: async () => {
            await new Promise<void>((resolve) => (finish = resolve))
            return { candidates: [], failedRoots: [], roots: [] }
          },
          reconcile: async () => [],
        },
      }),
    )
    const controller = new AbortController()
    const running = refreshThroughService(service, 'p', { pollMs: 5 })(
      { rootKey: 'user-agnes' },
      controller.signal,
    )
    await vi.waitFor(() => expect(finish).toBeDefined())
    controller.abort()
    await expect(running).resolves.toBeUndefined()
    // Let the store finish its own journal writes before the directory is removed.
    finish?.()
    await settle(100)
  })
})

describe('createSkillWatcher on the real filesystem', () => {
  let directory = ''
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = ''
  })

  it('refreshes after a SKILL.md is written under a watched root', async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-fs-')))
    const root = join(directory, 'skills')
    await mkdir(root)
    const rec = recorder()
    const watcher = createSkillWatcher({ refresh: rec.refresh, debounceMs: 50 })
    watcher.watchRoot({ rootKey: 'user-agnes' }, root)
    await settle(100)
    await mkdir(join(root, 'demo'))
    await writeFile(join(root, 'demo', 'SKILL.md'), '---\nname: demo\ndescription: d\n---\nbody\n')
    await vi.waitFor(() => expect(rec.calls).toEqual([{ rootKey: 'user-agnes' }]), { timeout: 5000 })
    await watcher.close()
  })

  it('refreshes a bound workspace through the resource service when a Skill appears in it', async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-ws-')))
    const home = join(directory, 'home')
    const workspace = join(directory, 'ws')
    const store = join(directory, 'rc')
    await Promise.all([mkdir(home), mkdir(workspace), mkdir(store)])
    const seen: Array<{ rootKey?: string; workspaceId?: string }> = []
    const service = createResourceControlService(
      createSkillResourceStore({
        directory: store,
        scope: { allowedProfiles: ['p'] },
        adapter: {
          refresh: async ({ rootKey, workspaceId }) => {
            seen.push({ ...(rootKey ? { rootKey } : {}), ...(workspaceId ? { workspaceId } : {}) })
            return { candidates: [], failedRoots: [], roots: [] }
          },
          reconcile: async () => [],
        },
      }),
    )
    const catalog = new WorkspaceCatalog(
      new MemoryWorkspaceStore(),
      new MemorySessionWorkspaces(),
      async (path) => ({ path, name: 'ws' }),
    )
    const watcher = await startSkillWatcher({
      service,
      profile: 'p',
      catalog,
      env: { HOME: home, AGNES_SKILLS_IMPORT_USER: '1' },
    })
    await catalog.add(workspace)
    await catalog.authorizeAndBind('session', workspace)
    const workspaceId = createHash('sha256').update(workspace, 'utf8').digest('hex')
    // Without a default workspace the user roots are refreshed once each at start, and a newly
    // bound workspace once when first watched.
    await vi.waitFor(() => expect(seen).toContainEqual({ rootKey: 'workspace-agnes', workspaceId }), {
      timeout: 8000,
    })
    expect(seen).toContainEqual({ rootKey: 'user-claude' })
    await settle(300)
    seen.length = 0
    // Without .agh/skills yet, the watcher must not hold an NTFS handle blocking workspace rename.
    const renamed = join(directory, 'ws-renamed')
    await rename(workspace, renamed)
    await rename(renamed, workspace)
    await mkdir(join(workspace, AGH_DIR, 'skills', 'demo'), { recursive: true })
    await writeFile(
      join(workspace, AGH_DIR, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: d\n---\nbody\n',
    )
    await vi.waitFor(() => expect(seen).toContainEqual({ rootKey: 'workspace-agnes', workspaceId }), {
      timeout: 8000,
    })
    expect(seen.every((call) => call.rootKey === 'workspace-agnes')).toBe(true)
    catalog.remove(workspaceId, undefined, { running: () => false, archive: () => undefined })
    // Removing the workspace releases its watch handle immediately so the folder can be removed.
    await rm(workspace, { recursive: true, force: true })
    await watcher.close()
  })

  it('refreshes package Skills once a package operation of this profile settles', async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-pkg-')))
    const store = join(directory, 'rc')
    await mkdir(store)
    const seen: Array<string | undefined> = []
    const service = createResourceControlService(
      createSkillResourceStore({
        directory: store,
        scope: { allowedProfiles: ['p'] },
        adapter: {
          refresh: async ({ rootKey }) => {
            seen.push(rootKey)
            return { candidates: [], failedRoots: [], roots: [] }
          },
          reconcile: async () => [],
        },
      }),
    )
    let listener: ((operation: { profile: string; operation: string; state: string }) => void) | undefined
    const packages = {
      subscribe: (next: typeof listener) => {
        listener = next
        return () => {
          listener = undefined
        }
      },
    }
    const catalog = new WorkspaceCatalog(
      new MemoryWorkspaceStore(),
      new MemorySessionWorkspaces(),
      async (path) => ({ path, name: 'ws' }),
    )
    const watcher = await startSkillWatcher({
      service,
      profile: 'p',
      catalog,
      packages,
      env: { HOME: join(directory, 'home'), AGNES_SKILLS_IMPORT_USER: '1' },
    })
    const emit = (operation: string, state: string, profile = 'p') =>
      listener?.({ profile, operation, state })
    await vi.waitFor(() => expect(seen).toHaveLength(4))
    expect(seen).not.toContain('package')
    seen.length = 0

    for (const state of ['received', 'installing', 'switching', 'cancelled']) emit('install', state)
    emit('inspect', 'completed')
    emit('install', 'completed', 'other-profile')
    await settle(400)
    expect(seen).toEqual([])

    emit('install', 'completed')
    await vi.waitFor(() => expect(seen).toEqual(['package']))
    emit('enable', 'failed')
    await vi.waitFor(() => expect(seen).toEqual(['package', 'package']))
    emit('update', 'rolled-back')
    await vi.waitFor(() => expect(seen).toEqual(['package', 'package', 'package']))

    await watcher.close()
    expect(listener).toBeUndefined()
  })
})

describe('startSkillWatcher at daemon start', () => {
  let directory: string | undefined
  afterEach(async () => {
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = undefined
  })

  it('refreshes every root once, scoped to the default workspace, and no more', async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-start-')))
    const workspace = join(directory, 'ws')
    const store = join(directory, 'rc')
    await Promise.all([mkdir(workspace), mkdir(store), mkdir(join(directory, 'home'))])
    const seen: Array<{ rootKey?: string; workspaceId?: string }> = []
    const service = createResourceControlService(
      createSkillResourceStore({
        directory: store,
        scope: { allowedProfiles: ['p'] },
        adapter: {
          refresh: async ({ rootKey, workspaceId }) => {
            seen.push({ ...(rootKey ? { rootKey } : {}), ...(workspaceId ? { workspaceId } : {}) })
            return { candidates: [], failedRoots: [], roots: [] }
          },
          reconcile: async () => [],
        },
      }),
    )
    const catalog = new WorkspaceCatalog(
      new MemoryWorkspaceStore(),
      new MemorySessionWorkspaces(),
      async (path) => ({ path, name: 'ws' }),
    )
    await catalog.add(workspace)
    const watcher = await startSkillWatcher({
      service,
      profile: 'p',
      catalog,
      defaultWorkspaceRoot: workspace,
      env: { HOME: join(directory, 'home'), AGNES_SKILLS_IMPORT_USER: '1' },
    })
    const workspaceId = createHash('sha256').update(workspace, 'utf8').digest('hex')
    await vi.waitFor(() => expect(seen).toEqual([{ workspaceId }]))
    await settle(400)
    expect(seen).toEqual([{ workspaceId }])
    await watcher.close()
  })
})

describe('startSkillWatcher context configuration polling', () => {
  const startupRefreshMs = 750
  const configRefreshMs = 1_500
  let directory = ''
  let watcher: SkillWatcher | undefined

  afterEach(async () => {
    await watcher?.close()
    watcher = undefined
    vi.useRealTimers()
    Object.assign(contextIo, { file: '', reading: undefined, duringRead: undefined, probe: undefined })
    contextIo.watchPaths.clear()
    if (directory) await rm(directory, { recursive: true, force: true })
    directory = ''
  })

  async function fixture({ realTimers = false } = {}) {
    directory = await realpath(await mkdtemp(join(tmpdir(), 'agnes-skill-watcher-context-')))
    const home = join(directory, 'home')
    const rootA = join(directory, 'custom-a')
    const rootB = join(directory, 'custom-b')
    await Promise.all([mkdir(join(home, 'skills'), { recursive: true }), mkdir(rootA), mkdir(rootB)])
    const file = join(home, 'context.json')
    const config = (root: string) => JSON.stringify({ customSkillRoots: [root] })
    const warn = vi.fn()
    const refresh = vi.fn()
    const service: ResourceControlService = {
      async call(method, params) {
        if (method !== '_agnes/v1/skills.refresh') return { state: 'succeeded' }
        expect(params).toMatchObject({ rootKey: 'user-agnes' })
        refresh()
        return { operationId: 'synthetic' }
      },
      recover: async () => undefined,
    }
    const catalog = new WorkspaceCatalog(
      new MemoryWorkspaceStore(),
      new MemorySessionWorkspaces(),
      async (path) => ({ path, name: 'ws' }),
    )
    const start = async () => {
      watcher = await startSkillWatcher({
        service,
        profile: 'p',
        catalog,
        env: { AGH_HOME: home },
        log: { warn },
      })
    }
    Object.assign(contextIo, {
      file,
      exists: 0,
      opens: 0,
      probes: 0,
      probe: realTimers ? undefined : (read: () => BigIntStats) => read(),
    })
    // These fixtures exercise config polls; root file events are covered by the real watcher tests above.
    for (const path of [join(home, 'skills'), rootA, rootB]) contextIo.watchPaths.add(path)
    if (!realTimers) vi.useFakeTimers()
    return { file, config, rootA, rootB, refresh, warn, start }
  }

  it.each([false, true])(
    'avoids repeated sync configuration reads with a stable file=%s',
    async (present) => {
      const { file, config, rootA, refresh, warn, start } = await fixture()
      if (present) await writeFile(file, config(rootA))
      await start()
      await vi.advanceTimersByTimeAsync(startupRefreshMs)
      expect(refresh).toHaveBeenCalledTimes(1)
      const { exists, opens } = contextIo
      await vi.advanceTimersByTimeAsync(60_000)
      expect(contextIo.exists - exists).toBeLessThan(6)
      expect(contextIo.opens - opens).toBeLessThan(6)
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(warn).not.toHaveBeenCalled()
    },
  )

  it('detects replacement, reports a continuous failure once, and refreshes on removal and repair', async () => {
    const { file, config, rootA, rootB, refresh, warn, start } = await fixture()
    await writeFile(file, config(rootA))
    const oldTime = new Date('2025-01-01T00:00:00Z')
    await utimes(file, oldTime, oldTime)
    await start()
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(1)

    const replacement = `${file}.new`
    await writeFile(replacement, config(rootB))
    await utimes(replacement, oldTime, oldTime)
    const before = await lstat(file, { bigint: true })
    await rename(replacement, file)
    const after = await lstat(file, { bigint: true })
    expect(after.size).toBe(before.size)
    expect(after.mtimeNs).toBe(before.mtimeNs)
    await vi.advanceTimersByTimeAsync(1_200)
    expect(refresh).toHaveBeenCalledTimes(2)

    await writeFile(file, '{')
    await vi.advanceTimersByTimeAsync(3_000)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('invalid context configuration'))
    expect(refresh).toHaveBeenCalledTimes(2)

    await rm(file)
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(3)
    await writeFile(file, config(rootA))
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(4)
    await writeFile(file, '{')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(refresh).toHaveBeenCalledTimes(4)
  })

  it('keeps startup validation and catches a replacement during the startup read', async () => {
    const { file, config, rootA, rootB, refresh, start } = await fixture()
    await writeFile(file, '{')
    await expect(start()).rejects.toThrow(SyntaxError)
    expect(refresh).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    await writeFile(file, config(rootA))
    const replacement = `${file}.new`
    await writeFile(replacement, config(rootB))
    contextIo.duringRead = () => {
      contextIo.duringRead = undefined
      renameSync(replacement, file)
    }
    await start()
    await vi.advanceTimersByTimeAsync(startupRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('validates the file again when it was replaced while being read', async () => {
    const { file, config, rootA, rootB, refresh, start } = await fixture()
    await writeFile(file, config(rootA))
    await start()
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(1)
    const replacement = `${file}.new`
    await writeFile(replacement, config(rootA))
    // Windows file times advance in steps of about 15 ms. A write of the same size within one step looks
    // unchanged until the watcher's periodic re-read, so these writes also change the size.
    const changed = `${config(rootB)}\n`
    await writeFile(file, changed)
    contextIo.duringRead = () => {
      contextIo.duringRead = undefined
      renameSync(replacement, file)
    }
    await vi.advanceTimersByTimeAsync(2_000)
    expect(contextIo.duringRead).toBeUndefined()
    expect(refresh).toHaveBeenCalledTimes(1)
    await writeFile(file, changed)
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it('coalesces busy poll ticks into one follow-up and drops in-flight results on close', async () => {
    const { file, config, rootA, rootB, refresh, warn, start } = await fixture()
    await writeFile(file, config(rootA))
    await start()
    await vi.advanceTimersByTimeAsync(startupRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(1)

    const holdProbe = async () => {
      const held = Promise.withResolvers<void>()
      contextIo.probe = async (read) => {
        contextIo.probe = (next) => next()
        const observation = read()
        await held.promise
        return observation
      }
      const probesBefore = contextIo.probes
      await vi.advanceTimersToNextTimerAsync()
      expect(contextIo.probes).toBeGreaterThan(probesBefore)
      return held.resolve
    }
    const release = await holdProbe()
    const probesWhileBlocked = contextIo.probes
    await vi.advanceTimersByTimeAsync(3_000)
    expect(contextIo.probes).toBe(probesWhileBlocked)
    expect(refresh).toHaveBeenCalledTimes(1)

    const replacement = `${file}.new`
    await writeFile(replacement, config(rootB))
    await rename(replacement, file)
    release()
    // The deferred work should finish promptly, before another regular poll is needed.
    await vi.advanceTimersByTimeAsync(500)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(contextIo.probes - probesWhileBlocked).toBeLessThanOrEqual(3)

    await writeFile(file, config(rootA))
    const releaseAfterClose = await holdProbe()
    await vi.advanceTimersByTimeAsync(3_000)
    const probesAtClose = contextIo.probes
    const readsAtClose = contextIo.exists
    await watcher?.close()
    releaseAfterClose()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(contextIo.probes).toBe(probesAtClose)
    expect(contextIo.exists).toBe(readsAtClose)
    expect(warn).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('revalidates a matching identity and keeps invalid or unidentifiable observations out of the shortcut', async () => {
    const { file, config, rootA, rootB, refresh, warn, start } = await fixture()
    await writeFile(file, config(rootA))
    const fixedIdentity = lstatSync(file, { bigint: true })
    contextIo.probe = () => fixedIdentity
    await start()
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(1)
    await writeFile(file, config(rootB))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(refresh).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(refresh).toHaveBeenCalledTimes(2)

    await writeFile(file, ' '.repeat(65_537))
    contextIo.probe = (read) => Object.assign(read(), { ino: 0n })
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('context configuration too large'))
    expect(refresh).toHaveBeenCalledTimes(2)
    await writeFile(file, config(rootA))
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(3)

    await writeFile(file, config(rootB))
    contextIo.probe = () => {
      throw Object.assign(new Error('synthetic stat refusal'), { code: 'EACCES' })
    }
    await vi.advanceTimersByTimeAsync(3_000)
    expect(refresh).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('synthetic stat refusal'))
    contextIo.probe = (read) => read()
    await vi.advanceTimersByTimeAsync(configRefreshMs)
    expect(refresh).toHaveBeenCalledTimes(4)
  })

  it('notifies the resource service with real metadata probes and timers', async () => {
    const { file, config, rootA, rootB, refresh, start } = await fixture({ realTimers: true })
    await writeFile(file, config(rootA))
    await start()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    const replacement = `${file}.new`
    await writeFile(replacement, config(rootB))
    await rename(replacement, file)
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), { timeout: 2_000 })
  })
})
