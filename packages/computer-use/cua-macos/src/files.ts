import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

declare const __AGH_RELEASE_MAC_CUA__: boolean

export const name = 'AGH Computer Use.app'
export const executable = 'Contents/MacOS/AGH Computer Use'
export type FileRecord = Record<string, { size: number; sha256: string }>
export type Tree = Map<string, Buffer | null>

export function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error('UNVERIFIED_HELPER')
}

export function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined
}

export function directory(path: string) {
  const stat = lstatSync(path, { bigint: true })
  requireSafe(
    stat.isDirectory() &&
      stat.uid === BigInt(process.getuid?.() ?? -1) &&
      !(stat.mode & 0o7022n) &&
      realpathSync.native(path) === path,
  )
  return stat
}

// The tree includes the root and explicit empty directories. Never descend
// through an unexpected entry, even if codesign would ignore it.
export function compare(app: string, tree: Tree, historical?: FileRecord) {
  const root = directory(app)
  let count = 0
  function visit(key: string) {
    const bytes = tree.get(key)
    requireSafe(bytes !== undefined)
    count++
    const path = join(app, key)
    if (bytes === null) {
      const stat = directory(path)
      requireSafe(stat.dev === root.dev && (stat.mode & 0o777n) === 0o700n)
      for (const child of readdirSync(path)) visit(join(key, child))
      return
    }
    const expected = historical?.[key]
    if (historical) requireSafe(expected)
    const file = lstatSync(path, { bigint: true })
    requireSafe(
      file.isFile() &&
        file.uid === root.uid &&
        file.dev === root.dev &&
        file.nlink === 1n &&
        file.size === BigInt(expected?.size ?? bytes.length) &&
        (file.mode & 0o7777n) === (key === executable ? 0o700n : 0o600n),
    )
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const opened = fstatSync(fd, { bigint: true })
      requireSafe(opened.dev === file.dev && opened.ino === file.ino)
      const data = readFileSync(fd)
      requireSafe(
        expected ? createHash('sha256').update(data).digest('hex') === expected.sha256 : data.equals(bytes),
      )
    } finally {
      closeSync(fd)
    }
  }
  visit('')
  requireSafe(count === tree.size)
  return root
}

const options = { timeout: 5000, env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } }

// Node renameSync replaces empty directories. Only Darwin RENAME_EXCL (0x4)
// may publish to an absent path. Swap verified directories atomically with RENAME_SWAP (0x2).
export function moveExclusive(from: string, to: string, exchange = false) {
  // Packaged CLI and worker ship the matching system-node addon. Customer
  // machines need neither Xcode nor the developer-only Python bridge.
  if (typeof __AGH_RELEASE_MAC_CUA__ !== 'undefined' && __AGH_RELEASE_MAC_CUA__) {
    const native = createRequire(import.meta.url)('@agnes/system-node/native')
    try {
      if (exchange) native.exchangePrivateDirectories(from, to)
      else native.renameDirectoryNoReplace(from, to)
      return
    } catch {
      throw new Error('INSTALL_CONFLICT')
    }
  }
  const python = [
    '/Library/Developer/CommandLineTools/usr/bin/python3',
    '/Applications/Xcode.app/Contents/Developer/usr/bin/python3',
  ].find(present)
  if (!python) throw new Error('DEVELOPER_TOOLS_REQUIRED')
  const script = [
    'import ctypes, os, sys',
    'rename = ctypes.CDLL("/usr/lib/libSystem.B.dylib").renamex_np',
    'sys.exit(rename(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), int(sys.argv[3])))',
  ].join('\n')
  const result = spawnSync(python, ['-I', '-S', '-B', '-c', script, from, to, exchange ? '2' : '4'], options)
  if (result.status !== 0) throw new Error('INSTALL_CONFLICT')
}

export function idle(app: string) {
  // Match the executable vnode, including mapped executable images. A lookup
  // failure or warning is not proof that the helper is idle.
  const result = spawnSync('/usr/sbin/lsof', ['-nP', '-Fp', '--', join(app, executable)], options)
  if (result.status === 0) throw new Error('HELPER_RUNNING')
  if (result.status !== 1 || result.stdout?.length !== 0 || result.stderr?.length !== 0)
    throw new Error('HELPER_STATE_UNKNOWN')
}

export function remove(path: string, entries: Tree) {
  for (const [key, bytes] of Array.from(entries).reverse()) {
    if (bytes === null) rmdirSync(join(path, key))
    else unlinkSync(join(path, key))
  }
}

export function stage(parent: string, tree: Tree, verify: (path: string) => void) {
  const temp = mkdtempSync(join(parent, '.agh-cu-'))
  const candidate = join(temp, name)
  const created: Tree = new Map()
  try {
    for (const [key, bytes] of tree) {
      const path = join(candidate, key)
      if (bytes === null) mkdirSync(path, { mode: 0o700 })
      else writeFileSync(path, bytes, { flag: 'wx', mode: key === executable ? 0o700 : 0o600 })
      created.set(key, bytes)
    }
    verify(candidate)
    return candidate
  } catch (error) {
    remove(candidate, created)
    rmdirSync(temp)
    throw error
  }
}
