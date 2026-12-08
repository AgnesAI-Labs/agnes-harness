// One isolated test root per scenario: AGH_HOME=<root>/home, workspace <root>/ws, TMPDIR/TEMP/TMP=<root>/tmp.
// The CLI is the built local distribution (`packages/cli/dist/local/agnes.mjs`); sessions go through the
// SDK with an explicit in-memory journal (plan G11). The daemon is started and stopped through the CLI.
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createClient, memoryJournal } from '../../packages/sdk/src/index.node.ts'

export const REPO = resolve(import.meta.dirname, '../..')
export const PRODUCT_REPO = resolve(process.env.AGNES_EVAL01_PRODUCT ?? REPO)
export const ENTRY = join(PRODUCT_REPO, 'packages/cli/dist/local/agnes.mjs')
export const PROFILE = 'local-dev'
/** The real system temp dir, captured before any child env is built. */
export const REAL_TMP = tmpdir()

type Client = ReturnType<typeof createClient>
export type CliResult = { args: string[]; code: number; stdout: string; stderr: string; ms: number }

export type ProfileOptions = { memory?: boolean }

/** The scripted (offline demo) model route, as examples/demos/runtime.mjs writes it. */
export function profileDocument(options: ProfileOptions = {}): Record<string, unknown> {
  const model = {
    id: 'demo-model',
    name: 'Demo',
    route: 'demo',
    api: 'scripted',
    baseUrl: 'https://demo.invalid',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
    toolCallFormats: ['native'],
    thinkingReplay: 'native',
    contract_id: null,
  }
  return {
    name: PROFILE,
    computerUse: { enabled: false },
    providers: {
      'model-adapter': { provider: ['@agnes/ai', 'scripted'] },
      // Unversioned on purpose (plan D7): a versioned selection fails by design after an upgrade.
      ...(options.memory ? { memory: { provider: 'eval01-memory' } } : {}),
    },
    provider: {
      package: '@agnes/ai',
      routes: [
        {
          route: 'demo',
          api: 'scripted',
          baseUrl: 'https://demo.invalid',
          keyless: true,
          compat: { demo: true },
          models: [model],
        },
      ],
    },
  }
}

export class Root {
  readonly dir: string
  readonly label: string
  readonly home: string
  readonly ws: string
  readonly tmp: string
  readonly userHome: string
  readonly env: Record<string, string>
  readonly log: CliResult[] = []
  private client: Client | undefined
  private readonly closeNonce = randomUUID().replaceAll('-', '')
  daemonPids = new Set<number>()

  /** `userHome` is the fake $HOME shared by a run (it holds the browser cache, see report). */
  constructor(base: string, label: string, userHome: string) {
    mkdirSync(base, { recursive: true })
    // Short on purpose: `<home>/data/daemon/workers.sock` must fit the 103-byte Unix socket budget, or the
    // daemon moves its sockets to /tmp/agnes-<uid>-<hash> (daemon/src/supervisor/socket-paths.ts:57-63),
    // which is an outside-root write that this layout avoids (it is reported once as its own finding).
    this.label = label
    let n = 1
    while (existsSync(join(base, `r${n}`))) n++
    this.dir = join(base, `r${n}`)
    mkdirSync(this.dir)
    this.home = join(this.dir, 'home')
    this.ws = join(this.dir, 'ws')
    this.tmp = join(this.dir, 'tmp')
    this.userHome = userHome
    for (const d of [this.ws, this.tmp, userHome]) mkdirSync(d, { recursive: true })
    this.env = {
      PATH: process.env.PATH ?? '',
      HOME: userHome,
      USERPROFILE: userHome,
      TMPDIR: this.tmp,
      TEMP: this.tmp,
      TMP: this.tmp,
      AGH_TELEMETRY_DISABLED: '1',
      AGH_HOME: this.home,
      AGNES_PROFILE: PROFILE,
      AGNES_EVAL01_CLOSE_NONCE: this.closeNonce,
      ...(process.platform === 'win32'
        ? {
            SystemRoot: process.env.SystemRoot ?? '',
            ComSpec: process.env.ComSpec ?? '',
            PATHEXT: process.env.PATHEXT ?? '',
            APPDATA: join(userHome, 'AppData', 'Roaming'),
            LOCALAPPDATA: join(userHome, 'AppData', 'Local'),
          }
        : {}),
    }
  }

  profileDir(): string {
    return join(this.home, 'profiles', PROFILE)
  }

  /** Creates the versioned home layout (as tools/public-docs/smoke.mjs does), then writes the profile. */
  async init(options: ProfileOptions = {}): Promise<void> {
    const { initializeHomeLocked } = await import('@agnes/host')
    await initializeHomeLocked(this.home, PROFILE)
    this.writeProfile(options)
  }

  writeProfile(options: ProfileOptions = {}): void {
    mkdirSync(this.profileDir(), { recursive: true })
    writeFileSync(
      join(this.profileDir(), 'profile.yaml'),
      `${JSON.stringify(profileDocument(options), null, 2)}\n`,
    )
  }

  cli(args: string[], timeoutMs = 150_000): Promise<CliResult> {
    const started = Date.now()
    return new Promise((done) => {
      const child = execFile(
        process.execPath,
        [ENTRY, ...args],
        { cwd: this.ws, env: this.env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code as number)
              : error
                ? 124
                : 0
          const result = {
            args,
            code,
            stdout: String(stdout),
            stderr: String(stderr),
            ms: Date.now() - started,
          }
          this.log.push(result)
          done(result)
        },
      )
      child.stdin?.end()
    })
  }

  async cliJson<T = unknown>(args: string[]): Promise<{ result: CliResult; json: T | undefined }> {
    const result = await this.cli([...args, '--json'])
    let json: T | undefined
    try {
      json = JSON.parse(result.stdout) as T
    } catch {
      json = undefined
    }
    return { result, json }
  }

  owner(): { pid: number; socketPath: string; processStartId?: string } | undefined {
    const file = join(this.home, 'daemon', 'owner.json')
    if (!existsSync(file)) return undefined
    try {
      return JSON.parse(readFileSync(file, 'utf8'))
    } catch {
      return undefined
    }
  }

  async start(): Promise<CliResult> {
    const result = await this.cli(['daemon', 'start'])
    const owner = this.owner()
    if (owner?.pid) this.daemonPids.add(owner.pid)
    return result
  }

  async connect(): Promise<Client> {
    if (this.client && !this.client.isClosed) return this.client
    const owner = this.owner()
    if (!owner) throw new Error('daemon owner record missing')
    const client = createClient({
      transport: {
        kind: 'unix',
        path: owner.socketPath,
        ...(owner.socketPath.startsWith('\\\\.\\pipe\\')
          ? { serverIdentity: { pid: owner.pid, processStartId: owner.processStartId } }
          : {}),
      },
      auth: { kind: 'local' },
      journal: memoryJournal(),
    })
    await client.initialize()
    this.client = client
    return client
  }

  async closeEvalSession(sessionId: string, waitForProvider = true): Promise<void> {
    const directory = join(this.home, 'eval01-control')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const request = join(directory, this.closeNonce + '.request')
    const response = join(directory, this.closeNonce + '.response')
    writeFileSync(request + '.tmp', JSON.stringify({ sessionId, waitForProvider }), { mode: 0o600 })
    renameSync(request + '.tmp', request)
    const deadline = Date.now() + 85_000
    while (Date.now() < deadline) {
      if (existsSync(response)) {
        const result = JSON.parse(readFileSync(response, 'utf8')) as { sessionId: string; drained: boolean }
        if (result.sessionId === sessionId && result.drained) return
        throw new Error('The tested provider stayed active after closing the session')
      }
      await new Promise((done) => setTimeout(done, 100))
    }
    throw new Error('The isolated daemon did not close the test session')
  }

  async disconnect(): Promise<void> {
    const client = this.client
    this.client = undefined
    await client?.close().catch(() => {})
  }

  /** Stops the daemon through the CLI; returns the CLI result. */
  async stop(): Promise<CliResult> {
    await this.disconnect()
    return this.cli(['daemon', 'stop'])
  }

  /** Processes started for this root that are still alive (daemon + its children). */
  leftovers(): number[] {
    const rows = processTable()
    const ours = new Set<number>()
    for (const row of rows)
      if (this.daemonPids.has(row.pid) || row.command.includes(this.dir)) ours.add(row.pid)
    let grew = true
    while (grew) {
      grew = false
      for (const row of rows)
        if (!ours.has(row.pid) && ours.has(row.ppid)) {
          ours.add(row.pid)
          grew = true
        }
    }
    ours.delete(process.pid)
    return [...ours]
  }

  /** Stop, kill anything left, delete the root unless `keep`. Returns the pids that had to be killed. */
  async dispose(keep: boolean): Promise<number[]> {
    await this.disconnect()
    if (this.owner()) await this.cli(['daemon', 'stop'], 60_000)
    const killed = this.leftovers()
    for (const pid of killed) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {}
    }
    if (!keep) rmSync(this.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    return killed
  }
}

export type ProcessRow = { pid: number; ppid: number; command: string }

/** pid, parent pid and command line of every process (ps on POSIX, CIM on Windows). */
export function processTable(): ProcessRow[] {
  try {
    if (process.platform === 'win32') {
      const json = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-Command',
          'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress',
        ],
        { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
      )
      const rows = JSON.parse(json) as {
        ProcessId: number
        ParentProcessId: number
        CommandLine: string | null
      }[]
      return rows.map((r) => ({ pid: r.ProcessId, ppid: r.ParentProcessId, command: r.CommandLine ?? '' }))
    }
    return execFileSync('ps', ['-axo', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }))
  } catch {
    return []
  }
}

export function newRunBase(): string {
  return mkdtempSync(join(REAL_TMP, 'e1'))
}

export const uuid = randomUUID
