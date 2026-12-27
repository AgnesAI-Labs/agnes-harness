import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import {
  appendFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { rpcError } from '@agnes/protocol'
import * as system from '@agnes/system-node'
import { expect, it, vi } from 'vitest'
import {
  authorizeWorkspaceReferenceCandidates,
  listWorkspace,
  MAX_READ_BYTES,
  readWorkspace,
  sessionWorkspaceFiles,
} from '../src/workspace-files.js'
import * as workspaceGit from '../src/workspace-git.js'

vi.mock('node:fs', async (original) => ({ ...(await original<typeof fs>()) }))

type ReadChunk = (
  fd: number,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
  callback: (error: NodeJS.ErrnoException | null, count: number, buffer: Buffer) => void,
) => void
const readChunk: ReadChunk = fs.read
const spyOnReadChunk = () => vi.spyOn(fs as { read: ReadChunk }, 'read')

it('admits only the bound legacy root for document reads and hides the managed marker', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-scope-')))
  vi.stubEnv('AGH_HOME', home)
  const root = join(home, 'chats')
  await mkdir(root)
  const rootInfo = await lstat(root, { bigint: true })
  const legacyDirectoryIdentity = `${rootInfo.dev}:${rootInfo.ino}`
  await writeFile(join(root, 'note.txt'), 'legacy text')
  await writeFile(join(root, 'binary.bin'), Buffer.from([0, 1, 2]))
  await writeFile(join(root, '.agh-managed-root.json'), '{}')
  const authority = {
    stat: async () => undefined,
    readScope: { root, legacyManagedRoot: root, legacyDirectoryIdentity },
  }
  try {
    await expect(readWorkspace(root, 'note.txt', { stat: authority.stat })).rejects.toMatchObject({
      data: { code: 'WORKSPACE_PATH_DENIED' },
    })
    expect((await readWorkspace(root, 'note.txt', authority)).text).toBe('legacy text')
    const binary = await readWorkspace(root, 'binary.bin', authority)
    expect(binary.binary).toBe(true)
    expect(binary.text).toBeUndefined()
    expect((await listWorkspace(root, '', authority, false)).entries.map((e) => e.name)).toEqual([
      'binary.bin',
      'note.txt',
    ])
    expect(
      (
        await authorizeWorkspaceReferenceCandidates(
          root,
          authority,
          new AbortController().signal,
          ['note.txt', '.agh-managed-root.json'],
          10,
        )
      ).paths,
    ).toEqual(['note.txt'])
    await expect(readWorkspace(root, '.agh-managed-root.json', authority)).rejects.toBeDefined()
    await expect(readWorkspace(root, '../secret', authority)).rejects.toBeDefined()
    await symlink(join(home, 'secret'), join(root, 'link'))
    await writeFile(join(home, 'secret'), 'secret')
    await expect(readWorkspace(root, 'link', authority)).rejects.toBeDefined()
    const deniedFile = await listWorkspace(
      root,
      '',
      {
        ...authority,
        stat: async (path) => {
          if (path === join(root, 'binary.bin')) throw new Error('revoked')
        },
      },
      false,
    )
    expect(deniedFile.entries).toEqual([
      { name: 'binary.bin', kind: 'other' },
      { name: 'note.txt', kind: 'file' },
    ])
    await expect(
      readWorkspace(root, 'note.txt', {
        ...authority,
        readScope: { root: home, legacyManagedRoot: root, legacyDirectoryIdentity },
      }),
    ).rejects.toBeDefined()
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it('groups visible Git marks by direct child in a nested directory', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-marks-')))
  const status = vi.spyOn(workspaceGit, 'readGitStatus').mockResolvedValue({
    status: 'available',
    marks: new Map<string, workspaceGit.GitMark>([
      ['src/dir10/deep/gone', 'deleted'],
      ['src/dir2/a/b', 'untracked'],
      ['src/dir2/c', 'untracked'],
      ['src/dir2/private/tracked', 'modified'],
      ['src/dir2/hidden.tmp', 'added'],
      ['src/dir', 'untracked'],
      ['src/exact', 'deleted'],
      ['src/mixed/deep/new', 'renamed'],
      ['src/mixed/another', 'untracked'],
      ['src2/quiet/changed', 'modified'],
      ['src/quiet/private/changed', 'modified'],
      ['src/file2', 'deleted'],
      ['src/file10', 'renamed'],
    ]),
  })
  try {
    const src = join(root, 'src')
    for (const name of ['dir10', 'dir2', 'dir', 'exact', 'mixed', 'quiet']) {
      await mkdir(join(src, name), { recursive: true })
    }
    await writeFile(join(root, '.aghignore'), 'private/\n')
    await writeFile(join(src, '.gitignore'), '*.tmp\n')
    for (const name of ['file10', 'file2', 'hidden.tmp']) await writeFile(join(src, name), '')
    const authority = { stat: async () => {} }
    expect((await listWorkspace(root, 'src', authority)).entries).toEqual([
      { name: 'dir', kind: 'directory', git: 'untracked' },
      { name: 'dir2', kind: 'directory', git: 'untracked' },
      { name: 'dir10', kind: 'directory', git: 'modified' },
      { name: 'exact', kind: 'directory', git: 'modified' },
      { name: 'mixed', kind: 'directory', git: 'modified' },
      { name: 'quiet', kind: 'directory' },
      { name: '.gitignore', kind: 'file' },
      { name: 'file2', kind: 'file' },
      { name: 'file10', kind: 'file', git: 'renamed' },
    ])
    expect((await listWorkspace(root, '', authority)).entries[0]).toEqual({
      name: 'src',
      kind: 'directory',
      git: 'modified',
    })
  } finally {
    status.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('bounds overlapping entry checks and preserves natural order and revision', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-order-')))
  try {
    for (const n of ['01', '1', '2', '3', '4', '5', '6', '7', '8', '10']) {
      await writeFile(join(root, `file${n}`), '')
    }
    const baseline = await listWorkspace(root, '', { stat: async () => {} }, false)
    function gate() {
      let resolve!: () => void
      const promise = new Promise<void>((release) => {
        resolve = release
      })
      return { promise, resolve }
    }
    const first = gate()
    const later = gate()
    const active = new Set<string>()
    const finished: string[] = []
    let earliest: string | undefined
    let peak = 0
    const listing = listWorkspace(
      root,
      '',
      {
        stat: async (path) => {
          if (path === root) return
          const name = basename(path)
          earliest ??= name
          active.add(name)
          peak = Math.max(peak, active.size)
          try {
            await (name === earliest ? first : later).promise
            finished.push(name)
          } finally {
            active.delete(name)
          }
        },
      },
      false,
    )
    try {
      await vi.waitFor(() => expect(active.size).toBeGreaterThan(1))
      later.resolve()
      await vi.waitFor(() => expect(finished).toHaveLength(baseline.entries.length - 1))
      first.resolve()
      const result = await listing
      expect(active.size).toBe(0)
      expect(peak).toBeLessThanOrEqual(4)
      expect(finished.at(-1)).toBe(earliest)
      expect(result.entries).toEqual(baseline.entries)
      expect(result.revision).toBe(baseline.revision)
    } finally {
      later.resolve()
      first.resolve()
      await listing
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses a cancellable list if its directory authority changes during entry checks', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-list-revoke-')))
  const status = vi.spyOn(workspaceGit, 'readGitStatus').mockResolvedValue({
    status: 'available',
    marks: new Map(),
  })
  const denial = rpcError('CAPABILITY_DENIED')
  let revoked = false
  try {
    await writeFile(join(root, 'note.txt'), 'synthetic')
    const authority = {
      async stat(path: string) {
        if (path === root && revoked) throw denial
        if (path === join(root, 'note.txt')) revoked = true
      },
    }
    const signal = new AbortController().signal
    await expect(listWorkspace(root, '', authority, true, false, signal)).rejects.toBe(denial)
  } finally {
    status.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['none', 'rpc', 'adapter'])(
  'closes the file on cancellation during recheck (revoked=%s)',
  async (revoked) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-cancel-')))
    const open = vi.spyOn(system, 'openCanonicalFileSync')
    const cancellation = new AbortController()
    const reason = new Error('read cancelled')
    const denial = rpcError('CAPABILITY_DENIED')
    let reachedRecheck!: () => void
    let releaseRecheck!: () => void
    const rechecking = new Promise<void>((resolve) => {
      reachedRecheck = resolve
    })
    const blocked = new Promise<void>((resolve) => {
      releaseRecheck = resolve
    })
    try {
      await writeFile(join(root, 'note.txt'), 'synthetic')
      const view = {
        root,
        documentReadScope: () => ({ root }),
        fs: () => ({
          async stat() {
            if (!open.mock.results.length) return
            reachedRecheck()
            await blocked
            if (revoked === 'rpc') throw denial
            if (revoked === 'adapter') throw new Error('synthetic workspace authority revoked')
          },
        }),
      }
      const session = {
        d: { workspaceInvocation: { run: (invoke: (value: typeof view) => unknown) => invoke(view) } },
      } as never
      const pending = sessionWorkspaceFiles(session, 'read', 'note.txt', false, cancellation.signal)
      void pending.catch(() => undefined)
      try {
        await rechecking
        cancellation.abort(reason)
      } finally {
        releaseRecheck()
      }
      const fd = open.mock.results[0]?.value as number
      if (revoked === 'adapter') {
        await expect(pending).rejects.toMatchObject({ data: { code: 'WORKSPACE_PATH_DENIED' } })
      } else {
        await expect(pending).rejects.toBe(revoked === 'rpc' ? denial : reason)
      }
      expect(() => fs.fstatSync(fd)).toThrow(/EBADF/)
    } finally {
      open.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('cancels a body read between chunks and keeps the descriptor open until I/O settles', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-body-cancel-')))
  const content = 't'.repeat(MAX_READ_BYTES)
  const authority = { stat: async () => undefined }
  const cancellation = new AbortController()
  const reason = new Error('body read cancelled')
  let bytesRead = 0
  let descriptor = -1
  let settled = false
  let settledBeforeCallback = false
  let openBeforeCallback = false
  let inFlight = Promise.resolve()
  const read = spyOnReadChunk().mockImplementation((fd, buffer, offset, length, position, callback) => {
    inFlight = new Promise<void>((resolve) => {
      readChunk(fd, buffer, offset, length, position, (error, count, result) => {
        bytesRead += count
        if (position !== 0) {
          callback(error, count, result)
          resolve()
          return
        }
        setImmediate(() => {
          cancellation.abort(reason)
          setImmediate(() => {
            descriptor = fd
            settledBeforeCallback = settled
            try {
              openBeforeCallback = fs.fstatSync(fd).isFile()
            } catch {
              openBeforeCallback = false
            }
            callback(error, count, result)
            resolve()
          })
        })
      })
    })
  })
  try {
    await writeFile(join(root, 'note.txt'), content)
    const pending = readWorkspace(root, 'note.txt', authority, cancellation.signal).finally(() => {
      settled = true
    })
    await expect(pending.then(() => 'completed')).rejects.toBe(reason)
    await inFlight
    expect(settledBeforeCallback).toBe(false)
    expect(openBeforeCallback).toBe(true)
    expect(bytesRead).toBeGreaterThan(0)
    expect(bytesRead).toBeLessThanOrEqual(128 * 1024)
    expect(() => fs.fstatSync(descriptor)).toThrow(/EBADF/)
    read.mockReset()
    expect((await readWorkspace(root, 'note.txt', authority)).text === content).toBe(true)
  } finally {
    await inFlight
    read.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['short read', 'file change', 'I/O failure'] as const)(
  'preserves the body read contract and closes its descriptor after %s',
  async (fault) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-body-')))
    const path = join(root, 'note.txt')
    const content = 'synthetic λ document'
    const authority = { stat: async () => undefined }
    const ioFailure = Object.assign(new Error('synthetic read failure'), { code: 'EIO' })
    let descriptor = -1
    const read = spyOnReadChunk().mockImplementationOnce((fd, buffer, offset, length, position, callback) => {
      descriptor = fd
      if (fault === 'I/O failure') {
        setImmediate(callback, ioFailure, 0, buffer)
        return
      }
      readChunk(fd, buffer, offset, Math.min(length, 11), position, (error, count, result) => {
        if (error || fault === 'short read') {
          callback(error, count, result)
          return
        }
        void appendFile(path, '!').then(
          () => callback(null, count, result),
          (cause) => callback(cause, 0, result),
        )
      })
    })
    try {
      await writeFile(path, content)
      const pending = readWorkspace(root, 'note.txt', authority)
      if (fault === 'short read') {
        await expect(pending).resolves.toMatchObject({
          text: content,
          size: Buffer.byteLength(content),
          revision: createHash('sha256').update(content).digest('hex'),
        })
      } else if (fault === 'file change') {
        await expect(pending).rejects.toMatchObject({ data: { code: 'WORKSPACE_PATH_DENIED' } })
      } else {
        await expect(pending).rejects.toBe(ioFailure)
      }
      expect(descriptor).toBeGreaterThanOrEqual(0)
      expect(() => fs.fstatSync(descriptor)).toThrow(/EBADF/)
      expect((await readWorkspace(root, 'note.txt', authority)).text).toBe(
        fault === 'file change' ? `${content}!` : content,
      )
    } finally {
      read.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it.each([
  'unchanged',
  'atomic replacement',
  'same-length rewrite',
  'same-dir symlink',
  'cancellation',
] as const)('verifies the file before returning after the final authority stat (%s)', async (change) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-final-check-')))
  const dir = join(root, 'dir')
  const movedDir = join(root, 'moved')
  const path = join(dir, 'note.txt')
  const relativePath = 'dir/note.txt'
  const original = 'before'
  const updated = 'edited'
  const read = spyOnReadChunk()
  const cancellation = new AbortController()
  const reason = new Error('final authority check cancelled')
  const windows = process.platform === 'win32'
  const replacesFile = change === 'atomic replacement'
  const rewritesFile = change === 'same-length rewrite'
  const swapsDirectory = change === 'same-dir symlink'
  const replacement = join(root, 'replacement.txt')
  const renameFixture = () => (swapsDirectory ? rename(dir, movedDir) : rename(replacement, path))
  const linkMovedDirectory = () => symlink(movedDir, dir, windows ? 'junction' : 'dir')
  let fileAtFinalStat: fs.Stats | undefined
  let completedFinalStat = false
  let renameError: NodeJS.ErrnoException | undefined
  try {
    await mkdir(dir)
    await writeFile(path, original)
    await utimes(path, 0, 0)
    const { dev, ino, size } = await lstat(path)
    const originalIdentity = { dev, ino }
    if (replacesFile) await writeFile(replacement, updated)
    const authority = {
      async stat(authorizedPath: string) {
        const info = await lstat(authorizedPath)
        const firstRead = read.mock.calls[0]
        if (!fileAtFinalStat && firstRead) {
          fileAtFinalStat = fs.fstatSync(firstRead[0])
          if (replacesFile || swapsDirectory) {
            await renameFixture().catch((error: NodeJS.ErrnoException) => {
              renameError = error
              throw error
            })
          }
          if (rewritesFile) await writeFile(path, updated)
          if (swapsDirectory) await linkMovedDirectory()
          if (change === 'cancellation') cancellation.abort(reason)
          completedFinalStat = true
        }
        return info
      },
    }
    const pending = readWorkspace(root, relativePath, authority, cancellation.signal)
    if (replacesFile || rewritesFile || swapsDirectory) {
      await expect(pending).rejects.toMatchObject({ data: { code: 'WORKSPACE_PATH_DENIED' } })
    } else if (change === 'cancellation') {
      await expect(pending).rejects.toBe(reason)
    } else {
      await expect(pending).resolves.toMatchObject({ text: original })
    }
    const fd = read.mock.calls[0]?.[0] ?? -1
    expect(fileAtFinalStat).toMatchObject(originalIdentity)
    expect(fd).toBeGreaterThanOrEqual(0)
    expect(() => fs.fstatSync(fd)).toThrow(/EBADF/)
    expect(completedFinalStat).toBe(renameError === undefined)

    if (renameError) {
      // The Windows canonical read handle does not share delete access. Verify the refused move
      // left both paths intact, then retry the same move once the read has closed its descriptor.
      expect(windows).toBe(true)
      expect(renameError.syscall).toBe('rename')
      expect(['EACCES', 'EBUSY', 'EPERM']).toContain(renameError.code)
      expect(await lstat(path)).toMatchObject(originalIdentity)
      expect(await readFile(path, 'utf8')).toBe(original)
      if (replacesFile) {
        expect(await readFile(replacement, 'utf8')).toBe(updated)
      } else {
        await expect(lstat(movedDir)).rejects.toMatchObject({ code: 'ENOENT' })
      }
      await renameFixture()
      if (swapsDirectory) await linkMovedDirectory()
    }

    if (replacesFile) {
      await expect(lstat(replacement)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await lstat(path)).not.toMatchObject(originalIdentity)
      expect(await readFile(path, 'utf8')).toBe(updated)
    }
    if (rewritesFile) {
      expect(await lstat(path)).toMatchObject({ ...originalIdentity, size })
      expect(await readFile(path, 'utf8')).toBe(updated)
    }
    if (swapsDirectory) {
      expect((await lstat(dir)).isSymbolicLink()).toBe(true)
      expect(await realpath(dir)).toBe(movedDir)
      expect(await lstat(join(movedDir, 'note.txt'))).toMatchObject(originalIdentity)
      await expect(readWorkspace(root, relativePath, authority)).rejects.toMatchObject({
        data: { code: 'WORKSPACE_PATH_DENIED' },
      })
      await rm(dir, { recursive: true })
      await rename(movedDir, dir)
    }
    expect((await readWorkspace(root, relativePath, authority)).text).toBe(
      replacesFile || rewritesFile ? updated : original,
    )
  } finally {
    read.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('rechecks scope and fs permission on every session document call and cached reference read', async () => {
  const { createWorkspaceInvocationPort } = await import('@agnes/core')
  const { readWorkspaceReference } = await import('../src/workspace-files.js')
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-session-')))
  vi.stubEnv('AGH_HOME', home)
  const root = join(home, 'chats')
  await mkdir(root)
  const rootInfo = await lstat(root, { bigint: true })
  const legacyDirectoryIdentity = `${rootInfo.dev}:${rootInfo.ino}`
  await writeFile(join(root, 'note.txt'), 'session text')
  let allowed = true
  let grant = true
  const port = createWorkspaceInvocationPort(() => ({
    source: {
      root,
      approval: { ask: async () => undefined },
      checkpoint: {},
      hookSandbox: {},
      documentReadScope: () => ({
        root,
        ...(grant ? { legacyManagedRoot: root, legacyDirectoryIdentity } : {}),
      }),
      fs: {
        stat: async () => {
          if (!allowed) throw new Error('revoked')
        },
      },
    } as never,
    release() {},
  }))
  const session = { d: { workspaceInvocation: port } } as never
  try {
    expect(await sessionWorkspaceFiles(session, 'list', '')).toMatchObject({
      entries: [{ name: 'note.txt' }],
    })
    expect(await sessionWorkspaceFiles(session, 'read', 'note.txt')).toMatchObject({ text: 'session text' })
    const cached = await port.run((view) =>
      authorizeWorkspaceReferenceCandidates(
        root,
        { stat: view.fs().stat, readScope: view.documentReadScope() },
        new AbortController().signal,
        ['note.txt'],
        10,
      ),
    )
    allowed = false
    await expect(sessionWorkspaceFiles(session, 'read', 'note.txt')).rejects.toBeDefined()
    await expect(
      port.run((view) =>
        readWorkspaceReference(
          root,
          cached.paths[0] ?? 'missing',
          { stat: view.fs().stat, readScope: view.documentReadScope() },
          1024,
        ),
      ),
    ).rejects.toBeDefined()
    allowed = true
    grant = false
    await expect(sessionWorkspaceFiles(session, 'list', '')).rejects.toBeDefined()
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it('refuses prefix collisions, root swaps and a directory swapped during fs authorization', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-swap-')))
  vi.stubEnv('AGH_HOME', home)
  const root = join(home, 'chats')
  const backup = join(home, 'chats-backup')
  await mkdir(join(root, 'dir'), { recursive: true })
  await mkdir(backup)
  await writeFile(join(root, 'dir', 'note'), 'original')
  await writeFile(join(backup, 'note'), 'private')
  const rootInfo = await lstat(root, { bigint: true })
  const legacyDirectoryIdentity = `${rootInfo.dev}:${rootInfo.ino}`
  const scope = { root, legacyManagedRoot: root, legacyDirectoryIdentity }
  try {
    await expect(
      readWorkspace(backup, 'note', { stat: async () => {}, readScope: scope }),
    ).rejects.toBeDefined()
    let swapped = false
    await expect(
      readWorkspace(root, 'dir/note', {
        readScope: scope,
        stat: async () => {
          if (!swapped) {
            swapped = true
            await rename(join(root, 'dir'), join(root, 'old-dir'))
            await symlink(backup, join(root, 'dir'), 'dir')
          }
        },
      }),
    ).rejects.toBeDefined()
    await rename(root, join(home, 'saved'))
    await symlink(backup, root, 'dir')
    await expect(listWorkspace(root, '', { stat: async () => {}, readScope: scope })).rejects.toBeDefined()
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it('passes one invocation document scope to workspace upload and changes', async () => {
  const { randomUUID } = await import('node:crypto')
  const { readdir, stat } = await import('node:fs/promises')
  const { dirname } = await import('node:path')
  const { createWorkspaceInvocationPort } = await import('@agnes/core')
  const { sessionFileUpload, closeSessionFileUploads } = await import('../src/file-upload.js')
  const { sessionWorkspaceChanges } = await import('../src/workspace-changes.js')
  const { sessionReferences } = await import('../src/references.js')
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-entry-')))
  vi.stubEnv('AGH_HOME', home)
  const root = join(home, 'chats')
  await mkdir(root)
  const rootInfo = await lstat(root, { bigint: true })
  const legacyDirectoryIdentity = `${rootInfo.dev}:${rootInfo.ino}`
  let granted = true
  const port = createWorkspaceInvocationPort(() => ({
    source: {
      root,
      documentReadScope: () => ({
        root,
        ...(granted ? { legacyManagedRoot: root, legacyDirectoryIdentity } : {}),
      }),
      approval: { ask: async () => undefined },
      checkpoint: {},
      hookSandbox: {},
      fs: {
        stat,
        write: async (path: string, bytes: Uint8Array) => {
          await mkdir(dirname(path), { recursive: true })
          await writeFile(path, bytes)
        },
        list: async (path: string) => (await readdir(path)).map((name) => ({ name })),
        authorizeWrite: async () => {},
        authorizeRemove: async () => {},
        rm,
      },
    } as never,
    release() {},
  }))
  await writeFile(join(root, 'note.txt'), 'reference content')
  const session = {
    referenceResolvers: {
      resolve: async (_input: unknown, context: { files: { read(path: string): Promise<unknown> } }) =>
        context.files.read('note.txt'),
    },
    referenceSessions: {},
    referenceLimits: { maxSourceBytes: 1024 },
    key: 'scope-session',
    lastSeq: 0,
    scan: async () => [],
    d: { actor: { id: 'reader' }, workspaceInvocation: port },
  } as never
  const upload = {
    sessionId: 'scope-session',
    uploadId: randomUUID(),
    operation: 'start' as const,
    name: 'note.txt',
    mimeType: 'text/plain',
    size: 4,
  }
  try {
    expect(await sessionFileUpload(session, upload)).toMatchObject({ offset: 0 })
    expect((await sessionWorkspaceChanges(session, {})).files).toEqual([])
    expect(await sessionReferences(session, 'resolve', [])).toMatchObject({ text: 'reference content' })
    granted = false
    await expect(sessionFileUpload(session, { ...upload, uploadId: randomUUID() })).rejects.toBeDefined()
    await expect(sessionWorkspaceChanges(session, {})).rejects.toBeDefined()
  } finally {
    await closeSessionFileUploads(session)
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it('rejects a running legacy scope after same-path replacement by another real directory', async () => {
  const { lstat } = await import('node:fs/promises')
  const home = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-identity-')))
  vi.stubEnv('AGH_HOME', home)
  const root = join(home, 'chats')
  await mkdir(root)
  await writeFile(join(root, 'note'), 'original')
  const identity = await lstat(root, { bigint: true })
  const readScope = {
    root,
    legacyManagedRoot: root,
    legacyDirectoryIdentity: `${identity.dev}:${identity.ino}`,
  }
  const authority = { readScope, stat: async () => {} }
  try {
    expect((await readWorkspace(root, 'note', authority)).text).toBe('original')
    await expect(
      readWorkspace(root, 'note', {
        stat: authority.stat,
        readScope: { ...readScope, legacyDirectoryIdentity: `${identity.dev + 3n}:${identity.ino}` },
      }),
    ).rejects.toBeDefined()
    await expect(
      readWorkspace(root, 'note', { stat: authority.stat, readScope: { root, legacyManagedRoot: root } }),
    ).rejects.toBeDefined()
    await rename(root, join(home, 'original'))
    await mkdir(root)
    await writeFile(join(root, 'note'), 'replacement')
    await expect(readWorkspace(root, 'note', authority)).rejects.toBeDefined()
    await expect(listWorkspace(root, '', authority, false)).rejects.toBeDefined()
  } finally {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  }
})

it('checks legacy directory identity outside AGH_HOME while retaining ordinary public workspace reads', async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'agh-doc-external-data-')))
  const home = join(base, 'home')
  const root = join(base, 'external-data', 'chats')
  await mkdir(home)
  await mkdir(root, { recursive: true })
  vi.stubEnv('AGH_HOME', home)
  await writeFile(join(root, 'note'), 'original')
  const identity = await lstat(root, { bigint: true })
  const readScope = {
    root,
    legacyManagedRoot: root,
    legacyDirectoryIdentity: `${identity.dev}:${identity.ino}`,
  }
  const authority = { stat: async () => {}, readScope }
  try {
    expect((await readWorkspace(root, 'note', authority)).text).toBe('original')
    await rename(root, join(base, 'original'))
    await mkdir(root)
    await writeFile(join(root, 'note'), 'replacement')
    await expect(readWorkspace(root, 'note', authority)).rejects.toBeDefined()
    await expect(listWorkspace(root, '', authority, false)).rejects.toBeDefined()
    expect((await readWorkspace(root, 'note', { stat: authority.stat })).text).toBe('replacement')
  } finally {
    vi.unstubAllEnvs()
    await rm(base, { recursive: true, force: true })
  }
})
