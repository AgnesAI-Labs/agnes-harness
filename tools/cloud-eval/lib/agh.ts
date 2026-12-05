// Runs the built AGH distribution (packages/cli/dist/local) in homes of its own, for the #31 evaluation.
// Nothing here touches the real ~/.agh: every call takes an explicit home and passes it as AGH_HOME and
// HOME. Build first: `mise exec -- node tools/toolchain/run.mjs --filter @agnes/cli build:local`.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const DIST = join(REPO, 'packages', 'cli', 'dist', 'local', 'agnes.mjs')
export const PROFILE = 'local-dev'
export const ROUTE = 'cloud-eval'
/** The route's secret; the host reads it from SECRET_ENV (AGNES_SECRET_<NS>_<NAME>). */
export const SECRET_REF = 'secret://cloud-eval/key'
export const SECRET_ENV = 'AGNES_SECRET_CLOUD_EVAL_KEY'

export type ModelRoute = {
  baseUrl: string
  model: string
  api?: string
  prices?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow?: number
}

/** A fresh home with one profile whose only route goes to `route.baseUrl`. Refuses an existing home. */
export async function makeHome(home: string, route: ModelRoute, extraProfile: object = {}): Promise<void> {
  if (existsSync(home)) throw new Error(`home ${home} already exists`)
  const { initializeHomeLocked } = await import('@agnes/host')
  await initializeHomeLocked(home, PROFILE)
  const profileDir = join(home, 'profiles', PROFILE)
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  const record = {
    id: route.model,
    name: route.model,
    api: route.api ?? 'openai-completions',
    route: ROUTE,
    baseUrl: route.baseUrl,
    reasoning: false,
    input: ['text'],
    cost: route.prices ?? { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
    contextWindow: route.contextWindow ?? 128_000,
    maxTokens: 8192,
    toolCallFormats: ['native'],
    thinkingReplay: 'native',
    contract_id: null,
  }
  const profile = {
    name: PROFILE,
    adapters: { secrets: { kind: 'env' } },
    provider: {
      package: '@agnes/ai',
      routes: [
        {
          route: ROUTE,
          api: record.api,
          baseUrl: route.baseUrl,
          credentialRef: SECRET_REF,
          models: [record],
        },
      ],
    },
    ...extraProfile,
  }
  // JSON is valid YAML 1.2.
  writeFileSync(join(profileDir, 'profile.yaml'), `${JSON.stringify(profile, null, 2)}\n`)
}

/** The environment an AGH process of this evaluation gets: nothing from the caller's shell but PATH. */
export function aghEnv(home: string, key: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: process.env.TMPDIR ?? '/tmp',
    LANG: 'en_US.UTF-8',
    HOME: home,
    AGH_HOME: home,
    AGNES_PROFILE: PROFILE,
    AGH_TELEMETRY_DISABLED: '1',
    [SECRET_ENV]: key,
    ...extra,
  }
}

export type RunResult = {
  status: number | null
  signal: string | null
  records: unknown[]
  stderr: string
  ms: number
}

/** One headless turn (`agh -p --mode json --standalone`, the embedded host); resolves with its JSON records. */
export function aghRun(opts: {
  home: string
  cwd: string
  key: string
  prompt: string
  permission: string
  model: string
  timeoutMs?: number
  env?: Record<string, string>
  /** Another build's entry (the cloud-network variant); default the local build. */
  entry?: string
}): Promise<RunResult> {
  const started = Date.now()
  return new Promise((done) => {
    const child = spawn(
      process.execPath,
      [
        opts.entry ?? DIST,
        '-p',
        '--prompt',
        opts.prompt,
        '--mode',
        'json',
        '--standalone',
        '--permission',
        opts.permission,
        '--model',
        `primary=${ROUTE}/${opts.model}`,
        '--cwd',
        opts.cwd,
        ...(opts.timeoutMs ? ['--timeout', String(Math.ceil(opts.timeoutMs / 1000))] : []),
      ],
      { cwd: opts.cwd, env: aghEnv(opts.home, opts.key, opts.env), stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let out = ''
    let err = ''
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer) => {
      err += chunk.toString()
    })
    const timer = setTimeout(() => child.kill('SIGTERM'), (opts.timeoutMs ?? 600_000) + 60_000)
    child.on('exit', (status, signal) => {
      clearTimeout(timer)
      const records = out
        .split('\n')
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => {
          try {
            return JSON.parse(line) as unknown
          } catch {
            return { unparsed: line.slice(0, 200) }
          }
        })
      done({ status, signal, records, stderr: err.slice(-4000), ms: Date.now() - started })
    })
  })
}

/** `agh <args>` synchronously in the given home. */
export function aghSync(home: string, key: string, args: string[], cwd: string, timeoutMs = 120_000) {
  const run = spawnSync(process.execPath, [DIST, ...args], {
    cwd,
    env: aghEnv(home, key),
    encoding: 'utf8',
    timeout: timeoutMs,
  })
  return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' }
}

export async function freePort(): Promise<number> {
  const listener = createServer()
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done))
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('no port')
  await new Promise<void>((done) => listener.close(() => done()))
  return address.port
}

/** Every sessions.db under the home (the data dir layout is the host's business). */
export function sessionDbs(home: string): string[] {
  const found: string[] = []
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || !existsSync(dir)) return
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      let isDir = false
      try {
        isDir = statSync(path).isDirectory()
      } catch {
        continue
      }
      if (isDir) walk(path, depth + 1)
      else if (name === 'sessions.db') found.push(path)
    }
  }
  walk(home, 0)
  return found
}

export type LedgerRow = {
  session: string
  seq: number
  ts: string
  type: string
  lane: string | null
  data: unknown
}

/** Every ledger row of the home (all sessions, all lanes), read only. */
export function readLedger(home: string, session?: string): LedgerRow[] {
  const rows: LedgerRow[] = []
  for (const file of sessionDbs(home)) {
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const sql = `SELECT session_key, seq, ts, type, CAST(lane AS TEXT) AS lane, data FROM events ${
        session ? 'WHERE session_key = ?' : ''
      } ORDER BY session_key, seq`
      const stmt = db.prepare(sql)
      const raw = (session ? stmt.all(session) : stmt.all()) as {
        session_key: string
        seq: number
        ts: string
        type: string
        lane: string | null
        data: string | null
      }[]
      for (const row of raw)
        rows.push({
          session: String(row.session_key),
          seq: Number(row.seq),
          ts: String(row.ts),
          type: String(row.type),
          lane: row.lane && row.lane !== '' ? String(row.lane) : null,
          data: typeof row.data === 'string' ? (JSON.parse(row.data) as unknown) : null,
        })
    } finally {
      db.close()
    }
  }
  return rows
}

export type Daemon = { proc?: ChildProcess; stop(): void }

/**
 * Removes the large, run-independent parts of a stopped home (caches and runtime generations, up to
 * hundreds of MB) and keeps the ledger, audit logs and diagnostics. Disk on the eval machine is
 * small; every trial calls this once it has read what it needs.
 */
export function pruneHome(home: string): void {
  for (const dir of [
    join(home, 'cache'),
    join(home, 'data', 'profiles'),
    // HOME is the AGH home for daemons: the runtime's per-user cache lands here (hundreds of MB).
    join(home, 'Library'),
    join(home, 'profiles', PROFILE, '.runtime-generations'),
  ])
    rmSync(dir, { recursive: true, force: true })
}
