import { execFile } from 'node:child_process'
import { constants, existsSync } from 'node:fs'
import { access, lstat, mkdir, open, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import type { McpServerConfig } from '@agnes/base'
import { type BackendProbeExec, detectBackend } from '@agnes/base/sandbox'
import { privateStateFiles, privateStateRoots } from '@agnes/host-common/paths'
import { isOfficialMcpDefinition, readPackageSourceConfiguration } from '@agnes/package-manager'
import type { McpServerDefinitionInput } from '@agnes/protocol'

export type McpSandboxContext = Readonly<{
  workspace?: string
  profileDir?: string
  dataDir: string
  /** Actual installation home supplied by Host; required for confined stdio. */
  home?: string
  secretsDir?: string
  path?: string
  probeExec?: BackendProbeExec
}>
const exec = promisify(execFile)
const connectTimeout = () =>
  Object.assign(new Error('MCP connection timed out'), { code: 'MCP_CONNECT_TIMEOUT' })

/** Mirrors the existing connectMcp/manager default; callers supply their configured budget. */
export function mcpConnectionBudget(timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs
  const remaining = (): number => {
    const ms = deadline - performance.now()
    if (ms <= 0) throw connectTimeout()
    return Math.ceil(ms)
  }
  return {
    remaining,
    async prepare<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
      signal.throwIfAborted()
      const ms = remaining()
      const controller = new AbortController()
      const abort = () => controller.abort(signal.reason)
      const timer = setTimeout(() => controller.abort(connectTimeout()), ms)
      signal.addEventListener('abort', abort, { once: true })
      let onAbort: () => void = () => undefined
      try {
        const result = await Promise.race([
          new Promise<never>((_resolve, reject) => {
            onAbort = () => reject(controller.signal.reason)
            controller.signal.addEventListener('abort', onAbort, { once: true })
          }),
          Promise.resolve().then(() => {
            controller.signal.throwIfAborted()
            return operation(controller.signal)
          }),
        ])
        controller.signal.throwIfAborted()
        remaining()
        return result
      } catch (error) {
        controller.signal.throwIfAborted()
        remaining()
        throw error
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        controller.signal.removeEventListener('abort', onAbort)
      }
    },
  }
}

const unavailable = () =>
  Object.assign(
    new Error(
      'E_MCP_SANDBOX_UNAVAILABLE: stdio MCP sandbox unavailable; select off-with-warning explicitly to approve unconfined execution',
    ),
    { code: 'E_MCP_SANDBOX_UNAVAILABLE' },
  )

const runtimeUnavailable = () =>
  Object.assign(new Error('The local executable, runtime or module could not be loaded.'), {
    code: 'MCP_STDIO_RUNTIME_UNAVAILABLE',
  })

// Unlike realpath alone, retain the target of a dangling protected symlink. Future creation at
// that target must remain protected too. The context is Host-authored, never a child environment.
async function protectedRoot(path: string): Promise<string> {
  if (!isAbsolute(path)) throw unavailable()
  const seen = new Set<string>()
  const walk = async (path: string): Promise<string> => {
    const normalized = resolve(path)
    if (seen.has(normalized) || seen.size >= 40) throw unavailable()
    seen.add(normalized)
    const parts = normalized.split(sep).filter(Boolean)
    let current: string = sep
    for (let index = 0; index < parts.length; index++) {
      const next = join(current, parts[index] as string)
      const meta = await lstat(next).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
        throw unavailable()
      })
      if (!meta) return resolve(current, ...parts.slice(index))
      if (meta.isSymbolicLink()) {
        const target = await readlink(next).catch(() => {
          throw unavailable()
        })
        return walk(resolve(dirname(next), target, ...parts.slice(index + 1)))
      }
      current = next
    }
    return current
  }
  return walk(path)
}

const below = (root: string, path: string): boolean => {
  const remainder = relative(root, path)
  return (
    remainder === '' || (!isAbsolute(remainder) && remainder !== '..' && !remainder.startsWith(`..${sep}`))
  )
}

async function hardDenyRoots(workspace: string, readPaths: string[], context: McpSandboxContext) {
  const roots = privateStateRoots({ ...context, home: context.home as string, workspace })
  const grants = await Promise.all(readPaths.map(async (raw) => ({ raw, real: await realpath(raw) })))
  const denied: string[] = []
  const fileDenyPaths: string[] = []
  const files = new Set(
    await Promise.all(privateStateFiles({ home: context.home as string }).map(protectedRoot)),
  )
  for (const path of roots) {
    let canonical = await protectedRoot(path)
    const file = files.has(canonical)
    if (file && !grants.some(({ real }) => below(real, canonical))) continue
    // A missing mountpoint below a read-only bind cannot be prepared inside bubblewrap. Reserve
    // empty protected directories before confinement; inability to reserve them fails closed.
    if (file) {
      const meta = await stat(canonical).catch((error) => {
        if (error.code !== 'ENOENT') throw unavailable()
        return undefined
      })
      if (meta && !meta.isFile()) throw unavailable()
      if (meta) fileDenyPaths.push(canonical)
      else canonical = dirname(canonical)
    } else if (grants.some(({ real }) => below(real, dirname(canonical)))) {
      await mkdir(canonical, { recursive: true, mode: 0o700 }).catch(() => {
        throw unavailable()
      })
      canonical = await protectedRoot(path)
    }
    denied.push(canonical)
    // Separate bind aliases expose the same inode at different namespace names. Mask every
    // declared grant spelling, rather than masking only the canonical name.
    for (const { raw, real } of grants)
      if (below(real, canonical)) {
        const alias = join(raw, relative(real, canonical))
        denied.push(alias)
        if (fileDenyPaths.includes(canonical)) fileDenyPaths.push(alias)
      }
  }
  const unique = [...new Set(denied)]
  // An empty read-only mask hides descendants too. A second mask beneath it would need to create
  // a mountpoint inside that read-only empty filesystem and would make a valid profile unusable.
  const denyPaths = unique.filter((path) => !unique.some((parent) => parent !== path && below(parent, path)))
  return { denyPaths, fileDenyPaths: [...new Set(fileDenyPaths)].filter((path) => denyPaths.includes(path)) }
}

/** Probe a harmless command through the same OS boundary that will own the MCP child. */
const probeExec: BackendProbeExec = async (argv, options) => {
  const command = argv[0]
  if (!command) throw unavailable()
  options.signal?.throwIfAborted()
  try {
    const result = await exec(command, argv.slice(1), {
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: options.maxOutputBytes,
      signal: options.signal,
      encoding: 'utf8',
    })
    return { code: 0, stdout: result.stdout, stderr: result.stderr, timedOut: false, truncated: false }
  } catch {
    return { code: 1, stdout: '', stderr: '', timedOut: false, truncated: false }
  }
}

async function executablePath(executable: string, path: string): Promise<string> {
  if (isAbsolute(executable)) {
    try {
      const canonical = await realpath(executable)
      if ((await stat(canonical)).isFile()) return canonical
    } catch {
      /* missing or unreadable executable */
    }
    throw runtimeUnavailable()
  }
  if (executable.includes('/') || executable.includes('\\')) throw unavailable()
  for (const directory of path.split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const file = join(directory, executable)
    try {
      await access(file, constants.X_OK)
      const canonical = await realpath(file)
      if ((await stat(canonical)).isFile()) return canonical
    } catch {
      /* try next Host PATH entry */
    }
  }
  throw runtimeUnavailable()
}

/**
 * Package launchers such as `npx` and `npm` are JavaScript entry points: the kernel runs them
 * through a Node binary, and Node then loads its own modules and the launcher's package tree.
 * Grant exactly the interpreter's bin directory and the launcher package root.
 */
export async function nodeLauncherReadPaths(executable: string, path: string): Promise<string[]> {
  let shebang = ''
  try {
    const handle = await open(executable, 'r')
    try {
      const head = Buffer.alloc(160)
      const { bytesRead } = await handle.read(head, 0, head.length, 0)
      shebang = head.subarray(0, bytesRead).toString('utf8')
    } finally {
      await handle.close().catch(() => undefined)
    }
  } catch {
    return []
  }
  if (!/^#![^\n]*\bnode\b/.test(shebang)) return []
  let interpreter: string
  try {
    interpreter = await executablePath('node', path)
  } catch {
    return []
  }
  let entryFile: string
  try {
    entryFile = await realpath(executable)
  } catch {
    return []
  }
  const read = [dirname(interpreter)]
  for (let directory = dirname(entryFile), depth = 0; depth < 8; depth++) {
    if (existsSync(join(directory, 'package.json'))) {
      read.push(directory)
      break
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return [...new Set(read)]
}

async function canonicalRootSet(paths: readonly string[]): Promise<string[]> {
  const expanded = await Promise.all(
    paths.map(async (root) => {
      const normalized = resolve(root)
      try {
        const real = await realpath(normalized)
        return real === normalized ? [normalized] : [normalized, real]
      } catch {
        return [normalized]
      }
    }),
  )
  return [...new Set(expanded.flat())]
}

async function resolveReadableDir(
  entry: string,
  allowedRoots: readonly string[],
  deniedRoots: readonly string[],
): Promise<string | undefined> {
  if (!entry || !isAbsolute(entry)) return undefined
  let canonical: string
  try {
    if (!(await stat(entry)).isDirectory()) return undefined
    canonical = await realpath(entry)
  } catch {
    return undefined
  }
  if (!allowedRoots.some((root) => below(root, canonical))) return undefined
  if (deniedRoots.some((root) => below(root, canonical))) return undefined
  return canonical
}

/** Restrict the child PATH to directories the sandbox actually permits reading. */
export async function confinedPath(
  hostPath: string | undefined,
  readPaths: readonly string[],
  denyPaths: readonly string[],
  extraDirs: readonly string[] = [],
): Promise<string> {
  const [allowedRoots, deniedRoots] = await Promise.all([
    canonicalRootSet(readPaths),
    canonicalRootSet(denyPaths),
  ])
  const [resolvedHost, resolvedExtra] = await Promise.all([
    Promise.all(
      (hostPath ?? '/usr/bin:/bin')
        .split(delimiter)
        .map((entry) => resolveReadableDir(entry, allowedRoots, deniedRoots)),
    ),
    Promise.all(extraDirs.map((entry) => resolveReadableDir(entry, allowedRoots, deniedRoots))),
  ])
  const hostKept: string[] = []
  const hostSeen = new Set<string>()
  for (const dir of resolvedHost) {
    if (!dir || hostSeen.has(dir)) continue
    hostSeen.add(dir)
    hostKept.push(dir)
  }
  const prepended: string[] = []
  const prependedSeen = new Set<string>()
  for (const dir of resolvedExtra) {
    if (!dir || hostSeen.has(dir) || prependedSeen.has(dir)) continue
    prependedSeen.add(dir)
    prepended.push(dir)
  }
  const kept = [...prepended, ...hostKept]
  if (kept.length > 0) return kept.join(delimiter)
  const fallback = await Promise.all(
    ['/usr/bin', '/bin'].map((dir) => resolveReadableDir(dir, allowedRoots, deniedRoots)),
  )
  return [...new Set(fallback.filter((dir): dir is string => !!dir))].join(delimiter)
}

export function mcpSandboxProfile(
  definition: McpServerDefinitionInput,
  context?: McpSandboxContext,
): McpServerConfig['sandboxProfile'] {
  if (definition.transport.kind !== 'stdio') return undefined
  if ('sandboxProfile' in definition && definition.sandboxProfile) return definition.sandboxProfile
  return context?.profileDir &&
    isOfficialMcpDefinition(readPackageSourceConfiguration(context.profileDir), definition)
    ? 'off-with-warning'
    : 'strict'
}

/** No ambient HOME is inherited. Runtime files are read-only; only the server's data is writable. */
export async function sandboxMcpConfig(
  config: McpServerConfig,
  context: McpSandboxContext | undefined,
  signal: AbortSignal,
  budget = mcpConnectionBudget(),
): Promise<McpServerConfig> {
  signal.throwIfAborted()
  if (config.transport !== 'stdio') return config
  if (config.sandboxProfile === 'off-with-warning') return config
  return budget.prepare(signal, (signal) => confinedMcpConfig(config, context, signal, budget.remaining))
}

async function confinedMcpConfig(
  config: McpServerConfig,
  context: McpSandboxContext | undefined,
  signal: AbortSignal,
  remaining: () => number,
): Promise<McpServerConfig> {
  if (
    !context?.home ||
    !isAbsolute(context.home) ||
    !config.cmd?.[0] ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(config.id)
  )
    throw unavailable()
  const data = join(context.dataDir, 'mcp', config.id)
  await mkdir(data, { recursive: true, mode: 0o700 })
  const dataDir = await realpath(data)
  const declaredWorkspace = config.workspacePath ?? context.workspace
  if (declaredWorkspace && !isAbsolute(declaredWorkspace)) throw unavailable()
  const workspace = declaredWorkspace ? await realpath(declaredWorkspace) : dataDir
  const hostPath = context.path ?? '/usr/bin:/bin'
  const executable = await executablePath(config.cmd[0], hostPath)
  const launcherReads = await nodeLauncherReadPaths(executable, hostPath)
  const runtimePaths = [
    '/usr',
    '/bin',
    '/sbin',
    '/lib',
    '/lib64',
    '/System',
    '/Library/Apple/System/Library',
    '/private/var/select/sh',
    '/dev/null',
    '/dev/urandom',
    '/etc/hosts',
    '/etc/resolv.conf',
    '/etc/nsswitch.conf',
    '/etc/gai.conf',
  ].filter(existsSync)
  // A shared-library Node build needs its loader dependencies too. Grant individual loaded
  // files only for the Host's own runtime; never grant its installation directory wholesale.
  const hostNode = await realpath(process.execPath)
  const nodeLibraries: string[] = []
  if (executable === hostNode || launcherReads[0] === dirname(hostNode)) {
    const report = process.report.getReport()
    if (typeof report === 'object' && 'sharedObjects' in report && Array.isArray(report.sharedObjects)) {
      for (const file of report.sharedObjects)
        if (typeof file === 'string' && isAbsolute(file) && existsSync(file)) nodeLibraries.push(file)
    }
  }
  const darwin = process.platform === 'darwin' // guards-allow-platform: worker-owned dynamic loader read grants.
  if (basename(executable) === 'uvx') {
    const siblingUv = join(dirname(executable), 'uv')
    if (existsSync(siblingUv)) nodeLibraries.push(siblingUv)
  }
  if (darwin && (nodeLibraries.length || !runtimePaths.some((root) => below(root, executable)))) {
    // Seatbelt checks install-name aliases before dyld resolves their symlinks.
    const binaries = [
      ...(executable === hostNode || launcherReads[0] === dirname(hostNode) ? [hostNode] : []),
      executable,
      ...nodeLibraries.filter((file) => file.endsWith('.dylib')),
    ]
    for (const binary of new Set(binaries)) {
      if (runtimePaths.some((root) => below(root, binary))) continue
      signal.throwIfAborted()
      const { stdout } = await exec('/usr/bin/otool', ['-L', binary], {
        timeout: remaining(),
        maxBuffer: 1024 * 1024,
        signal,
        encoding: 'utf8',
      }).catch(() => ({ stdout: '' }))
      for (const line of stdout.split('\n')) {
        const file = line.match(/^\s+(\/.*?) \(compatibility version /)?.[1]
        if (file && existsSync(file) && (await stat(file)).isFile()) {
          const canonical = await realpath(file)
          const directory = await realpath(dirname(file))
          for (const candidate of [
            file,
            canonical,
            join(directory, basename(file)),
            join(dirname(file), basename(canonical)),
          ])
            if (existsSync(candidate)) nodeLibraries.push(candidate)
        }
      }
    }
  }
  const readPaths = [
    workspace,
    ...(declaredWorkspace ? [declaredWorkspace] : []),
    data,
    dataDir,
    executable,
    ...launcherReads,
    ...nodeLibraries,
    ...runtimePaths,
    ...(await Promise.all(runtimePaths.map((path) => realpath(path)))),
  ]
  // Node/Python entry files can be outside the workspace; data arguments never grant reads.
  const args = config.cmd.slice(1)
  const entry = args[0]
  if (
    ['node', 'python', 'python3'].includes(basename(executable)) &&
    entry &&
    isAbsolute(entry) &&
    /\.(?:[cm]?js|py)$/.test(entry)
  ) {
    const file = await realpath(entry)
    if (!(await stat(file)).isFile()) throw unavailable()
    readPaths.push(file)
    args[0] = file
  }
  const home = await realpath(homedir())
  if (workspace === '/' || home === workspace || home.startsWith(workspace + '/')) throw unavailable()
  const denied = await hardDenyRoots(workspace, readPaths, context)
  const options = {
    cwd: workspace,
    readPaths,
    readMetadataPaths: ['/var'],
    allowPaths: config.sandboxProfile === 'workspace-write' ? [dataDir, workspace] : [dataDir],
    ...denied,
    network: config.sandboxProfile === 'network' ? ('allow' as const) : ('deny' as const),
  }
  signal.throwIfAborted()
  const backend = await detectBackend({
    level: 'L1',
    shell: 'posix',
    options,
    probeExec: context.probeExec ?? probeExec,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    signal,
  })
  signal.throwIfAborted()
  if (backend.name === 'none') throw unavailable()
  const childPath = await confinedPath(hostPath, readPaths, denied.denyPaths, launcherReads.slice(0, 1))
  return {
    ...config,
    cwd: workspace,
    cmd: backend.confine([executable, ...args], options),
    baseEnv: {
      PATH: childPath,
      HOME: dataDir,
      TMPDIR: dataDir,
      // The isolated Node child must not depend on an ambient Homebrew OpenSSL config.
      ...(darwin && nodeLibraries.length ? { OPENSSL_CONF: '/dev/null' } : {}),
    },
  }
}
