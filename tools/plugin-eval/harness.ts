// Per-run context: one test root, its daemon, its sessions, the observation file and the evidence a
// scenario collects (CLI steps, exports, turns, checks). Scenarios are written against this.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { readLedger } from '../rsi-eval/agh/launch.ts'
import { blockedReasons } from '../rsi-eval/blocked.ts'
import { infraFromLedger } from '../rsi-eval/infra.ts'
import { type CliResult, REAL_TMP, Root } from './driver.ts'
import {
  exportState,
  type NormalizedExport,
  type OutsideSnapshot,
  outsideDiff,
  outsideSnapshot,
  stripPaths,
  type V,
} from './export.ts'
import { type FixtureSet, generateFixtures, KINDS, type Kind, PACKAGE_ID, TOOL_NAME } from './fixtures.ts'

export type Observation = {
  kind: string
  version: string
  instance?: string
  sessionKey?: string
  turn?: number
  event: string
  sleepMs?: number
  at: string
}
export type Step = {
  name: string
  code?: number
  ms?: number
  stderr?: string
  stdout?: string
  note?: string
}
export type Turn = {
  label: string
  session: string
  ok: boolean
  reason?: string
  error?: string
  /** Observed versions per kind for this turn (empty = plugin did not act in this turn). */
  versions: Partial<Record<Kind, string[]>>
  /** Number of observation rows of this turn, per kind and event. */
  rows: Record<string, number>
}
export type Check = { name: string; expected: unknown; actual: unknown; ok: boolean; counter?: string }

/** The prompt that makes each kind act in a turn under the offline demo model. */
export function promptFor(kinds: readonly Kind[], sleepMs = 0): string {
  // The tool kind needs its tool called; memory acts on every turn it is selected; events fire on any turn.
  if (kinds.includes('tool')) return `call ${TOOL_NAME} {"sleepMs":${sleepMs}}`
  return 'call ls {}'
}

type SdkSession = {
  id: string
  prompt(text: string, opts: { signal?: AbortSignal; unattended?: boolean }): Promise<{ reason: string }>
  tools(): Promise<{ tools: { name: string; description?: string }[] }>
  onPermissionRequest?(fn: (req: unknown) => unknown): unknown
  attach?(opts?: unknown): Promise<unknown>
}

export class Run {
  readonly root: Root
  readonly fx: FixtureSet
  readonly names = new Map<string, string>()
  readonly sessions = new Map<string, SdkSession>()
  readonly steps: Step[] = []
  readonly turns: Turn[] = []
  readonly checks: Check[] = []
  readonly exports: Record<string, NormalizedExport> = {}
  readonly rawExports: Record<string, unknown> = {}
  readonly notes: string[] = []
  readonly infra: string[] = []
  outside: string[] = []
  private outsideBefore: OutsideSnapshot | undefined
  private turnCounter = new Map<string, number>()

  constructor(base: string, label: string, userHome: string) {
    this.root = new Root(base, label, userHome)
    this.fx = generateFixtures(this.root.dir)
  }

  async begin(memorySelected: boolean): Promise<void> {
    this.outsideBefore = outsideSnapshot(this.root.userHome, REAL_TMP)
    await this.root.init({ memory: memorySelected })
    const started = await this.cli('daemon start', ['daemon', 'start'])
    if (started.code !== 0) {
      this.infra.push(`daemon start failed: ${started.stderr.slice(0, 300)}`)
      throw new InfraError('daemon start failed')
    }
    await this.settle()
  }

  sanitize(text: string): string {
    return stripPaths(text, this.root.dir).slice(-1500)
  }

  async cli(name: string, args: string[]): Promise<CliResult> {
    const result = name === 'daemon start' ? await this.root.start() : await this.root.cli(args)
    if (result.code === 124) this.infra.push(`CLI timed out: ${name}`)
    this.steps.push({
      name,
      code: result.code,
      ms: result.ms,
      stderr: this.sanitize(result.stderr.trim()),
      stdout: this.sanitize(result.stdout.trim()).slice(-600),
    })
    return result
  }

  /** Wait until the runtime target is applied (`tree show`: actual && !pending), up to `timeoutMs`. */
  async settle(timeoutMs = 60_000): Promise<boolean> {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      const { json } = await this.root.cliJson<{ actual?: boolean; pending?: boolean }>([
        'plugins',
        'tree',
        'show',
      ])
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
    const started = await this.cli('daemon start', ['daemon', 'start'])
    if (started.code !== 0) {
      this.infra.push(`daemon restart failed: ${started.stderr.slice(0, 300)}`)
      throw new InfraError('daemon restart failed')
    }
    await this.settle()
  }

  // ------------------------------------------------------------------ packages

  path(kind: Kind, v: 'v1' | 'v2' | 'v3'): string {
    return this.fx.path(kind, v)
  }

  add(kind: Kind, v: 'v1' | 'v2' | 'v3') {
    return this.cli(`plugins add ${kind} ${v}`, ['plugins', 'add', this.path(kind, v), '--yes'])
  }

  async status(kind: Kind | 'needs-service' | 'needs-mcp') {
    const { json } = await this.root.cliJson<{ packages: Record<string, unknown>[] }>(['plugins', 'status'])
    return json?.packages.find((p) => p.id === PACKAGE_ID[kind])
  }

  /** Poll `plugins status` until `accept` holds (or the deadline). Returns the last row. */
  async waitStatus(
    kind: Kind,
    accept: (row: Record<string, unknown> | undefined) => boolean,
    timeoutMs = 120_000,
  ): Promise<{ row: Record<string, unknown> | undefined; ok: boolean; ms: number }> {
    const started = Date.now()
    let row: Record<string, unknown> | undefined
    while (Date.now() - started < timeoutMs) {
      row = await this.status(kind)
      if (accept(row)) return { row, ok: true, ms: Date.now() - started }
      await new Promise((d) => setTimeout(d, 500))
    }
    return { row, ok: false, ms: Date.now() - started }
  }

  // ------------------------------------------------------------------ sessions

  async newSession(label: string): Promise<SdkSession | undefined> {
    try {
      const client = await this.root.connect()
      const session = (await client.session.new({
        cwd: this.root.ws,
        preset: 'standard',
        permission: 'full-access',
        bundles: [],
      })) as unknown as SdkSession
      this.names.set(session.id, label)
      this.sessions.set(label, session)
      return session
    } catch (error) {
      this.turns.push({
        label: `${label} open`,
        session: label,
        ok: false,
        error: errorText(error),
        versions: {},
        rows: {},
      })
      return undefined
    }
  }

  /** Reopen a session after a restart (cold resume). */
  async loadSession(label: string): Promise<SdkSession | undefined> {
    const key = [...this.names.entries()].find(([, l]) => l === label)?.[0]
    if (!key) return undefined
    try {
      const client = await this.root.connect()
      const session = (await client.session.load(key, { cwd: this.root.ws })) as unknown as SdkSession
      this.sessions.set(label, session)
      return session
    } catch (error) {
      this.turns.push({
        label: `${label} load`,
        session: label,
        ok: false,
        error: errorText(error),
        versions: {},
        rows: {},
      })
      return undefined
    }
  }

  sessionKey(label: string): string | undefined {
    return [...this.names.entries()].find(([, l]) => l === label)?.[0]
  }

  observations(): Observation[] {
    if (!existsSync(this.fx.obs)) return []
    return readFileSync(this.fx.obs, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Observation]
        } catch {
          return []
        }
      })
  }

  /** Run one turn and record which version of each kind acted in it. */
  async turn(
    label: string,
    sessionLabel: string,
    text: string,
    opts: { start?: () => void } = {},
  ): Promise<Turn> {
    const session = this.sessions.get(sessionLabel)
    const n = (this.turnCounter.get(sessionLabel) ?? 0) + 1
    this.turnCounter.set(sessionLabel, n)
    const before = this.observations().length
    const result: Turn = { label, session: sessionLabel, ok: false, versions: {}, rows: {} }
    if (!session) {
      result.error = 'no session'
      this.turns.push(result)
      return result
    }
    try {
      const pending = session.prompt(text, { signal: AbortSignal.timeout(120_000), unattended: true })
      opts.start?.()
      const r = await pending
      result.reason = r.reason
      result.ok = r.reason === 'completed' || r.reason === 'end_turn'
    } catch (error) {
      result.error = errorText(error)
    }
    const key = session.id
    const mine = this.observations()
      .slice(before)
      .filter((o) => o.sessionKey === key)
    for (const kind of KINDS) {
      const acted = mine.filter((o) =>
        kind === 'tool'
          ? o.kind === 'tool' && o.event === 'call'
          : kind === 'memory'
            ? o.kind === 'memory' && o.event === 'snapshot'
            : o.kind === 'event' && o.event === 'turn_end',
      )
      result.versions[kind] = [...new Set(acted.map((o) => o.version))].sort()
    }
    for (const o of mine) result.rows[`${o.kind}:${o.event}`] = (result.rows[`${o.kind}:${o.event}`] ?? 0) + 1
    this.turns.push(result)
    return result
  }

  async toolsHash(sessionLabel: string): Promise<{ hash: string; echoCount: number } | undefined> {
    const session = this.sessions.get(sessionLabel)
    if (!session) return undefined
    try {
      const { tools } = await session.tools()
      const names = tools.map((t) => `${t.name}\0${t.description ?? ''}`).sort()
      return {
        hash: createHash('sha256').update(names.join('\n')).digest('hex').slice(0, 16),
        echoCount: tools.filter((t) => t.name === TOOL_NAME).length,
      }
    } catch {
      return undefined
    }
  }

  ledger(label: string): { toolResults: number; infra?: string; blocked?: string[] } {
    const key = this.sessionKey(label)
    if (!key) return { toolResults: 0 }
    try {
      const rows = readLedger(join(this.root.home, 'data'), key)
      const infra = infraFromLedger(rows)
      const blocked = blockedReasons(rows)
      return {
        toolResults: rows.filter((r) => r.type === 'tool/result').length,
        ...(infra ? { infra: infra.reason } : {}),
        ...(blocked ? { blocked } : {}),
      }
    } catch (error) {
      return { toolResults: -1, infra: `ledger unreadable: ${errorText(error)}` }
    }
  }

  async snapshot(name: string): Promise<NormalizedExport> {
    await this.settle(30_000)
    const { raw, norm } = await exportState(this.root, this.names)
    this.exports[name] = norm
    this.rawExports[name] = JSON.parse(stripPaths(JSON.stringify(raw), this.root.dir))
    return norm
  }

  check(name: string, expected: unknown, actual: unknown, counter?: string): boolean {
    const ok = JSON.stringify(expected) === JSON.stringify(actual)
    this.checks.push({ name, expected, actual, ok, ...(counter ? { counter } : {}) })
    return ok
  }

  audit(kind = 'plugin.tree.reverted'): Record<string, unknown>[] {
    const file = join(this.root.home, 'data', 'audit', 'daemon.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .flatMap((l) => {
        try {
          const row = JSON.parse(l) as Record<string, unknown>
          return row.kind === kind ? [JSON.parse(stripPaths(JSON.stringify(row), this.root.dir))] : []
        } catch {
          return []
        }
      })
  }

  /** Error codes for duplicate registration anywhere in this root's logs and CLI output. */
  duplicateErrors(): string[] {
    const hits: string[] = []
    const re = /E_(REGISTRY|PROVIDER)_DUPLICATE/g
    for (const s of this.steps)
      for (const m of `${s.stderr ?? ''}${s.stdout ?? ''}`.matchAll(re)) hits.push(`cli:${m[0]}`)
    for (const rel of ['data/audit/daemon.jsonl', 'data/audit/runtime.jsonl', 'diagnostics/errors.jsonl']) {
      const file = join(this.root.home, rel)
      if (!existsSync(file)) continue
      for (const m of readFileSync(file, 'utf8').matchAll(re)) hits.push(`${rel}:${m[0]}`)
    }
    return hits
  }

  async finish(keep: boolean): Promise<number[]> {
    // The daemon's short socket directory is /tmp/agnes-<uid>-<sha256(realpath(data dir))[0:32]>
    // (daemon/src/supervisor/socket-paths.ts:57-63). Other processes on a shared machine create the
    // same kind of entry, so only the hashes of this root's own data dirs are attributed to the run.
    const ours = new Set<string>()
    for (const dir of [this.root.home, join(this.root.home, 'data')]) {
      try {
        ours.add(createHash('sha256').update(realpathSync(dir)).digest('hex').slice(0, 32))
      } catch {}
    }
    const killed = await this.root.dispose(keep)
    if (this.outsideBefore)
      this.outside = outsideDiff(this.outsideBefore, outsideSnapshot(this.root.userHome, REAL_TMP)).map(
        (line) => {
          const m = /tmp:\/tmp\/agnes-\d+-([a-f0-9]{32})$/.exec(line)
          return m && !ours.has(m[1]!) ? `${line} (other process)` : line
        },
      )
    return killed
  }
}

export class InfraError extends Error {}

export function errorText(error: unknown): string {
  const e = error as { message?: string; data?: { code?: string; reason?: string } }
  const code = e?.data?.code ? `${e.data.code} ` : ''
  return `${code}${String(e?.message ?? error)}`.slice(0, 400)
}

/** The version a session should see, written as the scenario expects it. */
export function versionsOf(turn: Turn | undefined, kind: Kind): V | 'none' | 'mixed' | 'failed' {
  if (!turn) return 'none'
  if (!turn.ok && turn.error) return 'failed'
  const seen = turn.versions[kind] ?? []
  if (seen.length === 0) return 'none'
  if (seen.length > 1) return 'mixed'
  return (['v1', 'v2', 'v3'].includes(seen[0]!) ? seen[0] : 'v?') as V
}
