import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeSeamInit } from '@agnes/base/testkit'
import { assertFsEnforces, type FsOps, WorkspaceOpenRefusal } from '@agnes/core'
import { fencedFs, testFsPolicy } from '@agnes/core/testkit'
import { afterEach, describe, expect, it } from 'vitest'
import { memoryFsIo } from '../../host/testkit/fs-io-memory.js'
import { createFs } from '../src/adapters/fs.js'
import { createRemoteFsIo } from '../src/adapters/fs-io-remote.js'
import { createLoopbackTransport } from '../src/adapters/remote-transport.js'

/**
 * One rule, one place: the file system that moves the bytes decides whether a path is allowed, and
 * the kernel decides nothing. That only holds if every file system in the repository decides the
 * same way, so every one of them is run through the same set of spellings here - the ones that used
 * to get past a comparison made on the raw string a caller wrote.
 *
 * The last case in this file scans the repository for file systems that refuse a path and fails if
 * one of them is not in the table below, because an implementation nobody put in the table is the
 * hole this file exists to close.
 */

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'agnes-fsenf-'))
  dirs.push(d)
  return d
}

type Impl = {
  /** The source file that owns the comparison, matched against what the scan below finds. */
  file: string
  deny: string[]
  /** Whether this implementation also carries the host-integrity floor (.git, .agh/secrets). */
  floor: boolean
  /**
   * Builds the file system with its denied contents in place, and says what its root is. An
   * implementation whose tree is not on disk also says how to plant a symlink in it.
   */
  open(): { fs: FsOps; root: string; link?: (at: string, target: string) => void }
  /** The canonical spelling of `root` the policy is built at: realpath where symlinks resolve, identity elsewhere. */
  realRoot(root: string): string
  /** Whether it resolves a symlink before judging, and whether it folds case. */
  resolvesSymlinks: boolean
  foldsCase: boolean
  /** Speaks posix paths only, so it is left out on win32. */
  posixOnly?: true
  /**
   * Runs one spelling per distinct path through the fence instead of every spelling of every denied
   * path. Set on a row whose only new coverage is its io: the spellings that differ only in how
   * fs.ts normalises them lexically reach the io as the same path, and the rows above run them all.
   */
  representativeSpellings?: true
}

/**
 * The workspace deny list the host installs, and the one it installs for its own data directory.
 */
const WORKSPACE_DENY = ['.git', '.agh/secrets']
const DATA_DENY = ['secrets', 'tables', 'audit', 'sessions.db']

function seedReal(root: string, deny: string[]): void {
  for (const d of deny) {
    mkdirSync(join(root, d), { recursive: true })
    writeFileSync(join(root, d, 'inside'), 'a credential', 'utf8')
  }
  writeFileSync(join(root, 'allowed.txt'), 'ordinary', 'utf8')
}

const IMPLEMENTATIONS: Record<string, Impl> = {
  'host adapter, workspace deny list': {
    file: 'packages/host-infrastructure/src/adapters/fs.ts',
    deny: WORKSPACE_DENY,
    floor: true,
    open() {
      const root = scratch()
      seedReal(root, WORKSPACE_DENY)
      const fs = createFs(() => ({
        policy: testFsPolicy(realpathSync.native(root), { deny: WORKSPACE_DENY }),
        caseSensitive: false,
      }))
      return { fs, root }
    },
    realRoot: (r) => realpathSync.native(r),
    resolvesSymlinks: true,
    foldsCase: true,
  },
  'host adapter, data directory deny list': {
    file: 'packages/host-infrastructure/src/adapters/fs.ts',
    deny: DATA_DENY,
    floor: true,
    open() {
      const root = scratch()
      seedReal(root, DATA_DENY)
      const fs = createFs(() => ({
        policy: testFsPolicy(realpathSync.native(root), { deny: DATA_DENY }),
        caseSensitive: false,
      }))
      return { fs, root }
    },
    realRoot: (r) => realpathSync.native(r),
    resolvesSymlinks: true,
    foldsCase: true,
  },
  "base's in-memory seam context, workspace": {
    file: 'packages/base/testkit/seam-init.ts',
    deny: WORKSPACE_DENY,
    floor: true,
    open() {
      const root = '/work/proj'
      const ctx = fakeSeamInit({
        workspaceRoot: root,
        files: Object.fromEntries(WORKSPACE_DENY.map((d) => [`${d}/inside`, 'a credential'])),
      })
      return { fs: ctx.adapters.fs, root }
    },
    realRoot: (r) => r,
    resolvesSymlinks: false,
    foldsCase: false,
  },
  "base's in-memory seam context, data directory": {
    file: 'packages/base/testkit/seam-init.ts',
    deny: DATA_DENY,
    floor: false,
    open() {
      const root = '/home/u/.agh'
      return { fs: fakeSeamInit({ dataDir: root }).adapters.dataFs, root }
    },
    realRoot: (r) => r,
    resolvesSymlinks: false,
    foldsCase: false,
  },
  "core's test double": {
    file: 'packages/core/testkit/fenced-fs.ts',
    deny: WORKSPACE_DENY,
    floor: true,
    open() {
      const root = '/w'
      const inner: FsOps = {
        read: async () => new Uint8Array(),
        write: async () => undefined,
        list: async () => [],
        stat: async () => ({ kind: 'file' as const, size: 0, mtimeMs: 0 }),
      }
      return { fs: fencedFs(inner, testFsPolicy(root, { deny: WORKSPACE_DENY })), root }
    },
    realRoot: (r) => r,
    resolvesSymlinks: false,
    foldsCase: false,
  },
  'host adapter over memory io': {
    file: 'packages/host-infrastructure/src/adapters/fs.ts',
    deny: WORKSPACE_DENY,
    floor: true,
    open() {
      const root = '/mem/ws'
      const mem = memoryFsIo()
      mem.seedDir(root)
      for (const d of WORKSPACE_DENY) mem.seedFile(`${root}/${d}/inside`, 'a credential')
      mem.seedFile(`${root}/allowed.txt`, 'ordinary')
      const fs = createFs(
        () => ({ policy: testFsPolicy(root, { deny: WORKSPACE_DENY }), caseSensitive: true }),
        mem,
      )
      return { fs, root, link: (at, target) => mem.symlink(target, at) }
    },
    realRoot: (r) => r,
    resolvesSymlinks: true,
    foldsCase: false,
    posixOnly: true,
  },
  'host adapter, remote io over loopback transport': {
    file: 'packages/host-infrastructure/src/adapters/fs.ts',
    deny: WORKSPACE_DENY,
    floor: true,
    open() {
      const root = scratch()
      seedReal(root, WORKSPACE_DENY)
      const fs = createFs(
        () => ({
          policy: testFsPolicy(realpathSync.native(root), { deny: WORKSPACE_DENY }),
          caseSensitive: true,
        }),
        createRemoteFsIo(createLoopbackTransport({ root })),
      )
      return { fs, root }
    },
    realRoot: (r) => realpathSync.native(r),
    resolvesSymlinks: true,
    // Case-fold behaviour lives in fs.ts itself, already exercised by the two real-disk rows above;
    // this row's only new coverage is the io, not the fold, so it skips the redundant run.
    foldsCase: false,
    // The remote io shells out to python3/readlink/mkdir/rm as spawned executables, which win32 has
    // no equivalents for as plain argv[0]s.
    posixOnly: true,
    representativeSpellings: true,
  },
}

// These boundaries guard file access but are not FsOps implementations, so they cannot run
// through describe.each(IMPLEMENTATIONS). Keep their dedicated behavioral test visible to this
// repository-wide inventory instead of silently exempting their source file from the scan.
// The checkpoint seam used to be one: it refused paths outside the workspace itself. It no longer
// does, because the host's file fence decides what a session may reach and the seam follows it, so
// its row is gone rather than left naming a file that refuses nothing.
const AUXILIARY_PATH_GUARDS: Record<string, { test: string; evidence: RegExp[] }> = {
  // This reader bounds bytes with E_FS_DENIED and delegates path policy to the invocation's FsOps.
  'packages/core-effects/src/workspace/runtime.ts': {
    test: 'packages/core/test/workspace-invocation.test.ts',
    evidence: [
      /reacquires delayed resource reads, enforces byte bounds and refuses a closed session/,
      /limit: 16 \* 1024 \* 1024/,
      /toThrow\('bounded'\)/,
    ],
  },
}

/** The spellings of one file under a denied directory. Each one used to reach the bytes. */
function spellings(root: string, deny: string, file: string): Array<[string, string]> {
  return [
    ['plain relative', `${deny}/${file}`],
    ['dot-slash prefixed', `./${deny}/${file}`],
    ['a `..` that returns inside', `elsewhere/../${deny}/${file}`],
    ['absolute', `${root}/${deny}/${file}`],
    ['the denied directory itself', deny],
  ]
}

/**
 * For a representative row: a relative and an absolute spelling of a file under the denied path, and
 * the denied directory itself. `./x` and `a/../x` resolve to the plain relative path before the io
 * sees them. Two denied paths are enough, one single-segment and one nested.
 */
const REPRESENTATIVE_SPELLINGS = new Set(['plain relative', 'absolute', 'the denied directory itself'])
const REPRESENTATIVE_DENIED = 2

const flipCase = (s: string): string => (s === s.toUpperCase() ? s.toLowerCase() : s.toUpperCase())

/** The policy one implementation row enforces, rebuilt for the kernel probe with the same root. */
const policyFor = (impl: Impl, root: string) =>
  testFsPolicy(impl.realRoot(root), {
    deny: impl.deny,
    floor: impl.floor,
  })

// The remote row spawns a process for every path segment the fence resolves, so even its smallest
// case takes about a second alone and has run past vitest's 5 s default on a loaded macOS runner.
// Cases that need more still set their own budget below; the other rows finish in milliseconds.
describe.each(
  Object.entries(IMPLEMENTATIONS).filter(([, i]) => !i.posixOnly || process.platform !== 'win32'),
)('%s', { timeout: 30_000 }, (_name, impl) => {
  // The remote io spawns one python3 process per canonicalized path segment; the local and
  // in-memory rows finish in milliseconds, but this loop's subprocess spawns for the remote row
  // alone need more than vitest's 5s default, even with its representative spellings only.
  it('refuses every spelling of every denied path, on all four operations', async () => {
    const { fs, root } = impl.open()
    const denied = impl.representativeSpellings ? impl.deny.slice(0, REPRESENTATIVE_DENIED) : impl.deny
    for (const deny of denied)
      for (const [how, path] of spellings(root, deny, 'inside')) {
        if (impl.representativeSpellings && !REPRESENTATIVE_SPELLINGS.has(how)) continue
        await expect(fs.read(path), how).rejects.toThrow(/E_FS_DENIED/)
        await expect(fs.list(path), how).rejects.toThrow(/E_FS_DENIED/)
        await expect(fs.stat(path), how).rejects.toThrow(/E_FS_DENIED/)
        await expect(fs.write(path, new Uint8Array([1])), how).rejects.toThrow(/E_FS_DENIED/)
      }
  }, 90_000)

  it('refuses a path outside its root', async () => {
    const { fs, root } = impl.open()
    for (const path of ['../outside', `${root}/../outside`, '/etc/passwd'])
      await expect(fs.read(path), path).rejects.toThrow(/E_FS_DENIED/)
  })

  // The remote row spawns a process per path segment here too: about 3 s alone, and more than five
  // times that on a loaded macOS runner.
  it('passes the enforcement check the kernel runs before a session opens', async () => {
    const { fs, root } = impl.open()
    await expect(assertFsEnforces(fs, policyFor(impl, root))).resolves.toBeUndefined()
  }, 60_000)

  it.runIf(impl.resolvesSymlinks)('refuses a directory link pointing at a denied path', async () => {
    const {
      fs,
      root,
      link = (at, target) => {
        symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir')
        expect(realpathSync.native(at)).toBe(realpathSync.native(target))
      },
    } = impl.open()
    link(join(root, 'link'), join(root, impl.deny[0] as string))

    await expect(fs.read('link/inside')).rejects.toThrow(/E_FS_DENIED/)
    await expect(fs.list('link')).rejects.toThrow(/E_FS_DENIED/)
    await expect(fs.stat('link/inside')).rejects.toThrow(/E_FS_DENIED/)
    await expect(fs.write('link/inside', new Uint8Array([1]))).rejects.toThrow(/E_FS_DENIED/)
  })

  // A deny list that does not state the answer is not a licence to allow: on a volume where
  // `.GIT/config` and `.git/config` are the same file, the folded comparison is the correct one,
  // and it is what the adapter does unless the caller declares the volume case-sensitive.
  //
  // The root is deliberately empty. Where the denied directory exists on a case-insensitive volume,
  // realpath canonicalises the variant back to the real name and the refusal proves nothing about
  // the comparison; with nothing on disk to canonicalise against, only the fold can answer.
  it.runIf(impl.foldsCase)('refuses a case variation unless told the volume is case-sensitive', async () => {
    const root = scratch()
    const deny = impl.deny[0] as string
    const folded = createFs(() => ({
      policy: testFsPolicy(realpathSync.native(root), { deny: impl.deny }),
      caseSensitive: false,
    }))
    await expect(folded.read(`${flipCase(deny)}/inside`)).rejects.toThrow(/E_FS_DENIED/)
    // Declaring the volume case-sensitive is the one way to get the byte-exact comparison, and it
    // has to keep working: on such a volume the variant names a different file. Whether that file
    // then exists is the platform's business, so only the reason is asserted, not the outcome.
    const sensitive = createFs(() => ({
      policy: testFsPolicy(realpathSync.native(root), { deny: impl.deny }),
      caseSensitive: true,
    }))
    const why = await sensitive.read(`${flipCase(deny)}/inside`).then(
      () => '',
      (e: Error) => e.message,
    )
    expect(why).not.toMatch(/E_FS_DENIED/)
  })
})

describe('every file system in the repository is in the table above', () => {
  // Comments are removed first. This very rule is described in prose in more than one source file,
  // and a scan that read those descriptions as implementations would name files that refuse nothing.
  const stripComments = (text: string): string =>
    text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')

  const sources = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir)) {
      if (['node_modules', 'dist', 'gen', 'generated', 'fixtures'].includes(entry)) continue
      const full = join(dir, entry)
      if (statSync(full).isDirectory()) sources(full, out)
      else if (/\.((m|c)?tsx?|vue|css)$/.test(entry) && !/\.test\.(m|c)?tsx?$/.test(entry)) out.push(full)
    }
    return out
  }

  // The expression each `throw` hands over: up to the end of its statement, across bracketed
  // arguments and continued lines. A refusal is a thrown error whose message starts with the marker
  // or whose code is the marker. Code that only names the marker near a throw (classifying a
  // refusal it caught from the file system it was given, or describing one in another error's
  // message) refuses nothing itself.
  const thrown = (text: string): string[] =>
    [...text.matchAll(/\bthrow\b/g)].map((match) => {
      let depth = 0
      let at = match.index + 'throw'.length
      for (; at < text.length; at++) {
        const char = text[at] as string
        if ('([{'.includes(char)) depth++
        else if (')]}'.includes(char)) {
          if (depth === 0) break
          depth--
        } else if (
          depth === 0 &&
          (char === ';' ||
            (char === '\n' &&
              !/^\s*[.?:+|&,]/.test(text.slice(at + 1, at + 40)) &&
              !/[=(,+|&?:]\s*$/.test(text.slice(match.index, at))))
        )
          break
      }
      return text.slice(match.index, at)
    })
  const REFUSAL = /[`'"](?:\$\{FS_DENIED\}|E_FS_DENIED)|code:\s*(?:FS_DENIED\b|['"]E_FS_DENIED)/

  it('finds no path-refusing file system outside it', () => {
    const fsImplementations = Object.values(IMPLEMENTATIONS).map((i) => i.file)
    const covered = new Set([...fsImplementations, ...Object.keys(AUXILIARY_PATH_GUARDS)])
    const found = sources(join(repoRoot, 'packages'))
      // A throw carrying the marker, spelled out or through the exported constant. The file that
      // defines the marker does not throw it and is not an implementation.
      .filter((f) =>
        thrown(stripComments(readFileSync(f, 'utf8'))).some((expression) => REFUSAL.test(expression)),
      )
      .map((f) => relative(repoRoot, f).split(sep).join('/'))
    expect(found.length, 'the scan found nothing, so it is proving nothing').toBeGreaterThan(0)
    expect(
      found.filter((f) => !covered.has(f)).sort(),
      'a file system that refuses paths but is not in IMPLEMENTATIONS is one nothing here holds to the rule',
    ).toEqual([])
    // And the other way: a table row naming a file that no longer refuses anything is a row that
    // has quietly stopped testing what it says it tests.
    expect(fsImplementations.filter((f) => !found.includes(f)).sort()).toEqual([])
    for (const [source, aux] of Object.entries(AUXILIARY_PATH_GUARDS)) {
      expect(found, source).toContain(source)
      const evidence = readFileSync(join(repoRoot, aux.test), 'utf8')
      for (const marker of aux.evidence) expect(evidence, `${aux.test}: ${marker}`).toMatch(marker)
    }
  })

  it('scans the whole of packages/, not one corner of it', () => {
    const files = sources(join(repoRoot, 'packages')).map((f) => relative(repoRoot, f).split(sep).join('/'))
    expect(files.length).toBeGreaterThan(100)
    // Every package is reached, so a file system added to a package this file has never heard of is
    // still found.
    const packages = readdirSync(join(repoRoot, 'packages')).filter((p) =>
      statSync(join(repoRoot, 'packages', p)).isDirectory(),
    )
    for (const p of packages)
      expect(
        files.some((f) => f.startsWith(`packages/${p}/`)),
        p,
      ).toBe(true)
  })
})

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'attests local open and parent creation refusals before any file mutation',
  async () => {
    const { chmodSync } = await import('node:fs')
    const root = realpathSync.native(scratch())
    const fs = createFs(() => ({ policy: testFsPolicy(root), caseSensitive: true }))
    const target = join(root, 'original')
    writeFileSync(target, 'keep these bytes')
    chmodSync(target, 0o444)
    chmodSync(root, 0o555)
    try {
      for (const path of [target, join(root, 'missing', 'new')]) {
        const failure = await fs.write(path, new Uint8Array([1])).catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(WorkspaceOpenRefusal)
        expect(failure).toMatchObject({ code: 'EACCES' })
      }
      expect(readFileSync(target, 'utf8')).toBe('keep these bytes')
      expect(readdirSync(root)).toEqual(['original'])
    } finally {
      chmodSync(root, 0o755)
      chmodSync(target, 0o644)
    }
  },
)

it.each(['ENOSPC', 'EDQUOT'])('preserves a %s failure after truncate', async (code) => {
  const root = realpathSync.native(scratch())
  const target = join(root, 'state')
  writeFileSync(target, 'original')
  const { truncateSync } = await import('node:fs')
  const { localFsIo } = await import('../src/adapters/fs-io-local.js')
  const failure = Object.assign(new Error('write failed after truncate'), { code })
  const fs = createFs(() => ({ policy: testFsPolicy(root), caseSensitive: true }), {
    ...localFsIo,
    async writeFile(path) {
      truncateSync(path, 0)
      throw failure
    },
  })
  await expect(fs.write(target, new Uint8Array([1]))).rejects.toBe(failure)
  expect(statSync(target).size).toBe(0)
})

it.skipIf(process.platform === 'win32')(
  'refuses a reviewed path that now resolves to a different permitted destination at write time',
  async () => {
    const root = realpathSync.native(scratch())
    const fs = createFs(() => ({ policy: testFsPolicy(root), caseSensitive: true }))
    const reviewed = join(root, 'new')
    const original = join(root, 'allowed.txt')
    writeFileSync(original, 'ordinary')
    const target = await fs.canonicalize(reviewed)
    await expect(
      fs.withReviewedResources!(new Map([[reviewed, target]]), async () => {
        symlinkSync(original, reviewed)
        await fs.write(reviewed, new Uint8Array([65]))
      }),
    ).rejects.toThrow(/reviewed destination changed/)
    expect(readFileSync(original, 'utf8')).toBe('ordinary')
  },
)
