// Driver H ("in-process"): arm B's code run inside this process through the product's own HostedSessions
// (packages/worker-runtime), on the real embedded host that `agh --standalone` boots. It exists for one
// reason: HostedSessions takes the context pipeline pins as a constructor option
// (packages/worker-runtime/src/hosted-sessions.ts, option `contextPipeline`), and the shipped worker
// entry never passes it, so no real entry can turn the features on. The recipe is the product's own test
// packages/daemon/test/context-host-slice.test.ts. NOT a path a user of this build can reach.
//
// With `pins` undefined the same path runs with the default (legacy) pipeline: the control for the
// difference between this driver and the CLI.
//
// The embedded host has no MCP rows, so the stub tools are registered on the session's tool table under
// the names and metadata the product gives the same server's tools (`mcp__ctxstub__<tool>`, auto
// deferral, group "MCP server ctxstub"; packages/base/src/mcp/register.ts and
// packages/base/extensions/mcp-server/src/opener.ts), and run the same stub-core.mjs logic.
import { createHash } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { MCP_ID } from './cli-driver.ts'
import { type LedgerRow, readLedger } from './ledger.ts'
import type { Driver, RunCtx, TurnOutcome } from './types.ts'

type StubTool = { name: string; description: string; parameters: unknown; readOnly?: boolean }
type StubCore = { listTools(): StubTool[]; callTool(name: string, args: unknown): Promise<{ text: string; isError: boolean }> }
// biome-ignore lint/suspicious/noExplicitAny: product modules are loaded by path from the arm's checkout
type Any = any

export async function inProcessDriver(o: {
  checkout: string
  home: string
  profile: string
  profileDoc: object
  secretEnv: string
  route: string
  model: string
  pins: Record<string, string> | undefined
  stubCore: string
  specFile: string
  turnTimeoutS: number
  maxSteps: number
  /** Model requests of the run in progress, so a turn can be stopped at the step limit. */
  requests?: () => number
  log: (line: string) => void
}): Promise<Driver> {
  const load = (rel: string): Promise<Any> => import(pathToFileURL(join(o.checkout, rel)).href)
  const hostMod: Any = await import('@agnes/host')
  const { bootLocal } = await load('packages/cli/src/boot/local.ts')
  const { parseArgs } = await load('packages/cli/src/args.ts')
  const { HostedSessions, SharedSessionChannel } = await load('packages/worker-runtime/src/index.ts')
  const { SessionPrincipalOwnershipIndex } = await load('packages/daemon-foundation/src/storage/session-ownership.ts')
  const { WorkspaceBindingIndex } = await load('packages/daemon-foundation/src/storage/workspaces.ts')
  const { adaptHostTables } = await load('packages/daemon/src/supervisor/storage-adapters.ts')
  // The product's own conversion of a remote MCP input schema (packages/base/src/mcp/register.ts uses it).
  const { remoteInputSchema } = await load('packages/base/src/mcp-json-schema.ts')
  const { loadSpec } = (await import(pathToFileURL(o.stubCore).href)) as { loadSpec(file: string): StubCore }
  const agnesVersion = (JSON.parse(readFileSync(join(o.checkout, 'packages', 'cli', 'package.json'), 'utf8')) as { version: string }).version
  const dataDir = (): string => hostMod.dataDir(o.home)

  let booted: Any
  let worker: Any
  let storage: Any
  let session: Any
  let key = ''
  let core: StubCore | undefined
  const registered = new Set<string>()

  const toolDef = (t: StubTool) => ({
    name: `mcp__${MCP_ID}__${t.name}`,
    description: t.description || t.name,
    parameters: remoteInputSchema(t.parameters),
    meta: {
      isReadOnly: t.readOnly === true,
      isDestructive: t.readOnly !== true,
      isConcurrencySafe: false,
      isOpenWorld: true,
      replay: t.readOnly === true ? 'safe' : 'never',
      costHint: {},
      deferLoading: 'auto',
      discoveryGroup: `MCP server ${MCP_ID}`,
      requiresApproval: t.readOnly === true ? undefined : 'always',
    },
    async execute(args: unknown) {
      const out = await (core as StubCore).callTool(t.name, args ?? {})
      return { content: [{ type: 'text', text: out.text }], isError: out.isError }
    },
  })
  const register = () => {
    const tools = session.currentTools()
    for (const t of (core as StubCore).listTools()) {
      if (registered.has(t.name)) continue
      tools.add(toolDef(t), { source: `mcp-${MCP_ID}`, trust: 'trusted' })
      registered.add(t.name)
    }
  }
  const shutdown = async () => {
    await worker?.closeAll().catch(() => undefined)
    await booted?.close().catch(() => undefined)
    await storage?.close?.()
    worker = booted = storage = session = undefined
  }

  return {
    kind: 'in-process',
    dataDir,
    async prepare() {
      process.env.AGH_HOME = o.home
      process.env[o.secretEnv] = 'context-eval-placeholder'
    },
    async begin(run: RunCtx) {
      // Fresh state for every run, as on the CLI arms: the home is replaced by a template taken after one
      // boot of an empty home (same path; the first boot of a home takes minutes, a copy boots faster).
      const template = `${o.home}.template`
      const root = realpathSync(run.workspace)
      const boot = () =>
        bootLocal(parseArgs(['--profile', o.profile, '--cwd', root, '--standalone']), { env: { ...process.env }, home: o.home, cwd: root, agnesVersion, log: () => {} })
      rmSync(o.home, { recursive: true, force: true })
      if (!existsSync(join(template, 'context-eval-ready'))) {
        rmSync(template, { recursive: true, force: true })
        await hostMod.initializeHomeLocked(o.home, o.profile)
        const dir = join(o.home, 'profiles', o.profile)
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        writeFileSync(join(dir, 'profile.yaml'), `${JSON.stringify(o.profileDoc, null, 2)}\n`)
        // What the daemon's supervisor does before it admits a worker (packages/daemon/src/supervisor/
        // runtime.ts: configureContextQuota(dataDir, profile limit)); without it every model send is refused.
        hostMod.configureContextQuota(dataDir())
        const t = Date.now()
        await (await boot()).close()
        o.log(`  template home: first boot ${Math.round((Date.now() - t) / 1000)}s`)
        writeFileSync(join(o.home, 'context-eval-ready'), `${new Date().toISOString()}\n`)
        cpSync(o.home, template, { recursive: true, filter: (src) => !lstatSync(src).isSocket() })
        rmSync(o.home, { recursive: true, force: true })
      }
      cpSync(template, o.home, { recursive: true, filter: (src) => !lstatSync(src).isSocket() })
      // Written again on every run: the template may come from a run with another model declaration.
      writeFileSync(join(o.home, 'profiles', o.profile, 'profile.yaml'), `${JSON.stringify(o.profileDoc, null, 2)}\n`)
      const t0 = Date.now()
      booted = await boot()
      const host = booted.host
      o.log(`  embedded host booted in ${Math.round((Date.now() - t0) / 1000)}s`)
      if (!host || host.profile.dataDir !== dataDir()) throw new Error('the embedded host does not use the run home')
      storage = hostMod.createSqliteStorage({ file: join(dataDir(), 'sessions.db') })
      const tables = adaptHostTables(storage.tables('@agnes/daemon'))
      const owners = new SessionPrincipalOwnershipIndex(tables.table('session_principal_ownership'))
      const workspaces = new WorkspaceBindingIndex(tables.table('workspace_bindings'))
      worker = new HostedSessions({
        host,
        ...(o.pins ? { contextPipeline: o.pins } : {}),
        workerGeneration: 1,
        workspaceRoot: root,
        send: () => undefined,
        channel: new SharedSessionChannel(() => undefined),
      })
      key = `ctxeval-${run.runId}-${Date.now().toString(36)}`
      if (!(owners.bindNew(key, 'local') && owners.activateNew(key, 'local'))) throw new Error('cannot bind the session owner')
      const workspaceId = createHash('sha256').update(root).digest('hex')
      const binding = { ...workspaces.putIfAbsent({ sessionKey: key, workspaceId, revision: 1, canonicalRoot: root }), version: 1 }
      await worker.open({ kind: 'session.open', requestId: `open-${key}`, sessionKey: key, params: { binding, permission: 'full-access' } })
      session = host.kernel.get(key)
      if (!session) throw new Error('the session did not open')
      const selection = { slot: 'primary', route: o.route, model: o.model }
      host.validateModelSwitch(selection, key)
      await session.setModel(selection)
      const actual = session.d.log.contextIdentity?.metadata?.contextPipeline
      // No recorded identity means the default pipeline, which is all legacy.
      const legacy = { assembly: 'legacy', results: 'legacy', summary: 'legacy', refs: 'legacy' }
      const want = o.pins ?? legacy
      if (JSON.stringify(Object.entries(actual ?? legacy).sort()) !== JSON.stringify(Object.entries(want).sort()))
        throw new Error(`the session's context pipeline is ${JSON.stringify(actual)}, expected ${JSON.stringify(want)}`)
      o.log(`  session ${key}: context pipeline ${JSON.stringify(actual ?? 'not recorded (legacy)')}`)
      core = loadSpec(o.specFile)
      registered.clear()
      register()
    },
    async offer() {
      register()
    },
    async turn(text): Promise<TurnOutcome> {
      const started = Date.now()
      const ac = new AbortController()
      const before = o.requests?.() ?? 0
      let why: string | undefined
      const timer = setTimeout(() => {
        why = 'runner-timeout'
        ac.abort()
      }, o.turnTimeoutS * 1000)
      const steps = setInterval(() => {
        if (o.requests && o.requests() - before > o.maxSteps && !why) {
          why = 'max_steps'
          ac.abort()
        }
      }, 250)
      try {
        await session.enqueue('next-turn', { content: [{ type: 'text', text }], actor: session.d.actor })
        const outcome = await session.run({ until: 'turn-end', signal: ac.signal })
        const reason = why ?? String(outcome?.reason ?? 'no-result')
        return { reason, exitCode: reason === 'completed' ? 0 : 1, text: '', wallMs: Date.now() - started, ...(outcome?.error?.code ? { errorCode: String(outcome.error.code) } : {}) }
      } catch (error) {
        o.log(`  turn threw: ${String((error as Error)?.message ?? error).slice(0, 300)}`)
        return { reason: why ?? 'error', exitCode: 1, text: '', errorCode: String((error as { code?: string })?.code ?? 'thrown'), wallMs: Date.now() - started }
      } finally {
        clearTimeout(timer)
        clearInterval(steps)
      }
    },
    async end(): Promise<{ sessionKey: string | null; rows: LedgerRow[] }> {
      // Let the session settle (end-of-turn work such as compaction) before the host goes away.
      await session?.run?.({ until: 'idle', signal: AbortSignal.timeout(60_000) }).catch(() => undefined)
      await shutdown()
      const rows = key ? readLedger(dataDir(), key) : []
      // The run's home is not kept; the next run lays out a new one.
      rmSync(o.home, { recursive: true, force: true })
      return { sessionKey: key || null, rows }
    },
    async close() {
      await shutdown()
      rmSync(o.home, { recursive: true, force: true })
    },
  }
}
