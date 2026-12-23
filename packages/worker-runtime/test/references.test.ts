import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { HostSession } from '@agnes/host'
import { fileReferenceBrowse, parentFileReferenceBrowse } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { commandReferences, fuzzyRank, searchReferenceFiles } from '../src/references.js'
import { readWorkspaceReference } from '../src/workspace-files.js'

it('parses file browsing without claiming another provider query', () => {
  expect(fileReferenceBrowse('')).toEqual({ path: '', filter: '' })
  expect(fileReferenceBrowse('file "my folder/ma')).toEqual({ path: 'my folder', filter: 'ma' })
  expect(fileReferenceBrowse('src\\ma')).toEqual({ path: 'src', filter: 'ma' })
  expect(fileReferenceBrowse('src//ma')).toEqual({ path: 'src', filter: 'ma' })
  expect(fileReferenceBrowse('file foo bar/')).toBeUndefined()
  expect(fileReferenceBrowse('src/\nsecret')).toBeUndefined()
  expect(fileReferenceBrowse('session src/')).toBeUndefined()
  expect(fileReferenceBrowse('../secret/')).toBeUndefined()
  expect(fileReferenceBrowse('C:\\secret\\')).toBeUndefined()
  expect(parentFileReferenceBrowse('src/deep/')).toBe('src/')
  expect(parentFileReferenceBrowse('file "my folder/')).toBe('file "')
})

it('removes a cancelled worker reference request without affecting other runs', async () => {
  const aborts = new Map<string, AbortController>()
  const session = {
    key: 'one',
    d: {
      actor: { id: 'reader' },
      workspaceInvocation: {
        run: (invoke: (view: unknown) => unknown) => invoke({ root: '/unused', fs: () => ({}) }),
      },
    },
    referenceResolvers: {
      search: (_query: string, context: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true })
        }),
    },
    referenceSessions: {},
    referenceLimits: {},
  } as unknown as HostSession
  const pending = commandReferences(session, 'search', 'x', 'reference:one', aborts)
  const rejected = expect(pending).rejects.toBeDefined()
  const other = commandReferences(session, 'search', 'y', 'reference:two', aborts)
  const otherRejected = expect(other).rejects.toBeDefined()
  expect(aborts.has('reference:one')).toBe(true)
  aborts.get('reference:one')?.abort()
  await rejected
  expect(aborts.has('reference:one')).toBe(false)
  expect(aborts.has('reference:two')).toBe(true)
  aborts.get('reference:two')?.abort()
  await otherRejected
})

it('searches the ignored workspace tree fuzzily and re-reads exact source versions with authority', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-ref-'))
  const privateRoot = join(root, 'private-state')
  const authority = {
    stat: async (path: string) => {
      if (path.includes('denied')) throw new Error('Permission denied')
    },
  }
  try {
    await mkdir(privateRoot)
    vi.stubEnv('AGH_HOME', privateRoot)
    await mkdir(join(root, 'src'))
    await mkdir(join(root, 'build'))
    await mkdir(join(root, 'node_modules'))
    await mkdir(join(root, '.agh/secrets'), { recursive: true })
    await writeFile(join(root, '.aghignore'), 'private.txt\n')
    await writeFile(join(root, '.gitignore'), '*.log\nbuild/\nnode_modules/\n')
    await writeFile(join(root, 'src', '.gitignore'), 'hidden.txt\n')
    for (const path of [
      'private.txt',
      '.agh/secrets/key.txt',
      'a.log',
      'build/leak.txt',
      'node_modules/dependency-leak.ts',
      'src/main.ts',
      'src/hidden.txt',
      'denied.txt',
      'private-state/secret.txt',
    ])
      await writeFile(join(root, path), 'before')
    let linkCreated = true
    try {
      await symlink(join(root, 'src', 'main.ts'), join(root, 'escape'))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
      linkCreated = false
    }
    const signal = new AbortController().signal
    const all = await searchReferenceFiles(root, authority, '', signal)
    expect(all.items.map((item) => item.id)).not.toContain('src/main.ts')
    expect(
      (await searchReferenceFiles(root, authority, 'src/', signal)).items.map((item) => item.id),
    ).toEqual(['src/.gitignore', 'src/main.ts'])
    expect(
      (await searchReferenceFiles(root, authority, 'src/ma', signal)).items.map((item) => item.id),
    ).toEqual(['src/main.ts'])
    for (const path of [
      'private.txt',
      '.agh/secrets/key.txt',
      'a.log',
      'build/leak.txt',
      'node_modules/dependency-leak.ts',
      'src/hidden.txt',
      'denied.txt',
      'private-state/secret.txt',
      ...(linkCreated ? ['escape'] : []),
    ])
      expect(all.items.map((item) => item.id)).not.toContain(path)
    expect(
      (await searchReferenceFiles(root, authority, 'smts', signal)).items.map((item) => item.id),
    ).toEqual(['src/main.ts'])
    await writeFile(join(root, 'src', 'fresh.ts'), 'new')
    expect(
      (await searchReferenceFiles(root, authority, 'fresh', signal)).items.map((item) => item.id),
    ).toEqual(['src/fresh.ts'])
    await writeFile(join(root, 'src', '.gitignore'), 'hidden.txt\nfresh.ts\n')
    expect((await searchReferenceFiles(root, authority, 'fresh', signal)).items).toEqual([])
    expect((await searchReferenceFiles(root, authority, 'src/fr', signal)).items).toEqual([])
    await writeFile(join(root, 'src', '.gitignore'), 'hidden.txt\n')
    expect((await searchReferenceFiles(root, authority, 'fresh', signal)).items).toMatchObject([
      { id: 'src/fresh.ts' },
    ])
    const cancelled = new AbortController()
    cancelled.abort()
    await expect(searchReferenceFiles(root, authority, 'smts', cancelled.signal)).rejects.toBeDefined()
    const unreadableNestedIgnore = {
      stat: async (path: string) => {
        if (path.endsWith('src\\.gitignore') || path.endsWith('src/.gitignore'))
          throw new Error('Permission denied')
      },
    }
    const partial = await searchReferenceFiles(root, unreadableNestedIgnore, 'smts', signal)
    expect(partial.items).toEqual([])
    expect(partial.truncated).toBe(true)
    // Authority sees canonical paths: on macOS tmpdir() is under the /var -> /private/var symlink and
    // on Windows it may be an 8.3 short name, so match the real directory, never the mkdtemp spelling.
    const canonicalSrc = await realpath(join(root, 'src'))
    const deniedChecks: string[] = []
    const deniedDirectory = {
      stat: async (path: string) => {
        deniedChecks.push(path)
        if (path === canonicalSrc) throw new Error('Permission denied')
      },
    }
    expect((await searchReferenceFiles(root, deniedDirectory, 'smts', signal)).items).toEqual([])
    expect(deniedChecks).toContain(canonicalSrc)
    expect(deniedChecks).not.toContain(await realpath(join(root, 'src', 'main.ts')))
    await expect(searchReferenceFiles(root, deniedDirectory, 'src/', signal)).rejects.toBeDefined()
    expect(fuzzyRank('src/main.ts', 'missing')).toBeUndefined()
    await writeFile(join(root, 'src/main.ts'), 'after')
    const read = await readWorkspaceReference(root, 'src/main.ts', authority, 1024)
    expect(read).toMatchObject({ text: 'after', hash: createHash('sha256').update('after').digest('hex') })
    for (const path of [
      '../outside',
      '/etc/passwd',
      'private.txt',
      '.agh/secrets/key.txt',
      'a.log',
      'build/leak.txt',
      'node_modules/dependency-leak.ts',
      'src/hidden.txt',
      ...(linkCreated ? ['escape'] : []),
      'denied.txt',
      'private-state/secret.txt',
    ])
      await expect(readWorkspaceReference(root, path, authority, 1024)).rejects.toBeDefined()
    await writeFile(join(root, 'binary.dat'), Buffer.from([65, 0, 66]))
    await expect(readWorkspaceReference(root, 'binary.dat', authority, 1024)).rejects.toThrow('Binary')
    await writeFile(join(root, 'binary.dat'), Buffer.from([0xff, 0xff]))
    await expect(readWorkspaceReference(root, 'binary.dat', authority, 1024)).rejects.toThrow('Binary')
    const unreadableIgnore = {
      stat: async (path: string) => {
        if (path.endsWith('.gitignore')) throw new Error('Permission denied')
      },
    }
    await expect(searchReferenceFiles(root, unreadableIgnore, '', signal)).rejects.toBeDefined()
    await expect(readWorkspaceReference(root, 'src/main.ts', unreadableIgnore, 1024)).rejects.toBeDefined()
    await writeFile(join(root, 'large.txt'), 'x'.repeat(2048))
    await expect(readWorkspaceReference(root, 'large.txt', authority, 1024)).rejects.toThrow(
      'source read limit',
    )
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})

it('continues in fuzzy rank order across denied and long path candidates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-ref-order-'))
  const signal = new AbortController().signal
  let blocked = /^p00[0-5]/u
  const authority = {
    stat: async (path: string) => {
      if (blocked.test(basename(path))) throw new Error('Permission denied')
    },
  }
  try {
    const directory = Array.from({ length: 6 }, (_, n) => `project-${'abcdef'[n]}-${'x'.repeat(112)}`).join(
      '/',
    )
    await mkdir(join(root, directory), { recursive: true })
    const short = Array.from({ length: 80 }, (_, n) => `p${String(n).padStart(4, '0')}.txt`)
    const long = Array.from({ length: 30 }, (_, n) => `${directory}/project-${n}-𐐷.ts`)
    for (const path of [...short, ...long]) await writeFile(join(root, path), '')

    expect(await searchReferenceFiles(root, authority, 'p00', signal)).toEqual({
      items: short.slice(60, 80).map((id) => ({ source: 'file', label: id, id })),
      truncated: false,
    })
    const sorted = [...long].sort(
      (left, right) =>
        Number(fuzzyRank(left, 'prj')) - Number(fuzzyRank(right, 'prj')) || left.localeCompare(right),
    )
    expect(await searchReferenceFiles(root, authority, 'prj', signal)).toEqual({
      items: sorted.slice(0, 20).map((id) => ({ source: 'file', label: id, id })),
      truncated: true,
    })
    blocked = /^p00/u
    expect((await searchReferenceFiles(root, authority, 'p00', signal)).items).toEqual([])
    await expect(
      searchReferenceFiles(
        root,
        {
          stat: async () => {
            throw new Error('Revoked')
          },
        },
        'p00',
        signal,
      ),
    ).rejects.toMatchObject({ data: { code: 'WORKSPACE_PATH_DENIED' } })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('stops browsing and fuzzy authorization when the request is cancelled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-ref-cancel-'))
  try {
    const canonical = await realpath(root)
    const files = Array.from({ length: 50 }, (_, n) => `file-${n}.txt`)
    await Promise.all(files.map((file) => writeFile(join(root, file), '')))
    for (const query of ['', 'file-']) {
      const controller = new AbortController()
      const cancelled = new Error('superseded')
      const checked = new Set<string>()
      const authority = {
        stat: async (path: string) => {
          if (path === canonical) return
          checked.add(path)
          controller.abort(cancelled)
        },
      }
      await expect(searchReferenceFiles(root, authority, query, controller.signal)).rejects.toBe(cancelled)
      expect(checked.size).toBeGreaterThan(0)
      expect(checked.size).toBeLessThan(files.length)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
