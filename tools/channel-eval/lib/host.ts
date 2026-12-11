// One isolated AGH instance for evaluation item #30: a fresh home, the built local CLI's daemon, an SDK
// client, and the sim-im channel plugin installed through the package operations the product's own
// channel e2e test uses (packages/daemon/test/channel-targets.e2e.test.ts). No product code is changed.
//
// Layout under <dir> (kept short: the daemon's Unix socket path has a 103-byte budget):
//   h/    AGH_HOME          w/   workspace        t/   TMPDIR
//   u/    the process HOME (so nothing is written under the real user home)
//   p/    the generated plugin package (index.mjs + package.json + sim-config.json)
import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { CHANNEL_CONFIG_SCHEMA, managedServiceCapabilities } from '../../../packages/extension-api/src/index.ts'
import { createClient, memoryJournal } from '../../../packages/sdk/src/index.node.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '..', '..', '..')
export const ENTRY = join(REPO, 'packages', 'cli', 'dist', 'local', 'agnes.mjs')
export const PROFILE = 'local-dev'
export const PACKAGE_ID = '@acc/sim-im'
export const INSTANCE_ID = 'sim-bot'
export const SECRET_REF = 'secret://channel-eval/key'
export const SECRET_ENV = 'AGNES_SECRET_CHANNEL_EVAL_KEY'

export type Client = ReturnType<typeof createClient>
export type ModelRoute = {
  route: string
  api: string
  baseUrl: string
  model: string
  prices?: { input: number; output: number; cacheRead: number; cacheWrite: number }
  contextWindow?: number
  maxTokens?: number
}

export type LedgerRow = {
  seq: number
  ts: string
  type: string
  lane: string | null
  origin: string | null
  data: Record<string, unknown> | null
}

export const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

export async function until<T>(
  read: () => Promise<T | undefined | false> | T | undefined | false,
  label: string,
  ms = 60_000,
  step = 150,
): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = await read()
    if (value !== undefined && value !== false) return value
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`)
    await sleep(step)
  }
}

export function profileDocument(model: ModelRoute): Record<string, unknown> {
  const baseUrl = model.baseUrl.endsWith('/') ? model.baseUrl : `${model.baseUrl}/`
  return {
    name: PROFILE,
    computerUse: { enabled: false },
    adapters: { secrets: { kind: 'env' } },
    provider: {
      package: '@agnes/ai',
      catalog: { include: [] },
      routes: [
        {
          route: model.route,
          api: model.api,
          baseUrl,
          credentialRef: SECRET_REF,
          models: [
            {
              id: model.model,
              name: model.model,
              api: model.api,
              route: model.route,
              baseUrl,
              reasoning: false,
              input: ['text'],
              cost: model.prices ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: model.contextWindow ?? 128_000,
              maxTokens: model.maxTokens ?? 8_192,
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

const service = (id: string) => ({
  id,
  scope: 'profile',
  artifact: { kind: 'in-process' },
  healthPath: '/health',
  listeners: [],
  startupTimeoutMs: 30_000,
  shutdownTimeoutMs: 5_000,
  apiVersion: '1.0.0',
  requires: [],
})

export type ChannelInstanceConfig = {
  id: string
  workspace: string
  agent: string
  credentialRefs: Record<string, string>
  allowFrom: string[]
  requireMention: boolean
  unboundPolicy?: 'guide' | 'auto-create' | 'silent'
  config?: Record<string, unknown>
}

export class Host {
  readonly dir: string
  readonly home: string
  readonly ws: string
  readonly tmp: string
  readonly userHome: string
  readonly pluginDir: string
  readonly env: Record<string, string>
  readonly daemonPids = new Set<number>()
  client: Client | undefined
  extension: string | undefined
  private daemon: ChildProcess | undefined
  daemonLog = ''
  startRetries = 0

  constructor(dir: string, secret: string) {
    mkdirSync(dir, { recursive: true })
    this.dir = realpathSync(dir)
    this.home = join(this.dir, 'h')
    this.ws = join(this.dir, 'w')
    this.tmp = join(this.dir, 't')
    this.userHome = join(this.dir, 'u')
    this.pluginDir = join(this.dir, 'p')
    for (const d of [this.ws, this.tmp, this.userHome]) mkdirSync(d, { recursive: true })
    this.env = {
      PATH: process.env.PATH ?? '',
      HOME: this.userHome,
      TMPDIR: this.tmp,
      LANG: 'en_US.UTF-8',
      AGH_TELEMETRY_DISABLED: '1',
      AGH_HOME: this.home,
      AGNES_PROFILE: PROFILE,
      [SECRET_ENV]: secret,
    }
  }

  async init(model: ModelRoute): Promise<void> {
    if (existsSync(this.home)) throw new Error(`the run home ${this.home} already exists`)
    const { initializeHomeLocked } = (await import('@agnes/host')) as {
      initializeHomeLocked(home: string, profile: string): Promise<void>
    }
    await initializeHomeLocked(this.home, PROFILE)
    const profileDir = join(this.home, 'profiles', PROFILE)
    mkdirSync(profileDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(profileDir, 'profile.yaml'), `${JSON.stringify(profileDocument(model), null, 2)}\n`)
  }

  dataDir(): string {
    for (const candidate of [join(this.home, 'data'), this.home])
      if (existsSync(join(candidate, 'sessions.db'))) return candidate
    return join(this.home, 'data')
  }

  owner(): { pid: number; socketPath: string; processStartId?: string } | undefined {
    for (const file of [join(this.home, 'daemon', 'owner.json'), join(this.home, 'data', 'daemon', 'owner.json')]) {
      if (!existsSync(file)) continue
      try {
        return JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        return undefined
      }
    }
    return undefined
  }

  cli(args: string[], timeoutMs = 150_000): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((done) => {
      const child = execFile(
        process.execPath,
        [ENTRY, ...args],
        { cwd: this.ws, env: this.env, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as { code?: unknown }).code === 'number'
              ? ((error as { code: number }).code as number)
              : error
                ? 124
                : 0
          done({ code, stdout: String(stdout), stderr: String(stderr) })
        },
      )
      child.stdin?.end()
    })
  }

  /** Starts the daemon through the CLI, as plugin-eval does, and connects the SDK client. */
  async start(): Promise<void> {
    // On a loaded host the CLI's own readiness deadline can pass while the daemon is still coming up:
    // one more start (which finds or replaces that daemon) is an infrastructure retry, counted in startRetries.
    let started = await this.cli(['daemon', 'start'], 240_000)
    for (let attempt = 0; started.code !== 0 && attempt < 2; attempt++) {
      this.startRetries += 1
      await sleep(5_000)
      started = await this.cli(['daemon', 'start'], 240_000)
    }
    if (started.code !== 0) throw new Error(`daemon start failed: ${started.stderr.slice(-600)}`)
    const owner = await until(() => this.owner(), 'daemon owner record', 60_000)
    this.daemonPids.add(owner.pid)
    await this.connect()
  }

  async connect(): Promise<Client> {
    if (this.client && !this.client.isClosed) return this.client
    const owner = this.owner()
    if (!owner) throw new Error('daemon owner record missing')
    const client = createClient({
      transport: { kind: 'unix', path: owner.socketPath },
      auth: { kind: 'local' },
      journal: memoryJournal(),
      timeouts: { request: 120_000 },
    } as never)
    await client.initialize()
    this.client = client
    return client
  }

  async disconnect(): Promise<void> {
    const client = this.client
    this.client = undefined
    await client?.close().catch(() => {})
  }

  /** SIGKILL of the daemon process: the crash used by the restart replay. */
  async kill(): Promise<void> {
    await this.disconnect()
    const owner = this.owner()
    if (!owner) return
    try {
      process.kill(owner.pid, 'SIGKILL')
    } catch {
      // already gone
    }
    await until(
      () => {
        try {
          process.kill(owner.pid, 0)
          return false
        } catch {
          return true
        }
      },
      'daemon exit',
      30_000,
    )
  }

  async stop(): Promise<void> {
    await this.disconnect()
    if (this.owner()) await this.cli(['daemon', 'stop'], 90_000)
    for (const pid of this.daemonPids) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // already gone
      }
    }
  }

  /** Frees the disk a finished run holds: the AGH home, its temp and package directories. Evidence written beside them stays. */
  cleanup(): void {
    for (const part of [this.home, this.tmp, this.userHome, this.pluginDir])
      rmSync(part, { recursive: true, force: true })
  }

  /** Writes the plugin package for this run: the adapter source plus its simulator address and instances. */
  writePlugin(baseUrl: string, instances: ChannelInstanceConfig[]): void {
    mkdirSync(this.pluginDir, { recursive: true })
    copyFileSync(join(HERE, '..', 'sim', 'plugin', 'index.mjs'), join(this.pluginDir, 'index.mjs'))
    writeFileSync(join(this.pluginDir, 'sim-config.json'), `${JSON.stringify({ baseUrl, instances }, null, 2)}\n`)
    writeFileSync(
      join(this.pluginDir, 'package.json'),
      `${JSON.stringify(
        {
          name: PACKAGE_ID,
          version: '1.0.0',
          license: 'Apache-2.0',
          type: 'module',
          exports: './index.mjs',
          files: ['index.mjs', 'sim-config.json'],
          agnes: {
            provides: ['channel'],
            plugins: [
              {
                export: 'main',
                apiRange: '^5.15.0',
                runtime: 'in-process',
                id: 'ext:acc/sim-im/main',
                inject: ['profileRuntime', 'services', 'providers'],
                capabilities: {
                  store: true,
                  network: ['*'],
                  secrets: ['secret://sim-im/*'],
                  services: [...managedServiceCapabilities('channel', CHANNEL_CONFIG_SCHEMA)],
                  managedServices: [service('channel')],
                },
              },
            ],
          },
        },
        null,
        2,
      )}\n`,
    )
  }

  private async operation(receipt: { profile: string; operationId: string }, ms = 180_000) {
    const client = await this.connect()
    return until(
      async () => {
        const value = (await client.packages.operation.get({
          profile: receipt.profile,
          operationId: receipt.operationId,
        } as never)) as { state: string; operation: string; error?: unknown; preview?: Record<string, unknown> }
        if (['failed', 'cancelled', 'rolled-back'].includes(value.state))
          throw new Error(`package ${value.operation}: ${JSON.stringify(value.error)}`)
        return value.state === 'completed' ? value : undefined
      },
      `package operation ${receipt.operationId}`,
      ms,
    )
  }

  /** inspect → install → trust → enable, then wait for the provider in the channel catalogue. */
  async installPlugin(): Promise<string> {
    const client = await this.connect()
    const command = async () => ({ profile: PROFILE, clientId: await client.clientId(), commandId: randomUUID() })
    const source = { type: 'file' as const, ref: `file:${this.pluginDir}` }
    const packages = client.packages as unknown as Record<string, (input: unknown) => Promise<never>>
    const preview = (await this.operation(await packages.inspect!({ ...(await command()), source }))).preview as
      | { capabilityHash?: string; integrity?: string; blockers?: unknown[] }
      | undefined
    if (!preview?.capabilityHash) throw new Error('plugin preview has no capability hash')
    if (preview.blockers && preview.blockers.length > 0)
      throw new Error(`plugin install blockers: ${JSON.stringify(preview.blockers)}`)
    await this.operation(
      await packages.install!({ ...(await command()), source, expectedIntegrity: preview.integrity }),
    )
    await this.operation(
      await packages.trust!({
        ...(await command()),
        id: PACKAGE_ID,
        expectedIntegrity: preview.integrity,
        capabilityHash: preview.capabilityHash,
      }),
    )
    await this.operation(await packages.enable!({ ...(await command()), id: PACKAGE_ID }), 240_000)
    this.extension = await until(async () => {
      const catalog = (await client.request('_agnes/v1/channels.catalog' as never, {} as never)) as {
        providers?: { extension: string; packageId: string }[]
      }
      return catalog.providers?.find((row) => row.packageId === PACKAGE_ID)?.extension
    }, 'sim-im provider in the channel catalogue')
    return this.extension
  }

  async refreshExtension(): Promise<string> {
    const client = await this.connect()
    this.extension = await until(async () => {
      try {
        const catalog = (await client.request('_agnes/v1/channels.catalog' as never, {} as never)) as {
          providers?: { extension: string; packageId: string }[]
        }
        return catalog.providers?.find((row) => row.packageId === PACKAGE_ID)?.extension
      } catch {
        return undefined
      }
    }, 'sim-im provider after restart', 120_000)
    return this.extension
  }

  async channelInstance(sessionId: string) {
    const client = await this.connect()
    const listed = (await client.call('_agnes/v1/session.channels.list' as never, { sessionId } as never)) as {
      channels: {
        extension: string
        instances: {
          id: string
          version: number
          targets: { id: string; label: string; unavailable: boolean }[]
          bindings: { targetId: string; mode?: string; state: string }[]
        }[]
      }[]
    }
    return listed.channels
      .find((group) => group.extension === this.extension)
      ?.instances.find((instance) => instance.id === INSTANCE_ID)
  }

  /** Binds an observed chat target to a session (the initial pairing of a replay run). */
  async bind(sessionId: string, targetId: string, commandId: string, verbosity: 'concise' | 'verbose' = 'verbose'): Promise<void> {
    const client = await this.connect()
    const instance = await until(() => this.channelInstance(sessionId), 'channel instance in session list')
    await client.call(
      '_agnes/v1/session.channels.bind' as never,
      {
        sessionId,
        extension: this.extension,
        instanceId: INSTANCE_ID,
        targetId,
        mode: 'sync',
        verbosity,
        capabilities: { readHistory: true },
        expectedVersion: instance.version,
        commandId,
      } as never,
    )
  }

  ledger(sessionId: string): LedgerRow[] {
    const file = join(this.dataDir(), 'sessions.db')
    if (!existsSync(file)) return []
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const rows = db
        .prepare(
          'SELECT seq, ts, type, CAST(lane AS TEXT) AS lane, origin, data FROM events WHERE session_key = ? ORDER BY seq ASC',
        )
        .all(sessionId) as { seq: number; ts: string; type: string; lane: unknown; origin: unknown; data: unknown }[]
      return rows.map((row) => ({
        seq: Number(row.seq),
        ts: String(row.ts),
        type: String(row.type),
        lane: typeof row.lane === 'string' && row.lane !== '' ? row.lane : null,
        origin: typeof row.origin === 'string' ? row.origin : null,
        data: typeof row.data === 'string' ? (JSON.parse(row.data) as Record<string, unknown>) : null,
      }))
    } finally {
      db.close()
    }
  }
}
