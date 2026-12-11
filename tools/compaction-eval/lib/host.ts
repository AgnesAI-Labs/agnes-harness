// Boots one isolated AGH home per run (embedded Host through `bootLocal --standalone`, as
// tools/knowledge-eval does) and opens the session in one of two ways:
//
//   entry "sdk"    - the shipped entry: `client.createSession` of the SDK. This is what a user gets. On the
//                    tester branch every session opened this way has contextPipeline pins all `legacy`.
//   entry "hosted" - the product's own `HostedSessions` class (packages/worker-runtime) constructed with the
//                    `contextPipeline` option, the way packages/daemon/test/context-host-slice.test.ts does.
//                    No shipped entry passes that option (packages/worker-runtime/src/main.ts builds
//                    HostedSessions without it), so this arm is NOT reachable by users; it exists to measure
//                    the structured (sync / async) compaction code that is otherwise dark.
//
// No product code is changed. Compaction thresholds are moved only through the deployment's model record
// (`contextWindow` in the profile route), which the product reads as the model capacity.
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { type Prices, sha256 } from './common.js'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REPO = resolve(HERE, '..', '..', '..')
const CLI = join(REPO, 'packages', 'cli')
export const PROFILE = 'local-dev'
const SECRET_REF = 'secret://compaction-eval/key'
const SECRET_ENV = 'AGNES_SECRET_COMPACTION_EVAL_KEY'

/**
 * Source-mode shim for checkouts whose hook sentinel is module-local (develop 94e65de5c,
 * packages/core/src/hooks/engine.ts:21: `HOOK_UNHANDLED = Symbol('agnes.hook-unhandled')`).
 * Run from TypeScript sources, the package loader evaluates @agnes/base against its own copy of that
 * module, so the hooks-runner's "not handled" answer to `before_compact` is a different symbol, reads as
 * an invalid return, and every compaction is rejected ("hook rejected transformation"). The built CLI has
 * one copy and compacts normally (cli-diag.ts shows it), and the tester branch fixed the source at
 * packages/core/src/hooks/engine.ts:26 with `Symbol.for('agnes.hook-unhandled')`. The shim gives the
 * source-mode run the same single identity; no product file is touched. KIT_NO_SHIM=1 turns it off to
 * reproduce the failure.
 */
export function installSourceModeShim(): boolean {
  if (process.env.KIT_NO_SHIM === '1') return false
  let engine = ''
  try {
    engine = readFileSync(join(REPO, 'packages', 'core', 'src', 'hooks', 'engine.ts'), 'utf8')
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
export const SOURCE_MODE_SHIM = installSourceModeShim()

export type RunConfig = {
  provider: string
  api: string
  upstream: string
  model: string
  keyEnv: string
  prices: Prices
  proxyPort: number
  contextWindow: number
  maxOutputTokens: number
}
export type Pins = {
  assembly: 'legacy' | 'layered'
  results: 'legacy' | 'typed'
  summary: 'legacy' | 'structured-sync' | 'structured-async'
  refs: 'legacy' | 'scoped-v1'
}
export type LedgerRow = {
  seq: number
  ts: string
  type: string
  lane: string | null
  origin: string | null
  data: Record<string, unknown> | null
}

export function profileDocument(
  cfg: RunConfig,
  baseUrl: string,
  contextWindow: number,
  maxTokens = cfg.maxOutputTokens,
): object {
  return {
    name: PROFILE,
    adapters: { secrets: { kind: 'env' } },
    // Diagnostic only (probe.ts): a deployment credits rate; the acceptance runs never set it.
    ...(process.env.KIT_CREDITS_PER_USD ? { limits: { 'cost.credits_per_usd': Number(process.env.KIT_CREDITS_PER_USD) } } : {}),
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
              contextWindow,
              maxTokens,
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

export function readLedger(dataDir: string, sessionKey: string): LedgerRow[] {
  const file = join(dataDir, 'sessions.db')
  if (!existsSync(file)) return []
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db
      .prepare(
        `SELECT seq, ts, type, CAST(lane AS TEXT) AS lane, origin, data FROM events
         WHERE session_key = ? ORDER BY seq ASC`,
      )
      .all(sessionKey) as { seq: number; ts: string; type: string; lane: unknown; origin: unknown; data: unknown }[]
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

export type TurnOutcome = { reason: string; error?: string; ms: number }
export interface Driver {
  readonly id: string
  readonly entry: 'sdk' | 'hosted'
  /** Runs one full turn. */
  prompt(text: string, timeoutMs: number): Promise<TurnOutcome>
  /** Sends a message while a turn is running (the product's steer input). */
  steer(text: string): Promise<unknown>
  /** Durable user cancel of the running turn. */
  cancel(): Promise<unknown>
  /** Manual compaction request. */
  compact(): Promise<unknown>
  /** The session context budget (the product's per-session setting); null resets it to the model capacity. */
  setWindow(contextWindow: number | null): Promise<unknown>
  close(): Promise<void>
}

type SdkSession = {
  id: string
  setModel(input: { slot: 'primary'; route: string; model: string; contextWindow?: number | null }): Promise<unknown>
  onPermissionRequest(handler: () => Promise<{ verdict: 'allowed-once' }>): () => void
  attach(options: { filter: { acpUpdates: boolean } }): Promise<unknown>
  prompt(text: string, options: { signal: AbortSignal; unattended: boolean }): Promise<{ reason: string }>
  steer(text: string, options?: { unattended?: boolean }): Promise<unknown>
  cancel(): Promise<void>
  compact(instructions?: string): Promise<unknown>
  detach(): Promise<unknown>
}
type CoreSession = {
  key: string
  d: { actor: unknown }
  close(): Promise<void>
}
type Booted = {
  client: {
    workspace: { add(path: string): Promise<unknown> }
    createSession(options: { cwd: string; sessionKey: string; preset: string; permission: string }): Promise<SdkSession>
  }
  host?: {
    profile: { dataDir: string }
    kernel: { get(key: string): CoreSession | undefined }
  }
  close(): Promise<void>
}

export type BootedHost = {
  booted: Booted
  dataDir: string
  home: string
  workspace: string
  cfg: RunConfig
  open(entry: 'sdk' | 'hosted', sessionKey: string, pins?: Pins, preset?: string): Promise<Driver>
  close(): Promise<void>
}

type HostModule = {
  initializeHomeLocked(home: string, profile: string): Promise<unknown>
  dataDir(home: string): string
  configureContextQuota?(dir: string, maxConcurrent?: number): void
}
export const SECRET_ENV_NAME = SECRET_ENV
/** A fresh AGH home whose only route points at the proxy. Also used alone for the real-CLI diagnostic. */
export async function prepareHome(input: {
  home: string
  workspace: string
  cfg: RunConfig
  baseUrl: string
  contextWindow: number
  maxTokens?: number
}): Promise<{ hostModule: HostModule; dataDir: string }> {
  const { home, workspace, cfg } = input
  if (existsSync(home)) throw new Error(`the run home ${home} already exists`)
  mkdirSync(workspace, { recursive: true })
  const hostModule = (await import('@agnes/host')) as unknown as HostModule
  await hostModule.initializeHomeLocked(home, PROFILE)
  const profileDir = join(home, 'profiles', PROFILE)
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  writeFileSync(
    join(profileDir, 'profile.yaml'),
    `${JSON.stringify(profileDocument(cfg, input.baseUrl, input.contextWindow, input.maxTokens), null, 2)}\n`,
  )
  return { hostModule, dataDir: hostModule.dataDir(home) }
}

/** A fresh home, the profile with one route pointing at the proxy, and the embedded Host. */
export async function bootHost(input: {
  home: string
  workspace: string
  cfg: RunConfig
  baseUrl: string
  contextWindow: number
  maxTokens?: number
}): Promise<BootedHost> {
  const { home, workspace, cfg } = input
  const { hostModule, dataDir } = await prepareHome(input)
  const { bootLocal } = (await import(pathToFileURL(join(CLI, 'src', 'boot', 'local.ts')).href)) as {
    bootLocal(args: unknown, deps: object): Promise<Booted>
  }
  const { parseArgs } = (await import(pathToFileURL(join(CLI, 'src', 'args.ts')).href)) as {
    parseArgs(argv: string[]): unknown
  }
  const agnesVersion = (JSON.parse(readFileSync(join(CLI, 'package.json'), 'utf8')) as { version: string }).version
  process.env.AGH_HOME = home
  // The real key lives only in the proxy; the product holds a placeholder.
  process.env[SECRET_ENV] = 'compaction-eval-placeholder'
  const booted = await bootLocal(
    parseArgs(['--profile', PROFILE, '--cwd', workspace, '--standalone', '--preset', 'standard', '--permission', 'full-access']),
    {
      env: process.env,
      home,
      cwd: workspace,
      agnesVersion,
      log: (...parts: unknown[]) => {
        try {
          appendFileSync(`${home}.host.log`, `${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`)
        } catch {
          /* logging must not break a run */
        }
      },
    },
  )
  if (booted.host?.profile.dataDir !== dataDir) throw new Error(`the host does not use ${dataDir}`)
  await booted.client.workspace.add(workspace)
  const closers: (() => Promise<void>)[] = []

  async function openSdk(sessionKey: string, preset = 'standard'): Promise<Driver> {
    const session = await booted.client.createSession({
      cwd: workspace,
      sessionKey,
      preset,
      permission: 'full-access',
    })
    await session.setModel({ slot: 'primary', route: cfg.provider, model: cfg.model })
    const offPermission = session.onPermissionRequest(async () => ({ verdict: 'allowed-once' }))
    await session.attach({ filter: { acpUpdates: false } })
    const driver: Driver = {
      id: session.id,
      entry: 'sdk',
      async prompt(text, timeoutMs) {
        const started = Date.now()
        const ac = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          ac.abort('timeout')
        }, timeoutMs)
        try {
          const { reason } = await session.prompt(text, { signal: ac.signal, unattended: true })
          return { reason, ms: Date.now() - started }
        } catch (e) {
          return {
            reason: timedOut ? 'timeout' : 'error',
            error: e instanceof Error ? e.message : String(e),
            ms: Date.now() - started,
          }
        } finally {
          clearTimeout(timer)
        }
      },
      steer: (text) => session.steer(text, { unattended: true }),
      cancel: () => session.cancel(),
      compact: () => session.compact(),
      setWindow: (contextWindow) =>
        session.setModel({ slot: 'primary', route: cfg.provider, model: cfg.model, contextWindow }),
      async close() {
        offPermission()
        await booted.host?.kernel
          .get(session.id)
          ?.close()
          .catch(() => undefined)
        await session.detach().catch(() => undefined)
      },
    }
    closers.push(() => driver.close())
    return driver
  }

  async function openHosted(sessionKey: string, pins: Pins, preset = 'standard'): Promise<Driver> {
    // The package's index does not export these two classes; the daemon test imports the source files too.
    const WR = join(REPO, 'packages', 'worker-runtime', 'src')
    const runtime = {
      ...((await import(pathToFileURL(join(WR, 'hosted-sessions.ts')).href)) as {
        HostedSessions: new (options: Record<string, unknown>) => {
          open(frame: Record<string, unknown>): Promise<unknown>
          dispatch(frame: Record<string, unknown>): Promise<unknown>
          closeAll(): Promise<void>
        }
      }),
      ...((await import(pathToFileURL(join(WR, 'shared-session-channel.ts')).href)) as {
        SharedSessionChannel: new (send: () => void) => unknown
      }),
    }
    hostModule.configureContextQuota?.(dataDir, 2)
    const root = realpathSync(workspace)
    const worker = new runtime.HostedSessions({
      host: booted.host,
      contextPipeline: pins,
      workerGeneration: 1,
      workspaceRoot: root,
      send: () => undefined,
      channel: new runtime.SharedSessionChannel(() => undefined),
    })
    // The pinned pipeline reads history through the daemon's ownership and workspace-binding tables
    // (packages/host/src/runtime/sessions/context-bindings.ts). A daemon writes these rows when it
    // creates a session; here the same product classes write them, as the daemon test fixture does.
    const DF = join(REPO, 'packages', 'daemon-foundation', 'src', 'storage')
    const { SessionPrincipalOwnershipIndex } = (await import(pathToFileURL(join(DF, 'session-ownership.ts')).href)) as {
      SessionPrincipalOwnershipIndex: new (table: unknown) => {
        bindNew(key: string, principal: string): boolean
        activateNew(key: string, principal: string): boolean
      }
    }
    const { WorkspaceBindingIndex } = (await import(pathToFileURL(join(DF, 'workspaces.ts')).href)) as {
      WorkspaceBindingIndex: new (table: unknown) => {
        putIfAbsent(row: Record<string, unknown>): Record<string, unknown>
      }
    }
    type HostTable = {
      run(sql: string, params: unknown[]): unknown
      exec(sql: string): unknown
      get<T>(sql: string, params?: unknown[]): T
      all<T>(sql: string, params?: unknown[]): T[]
      transaction<T>(fn: () => T): T
    }
    const storage = (booted.host as unknown as { kernel: { o: { storage: { tables(owner: string): { table(name: string): HostTable } } } } })
      .kernel.o.storage
    const store = storage.tables('@agnes/daemon')
    // Same shape as adaptHostTables in packages/daemon/src/supervisor/storage-adapters.ts.
    const handle = (name: string) => {
      const table = store.table(name)
      return {
        exec(sql: string, params: unknown[] = []) {
          if (params.length) table.run(sql, params)
          else table.exec(sql)
        },
        get: <T>(sql: string, params: unknown[] = []) => table.get<T>(sql, params),
        all: <T>(sql: string, params: unknown[] = []) => table.all<T>(sql, params),
        transaction: <T>(fn: () => T) => table.transaction(fn),
      }
    }
    const owners = new SessionPrincipalOwnershipIndex(handle('session_principal_ownership'))
    const workspaces = new WorkspaceBindingIndex(handle('workspace_bindings'))
    const row = workspaces.putIfAbsent({ sessionKey, workspaceId: sha256(root), revision: 1, canonicalRoot: root })
    if (!(owners.bindNew(sessionKey, 'compaction-eval') && owners.activateNew(sessionKey, 'compaction-eval')))
      throw new Error('session ownership rows were not written')
    const binding = { ...row, version: 1 }
    await worker.open({
      kind: 'session.open',
      requestId: `open-${sessionKey}`,
      sessionKey,
      params: { binding, preset, permission: 'full-access' },
    })
    const core = booted.host?.kernel.get(sessionKey)
    if (!core) throw new Error('hosted session did not open')
    const actor = core.d.actor
    let n = 0
    const command = (method: string, params: Record<string, unknown>) =>
      worker.dispatch({ kind: 'command', requestId: `c${++n}-${randomUUID()}`, sessionKey, method, params })
    await command('setModel', { sel: { slot: 'primary', route: cfg.provider, model: cfg.model } })
    let activeRun: string | undefined
    const driver: Driver = {
      id: sessionKey,
      entry: 'hosted',
      async prompt(text, timeoutMs) {
        const started = Date.now()
        const runId = randomUUID()
        activeRun = runId
        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          void command('abort', { runId }).catch(() => undefined)
        }, timeoutMs)
        try {
          await command('enqueue', {
            target: 'next-turn',
            msg: { content: [{ type: 'text', text }], actor, kind: 'prompt', admissionId: sha256(randomUUID()) },
          })
          const outcome = (await command('run', { runId, until: 'turn-end' })) as {
            reason: string
            error?: { code?: string; message?: string }
          }
          return {
            reason: timedOut ? 'timeout' : outcome.reason,
            ...(outcome.error ? { error: `${outcome.error.code ?? ''} ${outcome.error.message ?? ''}`.trim() } : {}),
            ms: Date.now() - started,
          }
        } catch (e) {
          return {
            reason: timedOut ? 'timeout' : 'error',
            error: e instanceof Error ? e.message : String(e),
            ms: Date.now() - started,
          }
        } finally {
          clearTimeout(timer)
          activeRun = undefined
        }
      },
      steer: (text) =>
        command('enqueue', {
          target: 'next-step',
          msg: { content: [{ type: 'text', text }], actor, kind: 'steer', admissionId: sha256(randomUUID()) },
        }),
      cancel: async () => {
        const out = await command('control', { action: 'cancel', actor, admissionId: sha256(randomUUID()) }).catch(
          (e) => `control-cancel refused: ${e instanceof Error ? e.message : String(e)}`,
        )
        if (activeRun) await command('abort', { runId: activeRun }).catch(() => undefined)
        return out
      },
      compact: () => command('manualCompact', { actor, admissionId: sha256(randomUUID()) }),
      setWindow: (contextWindow) =>
        command('setModel', { sel: { slot: 'primary', route: cfg.provider, model: cfg.model, contextWindow } }),
      async close() {
        await worker.closeAll().catch(() => undefined)
      },
    }
    closers.push(() => driver.close())
    return driver
  }

  return {
    booted,
    dataDir,
    home,
    workspace,
    cfg,
    open: (entry, sessionKey, pins, preset) => {
      if (entry === 'sdk') return openSdk(sessionKey, preset)
      if (!pins) throw new Error('the hosted entry needs pins')
      return openHosted(sessionKey, pins, preset)
    },
    async close() {
      for (const close of closers.splice(0).reverse()) await close().catch(() => undefined)
      await booted.close().catch(() => undefined)
    },
  }
}

// ------------------------------------------------------------------ ledger evidence

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
export function textFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Record<string, unknown> => isObj(b) && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
}

export type CompactionRecord = {
  beginSeq: number
  endSeq: number | null
  range: unknown
  tokensBefore: number | null
  tokensAfter: number | null
  /** The replacement message that now stands for the compacted range. */
  summaryText: string
  summarySeq: number | null
  sourceEventSeqs: number[]
  structured: boolean
  ticketId: string | null
  refCount: number
  failed: boolean
}

/** What the ledger says about compaction: every begin/replace/end, failures, takeovers, ticket audits. */
export function compactionEvidence(rows: LedgerRow[]) {
  const records: CompactionRecord[] = []
  const other: { seq: number; ts: string; type: string; data: unknown }[] = []
  let open: CompactionRecord | undefined
  for (const row of rows) {
    const d = row.data ?? {}
    if (row.type === 'x/core/compaction-begin') {
      open = {
        beginSeq: row.seq,
        endSeq: null,
        range: d.range ?? null,
        tokensBefore: typeof d.tokensBefore === 'number' ? d.tokensBefore : null,
        tokensAfter: null,
        summaryText: '',
        summarySeq: null,
        sourceEventSeqs: [],
        structured: false,
        ticketId: null,
        refCount: 0,
        failed: false,
      }
      records.push(open)
    } else if (row.type === 'x/core/compaction-end') {
      if (open) {
        open.endSeq = row.seq
        if (typeof d.tokensAfter === 'number') open.tokensAfter = d.tokensAfter
        if (typeof d.tokensBefore === 'number' && open.tokensBefore === null) open.tokensBefore = d.tokensBefore
      }
      other.push({ seq: row.seq, ts: row.ts, type: row.type, data: d })
      open = undefined
    } else if (open && row.type === 'assistant/message') {
      const raw = row as unknown as { surfaceOp?: unknown }
      void raw
      open.summaryText = textFromBlocks(d.content)
      open.summarySeq = row.seq
    } else if (open && row.type === 'x/core/context-summary') {
      open.structured = true
      open.ticketId = typeof d.ticketId === 'string' ? d.ticketId : null
      const summary = isObj(d.summary) ? d.summary : {}
      if (Array.isArray(summary.refTable)) open.refCount = summary.refTable.length
      other.push({ seq: row.seq, ts: row.ts, type: row.type, data: d })
    } else if (
      row.type.startsWith('x/core/compaction') ||
      row.type.startsWith('x/core/context-') ||
      row.type === 'x/core/overflow-resend' ||
      row.type.includes('ticket')
    ) {
      if (row.type === 'x/core/compaction-failed' && open) open.failed = true
      other.push({ seq: row.seq, ts: row.ts, type: row.type, data: d })
    }
  }
  return { records, other }
}

export type TurnSummary = {
  texts: string[]
  answer: string
  calls: { name: string; args: unknown; isError?: boolean; preview?: string }[]
  endReasons: string[]
  errors: unknown[]
  notices: string[]
}

/** The main lane after `fromSeq`: assistant texts, tool calls, turn ends, runtime notices. */
export function summarizeLedger(rows: LedgerRow[], fromSeq = 0): TurnSummary {
  const main = rows.filter((r) => (r.lane === null || r.lane === '' || r.lane === 'main') && r.seq > fromSeq)
  const texts: string[] = []
  const textAt = new Map<number, string>()
  const calls: TurnSummary['calls'] = []
  const byId = new Map<string, TurnSummary['calls'][number]>()
  const endReasons: string[] = []
  const errors: unknown[] = []
  const notices: string[] = []
  let lastAssistantSeq: number | undefined
  let inCompaction = false
  for (const row of main) {
    const d = row.data ?? {}
    if (row.type === 'x/core/compaction-begin') inCompaction = true
    else if (row.type === 'x/core/compaction-end') inCompaction = false
    else if (row.type === 'assistant/message') {
      const text = textFromBlocks(d.content)
      if (text.trim() && !inCompaction) {
        texts.push(text)
        textAt.set(row.seq, text)
      }
    } else if (row.type === 'tool/call') {
      const call = { name: String(d.name ?? ''), args: d.args ?? {} } as TurnSummary['calls'][number]
      calls.push(call)
      if (typeof d.toolUseId === 'string') byId.set(d.toolUseId, call)
    } else if (row.type === 'tool/result') {
      const call = typeof d.toolUseId === 'string' ? byId.get(d.toolUseId) : undefined
      if (call) {
        call.isError = Boolean(d.isError)
        call.preview = textFromBlocks(d.content).slice(0, 300)
      }
    } else if (row.type === 'turn/end') {
      endReasons.push(String(d.reason ?? 'unknown'))
      if (d.error) errors.push(d.error)
      if (typeof d.lastAssistantSeq === 'number') lastAssistantSeq = d.lastAssistantSeq
    } else if (row.type === 'user/message' && d.kind === 'runtime_context') {
      notices.push(textFromBlocks(d.content))
    }
  }
  const named = lastAssistantSeq === undefined ? undefined : textAt.get(lastAssistantSeq)
  return { texts, answer: named ?? texts.at(-1) ?? '', calls, endReasons, errors, notices }
}
