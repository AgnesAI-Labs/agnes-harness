import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { createWorkspaceInvocationPort, type WorkspaceInvocationView } from '@agnes/core'
import type { HostSession } from '@agnes/host'
import { fileReferenceBrowse, parentFileReferenceBrowse, validateMethod } from '@agnes/protocol'
import * as systemNode from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import { commandReferences, fuzzyRank, searchReferenceFiles, sessionReferences } from '../src/references.js'
import { readWorkspaceReference, sessionWorkspaceFiles } from '../src/workspace-files.js'

type Resolver = NonNullable<HostSession['referenceResolvers']>

function referenceSession(
  root: string,
  search: Resolver['search'],
  stat: (path: string) => Promise<void> = async () => {},
  documentReadScope: WorkspaceInvocationView['documentReadScope'] = () => ({ root }),
) {
  const port = createWorkspaceInvocationPort(() => ({
    source: { root, fs: { stat }, documentReadScope, approval: {}, hookSandbox: {} } as never,
    release() {},
  }))
  const publication = vi.fn(
    (resolve: () => { port: typeof port; handler: (view: WorkspaceInvocationView) => Promise<unknown> }) => {
      const { port, handler } = resolve()
      return port.run(handler)
    },
  )
  const session = {
    key: 'one',
    d: {
      actor: { id: 'reader' },
      workspaceInvocation: port,
      workspacePublication: { workspace: publication },
    },
    referenceResolvers: { search, resolve: async () => [] },
    referenceSessions: {},
    referenceLimits: {},
  } as unknown as HostSession
  return { session, publication }
}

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

it('matches the old browse results with one strict enumeration when the resolver strips its prefix', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-ref-browse-')))
  const list = vi.spyOn(systemNode, 'listCanonicalDirectorySync')
  const query = 'file "project/ma'
  const browse = { path: 'project', filter: 'ma' }
  const parent = join(root, browse.path)
  const { session, publication } = referenceSession(root, (value, { files }) => files.search(value.slice(5)))
  try {
    await mkdir(parent)
    await Promise.all([
      ...Array.from({ length: 43 }, (_, n) => mkdir(join(parent, `match-${n}`))),
      ...Array.from({ length: 23 }, (_, n) => writeFile(join(parent, `Match-${n}.txt`), '')),
      mkdir(join(parent, 'match-ignored')),
      mkdir(join(parent, 'control-\u2028separator')),
      mkdir(join(parent, 'other')),
    ])
    await writeFile(join(parent, '.aghignore'), 'match-ignored/\n')
    const legacy = await sessionReferences(session, 'search', query)
    const page = await sessionWorkspaceFiles(session, 'list', browse.path, true)
    const oldFolders =
      'entries' in page
        ? page.entries
            .filter((entry) => entry.kind === 'directory' && entry.name.toLowerCase().includes(browse.filter))
            .map((entry) => `${browse.path}/${entry.name}`)
            .filter((path) => !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(path))
        : []
    expect(legacy).toMatchObject({
      items: Array.from({ length: 20 }, (_, n) => ({
        source: 'file',
        id: `project/Match-${n}.txt`,
        label: `project/Match-${n}.txt`,
      })),
      truncated: true,
    })
    expect(legacy).not.toHaveProperty('folders')
    expect(oldFolders).toHaveLength(43)
    expect(list.mock.calls).toEqual([[parent], [parent]])
    list.mockClear()
    publication.mockClear()

    const combined = await commandReferences(
      session,
      'search',
      { query, includeFolders: true },
      undefined,
      new Map(),
    )
    expect(combined).toEqual({
      ...legacy,
      folders: { paths: oldFolders.slice(0, 40), truncated: true },
    })
    expect(list.mock.calls).toEqual([[parent]])
    expect(publication).toHaveBeenCalledTimes(1)
    await expect(
      sessionReferences(session, 'search', { query: 'file project/control-', includeFolders: true }),
    ).resolves.toEqual({ items: [], truncated: false, folders: { paths: [], truncated: false } })

    await mkdir(join(root, 'my folder/child'), { recursive: true })
    await writeFile(join(root, 'my folder/child.txt'), '')
    const quoted = 'file "my folder/ch'
    expect(await sessionReferences(session, 'search', quoted)).toEqual({ items: [], truncated: false })
    await expect(
      sessionReferences(session, 'search', { query: quoted, includeFolders: true }),
    ).resolves.toEqual({
      items: [],
      truncated: false,
      folders: { paths: ['my folder/child'], truncated: false },
    })

    const posixNames = sep === '/' ? ['C:root', 'two\\parts'] : []
    const numberedFolders = Array.from({ length: 37 }, (_, n) => `z-${n}`)
    await mkdir(join(root, 'two', 'parts'), { recursive: true })
    await Promise.all([...posixNames, ...numberedFolders].map((name) => mkdir(join(root, name))))
    await writeFile(join(root, 'root.txt'), '')
    const oldRoot = await sessionWorkspaceFiles(session, 'list', '', true)
    expect(oldRoot).toMatchObject({
      truncated: false,
      entries: expect.arrayContaining(posixNames.map((name) => ({ name, kind: 'directory' }))),
    })
    list.mockClear()
    const combinedRoot = await sessionReferences(session, 'search', { query: '', includeFolders: true })
    const validation = validateMethod('_agnes/v1/session.references.search', 'result', combinedRoot)
    expect.soft(validation.ok ? [] : validation.errors).toEqual([])
    expect(combinedRoot).toEqual({
      items: [{ source: 'file', id: 'root.txt', label: 'root.txt' }],
      truncated: false,
      folders: {
        paths: ['my folder', 'project', 'two', ...numberedFolders],
        truncated: posixNames.length > 0,
      },
    })
    expect(list.mock.calls).toEqual([[root]])

    if (posixNames.length) {
      await mkdir(join(parent, 'C:root', 'child'), { recursive: true })
      const nested = await sessionReferences(session, 'search', {
        query: 'file project/C:',
        includeFolders: true,
      })
      expect(validateMethod('_agnes/v1/session.references.search', 'result', nested)).toMatchObject({
        ok: true,
      })
      expect(nested).toMatchObject({ folders: { paths: ['project/C:root'], truncated: false } })
      await expect(
        sessionReferences(session, 'search', { query: 'file project/C:root/', includeFolders: true }),
      ).resolves.toMatchObject({ folders: { paths: ['project/C:root/child'], truncated: false } })
    }
  } finally {
    list.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('browses folders independently of rewritten file queries and other resolvers', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-ref-mixed-')))
  const list = vi.spyOn(systemNode, 'listCanonicalDirectorySync')
  const sessionItem = { source: 'session', id: 'older', label: 'Earlier session' }
  const fakeFolders = { paths: ['plugin-path'], truncated: true }
  const { session } = referenceSession(root, async (_query, { files }) => {
    const filtered = await files.search('src/rewrite')
    const other = await files.search('other/')
    return { items: [sessionItem, ...filtered.items, ...other.items], truncated: false, folders: fakeFolders }
  })
  const { session: withoutFile } = referenceSession(root, async () => ({
    items: [sessionItem],
    truncated: false,
    folders: fakeFolders,
  }))
  try {
    await mkdir(join(root, 'src/Match'), { recursive: true })
    await mkdir(join(root, 'src/rewrite-dir'))
    await mkdir(join(root, 'other'))
    await writeFile(join(root, 'src/rewrite.txt'), '')
    await writeFile(join(root, 'other/match.txt'), '')
    await expect(
      sessionReferences(session, 'search', { query: 'src\\ma', includeFolders: true }),
    ).resolves.toEqual({
      items: [
        sessionItem,
        { source: 'file', id: 'src/rewrite.txt', label: 'src/rewrite.txt' },
        { source: 'file', id: 'other/match.txt', label: 'other/match.txt' },
      ],
      truncated: false,
      folders: { paths: ['src/Match'], truncated: false },
    })
    expect(list.mock.calls).toEqual([[join(root, 'src')], [join(root, 'other')]])
    list.mockClear()
    expect(await sessionReferences(withoutFile, 'search', '')).toEqual({
      items: [sessionItem],
      truncated: false,
    })
    expect(list.mock.calls).toEqual([])
    await expect(
      sessionReferences(withoutFile, 'search', { query: '', includeFolders: true }),
    ).resolves.toEqual({
      items: [sessionItem],
      truncated: false,
      folders: { paths: ['other', 'src'], truncated: false },
    })
    expect(list.mock.calls).toEqual([[root]])
    await writeFile(join(root, '.gitignore'), 'src/\n')
    await expect(
      sessionReferences(withoutFile, 'search', { query: 'file', includeFolders: true }),
    ).resolves.toMatchObject({
      folders: { paths: ['other'], truncated: false },
    })
  } finally {
    list.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('reports upstream folder truncation even when the retained entries miss the filter', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-ref-page-'))
  const { session } = referenceSession(root, (query, { files }) => files.search(query))
  try {
    await mkdir(join(root, 'src'))
    await Promise.all(Array.from({ length: 501 }, (_, n) => writeFile(join(root, 'src', `file-${n}`), '')))
    await expect(
      sessionReferences(session, 'search', { query: 'src/missing', includeFolders: true }),
    ).resolves.toEqual({
      items: [],
      truncated: true,
      folders: { paths: [], truncated: true },
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('accepts legacy reference inputs and refuses invalid browse requests before invoking a resolver', async () => {
  const search = vi.fn(async () => ({ items: [], truncated: false }))
  const { session, publication } = referenceSession('/unused', search)
  const aborts = new Map<string, AbortController>()
  await expect(commandReferences(session, 'search', 'no-browse', undefined, aborts)).resolves.toEqual({
    items: [],
    truncated: false,
  })
  await expect(commandReferences(session, 'resolve', [], undefined, aborts)).resolves.toEqual([])
  search.mockClear()
  publication.mockClear()
  for (const input of [
    [],
    { query: '' },
    { query: '', includeFolders: false },
    { query: '', includeFolders: true, selections: [] },
    { query: [], includeFolders: true },
    { query: 'session src/', includeFolders: true },
    { query: 'plain-name', includeFolders: true },
    { query: '../src/', includeFolders: true },
    { query: `${'x'.repeat(257)}/`, includeFolders: true },
  ]) {
    await expect(
      commandReferences(session, 'search', input, 'reference:invalid', aborts),
    ).rejects.toBeDefined()
    expect(aborts.size).toBe(0)
  }
  await expect(
    commandReferences(session, 'resolve', { query: '', includeFolders: true }, undefined, aborts),
  ).rejects.toBeDefined()
  expect(search).not.toHaveBeenCalled()
  expect(publication).not.toHaveBeenCalled()
})

it('rechecks browse authority and cancellation after the resolver has read the shared directory', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-ref-recheck-')))
  const query = 'src/'
  const input = { query, includeFolders: true } as const
  const aborts = new Map<string, AbortController>()
  const runId = 'reference:browse'
  const cancelled = new Error('superseded')
  let afterSearch: () => void | Promise<void> = () => {}
  let deniedPath: string | undefined
  const { session } = referenceSession(
    root,
    async (query, { files }) => {
      const result = await files.search(query)
      await afterSearch()
      return result
    },
    async (path) => {
      if (path === deniedPath) throw new Error('Revoked')
    },
  )
  try {
    await mkdir(join(root, 'src/folder'), { recursive: true })
    await writeFile(join(root, 'src/file.txt'), '')
    for (const path of ['src', 'src/folder', 'src/file.txt']) {
      afterSearch = () => {
        deniedPath = join(root, path)
      }
      await expect(commandReferences(session, 'search', input, runId, aborts)).rejects.toMatchObject({
        data: { code: 'WORKSPACE_PATH_DENIED' },
      })
      expect(aborts.size).toBe(0)
      deniedPath = undefined
    }
    afterSearch = () => writeFile(join(root, 'src/.aghignore'), 'folder/\nfile.txt\n')
    await expect(commandReferences(session, 'search', input, runId, aborts)).rejects.toMatchObject({
      data: { code: 'WORKSPACE_PATH_DENIED' },
    })
    await expect(commandReferences(session, 'search', input, runId, aborts)).resolves.toMatchObject({
      folders: { paths: [], truncated: false },
      items: [{ id: 'src/.aghignore' }],
    })
    afterSearch = () => aborts.get(runId)?.abort(cancelled)
    await expect(commandReferences(session, 'search', input, runId, aborts)).rejects.toBe(cancelled)
    expect(aborts.size).toBe(0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses to reuse a listing when the workspace document scope loses its grant', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-ref-scope-')))
  vi.stubEnv('AGH_HOME', home)
  const root = join(home, 'chats')
  let granted = true
  let legacyDirectoryIdentity: string
  const { session } = referenceSession(
    root,
    async (query, { files }) => {
      const result = await files.search(query)
      granted = false
      return result
    },
    async () => {},
    () => ({ root, ...(granted ? { legacyManagedRoot: root, legacyDirectoryIdentity } : {}) }),
  )
  try {
    await mkdir(join(root, 'folder'), { recursive: true })
    await writeFile(join(root, 'file.txt'), '')
    const info = await lstat(root, { bigint: true })
    legacyDirectoryIdentity = `${info.dev}:${info.ino}`
    await expect(
      sessionReferences(session, 'search', { query: '', includeFolders: true }),
    ).rejects.toMatchObject({
      data: { code: 'WORKSPACE_PATH_DENIED' },
    })
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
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
