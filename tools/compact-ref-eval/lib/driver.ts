// How the item 06 kit opens and drives sessions. Two drivers over the same embedded host
// (`bootLocal --standalone`, preset `standard`, permission `full-access`, one home per run):
//
//   real    the entry a user has: sessions through the SDK client (`session/new`, `session/load`,
//           `_agnes/v1/submit` kinds `compact` and `fork`), unattended prompts. Nothing opts a session into a
//           context pipeline pin, so on both arms these are legacy (format 1) ledgers.
//
//   pinned  NOT reachable by a user. The context pipeline pins have no CLI flag, environment variable,
//           preset or profile key (packages/core-common/src/context-pipeline/decisions.ts:5 defaults all four
//           to `legacy`; the only reader of pins is the `contextPipeline` option of `HostedSessions`,
//           packages/worker-runtime/src/hosted-sessions.ts:167,671, and its one production caller,
//           packages/worker-runtime/src/main.ts:544, does not pass it). This driver does what the product's
//           own test does (packages/daemon/test/context-host-slice.test.ts:41-183): it builds the product's
//           `HostedSessions` in-process on the booted host with the pins on, writes the ownership and
//           workspace binding rows through the product's own index classes, and drives the kernel session
//           the way the worker's commands do (packages/worker-runtime/src/commands.ts: enqueue, run,
//           manualCompact, setModel). It also sets `contextRecall` on the session, as
//           packages/core/test/context-pipeline.test.ts:427 does: without it the summary shows the model
//           `[n]` markers instead of `[r1.x.y]` references, and no production code sets it
//           (packages/core/src/request/context-history.ts:232 only reads it). No product file is changed.

import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { LedgerRow } from '../../rsi-eval/agh/run-agh.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const PRODUCT = join(HERE, '..', '..', '..')
const PACKAGES = join(PRODUCT, 'packages')
const CLI = join(PACKAGES, 'cli')
export const PROFILE = 'local-dev'
const SECRET_REF = 'secret://compact-ref-eval/key'
export const SECRET_ENV = 'AGNES_SECRET_COMPACT_REF_EVAL_KEY'
export const PRINCIPAL = 'local'
export const PINS = { results: 'typed', assembly: 'layered', refs: 'scoped-v1', summary: 'structured-sync' } as const

/**
 * Source-mode shim, in effect on arm A only (the approach of tools/compaction-eval/lib/host.ts, copied).
 * develop 94e65de5c declares the hook sentinel as a module-local symbol
 * (packages/core/src/hooks/engine.ts:21: `HOOK_UNHANDLED = Symbol('agnes.hook-unhandled')`). Run from
 * TypeScript sources, the package loader evaluates @agnes/base against its own copy of that module, so the
 * bundled hooks-runner's "not handled" answer to `before_compact` is a different symbol, reads as an invalid
 * return, and every compaction ends `E_ENVELOPE: hook rejected transformation`. That is an artefact of
 * running from sources, not develop behaviour: a built CLI has one copy of the module. The tester branch
 * changed the source to `Symbol.for('agnes.hook-unhandled')` (packages/core/src/hooks/engine.ts:21-26).
 * The shim gives the source-mode run that same single identity. No product file is touched; on a checkout
 * whose engine.ts already uses `Symbol.for` it does nothing. CR_NO_SHIM=1 turns it off to reproduce the
 * failure.
 */
function installSourceModeShim(): boolean {
  if (process.env.CR_NO_SHIM === '1') return false
  let engine = ''
  try {
    engine = readFileSync(join(PACKAGES, 'core', 'src', 'hooks', 'engine.ts'), 'utf8')
  } catch {
    return false
  }
  if (!engine.includes("Symbol('agnes.hook-unhandled')")) return false
  const Native = globalThis.Symbol
  const shim = function Symbol(description?: string | number) {
    return description === 'agnes.hook-unhandled' ? Native.for('agnes.hook-unhandled') : Native(description)
  }
  Object.setPrototypeOf(shim, Native)
  shim.prototype = Native.prototype
  ;(globalThis as { Symbol: unknown }).Symbol = shim
  return true
}
/** True when the shim is installed in this process (arm A run from sources). Recorded in every result. */
export const SOURCE_MODE_SHIM = installSourceModeShim()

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

/** tools/knowledge-eval/run.ts `profileDocument`, unchanged. */
export function profileDocument(cfg: RunConfig, baseUrl: string): object {
  return {
    name: PROFILE,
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

export type Home = { home: string; data: string; workspace: string }

const hostModule = () => import('@agnes/host')

/** A fresh home with the one route; refuses a home that exists. The workspace path is made canonical. */
export async function makeHome(home: string, workspace: string, cfg: RunConfig, proxyId: string): Promise<Home> {
  const { prepareHome } = await import('../../rsi-eval/agh/launch.js')
  const baseUrl = `http://127.0.0.1:${cfg.proxyPort}/run/${proxyId}/`
  const prepared = await prepareHome(
    { home, profile: PROFILE, profileDocument: profileDocument(cfg, baseUrl), refinement: undefined, env: process.env },
    await hostModule(),
  )
  mkdirSync(workspace, { recursive: true })
  return { home, data: prepared.data, workspace: realpathSync(workspace) }
}

export async function homeAt(home: string, workspace: string): Promise<Home> {
  return { home, data: (await hostModule()).dataDir(home), workspace: realpathSync(workspace) }
}

export type Sess = {
  id: string
  /** One unattended turn; returns how the turn ended. */
  prompt(text: string, signal: AbortSignal): Promise<string>
  /** The product's manual compaction. */
  compact(signal: AbortSignal): Promise<{ state: string }>
}
export type Driver = {
  kind: 'real' | 'pinned'
  /** A new session; `cwd` is another registered workspace of the same home (default: the home's workspace). */
  create(key: string, cwd?: string): Promise<Sess>
  /** Reopens a stored session; `cwd` is its workspace when that is not the home's own. */
  load(id: string, cwd?: string): Promise<Sess>
  /** A fork of `parent` at a completed turn end. */
  fork(parent: string, at: number): Promise<Sess>
}

type SdkSession = {
  id: string
  setModel(input: { slot: 'primary'; route: string; model: string }): Promise<unknown>
  onPermissionRequest(handler: () => Promise<{ verdict: 'allowed-once' }>): () => void
  attach(options: { filter: { acpUpdates: boolean } }): Promise<unknown>
  prompt(text: string, options: { signal: AbortSignal; unattended: boolean }): Promise<{ reason: string }>
  compactDetailed(instructions?: string): Promise<{ state: string; endSeq?: number }>
  detach(): Promise<unknown>
}
type KernelSession = {
  key: string
  lastSeq: number
  d: { actor: { attrs?: Record<string, unknown> } & Record<string, unknown>; contextRecall?: boolean; log: { contextIdentity?: unknown } }
  enqueue(target: 'next-turn', msg: unknown): Promise<unknown>
  run(opts: { until: 'turn-end'; signal: AbortSignal }): Promise<{ reason: string; lastSeq: number; error?: { code?: string; message?: string } }>
  requestCompaction(input: { actor: unknown; admissionId: string }): Promise<number>
  close(): Promise<void>
}
type Booted = {
  client: {
    workspace: { add(path: string): Promise<unknown> }
    createSession(options: { cwd: string; sessionKey: string; preset: string; permission: string }): Promise<SdkSession>
    session: {
      load(id: string, options: { cwd?: string; history?: 'none' | 'full' }): Promise<SdkSession>
      fork(id: string, at: number, options: { cwd?: string }): Promise<SdkSession>
    }
  }
  host?: {
    profile: { dataDir: string }
    kernel: { get(key: string): KernelSession | undefined }
  }
  close(): Promise<void>
}

const load = <T>(...path: string[]) => import(pathToFileURL(join(PACKAGES, ...path)).href) as Promise<T>

const STAGE_MS = Number(process.env.CR_STAGE_MS ?? 900_000)
/** Bounds one host call, so that a call that never answers is reported by name instead of hanging the run. */
async function stage<T>(name: string, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const started = Date.now()
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} did not finish in ${STAGE_MS / 1000}s`)), STAGE_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (process.env.CR_DEBUG) console.error(`  [driver] ${name} ${Date.now() - started}ms`)
  }
}

/** An error with the code and data a JSON-RPC refusal carries (never a credential: these are host refusals). */
export function describeError(e: unknown): string {
  const data = (e as { data?: unknown } | null)?.data
  const message = e instanceof Error ? e.message : String(e)
  return `${message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`.slice(0, 400)
}

function realDriver(booted: Booted, h: Home, cfg: RunConfig, opened: Set<string>, closers: (() => Promise<void>)[]): Driver {
  const wrap = async (session: SdkSession): Promise<Sess> => {
    if (!opened.has(session.id)) {
      opened.add(session.id)
      await stage('set model', session.setModel({ slot: 'primary', route: cfg.provider, model: cfg.model }))
      const off = session.onPermissionRequest(async () => ({ verdict: 'allowed-once' }))
      await stage('attach', session.attach({ filter: { acpUpdates: false } }))
      closers.push(async () => {
        off()
        await booted.host?.kernel.get(session.id)?.close().catch(() => undefined)
        await session.detach().catch(() => undefined)
      })
    }
    return {
      id: session.id,
      prompt: async (text, signal) => (await session.prompt(text, { signal, unattended: true })).reason,
      compact: async (signal) => {
        const before = (await readLedger(h.data, session.id)).at(-1)?.seq ?? 0
        try {
          return { state: (await session.compactDetailed()).state }
        } catch (e) {
          if (!/timed out/i.test(e instanceof Error ? e.message : String(e))) throw e
        }
        // The client's request timeout (30 s) is shorter than a real compaction of a long history; the
        // command keeps running in the host. The ledger says when it ended and how.
        for (;;) {
          const rows = (await readLedger(h.data, session.id)).filter((r) => r.seq > before)
          const failed = rows.find((r) => r.type === 'x/core/compaction-failed')
          if (failed) return { state: `failed: ${String(dataOf(failed).reason ?? '')}`.slice(0, 200) }
          if (rows.some((r) => r.type === 'x/core/compaction-end')) return { state: 'completed' }
          if (signal.aborted) throw new Error('the compaction did not end in time')
          await new Promise((wake) => setTimeout(wake, 2000))
        }
      },
    }
  }
  return {
    kind: 'real',
    create: async (key, cwd) => {
      if (cwd) await booted.client.workspace.add(cwd)
      return wrap(await stage('session/new', booted.client.createSession({ cwd: cwd ?? h.workspace, sessionKey: key, preset: 'standard', permission: 'full-access' })))
    },
    load: async (id, cwd) => {
      if (cwd) await booted.client.workspace.add(cwd)
      try {
        return await wrap(await stage('session/load', booted.client.session.load(id, { cwd: cwd ?? h.workspace, history: 'none' })))
      } catch (e) {
        throw new Error(describeError(e))
      }
    },
    fork: async (parent, at) => wrap(await stage('fork', booted.client.session.fork(parent, at, { cwd: h.workspace }))),
  }
}

type Table = {
  run(sql: string, params: unknown[]): unknown
  exec(sql: string): unknown
  get<T>(sql: string, params?: unknown[]): T
  all<T>(sql: string, params?: unknown[]): T[]
  transaction<T>(fn: () => T): T
}
type Storage = { tables(owner: string): { table(name: string): Table }; close(): Promise<void> }
/** packages/cli/src/boot/local.ts `daemonTable`, unchanged. */
function daemonTable(storage: Storage, name: string) {
  const table = storage.tables('@agnes/daemon').table(name)
  return Object.freeze({
    exec(sql: string, params: unknown[] = []) {
      if (params.length) table.run(sql, params)
      else table.exec(sql)
    },
    get: <T>(sql: string, params: unknown[] = []) => table.get<T>(sql, params),
    all: <T>(sql: string, params: unknown[] = []) => table.all<T>(sql, params),
    transaction: <T>(fn: () => T) => table.transaction(fn),
  })
}

export type Owners = {
  bindNew(sessionId: string, principalId: string): boolean
  activateNew(sessionId: string, principalId: string): boolean
  inherit(parent: string, child: string, principalId: string, boundarySeq: number): boolean
  activateFork(parent: string, child: string, principalId: string, boundarySeq: number): boolean
}

async function pinnedDriver(booted: Booted, h: Home, cfg: RunConfig, closers: (() => Promise<void>)[]): Promise<Driver> {
  const host = booted.host
  if (!host) throw new Error('the embedded host is not exposed')
  const { HostedSessions, SharedSessionChannel } = await load<{
    HostedSessions: new (options: object) => { open(frame: object): Promise<unknown>; closeAll(): Promise<void> }
    SharedSessionChannel: new (send: () => undefined) => object
  }>('worker-runtime', 'src', 'index.ts')
  const { selectSessionModel } = await load<{ selectSessionModel(host: unknown, session: unknown, sel: object): Promise<unknown> }>(
    'worker-runtime',
    'src',
    'model-selection.ts',
  )
  const { SessionPrincipalOwnershipIndex } = await load<{ SessionPrincipalOwnershipIndex: new (table: object) => Owners }>(
    'daemon-foundation',
    'src',
    'storage',
    'session-ownership.ts',
  )
  const { WorkspaceBindingIndex } = await load<{
    WorkspaceBindingIndex: new (table: object) => { putIfAbsent(row: object): Record<string, unknown> }
  }>('daemon-foundation', 'src', 'storage', 'workspaces.ts')
  const { createSqliteStorage, configureContextQuota } = (await hostModule()) as unknown as {
    createSqliteStorage(options: { file: string; tablesDir: string }): Storage
    configureContextQuota(dir: string, maxConcurrent?: number): void
  }
  // The supervised daemon configures the context transport quota at start
  // (packages/daemon/src/supervisor/runtime.ts:133); the standalone host does not, and a context pipeline
  // session cannot send without it. Same call, same default as the product's test fixture.
  configureContextQuota(h.data, 2)
  const { sha256Hex } = await load<{ sha256Hex(text: string): string }>('protocol', 'src', 'index.ts')
  const storage = createSqliteStorage({ file: join(h.data, 'sessions.db'), tablesDir: join(h.data, 'tables') })
  const owners = new SessionPrincipalOwnershipIndex(daemonTable(storage, 'session_principal_ownership'))
  const bindings = new WorkspaceBindingIndex(daemonTable(storage, 'workspace_bindings'))
  const worker = new HostedSessions({
    host,
    contextPipeline: PINS,
    workerGeneration: 1,
    workspaceRoot: h.workspace,
    send: () => undefined,
    channel: new SharedSessionChannel(() => undefined),
  })
  closers.push(async () => {
    await worker.closeAll().catch(() => undefined)
    await storage.close().catch(() => undefined)
  })
  const selected = new Set<string>()
  let blockers: Record<string, unknown> | undefined
  const open = async (key: string, parent?: { key: string; boundarySeq: number }, cwd = h.workspace): Promise<Sess> => {
    // An existing binding row wins (putIfAbsent), so a reopened or forked session keeps its workspace.
    const binding = { ...bindings.putIfAbsent({ sessionKey: key, workspaceId: sha256Hex(cwd), revision: 1, canonicalRoot: cwd }), version: 1 }
    await worker.open({
      kind: 'session.open',
      requestId: `open-${randomUUID()}`,
      sessionKey: key,
      params: { binding, preset: 'standard', permission: 'full-access', ...(parent ? { parent } : {}) },
    })
    const s = host.kernel.get(key)
    if (!s) throw new Error(`the kernel does not hold ${key}`)
    if (!s.d.log.contextIdentity) throw new Error(`${key} did not open as a context pipeline (format 2) session`)
    s.d.contextRecall = true
    if (!blockers) {
      // What `checkProjectionHooks` (packages/core/src/execution/turn/compaction-projection.ts:116-126) looks
      // at before a structured compaction may preview the primary request. Recorded once, as evidence.
      const probe = s as unknown as {
        hooks?: { hasRequestTransform?: () => boolean; refreshContext?: unknown }
        d: { operations?: { id?: string; name?: string; slot?: string; contribute?: unknown; replay?: string }[] }
        currentRuntimePromptPreloader?: () => unknown
        loopEvents?: { hasHandlers?: (name: string) => boolean }
        turn?: { preload?: unknown }
      }
      const safe = <T>(read: () => T): T | string => {
        try {
          return read()
        } catch (e) {
          return `error: ${e instanceof Error ? e.message : String(e)}`.slice(0, 120)
        }
      }
      blockers = {
        hasRequestTransform: safe(() => probe.hooks?.hasRequestTransform?.() ?? 'not implemented'),
        refreshContext: safe(() => Boolean(probe.hooks?.refreshContext)),
        effectfulOperations: safe(() => (probe.d.operations ?? []).filter((o) => o.slot === 'before-inference' || (o.contribute && o.replay !== 'safe')).map((o) => `${o.id ?? o.name ?? '?'}:${o.slot ?? ''}`)),
        runtimePromptPreloader: safe(() => Boolean(probe.currentRuntimePromptPreloader?.())),
        beforeModelRequestHandlers: safe(() => probe.loopEvents?.hasHandlers?.('before_model_request') ?? 'not implemented'),
      }
      console.error(`  [pinned] projection preconditions: ${JSON.stringify(blockers)}`)
    }
    if (!selected.has(key)) {
      selected.add(key)
      await selectSessionModel(host, s, { slot: 'primary', route: cfg.provider, model: cfg.model })
    }
    const actor = { ...s.d.actor, attrs: { ...s.d.actor.attrs, interaction: 'unattended' } }
    return {
      id: key,
      prompt: async (text, signal) => {
        await s.enqueue('next-turn', { content: [{ type: 'text', text }], actor })
        const outcome = await s.run({ until: 'turn-end', signal })
        if (outcome.error) throw new Error(`${outcome.error.code ?? 'error'}: ${outcome.error.message ?? ''}`)
        return outcome.reason
      },
      compact: async (signal) => {
        const marker = await s.requestCompaction({ actor: s.d.actor, admissionId: randomUUID() })
        const outcome = await s.run({ until: 'turn-end', signal })
        // The run returns normally when the product gives a compaction up; the ledger says what happened.
        const after = (await readLedger(h.data, key)).filter((r) => r.seq >= marker)
        const failed = after.find((r) => r.type === 'x/core/compaction-failed')
        if (failed) return { state: `failed: ${String(dataOf(failed).reason ?? '')}`.slice(0, 200) }
        return { state: outcome.error ? `failed:${outcome.error.code}` : outcome.lastSeq >= marker ? 'completed' : 'unknown' }
      },
    }
  }
  return {
    kind: 'pinned',
    create: async (key, cwd) => {
      if (cwd) await booted.client.workspace.add(cwd)
      if (!(owners.bindNew(key, PRINCIPAL) && owners.activateNew(key, PRINCIPAL))) throw new Error(`ownership of ${key} was not recorded`)
      return open(key, undefined, cwd)
    },
    load: (id, cwd) => open(id, undefined, cwd),
    fork: async (parent, at) => {
      const child = `agnes:fork:${randomUUID()}`
      if (!(owners.inherit(parent, child, PRINCIPAL, at) && owners.activateFork(parent, child, PRINCIPAL, at)))
        throw new Error(`fork ownership of ${child} was not recorded`)
      return open(child, { key: parent, boundarySeq: at })
    },
  }
}

/** Boots the embedded host of a home, hands `use` a driver, and always closes sessions and host. */
export async function withDriver<T>(h: Home, cfg: RunConfig, kind: 'real' | 'pinned', use: (driver: Driver) => Promise<T>): Promise<T> {
  const { bootLocal } = await load<{ bootLocal(args: unknown, deps: object): Promise<Booted> }>('cli', 'src', 'boot', 'local.ts')
  const { parseArgs: cliArgs } = await load<{ parseArgs(argv: string[]): unknown }>('cli', 'src', 'args.ts')
  const agnesVersion = (JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8')) as { version: string }).version
  const saved = process.env.AGH_HOME
  process.env.AGH_HOME = h.home
  const closers: (() => Promise<void>)[] = []
  try {
    const booted = await stage(
      'boot',
      bootLocal(cliArgs(['--profile', PROFILE, '--cwd', h.workspace, '--standalone', '--preset', 'standard', '--permission', 'full-access']), {
        env: process.env,
        home: h.home,
        cwd: h.workspace,
        agnesVersion,
        // CR_HOST_LOG=<regex>: print the host's own log lines that match (diagnosis only; default: discarded).
        log: process.env.CR_HOST_LOG
          ? (...line: unknown[]) => {
              const text = line.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
              if (new RegExp(process.env.CR_HOST_LOG as string, 'i').test(text)) console.error(`  [host] ${text.slice(0, 600)}`)
            }
          : () => {},
        // The extension loader transpiles the product's packages on every host start and keeps the result
        // under the home's cache directory (packages/cli/src/boot/local.ts:167). Homes here live for one run,
        // so a start would always be cold; `transpileCacheDir` is the entry's own option for sharing it.
        ...(process.env.CR_TRANSPILE_CACHE ? { transpileCacheDir: process.env.CR_TRANSPILE_CACHE } : {}),
      }),
    )
    try {
      if (booted.host?.profile.dataDir !== h.data) throw new Error(`the host does not use ${h.data}`)
      await stage('workspace.add', booted.client.workspace.add(h.workspace))
      const driver = kind === 'real' ? realDriver(booted, h, cfg, new Set(), closers) : await pinnedDriver(booted, h, cfg, closers)
      return await use(driver)
    } finally {
      for (const close of closers.reverse()) await stage('close session', close()).catch(() => undefined)
      await stage('close host', booted.close()).catch(() => undefined)
    }
  } finally {
    if (saved === undefined) delete process.env.AGH_HOME
    else process.env.AGH_HOME = saved
    rmSync((await hostModule()).cacheDir(h.home), { recursive: true, force: true })
  }
}

export async function readLedger(data: string, sessionId: string): Promise<LedgerRow[]> {
  const launch = await import('../../rsi-eval/agh/launch.js')
  return launch.readLedger(data, sessionId)
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Record<string, unknown> => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}
export const dataOf = (row: LedgerRow): Record<string, unknown> => (isObj(row.data) ? row.data : {})
export const mainLane = (rows: LedgerRow[]) => rows.filter((r) => r.lane === null || r.lane === '' || r.lane === 'main')
