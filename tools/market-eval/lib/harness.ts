// Per-run context: one test root, its daemon, its sessions, and the evidence a scenario collects
// (CLI steps, turns with their tool calls, checks). Pattern of tools/plugin-eval/harness.ts.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readLedger } from '../../rsi-eval/agh/launch.ts'
import { infraFromLedger } from '../../rsi-eval/infra.ts'
import { type CliResult, KIT, type ModelMode, PROFILE, Root, type RootOptions, uuid } from './root.ts'

export type Step = { name: string; code?: number; ms?: number; stdout?: string; stderr?: string; note?: string; gaveUp?: boolean }
export type Call = { name: string; args: unknown; isError?: boolean; preview?: string }
export type Turn = {
  label: string
  session: string
  ok: boolean
  reason?: string
  error?: string
  ms: number
  calls: Call[]
  answer: string
  infra?: string
  /** scriptedMcpCall only: the outcome of the preceding tool_describe call. */
  describe?: { isError: boolean; preview: string } | null
}
export type Check = { name: string; expected: unknown; actual: unknown; ok: boolean; counter?: string }

type SdkSession = {
  id: string
  prompt(text: string, opts: { signal?: AbortSignal; unattended?: boolean }): Promise<{ reason: string }>
  tools(): Promise<{ tools: { name: string; description?: string }[] }>
  setModel(input: { slot: 'primary'; route: string; model: string }): Promise<unknown>
}
type Json = Record<string, unknown>
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})

export class InfraError extends Error {}

export function errorText(error: unknown): string {
  const e = error as { message?: string; data?: { code?: string; reason?: string } }
  const code = e?.data?.code ? `${e.data.code} ` : ''
  return `${code}${String(e?.message ?? error)}`.slice(0, 600)
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((b): b is Json => obj(b).type === 'text' && typeof obj(b).text === 'string')
    .map((b) => b.text as string)
    .join('')
}

/** Main-lane texts, tool calls with a result preview, and the end reason of the last turn. */
export function summarizeLedger(rows: { type: string; lane?: string | null; seq: number; data: unknown }[]) {
  const main = rows.filter((r) => r.lane === null || r.lane === undefined || r.lane === '' || r.lane === 'main')
  const texts: string[] = []
  const textAt = new Map<number, string>()
  const calls: Call[] = []
  const byId = new Map<string, Call>()
  let endReason = 'none'
  let lastAssistantSeq: number | undefined
  for (const row of main) {
    const d = obj(row.data)
    if (row.type === 'assistant/message') {
      const text = textOf(d.content)
      if (text.trim()) {
        texts.push(text)
        textAt.set(row.seq, text)
      }
    } else if (row.type === 'tool/call') {
      const call: Call = { name: String(d.name ?? ''), args: d.args ?? {} }
      calls.push(call)
      if (typeof d.toolUseId === 'string') byId.set(d.toolUseId, call)
    } else if (row.type === 'tool/result') {
      const call = typeof d.toolUseId === 'string' ? byId.get(d.toolUseId) : undefined
      if (call) {
        call.isError = Boolean(d.isError)
        call.preview = textOf(d.content).slice(0, 500)
      }
    } else if (row.type === 'turn/end') {
      endReason = String(d.reason ?? 'unknown')
      if (typeof d.lastAssistantSeq === 'number') lastAssistantSeq = d.lastAssistantSeq
    }
  }
  const named = lastAssistantSeq === undefined ? undefined : textAt.get(lastAssistantSeq)
  return { answer: named ?? texts.at(-1) ?? '', texts, calls, endReason }
}

/** Every tool call of a session in ledger order, nested lanes included (a call inside run_code counts). */
export function allCalls(rows: { type: string; lane?: string | null; seq: number; data: unknown }[]): (Call & { lane: string; seq: number })[] {
  const calls: (Call & { lane: string; seq: number })[] = []
  const byId = new Map<string, Call>()
  for (const row of rows) {
    const d = obj(row.data)
    if (row.type === 'tool/call') {
      const call = { name: String(d.name ?? ''), args: d.args ?? {}, lane: String(row.lane ?? 'main') || 'main', seq: row.seq }
      calls.push(call)
      if (typeof d.toolUseId === 'string') byId.set(d.toolUseId, call)
    } else if (row.type === 'tool/result') {
      const call = typeof d.toolUseId === 'string' ? byId.get(d.toolUseId) : undefined
      if (call) {
        call.isError = Boolean(d.isError)
        call.preview = textOf(d.content).slice(0, 500)
      }
    }
  }
  return calls
}

export const STUB_EXECUTABLE = process.env.MARKET_STUB_NODE ?? 'node'

export class Run {
  readonly root: Root
  readonly names = new Map<string, string>()
  readonly sessions = new Map<string, SdkSession>()
  readonly steps: Step[] = []
  readonly turns: Turn[] = []
  readonly checks: Check[] = []
  readonly notes: string[] = []
  /** `daemon start` commands that exceeded the CLI's readiness deadline and were repeated (machine load). */
  slowStarts = 0
  /** Package commands whose CLI wait was abandoned although the operation went on (see `cli`). */
  readonly gaveUp: { name: string; ms: number }[] = []
  readonly infra: string[] = []
  readonly facts: Json = {}
  mode: ModelMode = { kind: 'scripted' }
  /** Sandbox profile of the kit's stub servers (MARKET_STUB_SANDBOX overrides; recorded in meta.json). */
  sandboxProfile = process.env.MARKET_STUB_SANDBOX ?? 'workspace-write'

  constructor(base: string, label: string, userHome: string, options: RootOptions = {}) {
    this.root = new Root(base, label, userHome, options)
  }

  async begin(mode: ModelMode = { kind: 'scripted' }, beforeStart?: () => void | Promise<void>): Promise<void> {
    this.mode = mode
    await this.root.init(mode)
    await beforeStart?.()
    const started = await this.cli('daemon start', ['daemon', 'start'])
    if (started.code !== 0) {
      this.infra.push(`daemon start failed: ${started.stderr.slice(0, 300)}`)
      throw new InfraError('daemon start failed')
    }
    await this.settle()
  }

  sanitize(text: string): string {
    return text.replaceAll(this.root.dir, '<root>').replaceAll(this.root.userHome, '<userhome>')
  }

  async cli(name: string, args: string[], stdin?: string): Promise<CliResult & { cliCode?: number; gaveUp?: boolean }> {
    let result = name.startsWith('daemon start') ? await this.root.start() : await this.root.cli(args, 180_000, stdin)
    // `daemon start` gives up after a fixed 30 s readiness deadline (packages/cli/src/boot/backend.ts).
    // On a loaded shared machine a cold start can take longer, so the same command is repeated (it
    // attaches to the daemon that is still coming up, or starts one). Every slow start is recorded.
    for (let again = 0; again < 2 && name.startsWith('daemon start') && result.code !== 0 && /readiness deadline/.test(result.stderr); again++) {
      this.slowStarts += 1
      this.notes.push(`${name}: not ready within the CLI's 30 s deadline (${result.ms} ms); repeating the command`)
      this.steps.push({ name: `${name} (slow, attempt ${again + 1})`, code: result.code, ms: result.ms, stderr: this.sanitize(result.stderr.trim()).slice(-300), stdout: '' })
      result = await this.root.start()
    }
    if (result.code === 124) this.infra.push(`CLI timed out: ${name}`)
    // The CLI polls a package operation 150 times, 200 ms apart (packages/cli-tui/src/package-admin.ts),
    // then abandons the wait: the operation keeps running, the command prints the generic line below
    // and exits 1. On a loaded machine an operation can take longer than that. Such a command is
    // recorded as it was (real exit code, `gaveUp`), the runner then waits for the daemon to settle, and
    // the caller gets code 0 so that the state checks that follow decide whether the operation worked
    // (`cliCode` keeps the real exit code for checks that expect the command to fail).
    const gaveUp =
      result.code !== 0 &&
      result.ms >= 25_000 &&
      /The request failed\. Inspect its status with agh doctor/.test(result.stderr) &&
      !name.startsWith('daemon')
    this.steps.push({
      name,
      code: result.code,
      ms: result.ms,
      stderr: this.sanitize(result.stderr.trim()).slice(-1500),
      stdout: this.sanitize(result.stdout.trim()).slice(-1200),
      ...(gaveUp ? { gaveUp: true } : {}),
    })
    if (gaveUp) {
      this.gaveUp.push({ name, ms: result.ms })
      this.notes.push(`${name}: the CLI stopped waiting after ${result.ms} ms and exited ${result.code} (generic failure line); waiting for the daemon to settle`)
      await this.settle(180_000)
      return { ...result, code: 0, cliCode: result.code, gaveUp: true }
    }
    return result
  }

  /** Wait until the runtime target is applied (`plugins tree show`: actual && !pending). */
  async settle(timeoutMs = 90_000): Promise<boolean> {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const { json } = await this.root.cliJson<{ actual?: boolean; pending?: boolean }>(['plugins', 'tree', 'show'])
      if (json?.actual === true && json.pending === false) return true
      await new Promise((d) => setTimeout(d, 500))
    }
    this.notes.push(`runtime target not settled after ${timeoutMs} ms`)
    return false
  }

  note(text: string): void {
    this.notes.push(text)
    this.steps.push({ name: 'note', note: text })
  }

  async restart(): Promise<void> {
    await this.root.disconnect()
    this.sessions.clear()
    await this.cli('daemon stop', ['daemon', 'stop'])
    const started = await this.cli('daemon start (restart)', ['daemon', 'start'])
    if (started.code !== 0) {
      this.infra.push(`daemon restart failed: ${started.stderr.slice(0, 300)}`)
      throw new InfraError('daemon restart failed')
    }
    await this.settle()
  }

  // ------------------------------------------------------------------ packages

  async packages(): Promise<Json[]> {
    const { json } = await this.root.cliJson<{ packages: Json[] }>(['plugins', 'status'])
    return json?.packages ?? []
  }

  async status(id: string): Promise<Json | undefined> {
    return (await this.packages()).find((p) => p.id === id)
  }

  async waitStatus(
    id: string,
    accept: (row: Json | undefined) => boolean,
    timeoutMs = 90_000,
  ): Promise<{ row: Json | undefined; ok: boolean; ms: number }> {
    const started = Date.now()
    let row: Json | undefined
    while (Date.now() - started < timeoutMs) {
      row = await this.status(id)
      if (accept(row)) return { row, ok: true, ms: Date.now() - started }
      await new Promise((d) => setTimeout(d, 500))
    }
    return { row, ok: false, ms: Date.now() - started }
  }

  /** The short view of one installed package the checks compare. */
  static view(row: Json | undefined): Json | null {
    if (!row) return null
    const primary = obj(row.primaryStatus)
    return {
      version: row.version,
      desired: row.desired,
      actual: row.actual,
      trusted: row.trusted,
      actualVersion: row.actualVersion ?? null,
      actualReason: row.actualReason ?? null,
      primary: primary.state ? `${String(primary.state)}/${String(primary.reasonCode)}` : null,
      primaryReason: obj(primary.reason).en ?? null,
      blockers: Array.isArray(row.blockers) ? row.blockers.map((b) => obj(b).code) : [],
      source: obj(row.source).type ?? null,
    }
  }

  // ------------------------------------------------------------------ sessions

  async newSession(label: string, options: { preset?: string } = {}): Promise<SdkSession | undefined> {
    try {
      const client = await this.root.connect()
      const session = (await client.session.new({
        cwd: this.root.ws,
        preset: options.preset ?? 'standard',
        permission: 'full-access',
        bundles: [],
      })) as unknown as SdkSession
      if (this.mode.kind === 'real')
        await session.setModel({ slot: 'primary', route: this.mode.cfg.provider, model: this.mode.cfg.model })
      this.names.set(session.id, label)
      this.sessions.set(label, session)
      return session
    } catch (error) {
      this.turns.push({
        label: `${label} open`,
        session: label,
        ok: false,
        error: errorText(error),
        ms: 0,
        calls: [],
        answer: '',
      })
      return undefined
    }
  }

  sessionKey(label: string): string | undefined {
    return [...this.names.entries()].find(([, l]) => l === label)?.[0]
  }

  ledgerRows(label: string): { type: string; lane?: string | null; seq: number; data: unknown }[] {
    const key = this.sessionKey(label)
    if (!key) return []
    try {
      return readLedger(this.root.dataDir(), key) as never
    } catch (error) {
      this.notes.push(`ledger of ${label} unreadable: ${errorText(error)}`)
      return []
    }
  }

  /** Run one turn; the calls reported are the ones this turn added to the session's ledger. */
  async turn(
    label: string,
    sessionLabel: string,
    text: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Turn> {
    const session = this.sessions.get(sessionLabel)
    const started = Date.now()
    const result: Turn = { label, session: sessionLabel, ok: false, ms: 0, calls: [], answer: '' }
    if (!session) {
      result.error = 'no session'
      this.turns.push(result)
      return result
    }
    const before = summarizeLedger(this.ledgerRows(sessionLabel)).calls.length
    try {
      const timeout = AbortSignal.timeout(opts.timeoutMs ?? 120_000)
      const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
      const r = await session.prompt(text, { signal, unattended: true })
      result.reason = r.reason
      result.ok = r.reason === 'completed' || r.reason === 'end_turn'
    } catch (error) {
      result.error = errorText(error)
    }
    const rows = this.ledgerRows(sessionLabel)
    const summary = summarizeLedger(rows)
    result.calls = summary.calls.slice(before)
    result.answer = summary.answer
    result.ms = Date.now() - started
    try {
      const infra = infraFromLedger(rows as never)
      if (infra) result.infra = infra.reason
    } catch {}
    this.turns.push(result)
    return result
  }

  async sessionTools(sessionLabel: string): Promise<string[] | undefined> {
    const session = this.sessions.get(sessionLabel)
    if (!session) return undefined
    try {
      return (await session.tools()).tools.map((t) => t.name).sort()
    } catch (error) {
      this.notes.push(`tools() of ${sessionLabel} failed: ${errorText(error)}`)
      return undefined
    }
  }

  // ------------------------------------------------------------------ MCP connections (resource control)

  async rpc<T = Json>(method: string, params: Json): Promise<T> {
    const client = (await this.root.connect()) as unknown as { call<R>(m: string, p: unknown): Promise<R> }
    return client.call<T>(method, params)
  }

  private async command(): Promise<{ profile: string; clientId: string; commandId: string }> {
    const client = (await this.root.connect()) as unknown as { clientId(): Promise<string> }
    return { profile: PROFILE, clientId: await client.clientId(), commandId: `market-eval-${uuid().replaceAll('-', '')}` }
  }

  async resourceOp(receipt: Json, timeoutMs = 60_000): Promise<Json> {
    const started = Date.now()
    let op: Json = receipt
    while (Date.now() - started < timeoutMs) {
      op = await this.rpc('_agnes/v1/resources.operation.get', { profile: PROFILE, operationId: receipt.operationId })
      if (['succeeded', 'failed', 'cancelled'].includes(String(op.state))) return op
      await new Promise((d) => setTimeout(d, 300))
    }
    return op
  }

  mcpGet(serverId: string): Promise<Json> {
    return this.rpc('_agnes/v1/mcp.servers.get', { profile: PROFILE, serverId })
  }

  mcpStatus(serverId: string): Promise<Json> {
    return this.rpc('_agnes/v1/mcp.servers.status', { profile: PROFILE, serverId })
  }

  async mcpTools(serverId: string): Promise<Json[]> {
    const items: Json[] = []
    let cursor: string | undefined
    for (let page = 0; page < 20; page++) {
      const r = await this.rpc<{ items: Json[]; nextCursor?: string }>('_agnes/v1/mcp.servers.tools.list', {
        profile: PROFILE,
        serverId,
        ...(cursor ? { cursor } : {}),
      })
      items.push(...r.items)
      if (!r.nextCursor) break
      cursor = r.nextCursor
    }
    return items
  }

  /** One management step by name; the operation's final state and safe error are recorded as a step. */
  async mcpStep(
    name: string,
    method: 'create' | 'update' | 'trust.set' | 'enable' | 'disable' | 'remove' | 'reconnect' | 'test',
    serverId: string,
    extra: Json = {},
  ): Promise<{ ok: boolean; state: string; error?: string }> {
    const started = Date.now()
    let state = 'refused'
    let error: string | undefined
    try {
      const revision = method === 'create' ? undefined : String((await this.mcpGet(serverId)).revision)
      const receipt = await this.rpc(`_agnes/v1/mcp.servers.${method}`, {
        ...(await this.command()),
        ...(method === 'create' ? {} : { serverId, expectedRevision: revision }),
        ...extra,
      })
      const op = await this.resourceOp(receipt)
      state = String(op.state)
      const safe = obj(op.lastSafeError)
      if (safe.code) error = `${String(safe.code)}${safe.message ? `: ${String(safe.message)}` : ''}`
    } catch (e) {
      error = errorText(e)
    }
    this.steps.push({
      name,
      code: state === 'succeeded' ? 0 : 1,
      ms: Date.now() - started,
      stdout: state,
      ...(error ? { stderr: this.sanitize(error) } : {}),
    })
    return { ok: state === 'succeeded', state, ...(error ? { error } : {}) }
  }

  /**
   * Writes one stub server's spec into `<root>/stubs` and copies the stub script beside it: a sandboxed
   * local server may read only its declared workspace folder, so script, spec and call log live there.
   */
  stub(name: string, spec: Json): { dir: string; script: string; spec: string; log: string } {
    const dir = join(this.root.dir, 'stubs')
    mkdirSync(dir, { recursive: true })
    const script = join(dir, 'mcp-stub.mjs')
    if (!existsSync(script)) copyFileSync(join(KIT, 'lib', 'mcp-stub.mjs'), script)
    const file = join(dir, `${name}.json`)
    const log = join(dir, `${name}.calls.jsonl`)
    writeFileSync(file, `${JSON.stringify({ ...spec, logFile: log }, null, 1)}\n`)
    return { dir, script, spec: file, log }
  }

  /** Server-side log of one stub (`event`: start, tools/list, call, rug-pull, resource-read). */
  stubLog(name: string): Json[] {
    const log = join(this.root.dir, 'stubs', `${name}.calls.jsonl`)
    if (!existsSync(log)) return []
    return readFileSync(log, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Json]
        } catch {
          return []
        }
      })
  }

  /**
   * Register, trust and enable one local stdio stub server through the management entry; returns what
   * each step answered. Sandbox profile `workspace-write` on the stub folder (the call log is written
   * there); the command is this runner's own node binary by absolute path.
   */
  /**
   * Registers a local stub through the management RPCs. The executable is the bare name `node`: the
   * local-dev deployment default allows exactly `node`, `npx`, `python`, `python3` from PATH
   * (docs/guide/mcp.md, "Local-dev permits stdio ..."); an absolute path is refused by profile policy.
   */
  async mcpInstall(
    serverId: string,
    displayName: string,
    stub: { dir: string; script: string; spec: string },
    extra: Json = {},
  ) {
    const definition = {
      serverId,
      displayName,
      transport: { kind: 'stdio', executable: STUB_EXECUTABLE, args: [stub.script, stub.spec] },
      secretBinding: { kind: 'none' },
      sandboxProfile: this.sandboxProfile,
      workspacePath: stub.dir,
      ...extra,
    }
    const create = await this.mcpStep(`mcp create ${serverId}`, 'create', serverId, { definition })
    const trust = create.ok
      ? await this.mcpStep(`mcp trust ${serverId}`, 'trust.set', serverId, { trust: 'trusted' })
      : { ok: false, state: 'skipped' }
    const enable = trust.ok ? await this.mcpStep(`mcp enable ${serverId}`, 'enable', serverId) : { ok: false, state: 'skipped' }
    return { create, trust, enable }
  }

  /**
   * Records reviewer decisions for a server's tools the way the settings page does (mcp-detail.ts
   * `onToolReview`): one `mcp.servers.update` whose definition differs only in `toolReviews`, keyed by the
   * digests the tool catalog reports. Returns what the catalog said before and what the update answered.
   */
  async mcpReview(
    serverId: string,
    decide: (tool: string) => { decision: 'approved' | 'rejected'; reason: string; readOnly?: boolean } | undefined,
  ): Promise<{ ok: boolean; state: string; error?: string; sent: number; withoutDigest: string[] }> {
    const catalog = await this.mcpTools(serverId).catch(() => [] as Json[])
    const current = obj((await this.mcpGet(serverId)).definition)
    const merged = new Map<string, Json>()
    for (const r of Array.isArray(current.toolReviews) ? (current.toolReviews as Json[]) : []) merged.set(String(r.digest), r)
    const withoutDigest: string[] = []
    let sent = 0
    for (const tool of catalog) {
      const decision = decide(String(tool.name))
      if (!decision) continue
      const digest = obj(tool.review).digest
      if (typeof digest !== 'string') {
        withoutDigest.push(String(tool.name))
        continue
      }
      merged.set(digest, { digest, ...decision })
      sent++
    }
    const step = await this.mcpStep(`mcp review ${serverId}`, 'update', serverId, {
      definition: { ...current, toolReviews: [...merged.values()] },
    })
    return { ...step, sent, withoutDigest }
  }

  async mcpWait(
    serverId: string,
    accept: (status: Json) => boolean,
    timeoutMs = 45_000,
  ): Promise<{ ok: boolean; status: Json; ms: number }> {
    const started = Date.now()
    let status: Json = {}
    while (Date.now() - started < timeoutMs) {
      try {
        status = await this.mcpStatus(serverId)
        if (accept(status)) return { ok: true, status, ms: Date.now() - started }
      } catch (error) {
        status = { error: errorText(error) }
      }
      await new Promise((d) => setTimeout(d, 500))
    }
    return { ok: false, status, ms: Date.now() - started }
  }

  // ------------------------------------------------------------------ checks and files

  check(name: string, expected: unknown, actual: unknown, counter?: string): boolean {
    const ok = JSON.stringify(expected) === JSON.stringify(actual)
    this.checks.push({ name, expected, actual, ok, ...(counter ? { counter } : {}) })
    return ok
  }

  readJson(file: string): Json {
    try {
      return obj(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return {}
    }
  }

  lock(): Json {
    return this.readJson(join(this.root.profileDir(), 'agnes-lock.json'))
  }

  /** Error codes for duplicate registration anywhere in this root's logs and CLI output. */
  duplicateErrors(): string[] {
    const hits: string[] = []
    const re = /E_(REGISTRY|PROVIDER|TOOL)_DUPLICATE/g
    for (const s of this.steps)
      for (const m of `${s.stderr ?? ''}${s.stdout ?? ''}`.matchAll(re)) hits.push(`cli:${m[0]}`)
    for (const rel of ['data/audit/daemon.jsonl', 'data/audit/runtime.jsonl', 'diagnostics/errors.jsonl']) {
      const file = join(this.root.home, rel)
      if (!existsSync(file)) continue
      for (const m of readFileSync(file, 'utf8').matchAll(re)) hits.push(`${rel}:${m[0]}`)
    }
    return hits
  }

  /**
   * One scripted call of an MCP tool. MCP tools are deferred: the request offers them only after
   * `tool_describe` loaded them by exact name, so the scripted model first makes that call (the step a
   * real model takes too) and then the call itself. Returns the turn of the call.
   */
  async scriptedMcpCall(label: string, sessionLabel: string, name: string, args: Json): Promise<Turn> {
    const load = await this.turn(`${label} (tool_describe)`, sessionLabel, `call tool_describe ${JSON.stringify({ name })}`)
    const turn = await this.turn(label, sessionLabel, `call ${name} ${JSON.stringify(args)}`)
    const described = load.calls.find((c) => c.name === 'tool_describe')
    turn.describe = described ? { isError: described.isError === true, preview: (described.preview ?? '').slice(0, 200) } : null
    return turn
  }

  /**
   * Writes every session's ledger rows (the transcript) to `<dir>/<name>.<session>.jsonl` so the test
   * root can be deleted as soon as the result is saved. Long strings are cut to 4000 characters.
   */
  saveTranscripts(dir: string, name: string): void {
    const cut = (_key: string, value: unknown) =>
      typeof value === 'string' && value.length > 4000 ? `${value.slice(0, 4000)}…[${value.length} chars]` : value
    for (const label of new Set(this.names.values())) {
      const rows = this.ledgerRows(label)
      if (!rows.length) continue
      mkdirSync(dir, { recursive: true })
      writeFileSync(
        join(dir, `${name}.${label.replace(/[^A-Za-z0-9_-]+/g, '_')}.jsonl`),
        rows.map((row) => JSON.stringify(row, cut).replaceAll(this.root.dir, '<root>')).join('\n') + '\n',
      )
    }
  }

  async finish(keep: boolean): Promise<number[]> {
    return this.root.dispose(keep)
  }
}
