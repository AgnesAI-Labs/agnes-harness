// One isolated test root per scenario (pattern of tools/plugin-eval/driver.ts on the evaluation branch):
// AGH_HOME=<root>/home, workspace <root>/ws, TMPDIR=<root>/tmp, a fake $HOME shared by a run. The CLI is
// the checkout's local build (packages/cli/dist/local/agnes.mjs); the daemon is started and stopped
// through the CLI; sessions and management reads go through the SDK over the daemon's socket.
//
// Two model modes:
//   scripted — the offline demo model (`call <tool> {json}` makes one tool call); no network, no key.
//   real     — one OpenAI-compatible route whose base URL is the kit's local usage proxy
//              (tools/rsi-eval/usage-proxy.ts), key from the environment variable the run config names.
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createClient, memoryJournal } from '../../../packages/sdk/src/index.node.ts'

export const REPO = resolve(import.meta.dirname, '../../..')
export const KIT = resolve(import.meta.dirname, '..')
export const ENTRY = join(REPO, 'packages/cli/dist/local/agnes.mjs')
export const PROFILE = 'local-dev'
export const SECRET_REF = 'secret://market-eval/key'
export const SECRET_ENV = 'AGNES_SECRET_MARKET_EVAL_KEY'

type Client = ReturnType<typeof createClient>
export type CliResult = { args: string[]; code: number; stdout: string; stderr: string; ms: number }

export type RunConfig = {
  provider: string
  api: string
  upstream: string
  model: string
  keyEnv: string
  prices: { input: number; output: number; cacheRead: number; cacheWrite: number }
  proxyPort: number
  contextWindow?: number
  maxOutputTokens?: number
}

export type ModelMode = { kind: 'scripted' } | { kind: 'real'; cfg: RunConfig; baseUrl: string }

/** The scripted (offline demo) route, as examples/demos/runtime.mjs writes it. */
function scriptedProfile(): Record<string, unknown> {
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
    providers: { 'model-adapter': { provider: ['@agnes/ai', 'scripted'] } },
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

/** The real-model route, as tools/knowledge-eval/run.ts writes it (key by secret reference, env adapter). */
function realProfile(cfg: RunConfig, baseUrl: string): Record<string, unknown> {
  return {
    name: PROFILE,
    computerUse: { enabled: false },
    adapters: { secrets: { kind: 'env' } },
    provider: {
      package: '@agnes/ai',
      routes: [
        {
          route: cfg.provider,
          api: cfg.api,
          baseUrl,
          credentialRef: SECRET_REF,
          models: [
            {
              id: cfg.model,
              name: cfg.model,
              api: cfg.api,
              route: cfg.provider,
              baseUrl,
              reasoning: false,
              input: ['text'],
              cost: { ...cfg.prices },
              contextWindow: cfg.contextWindow ?? 128_000,
              maxTokens: cfg.maxOutputTokens ?? 8_192,
              toolCallFormats: ['native'],
              thinkingReplay: 'native',
              contract_id: null,
            },
          ],
        },
      ],
    },
  }
}

export type RootOptions = {
  /** Extra environment for the daemon (for example AGNES_MCP_REQUIRE_TOOL_REVIEW=1). */
  env?: Record<string, string>
  /** Populate <ws>/examples/packages before the daemon starts (the fixed local discovery index). */
  workspaceIndex?: (ws: string) => void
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
  daemonPids = new Set<number>()

  constructor(base: string, label: string, userHome: string, options: RootOptions = {}) {
    mkdirSync(base, { recursive: true })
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
    shareBrowserCache(userHome)
    options.workspaceIndex?.(this.ws)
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
      // An explicitly blank base disables the remote skill feed; the kit stays offline.
      AGNES_REMOTE_CATALOG_BASE: '',
      ...(options.env ?? {}),
    }
  }

  profileDir(): string {
    return join(this.home, 'profiles', PROFILE)
  }

  dataDir(): string {
    return join(this.home, 'data')
  }

  /** Creates the versioned home layout, then writes the profile and switches remote discovery off. */
  async init(mode: ModelMode): Promise<void> {
    const { initializeHomeLocked } = await import('@agnes/host')
    await initializeHomeLocked(this.home, PROFILE)
    mkdirSync(this.profileDir(), { recursive: true })
    const doc = mode.kind === 'scripted' ? scriptedProfile() : realProfile(mode.cfg, mode.baseUrl)
    writeFileSync(join(this.profileDir(), 'profile.yaml'), `${JSON.stringify(doc, null, 2)}\n`)
    // The community index is a remote GitHub Pages document; the fixed test index is the local one.
    writeFileSync(join(this.profileDir(), 'community-discovery.json'), '{ "enabled": false }\n')
    if (mode.kind === 'real') {
      const key = process.env[mode.cfg.keyEnv]
      if (!key) throw new Error(`the environment variable ${mode.cfg.keyEnv} is not set`)
      this.env[SECRET_ENV] = key
    }
  }

  cli(args: string[], timeoutMs = 180_000, stdin?: string): Promise<CliResult> {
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
          const result = { args, code, stdout: String(stdout), stderr: String(stderr), ms: Date.now() - started }
          this.log.push(result)
          done(result)
        },
      )
      if (stdin !== undefined) child.stdin?.write(stdin)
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
    const result = await this.cli(['daemon', 'start'], 240_000)
    const owner = this.owner()
    if (owner?.pid) this.daemonPids.add(owner.pid)
    return result
  }

  async connect(): Promise<Client> {
    if (this.client && !this.client.isClosed) return this.client
    const owner = this.owner()
    if (!owner) throw new Error('daemon owner record missing')
    const client = createClient({
      transport: { kind: 'unix', path: owner.socketPath },
      auth: { kind: 'local' },
      journal: memoryJournal(),
    })
    await client.initialize()
    this.client = client
    return client
  }

  async disconnect(): Promise<void> {
    const client = this.client
    this.client = undefined
    await client?.close().catch(() => {})
  }

  async stop(): Promise<CliResult> {
    await this.disconnect()
    return this.cli(['daemon', 'stop'], 90_000)
  }

  /** Processes started for this root that are still alive (daemon, its children, stub servers). */
  leftovers(): number[] {
    const rows = processTable()
    const ours = new Set<number>()
    for (const row of rows) if (this.daemonPids.has(row.pid) || row.command.includes(this.dir)) ours.add(row.pid)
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

  /** Stop, kill anything of this root that is left, delete the root unless `keep`. */
  async dispose(keep: boolean): Promise<number[]> {
    await this.disconnect()
    if (this.owner()) await this.cli(['daemon', 'stop'], 90_000)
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

export function processTable(): ProcessRow[] {
  try {
    return execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
      .split('\n')
      .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }))
  } catch {
    return []
  }
}

export const uuid = randomUUID

/**
 * The built-in browser plugin downloads its payload (about 360 MB) into $HOME/Library/Caches/Agnes/browser
 * on first start. A fake HOME would download it again, so the payloads this machine already holds are
 * linked into the fake HOME (read through the link; nothing is written to the real cache).
 */
function shareBrowserCache(userHome: string): void {
  if (process.platform !== 'darwin') return
  const real = join(homedir(), 'Library', 'Caches', 'Agnes', 'browser')
  const fake = join(userHome, 'Library', 'Caches', 'Agnes', 'browser')
  if (!existsSync(real) || existsSync(fake)) return
  mkdirSync(fake, { recursive: true })
  for (const name of readdirSync(real)) {
    if (name.includes('.tmp-') || name.endsWith('.lock')) continue
    try {
      symlinkSync(join(real, name), join(fake, name))
    } catch {}
  }
}

/** 1-minute load average of the machine. */
export function load1(): number {
  try {
    const m = /load averages?:\s*([\d.]+)/.exec(execFileSync('uptime', { encoding: 'utf8' }))
    return m ? Number(m[1]) : 0
  } catch {
    return 0
  }
}

/** Free space of the root volume in KB (`df -k /`, the Available column). */
export function diskFreeKb(): number {
  try {
    const line = execFileSync('df', ['-k', '/'], { encoding: 'utf8' }).trim().split('\n').at(-1) ?? ''
    const cols = line.trim().split(/\s+/)
    return Number(cols[3])
  } catch {
    return Number.NaN
  }
}

export const MIN_FREE_KB = 1.5 * 1024 * 1024

/**
 * The shared-machine gate before every batch (one state, task or case): start only while the 1-minute
 * load is below `limit` (default 22) and the root volume has at least 1.5 GB free; otherwise wait and
 * look again every 3 minutes. Whether two sessions may run side by side (load at most 12) is decided by
 * scripts/run.sh.
 */
export async function waitForLoad(limit: number, note: (text: string) => void, maxWaitMs = 6 * 3600_000): Promise<void> {
  const started = Date.now()
  for (;;) {
    const load = load1()
    const free = diskFreeKb()
    const diskOk = !(free < MIN_FREE_KB)
    if (load < limit && diskOk) return
    if (Date.now() - started > maxWaitMs)
      throw new Error(`gate not open after ${maxWaitMs} ms (load ${load}, limit ${limit}; free ${Math.round(free / 1024)} MB)`)
    note(`gate closed: load ${load} (start below ${limit}), free ${Math.round(free / 1024)} MB (need 1536); waiting 180 s`)
    await new Promise((d) => setTimeout(d, 180_000))
  }
}
