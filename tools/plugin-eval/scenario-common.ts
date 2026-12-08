import type { NormalizedExport, V } from './export.ts'
import { type Kind, PACKAGE_ID } from './fixtures.ts'
import { errorText, InfraError, promptFor, Run, type Turn, versionsOf } from './harness.ts'

export type Counters = {
  drift: number
  wrongVersionCalls: number
  lostResults: number
  duplicateRegistrations: number
  outsideWrites: number
  upgradeFailNotReverted: number
  missingDependencyFalseSuccess: number
  infraFailures: number
}
export const zeroCounters = (): Counters => ({
  drift: 0,
  wrongVersionCalls: 0,
  lostResults: 0,
  duplicateRegistrations: 0,
  outsideWrites: 0,
  upgradeFailNotReverted: 0,
  missingDependencyFalseSuccess: 0,
  infraFailures: 0,
})

export type RunRecord = {
  id: string
  group: 'matrix' | 'tc'
  kind: Kind | 'all'
  op: string
  startedAt: string
  durationMs: number
  counters: Counters
  restartDrift: string[]
  checks: Run['checks']
  steps: Run['steps']
  turns: Turn[]
  exports: Record<string, NormalizedExport>
  rawExports: Record<string, unknown>
  audit: Record<string, unknown>[]
  outside: string[]
  outsideRaw: string[]
  leftovers: number[]
  notes: string[]
  infra: string[]
  error?: string
  facts: Record<string, unknown>
}

export type Context = { base: string; userHome: string; keep: boolean; whitelist: RegExp[] }

export const short = (kind: Kind) => PACKAGE_ID[kind].split('/')[1]!

// ---------------------------------------------------------------------------------------- helpers

/** Install v1 and make it act: `agh plugins add` (or the three-step install/trust/enable path). */
export async function installV1(run: Run, kind: Kind, via: 'add' | 'enable' = 'add'): Promise<void> {
  if (via === 'add') await run.add(kind, 'v1')
  else {
    await run.cli('install v1', ['install', run.path(kind, 'v1'), '--yes'])
    await run.cli('plugins trust', ['plugins', 'trust', PACKAGE_ID[kind], '--yes'])
    await run.cli('plugins enable', ['plugins', 'enable', PACKAGE_ID[kind], '--yes'])
  }
  // Memory acts only when the profile selects it, and the selection is read when the daemon starts
  // (measured: G9), so the selection is written and the daemon restarted.
  if (kind === 'memory') await selectMemory(run, true)
}

export async function selectMemory(run: Run, on: boolean): Promise<void> {
  run.root.writeProfile({ memory: on })
  run.note(`profile providers.memory ${on ? 'set to eval01-memory' : 'removed'}; daemon restarted (G9)`)
  await run.restart()
}

/** State checks against an expected end state. Each failed field counts one drift. */
export function expectState(
  run: Run,
  kind: Kind,
  e: NormalizedExport,
  want: {
    installed: V
    desired?: string
    actual?: string
    trusted?: boolean
    actualVersion?: V
    treeRows?: number
  },
  prefix = '',
): void {
  const k = short(kind)
  const s = e.status[k]
  run.check(`${prefix}lock.version`, want.installed, e.lock[k]?.version ?? null, 'drift')
  run.check(`${prefix}status.version`, want.installed, s?.version ?? null, 'drift')
  if (want.desired !== undefined)
    run.check(`${prefix}status.desired`, want.desired, s?.desired ?? null, 'drift')
  if (want.actual !== undefined) run.check(`${prefix}status.actual`, want.actual, s?.actual ?? null, 'drift')
  if (want.trusted !== undefined)
    run.check(`${prefix}status.trusted`, want.trusted, s?.trusted ?? null, 'drift')
  if (want.actualVersion !== undefined)
    run.check(`${prefix}status.actualVersion`, want.actualVersion, s?.actualVersion ?? null, 'drift')
  if (want.treeRows !== undefined)
    run.check(`${prefix}tree.rows`, want.treeRows, e.tree.rows[k] ?? 0, 'drift')
}

export function expectSeen(
  run: Run,
  name: string,
  kind: Kind,
  turn: Turn | undefined,
  want: V | 'none',
): void {
  run.check(name, want === null ? 'none' : want, versionsOf(turn, kind), 'drift')
}

export async function turnIn(
  run: Run,
  label: string,
  session: string,
  kinds: readonly Kind[],
  fresh: boolean,
  sleepMs = 0,
) {
  if (fresh) await run.newSession(session)
  return run.turn(label, session, promptFor(kinds, sleepMs))
}

/** Every turn's observed version against the generation its session is bound to (plan wrongVersionCalls). */
export function wrongVersionCalls(run: Run, e: NormalizedExport, kinds: readonly Kind[]): number {
  let wrong = 0
  for (const t of run.turns) {
    for (const kind of kinds) {
      const seen = t.versions[kind] ?? []
      if (!seen.length) continue
      const gen = e.generations.find((g) => g.sessions.includes(t.session))
      const bound = gen?.packages[short(kind)]
      if (!gen) continue
      for (const v of seen)
        if (v !== bound) {
          wrong++
          run.notes.push(
            `wrongVersion: turn "${t.label}" session ${t.session} saw ${kind} ${v}, its generation has ${bound ?? 'none'}`,
          )
        }
    }
  }
  return wrong
}

/**
 * The same one-per-turn event observed more than once in one turn (each prompt makes exactly one tool
 * call, one after_tool_result and one turn_end). Counted from the rows each turn recorded, because
 * `ToolContext.session.turn` / `LoopEventContext.session.turn` are not always set.
 */
export function duplicateObservations(run: Run): number {
  let n = 0
  for (const t of run.turns)
    for (const key of ['tool:call', 'event:turn_end', 'event:after_tool_result'])
      if ((t.rows[key] ?? 0) > 1) {
        n++
        run.notes.push(`duplicate: turn "${t.label}" observed ${key} ${t.rows[key]} times`)
      }
  return n
}

function finalize(
  run: Run,
  ctx: Context,
  record: Partial<RunRecord> & { id: string; group: RunRecord['group']; kind: RunRecord['kind']; op: string },
  started: number,
  leftovers: number[],
  extra: Partial<Counters> = {},
): RunRecord {
  const outsideRaw = run.outside
  const outside = outsideRaw.filter((line) => !ctx.whitelist.some((re) => re.test(line)))
  const counters = zeroCounters()
  counters.drift =
    run.checks.filter((c) => c.counter === 'drift' && !c.ok).length + (record.restartDrift?.length ?? 0)
  counters.outsideWrites = outside.length
  counters.infraFailures = run.infra.length
  for (const [k, v] of Object.entries(extra)) counters[k as keyof Counters] += v ?? 0
  return {
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    restartDrift: [],
    audit: run.audit(),
    facts: {},
    ...record,
    counters,
    checks: run.checks,
    steps: run.steps,
    turns: run.turns,
    exports: run.exports,
    rawExports: run.rawExports,
    outside,
    outsideRaw,
    leftovers,
    notes: run.notes,
    infra: run.infra,
  }
}

export async function builtinActual(run: Run): Promise<Record<string, string> | null> {
  try {
    const result = await run.root.cli(['plugins', 'status', '--json'], 15_000)
    if (result.code !== 0) return null
    const { packages } = JSON.parse(result.stdout) as { packages: { id: string; actual: string }[] }
    return Object.fromEntries(
      packages.filter((pkg) => pkg.id.startsWith('@agnes/')).map(({ id, actual }) => [id, actual]),
    )
  } catch {
    return null
  }
}

export async function guarded(
  ctx: Context,
  label: string,
  body: (run: Run) => Promise<{ record: Partial<RunRecord>; extra?: Partial<Counters> }>,
  meta: { id: string; group: RunRecord['group']; kind: RunRecord['kind']; op: string },
): Promise<RunRecord> {
  const started = Date.now()
  const run = new Run(ctx.base, label, ctx.userHome)
  let record: Partial<RunRecord> = {}
  let extra: Partial<Counters> = {}
  let error: string | undefined
  try {
    const out = await body(run)
    record = out.record
    extra = out.extra ?? {}
  } catch (e) {
    error = errorText(e)
    if (!(e instanceof InfraError)) run.infra.push(`runner error: ${error}`)
  }
  // Read the daemon audit before the root is deleted.
  record.audit ??= run.audit()
  record.facts = { ...record.facts, builtinActual: await builtinActual(run) }
  const leftovers = await run.finish(ctx.keep || error !== undefined)
  if (leftovers.length) run.notes.push(`killed leftover processes after daemon stop: ${leftovers.join(',')}`)
  const r = finalize(run, ctx, { ...meta, ...record }, started, leftovers, extra)
  if (error) r.error = error
  if (ctx.keep || error) r.facts.root = run.root.dir
  return r
}
