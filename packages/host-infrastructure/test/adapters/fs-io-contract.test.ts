import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { TOOLS_CORE } from '@agnes/base'
import { fakeToolContext } from '@agnes/base/testkit'
import { WorkspaceOpenRefusal } from '@agnes/core'
import { testFsPolicy } from '@agnes/core/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { memoryFsIo } from '../../../host/testkit/fs-io-memory.js'
import { createFs } from '../../src/adapters/fs.js'
import type { FsIo } from '../../src/adapters/fs-io.js'
import { localFsIo } from '../../src/adapters/fs-io-local.js'
import { createRemoteFsIo } from '../../src/adapters/fs-io-remote.js'
import { createLoopbackTransport } from '../../src/adapters/remote-transport.js'

/**
 * The FsIo contract, held to through the fence: every io that can pass this file can sit under
 * createFs. Cases are written against the fence's behaviour, not the io's internals, so the same
 * assertions run over the real disk and over the memory tree.
 */
type Fixture = {
  io: FsIo
  /** The canonical workspace root the policy is built at. */
  root: string
  seed(rel: string, text: string): void
  mkdir(rel: string): void
  /** Creates a symlink at `at` (workspace-relative) pointing at `target` (absolute). */
  link(at: string, target: string): void
  /** An absolute path outside the workspace that exists. */
  outside(): string
  dispose(): void
}

const dec = (u: Uint8Array): string => new TextDecoder().decode(u)
const enc = (s: string): Uint8Array => new TextEncoder().encode(s)

function localFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-fsio-local-'))
  const out = mkdtempSync(join(tmpdir(), 'agnes-fsio-out-'))
  const root = realpathSync.native(dir)
  return {
    io: localFsIo,
    root,
    seed: (rel, text) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), text, 'utf8')
    },
    mkdir: (rel) => mkdirSync(join(root, rel), { recursive: true }),
    link: (at, target) => symlinkSync(target, join(root, at)),
    outside: () => {
      writeFileSync(join(out, 'secret'), 'x', 'utf8')
      return realpathSync.native(out)
    },
    dispose: () => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(out, { recursive: true, force: true })
    },
  }
}

function memoryFixture(): Fixture {
  const mem = memoryFsIo()
  const root = '/mem/ws'
  mem.seedDir(root)
  return {
    io: mem,
    root,
    seed: (rel, text) => mem.seedFile(`${root}/${rel}`, text),
    mkdir: (rel) => mem.seedDir(`${root}/${rel}`),
    link: (at, target) => mem.symlink(target, `${root}/${at}`),
    outside: () => {
      mem.seedFile('/mem/out/secret', 'x')
      return '/mem/out'
    },
    dispose: () => undefined,
  }
}

function remoteFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-fsio-remote-'))
  const out = mkdtempSync(join(tmpdir(), 'agnes-fsio-out-'))
  const root = realpathSync.native(dir)
  return {
    io: createRemoteFsIo(createLoopbackTransport({ root })),
    root,
    seed: (rel, text) => {
      mkdirSync(dirname(join(root, rel)), { recursive: true })
      writeFileSync(join(root, rel), text, 'utf8')
    },
    mkdir: (rel) => mkdirSync(join(root, rel), { recursive: true }),
    link: (at, target) => symlinkSync(target, join(root, at)),
    outside: () => {
      writeFileSync(join(out, 'secret'), 'x', 'utf8')
      return realpathSync.native(out)
    },
    dispose: () => {
      rmSync(dir, { recursive: true, force: true })
      rmSync(out, { recursive: true, force: true })
    },
  }
}

const FIXTURES: Array<[string, () => Fixture]> = [
  ['local', localFixture],
  // The memory tree speaks posix paths only; on win32 the fence joins with `\` and the two never meet.
  ...(process.platform === 'win32' ? [] : ([['memory', memoryFixture]] as Array<[string, () => Fixture]>)),
  // The remote io shells out to python3/readlink/mkdir/rm as spawned executables, which win32 has
  // no equivalents for as plain argv[0]s.
  ...(process.platform === 'win32'
    ? []
    : ([['remote over loopback transport', remoteFixture]] as Array<[string, () => Fixture]>)),
]

// The remote fixture spawns a process for every lstat, readdir and mkdir the fence makes: a case
// takes up to about a second alone and has run past vitest's 5 s default on a loaded macOS runner.
// The local and memory fixtures finish in milliseconds either way.
describe.each(FIXTURES)('FsIo contract through the fence: %s', { timeout: 30_000 }, (name, open) => {
  const held: Fixture[] = []
  afterEach(() => {
    for (const f of held.splice(0)) f.dispose()
  })
  const fixture = (): Fixture => {
    const f = open()
    held.push(f)
    return f
  }
  const fence = (f: Fixture, deny: string[] = ['.git']) =>
    createFs(() => ({ policy: testFsPolicy(f.root, { deny }), caseSensitive: true }), f.io)

  it.skipIf(name === 'memory' || process.platform === 'win32')(
    'reports the uncertain outcome of renaming the open file during a write',
    async () => {
      const f = fixture()
      f.seed('original', 'before')
      const path = join(f.root, 'original')
      const moved = path + '.moved'
      let io = f.io
      const remote = name.startsWith('remote')
      if (remote) {
        const transport = createLoopbackTransport({ root: f.root })
        // Rename immediately after the real write syscall, before the helper checks the directory entry.
        const renameAfterWrite = [
          'import os, sys',
          'original_write = os.write',
          'def write_and_rename(fd, data):',
          '    n = original_write(fd, data)',
          '    os.rename(sys.argv[2], sys.argv[2] + ".moved")',
          '    return n',
          'os.write = write_and_rename',
        ].join('\n')
        io = createRemoteFsIo({
          ...transport,
          exec: (argv, opts) =>
            transport.exec([argv[0]!, argv[1]!, renameAfterWrite + '\n' + argv[2], ...argv.slice(3)], opts),
        })
      }
      const { version } = await io.readVersioned!(path)
      const write = io.writeVersioned!(path, enc('after'), version)
      // Local admission opens and checks the fd synchronously before yielding at truncate.
      if (!remote) renameSync(path, moved)
      await expect(write).rejects.toMatchObject({ code: 'FS_WRITE_OUTCOME_UNKNOWN' })
      expect(readFileSync(moved, 'utf8')).toBe('after')
    },
  )
  it('binds partial reads and conditional writes to the observed file and creates exclusively', async () => {
    const fixtureRoot = fixture()
    fixtureRoot.seed('observed', 'abcdef')
    const fs = createFs(
      () => ({ policy: testFsPolicy(fixtureRoot.root), caseSensitive: true }),
      fixtureRoot.io,
    )
    fixtureRoot.mkdir('real-parent')
    fixtureRoot.link('parent-alias', join(fixtureRoot.root, 'real-parent'))
    await fs.writeVersioned!('parent-alias/new', Buffer.from('admitted parent'), null)
    expect(dec(await fs.read('real-parent/new'))).toBe('admitted parent')
    fixtureRoot.link('dangling', join(fixtureRoot.root, 'missing'))
    await expect(fs.writeVersioned!('dangling', Buffer.from('unwanted'), null)).rejects.toThrow()
    const missing = join(fixtureRoot.root, 'missing')
    await expect(fs.authorizeWrite!('dangling', missing)).rejects.toMatchObject({ code: 'E_FS_DENIED' })
    await expect(fs.writeVersioned!(missing, enc('refused'), null, 'dangling')).rejects.toBeInstanceOf(
      WorkspaceOpenRefusal,
    )
    const other = join(fixtureRoot.root, 'other-parent', 'absent')
    await expect(
      fs.writeVersioned!(other, enc('refused'), null, 'parent-alias/absent'),
    ).rejects.toMatchObject({ code: 'E_FS_DENIED' })
    expect(await fixtureRoot.io.lstat(other)).toBeUndefined()
    expect(await fixtureRoot.io.lstat(join(fixtureRoot.root, 'real-parent', 'absent'))).toBeUndefined()
    const write = TOOLS_CORE.find((tool) => tool.name === 'write')!
    const writeCtx = fakeToolContext({ cwd: fixtureRoot.root, sessionKey: 'dangling-create' })
    Object.assign(writeCtx.fs, {
      readVersioned: fs.readVersioned,
      writeVersioned: fs.writeVersioned,
      resolveResource: (p: string) => fs.canonicalize(p),
    })
    await expect(write.execute({ path: 'dangling', content: 'unwanted' }, writeCtx)).rejects.toThrow(
      'contains a symbolic link or alias',
    )
    expect(await fixtureRoot.io.lstat(join(fixtureRoot.root, 'missing'))).toBeUndefined()
    const read = await fs.readVersioned!('observed', 2)
    expect(dec(read.bytes)).toBe('ab')
    fixtureRoot.seed('observed', 'new content')
    await expect(
      fs.writeVersioned!('observed', Buffer.from('replacement'), read.version),
    ).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    await expect(fs.writeVersioned!('observed', Buffer.from('replacement'), null)).rejects.toThrow()
    expect(dec(await fs.read('observed'))).toBe('new content')
    const created = await fs.writeVersioned!('new', Buffer.from('first'), null)
    const writers = ['updated', 'other revision']
    const results = await Promise.allSettled(
      writers.map((value) => fs.writeVersioned!('new', Buffer.from(value), created)),
    )
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(dec(await fs.read('new'))).toBe(
      writers[results.findIndex((result) => result.status === 'fulfilled')],
    )
  })
  it('reads a line window, one-based and clamped', async () => {
    const f = fixture()
    f.seed('a.txt', 'l1\nl2\nl3\n')
    const fs = fence(f)
    expect(dec(await fs.read('a.txt', { offset: 2, limit: 1 }))).toBe('l2\n')
    expect(dec(await fs.read('a.txt', { offset: 9, limit: 2 }))).toBe('')
    expect(dec(await fs.read('a.txt'))).toBe('l1\nl2\nl3\n')
    f.seed('single-line.txt', '0123456789'.repeat(1024))
    const bounded = createFs(() => ({ policy: testFsPolicy(f.root), caseSensitive: true }), {
      ...f.io,
      readFile: async () => {
        throw new Error('bounded reads must not load the whole file')
      },
    })
    expect(dec(await bounded.read('single-line.txt', { unit: 'bytes', offset: 2, limit: 3 }))).toBe('234')
    expect(await bounded.read('single-line.txt', { unit: 'bytes', offset: 20_000, limit: 3 })).toHaveLength(0)
    const cap = 4 * 1024 * 1024
    f.seed('cap-sized.txt', 'v'.repeat(cap + 1))
    const capped = await bounded.read('cap-sized.txt', { unit: 'bytes', limit: cap })
    expect(capped).toHaveLength(cap)
    expect(capped[0]).toBe('v'.charCodeAt(0))
    expect(capped.at(-1)).toBe('v'.charCodeAt(0))
  })

  it('keeps a leading BOM in a windowed read, the same bytes Buffer.toString used to keep', async () => {
    const f = fixture()
    const withBom = '﻿l1\nl2\n'
    f.seed('bom.txt', withBom)
    const fs = fence(f)
    // Unwindowed: never touches a decoder, so this pins the write/read roundtrip is byte-exact.
    expect([...(await fs.read('bom.txt'))]).toEqual([...enc(withBom)])
    // Windowed: goes through the line-splitting decoder, which is where a default TextDecoder
    // would silently drop the BOM that Buffer.toString('utf8') used to keep.
    const windowed = await fs.read('bom.txt', { offset: 1, limit: 1 })
    expect([...windowed]).toEqual([...enc('﻿l1\n')])
  })

  it('creates parent directories on write', async () => {
    const f = fixture()
    const fs = fence(f)
    await fs.write('a/b/c.txt', enc('x'))
    expect((await fs.stat('a/b/c.txt')).size).toBe(1)
  })

  it('lists kinds, and stat describes the name asked about rather than what it points at', async () => {
    const f = fixture()
    f.mkdir('real')
    f.seed('real/x', 'ok')
    f.link('inside-link', join(f.root, 'real'))
    const fs = fence(f)
    const kinds = Object.fromEntries((await fs.list('.')).map((e) => [e.name, e.kind]))
    expect(kinds).toMatchObject({ real: 'dir', 'inside-link': 'symlink' })
    expect((await fs.stat('inside-link')).kind).toBe('symlink')
    expect((await fs.stat('real')).kind).toBe('dir')
    expect(dec(await fs.read('inside-link/x'))).toBe('ok')
    f.seed('ordinary-\ufffd🙂.txt', 'synthetic fixture only')
    expect((await fs.stat('ordinary-\ufffd🙂.txt')).kind).toBe('file')
    if (process.platform !== 'win32' && name !== 'memory') {
      await expect(fs.stat('ordinary-\ud800🙂.txt')).rejects.toMatchObject({ code: 'EINVAL' })
      await expect(fs.read('ordinary-\ud800🙂.txt')).rejects.toMatchObject({ code: 'EINVAL' })
    }
  }, 15_000)

  it('answers rm for the parent as well as the leaf', async () => {
    const f = fixture()
    f.seed('vault/leaf', 'x')
    const fs = createFs(
      () => ({
        policy: testFsPolicy(f.root, { deny: ['vault'], extraAllowAbsolute: [`${f.root}/vault/leaf`] }),
        caseSensitive: true,
      }),
      f.io,
    )
    await expect(fs.rm('vault/leaf')).rejects.toThrow(/denied by policy at its parent/)
  })

  it('refuses a symlink that escapes, whether final or in the middle of the path', async () => {
    const f = fixture()
    const out = f.outside()
    f.link('out-link', join(out, 'secret'))
    f.link('dir-link', out)
    const fs = fence(f)
    await expect(fs.read('out-link')).rejects.toThrow(/E_FS_DENIED/)
    await expect(fs.stat('out-link')).rejects.toThrow(/E_FS_DENIED/)
    await expect(fs.read('dir-link/secret')).rejects.toThrow(/E_FS_DENIED/)
    await expect(fs.write('dir-link/new', enc('x'))).rejects.toThrow(/E_FS_DENIED/)
  }, 15_000)

  it('resolves a dangling link to its target and writes there when the target is inside', async () => {
    const f = fixture()
    f.link('dangling', join(f.root, 'not-yet'))
    const fs = fence(f)
    expect(await fs.realpath('dangling')).toBe(join(f.root, 'not-yet'))
    await fs.write('dangling', enc('x'))
    expect((await fs.stat('not-yet')).kind).toBe('file')
  })

  it('refuses a dangling link whose target is outside, before creating that target', async () => {
    const f = fixture()
    const out = f.outside()
    f.link('dangling-out', join(out, 'created-through-link'))
    const fs = fence(f)
    await expect(fs.write('dangling-out', enc('x'))).rejects.toThrow(/E_FS_DENIED/)
    // Asked of the io directly: the fence would refuse the outside path whether or not it exists.
    expect(await f.io.lstat(join(out, 'created-through-link'))).toBeUndefined()
  })

  it('refuses a symlink cycle', async () => {
    const f = fixture()
    f.link('a', join(f.root, 'b'))
    f.link('b', join(f.root, 'a'))
    const fs = fence(f)
    await expect(fs.read('a')).rejects.toThrow(/contains a symlink cycle/)
  })

  it('falls back to the lexical remainder past a missing or non-directory component', async () => {
    const f = fixture()
    f.seed('file.txt', 'x')
    const fs = fence(f)
    expect(await fs.realpath('missing/deep')).toBe(join(f.root, 'missing', 'deep'))
    expect(await fs.realpath('file.txt/x')).toBe(join(f.root, 'file.txt', 'x'))
    // Through a plain file the io answers with its own error, never with the policy's marker.
    await expect(fs.read('file.txt/x')).rejects.not.toThrow(/E_FS_DENIED/)
  })

  it('exposes a policy-free canonicalize for the sandbox seam and session open', async () => {
    const f = fixture()
    f.mkdir('real')
    f.link('inside-link', join(f.root, 'real'))
    const fs = fence(f)
    expect(await fs.canonicalize('inside-link')).toBe(join(f.root, 'real'))
    expect(await fs.canonicalize('x', { base: join(f.root, 'real') })).toBe(join(f.root, 'real', 'x'))
    await expect(fs.canonicalize('')).rejects.toThrow(/not a usable path/)
  })

  it('rm without recursive refuses a directory, empty or not, as node:fs does', async () => {
    const f = fixture()
    f.mkdir('empty')
    f.mkdir('full')
    f.seed('full/child.txt', 'x')
    const fs = fence(f)
    // node:fs's rm(recursive: false) (force: false, what localFsIo passes) fails on the directory
    // itself before it ever gets to ask whether the directory is empty - an empty dir must fail
    // exactly like a non-empty one, not silently succeed.
    await expect(fs.rm('empty')).rejects.toMatchObject({ code: 'ERR_FS_EISDIR' })
    await expect(fs.rm('full')).rejects.toMatchObject({ code: 'ERR_FS_EISDIR' })
  })

  it('write onto an existing directory fails as EISDIR', async () => {
    const f = fixture()
    f.mkdir('adir')
    const fs = fence(f)
    // fs.write() mkdir's the parent first (idempotent on an already-existing directory) and then
    // writes the leaf - the collision surfaces from writeFile, the same EISDIR `open()` gives, not
    // EEXIST.
    await expect(fs.write('adir', enc('x'))).rejects.toMatchObject({ code: 'EISDIR' })
  })

  it('mkdir onto an existing file fails as EEXIST', async () => {
    const f = fixture()
    f.seed('afile', 'x')
    const fs = fence(f)
    // A non-directory collision at the leaf node:fs's mkdir(recursive) is asked to create is EEXIST;
    // ENOTDIR is reserved for a non-directory collision partway down the path (already covered above
    // by the fall-back-to-lexical-remainder case).
    await expect(fs.mkdir('afile')).rejects.toMatchObject({ code: 'EEXIST' })
  })
})

it
  .skipIf(process.platform === 'win32')
  .each(['ETIMEDOUT', 'EFBIG', 'ECONNRESET', 'malformed', 'missing', 'unconfirmed'])(
  'preserves the cause of a lost remote write receipt (%s)',
  async (fault) => {
    const f = localFixture()
    const transport = createLoopbackTransport({ root: f.root })
    const io = createRemoteFsIo({
      ...transport,
      async exec(argv, opts) {
        const result = await transport.exec(argv, opts)
        if (!argv.includes('write-versioned')) return result
        if (fault === 'ECONNRESET') throw Object.assign(new Error('reset'), { code: fault })
        if (fault === 'ETIMEDOUT') return { ...result, timedOut: true }
        if (fault === 'EFBIG') return { ...result, truncated: true }
        if (fault === 'unconfirmed') return { ...result, code: 1, stdout: '', stderr: 'FS_STALE_VERSION' }
        return { ...result, stdout: fault === 'missing' ? '' : ':-12' }
      },
    })
    try {
      const path = join(f.root, 'file')
      await expect(io.writeVersioned!(path, enc('committed'), null)).rejects.toMatchObject({
        code: 'FS_WRITE_OUTCOME_UNKNOWN',
        cause: { code: fault.startsWith('E') ? fault : 'EIO' },
      })
      expect(readFileSync(path, 'utf8')).toBe('committed')
      if (fault.startsWith('E')) {
        const ctx = fakeToolContext({ cwd: f.root, sessionKey: 'lost-receipt-' + fault })
        const fs = createFs(() => ({ policy: testFsPolicy(f.root), caseSensitive: true }), io)
        Object.assign(ctx.fs, {
          read: fs.read,
          stat: fs.stat,
          readVersioned: fs.readVersioned,
          writeVersioned: fs.writeVersioned,
        })
        const read = TOOLS_CORE.find((tool) => tool.name === 'read')!
        const write = TOOLS_CORE.find((tool) => tool.name === 'write')!
        expect((await read.execute({ path }, ctx)).isError).toBeFalsy()
        const receipt = await write.execute({ path, content: 'changed remotely' }, ctx)
        expect(receipt.details).toMatchObject({ code: 'FS_WRITE_OUTCOME_UNKNOWN', errno: fault })
        expect(readFileSync(path, 'utf8')).toBe('changed remotely')
        const retry = await write.execute({ path, content: 'retry' }, ctx)
        expect(retry.content[0]).toMatchObject({
          text: expect.stringContaining('could not be verified since you last read it'),
        })
        expect(readFileSync(path, 'utf8')).toBe('changed remotely')
      }
    } finally {
      f.dispose()
    }
  },
)

it.skipIf(process.platform === 'win32')(
  'requires a fresh observation after a cancelled create loses its remote receipt',
  async () => {
    const f = localFixture()
    const path = join(f.root, 'new')
    const moved = join(f.root, 'renamed')
    const reset = Object.assign(new Error('lost receipt'), { code: 'ECONNRESET' })
    const abort = new AbortController()
    const transport = createLoopbackTransport({ root: f.root })
    const io = createRemoteFsIo({
      ...transport,
      async exec(argv, opts) {
        const result = await transport.exec(argv, opts)
        if (argv.includes('write-versioned') && !abort.signal.aborted) {
          renameSync(path, moved)
          abort.abort()
          throw reset
        }
        return result
      },
    })
    try {
      const ctx = fakeToolContext({ cwd: f.root, sessionKey: 'cancelled-create' })
      const fs = createFs(() => ({ policy: testFsPolicy(f.root), caseSensitive: true }), io)
      Object.assign(ctx.fs, { readVersioned: fs.readVersioned, writeVersioned: fs.writeVersioned })
      const write = TOOLS_CORE.find((tool) => tool.name === 'write')!
      const args = { path, content: 'committed' }
      await expect(write.execute(args, { ...ctx, signal: abort.signal })).rejects.toMatchObject({
        code: 'FS_WRITE_OUTCOME_UNKNOWN',
        cause: reset,
      })
      expect((await write.execute(args, ctx)).details).toMatchObject({ code: 'FS_STALE_VERSION' })
      expect(await f.io.lstat(path)).toBeUndefined()
      expect(readFileSync(moved, 'utf8')).toBe(args.content)
    } finally {
      f.dispose()
    }
  },
)
