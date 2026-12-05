// The 24-scenario matrix (3 kinds × 8 ops) and TC-01-01..05 of plan section 3, for the A group
// (develop as it is). Expectations are the plan's target end states; a mismatch is a baseline finding.
import { spawn } from 'node:child_process'
import { existsSync, type FSWatcher, readdirSync, readFileSync, watch } from 'node:fs'
import { join } from 'node:path'
import { ENTRY, processTable } from './driver.ts'
import { diffPaths, type NormalizedExport, restartView, type V } from './export.ts'
import { KINDS, type Kind, PACKAGE_ID } from './fixtures.ts'
import { errorText, InfraError, promptFor, Run, type Turn, versionsOf } from './harness.ts'

export type Op =
  | 'install'
  | 'enable'
  | 'disable'
  | 'upgrade'
  | 'upgrade-fail'
  | 'rollback'
  | 'uninstall'
  | 'restart'
export const OPS: readonly Op[] = [
  'install',
  'enable',
  'disable',
  'upgrade',
  'upgrade-fail',
  'rollback',
  'uninstall',
]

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

const short = (kind: Kind) => PACKAGE_ID[kind].split('/')[1]!

// ---------------------------------------------------------------------------------------- helpers

/** Install v1 and make it act: `agh plugins add` (or the three-step install/trust/enable path). */
async function installV1(run: Run, kind: Kind, via: 'add' | 'enable' = 'add'): Promise<void> {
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

async function selectMemory(run: Run, on: boolean): Promise<void> {
  run.root.writeProfile({ memory: on })
  run.note(`profile providers.memory ${on ? 'set to eval01-memory' : 'removed'}; daemon restarted (G9)`)
  await run.restart()
}

/** State checks against an expected end state. Each failed field counts one drift. */
function expectState(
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

function expectSeen(run: Run, name: string, kind: Kind, turn: Turn | undefined, want: V | 'none'): void {
  run.check(name, want === null ? 'none' : want, versionsOf(turn, kind), 'drift')
}

async function turnIn(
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
function wrongVersionCalls(run: Run, e: NormalizedExport, kinds: readonly Kind[]): number {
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
function duplicateObservations(run: Run): number {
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

async function guarded(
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
    if (!(e instanceof InfraError)) run.notes.push(`runner error: ${error}`)
  }
  // Read the daemon audit before the root is deleted.
  record.audit ??= run.audit()
  const leftovers = await run.finish(ctx.keep || error !== undefined)
  if (leftovers.length) run.notes.push(`killed leftover processes after daemon stop: ${leftovers.join(',')}`)
  const r = finalize(run, ctx, { ...meta, ...record }, started, leftovers, extra)
  if (error) r.error = error
  if (ctx.keep || error) r.facts.root = run.root.dir
  return r
}

// ---------------------------------------------------------------------------------------- matrix

export async function matrixScenario(ctx: Context, kind: Kind, op: Op): Promise<RunRecord> {
  const id = `S-${kind}-${op}`
  return guarded(
    ctx,
    id,
    async (run) => {
      const facts: Record<string, unknown> = {}
      const extra: Partial<Counters> = {}
      const kinds = [kind]
      await run.begin(false)
      const bound = ['disable', 'upgrade', 'upgrade-fail', 'rollback'].includes(op)
      let aResultsBefore = 0
      // ---- setup
      if (op !== 'install' && op !== 'enable') await installV1(run, kind)
      if (op === 'rollback') {
        await turnIn(run, 'A turn 1 (v1 running)', 'A', kinds, true)
        await run.add(kind, 'v2')
      } else if (bound) await turnIn(run, 'A turn 1 (v1 running)', 'A', kinds, true)
      if (bound) aResultsBefore = run.ledger('A').toolResults
      if (op === 'uninstall' && kind === 'memory') await selectMemory(run, false)
      await run.snapshot('before')
      // ---- op
      let opCode = 0
      if (op === 'install') opCode = (await run.add(kind, 'v1')).code
      if (op === 'enable') {
        await installV1(run, kind, 'enable')
        opCode = Math.max(
          ...run.steps.filter((s) => /install v1|trust|enable/.test(s.name)).map((s) => s.code ?? 0),
        )
      }
      if (op === 'install' && kind === 'memory') await selectMemory(run, true)
      if (op === 'disable') {
        opCode = (await run.cli('plugins disable', ['plugins', 'disable', PACKAGE_ID[kind]])).code
        await run.waitStatus(kind, (r) => r?.actual !== 'running' && r?.actual !== 'starting', 30_000)
      }
      if (op === 'upgrade') opCode = (await run.add(kind, 'v2')).code
      if (op === 'upgrade-fail') {
        const r = await run.add(kind, 'v3')
        opCode = r.code
        facts.upgradeFailCli = { code: r.code, stderr: run.sanitize(r.stderr.trim()) }
        run.check('cli exits non-zero', true, r.code !== 0, 'drift')
        run.check(
          'cli says it went back to v1',
          true,
          /v1|1\.0\.0|rolled back|已回到/.test(r.stderr) && /back|回到|rolled/.test(r.stderr),
          'drift',
        )
      }
      if (op === 'rollback') {
        const rb = await run.cli('plugins rollback', ['plugins', 'rollback', PACKAGE_ID[kind]])
        facts.rollbackCli = {
          code: rb.code,
          stderr: run.sanitize(rb.stderr.trim()),
          stdout: run.sanitize(rb.stdout.trim()),
        }
        await new Promise((d) => setTimeout(d, 2000))
        const mid = await run.snapshot('after-rollback-command')
        facts.afterRollbackCommand = mid.status[short(kind)] ?? null
        const tr = await run.cli('plugins trust', ['plugins', 'trust', PACKAGE_ID[kind], '--yes'])
        const en = await run.cli('plugins enable', ['plugins', 'enable', PACKAGE_ID[kind], '--yes'])
        facts.rollbackSteps = [rb.code, tr.code, en.code]
        opCode = Math.max(rb.code, tr.code, en.code)
        run.check(
          'rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running)',
          true,
          mid.status[short(kind)]?.trusted === true &&
            mid.status[short(kind)]?.desired === 'enabled' &&
            mid.status[short(kind)]?.actual === 'running',
          'drift',
        )
      }
      if (op === 'uninstall') {
        const direct = await run.cli('plugins remove (direct, G6 probe)', [
          'plugins',
          'remove',
          PACKAGE_ID[kind],
        ])
        facts.directRemove = { code: direct.code, stderr: run.sanitize(direct.stderr.trim()) }
        if (direct.code !== 0) {
          await run.cli('plugins disable', ['plugins', 'disable', PACKAGE_ID[kind]])
          const w = await run.waitStatus(kind, (r) => r?.actual === 'not-running', 120_000)
          facts.waitNotRunningMs = w.ms
          facts.waitNotRunningOk = w.ok
          const rm = await run.cli('plugins remove', ['plugins', 'remove', PACKAGE_ID[kind]])
          opCode = rm.code
        }
        run.check('remove: one command is enough for a running plugin', 0, direct.code, 'drift')
      }
      facts.opExitCode = opCode
      if (op !== 'upgrade-fail' && op !== 'rollback' && op !== 'uninstall')
        run.check('op cli exit code', 0, opCode, 'drift')
      // Give the runtime a moment to settle before reading the end state.
      await run.waitStatus(kind, (r) => r === undefined || r.actual !== 'starting', 60_000)
      const after = await run.snapshot('after')
      // ---- expected end state
      const want: Record<
        Op,
        {
          installed: V
          desired?: string
          actual?: string
          trusted?: boolean
          actualVersion?: V
          treeRows?: number
          fresh: V | 'none'
          boundA?: V
        }
      > = {
        install: {
          installed: 'v1',
          desired: 'enabled',
          actual: 'running',
          trusted: true,
          actualVersion: 'v1',
          treeRows: 1,
          fresh: 'v1',
        },
        enable: {
          installed: 'v1',
          desired: 'enabled',
          actual: 'running',
          trusted: true,
          actualVersion: 'v1',
          treeRows: 1,
          fresh: 'v1',
        },
        disable: {
          installed: 'v1',
          desired: 'installed-disabled',
          actual: 'not-running',
          treeRows: 0,
          fresh: 'none',
          boundA: 'v1',
        },
        upgrade: {
          installed: 'v2',
          desired: 'enabled',
          actual: 'running',
          trusted: true,
          actualVersion: 'v2',
          treeRows: 1,
          fresh: 'v2',
          boundA: 'v1',
        },
        'upgrade-fail': {
          installed: 'v1',
          desired: 'enabled',
          actual: 'running',
          trusted: true,
          actualVersion: 'v1',
          treeRows: 1,
          fresh: 'v1',
          boundA: 'v1',
        },
        rollback: {
          installed: 'v1',
          desired: 'enabled',
          actual: 'running',
          trusted: true,
          actualVersion: 'v1',
          treeRows: 1,
          fresh: 'v1',
          boundA: 'v1',
        },
        uninstall: { installed: null, treeRows: 0, fresh: 'none' },
        restart: { installed: null, fresh: 'none' },
      }
      const w = want[op]
      expectState(run, kind, after, w)
      if (op === 'uninstall') {
        run.check('status row gone', false, short(kind) in after.status, 'drift')
        run.check('package dirs gone', [], after.packageDirs, 'drift')
      }
      const fresh = await turnIn(run, 'B new session after op', 'B', kinds, true)
      expectSeen(run, 'new session sees', kind, fresh, w.fresh)
      if (w.boundA) {
        const a = await run.turn('A turn after op', 'A', promptFor(kinds))
        expectSeen(run, 'bound session A sees', kind, a, w.boundA)
      }
      const toolsB = await run.toolsHash('B')
      if (toolsB && toolsB.echoCount > 1)
        extra.duplicateRegistrations = (extra.duplicateRegistrations ?? 0) + 1
      if ((after.tree.rows[short(kind)] ?? 0) > 1)
        extra.duplicateRegistrations = (extra.duplicateRegistrations ?? 0) + 1
      if (op === 'upgrade-fail') {
        const notReverted = versionsOf(fresh, kind) !== 'v1' || after.lock[short(kind)]?.version !== 'v1'
        extra.upgradeFailNotReverted = notReverted ? 1 : 0
        facts.revertAudit = run.audit().length
      }
      // ---- restart check (op "restart": the same end state must survive stop/start)
      const e1 = await run.snapshot('pre-restart')
      await run.restart()
      await run.waitStatus(kind, (r) => r === undefined || r.actual !== 'starting', 60_000)
      const e2 = await run.snapshot('post-restart')
      const restartDrift = diffPaths(restartView(e1), restartView(e2))
      const freshR = await turnIn(run, 'C new session after restart', 'C', kinds, true)
      if (versionsOf(freshR, kind) !== versionsOf(fresh, kind))
        restartDrift.push(
          `new session after restart sees ${versionsOf(freshR, kind)} (before restart ${versionsOf(fresh, kind)})`,
        )
      if (w.boundA) {
        await run.loadSession('A')
        const a2 = await run.turn('A cold resume after restart', 'A', promptFor(kinds))
        if (versionsOf(a2, kind) !== w.boundA)
          restartDrift.push(`A after restart sees ${versionsOf(a2, kind)} (want ${w.boundA})`)
        const aResultsAfter = run.ledger('A').toolResults
        if (kind === 'tool' && aResultsAfter < aResultsBefore)
          extra.lostResults = aResultsBefore - aResultsAfter
        facts.aToolResults = { before: aResultsBefore, after: aResultsAfter }
      }
      const final = await run.snapshot('final')
      extra.wrongVersionCalls = wrongVersionCalls(run, final, kinds)
      extra.duplicateRegistrations =
        (extra.duplicateRegistrations ?? 0) + duplicateObservations(run) + run.duplicateErrors().length
      for (const label of run.names.values()) {
        const l = run.ledger(label)
        if (l.infra) run.infra.push(`ledger ${label}: ${l.infra}`)
        if (l.blocked) run.notes.push(`session ${label} blocked: ${l.blocked.join(',')}`)
      }
      return { record: { restartDrift, facts }, extra }
    },
    { id, group: 'matrix', kind, op },
  )
}

// ---------------------------------------------------------------------------------------- TC-01-01

/** Length of TC-01-01's in-flight call, the same on every OS. */
const IN_FLIGHT_MS = 45_000

export async function tc01(ctx: Context): Promise<RunRecord> {
  return guarded(
    ctx,
    'TC-01-01',
    async (run) => {
      const facts: Record<string, unknown> = {}
      const extra: Partial<Counters> = {}
      await run.begin(false)
      for (const kind of KINDS) await run.add(kind, 'v1')
      await selectMemory(run, true)
      await run.newSession('A')
      const t1 = await run.turn('A turn 1', 'A', promptFor(KINDS))
      const hashBefore = await run.toolsHash('A')
      const resultsBefore = run.ledger('A').toolResults
      // Turn 2: one long tool call; the three upgrades start once it runs and must all finish inside it.
      // 45 s on every OS: Windows CI took 10.6 / 17.4 / 25.3 s for the three upgrades (darwin 3.2 / 5.7 / 7.9 s).
      const key = run.sessionKey('A')!
      let upgrades: Promise<unknown> | undefined
      const upgradeTimes: Record<string, unknown> = {}
      const t2 = await run.turn('A turn 2 (in-flight call during upgrades)', 'A', promptFor(KINDS, IN_FLIGHT_MS), {
        start: () => {
          upgrades = (async () => {
            const deadline = Date.now() + 20_000
            while (
              Date.now() < deadline &&
              !run
                .observations()
                .some((o) => o.sessionKey === key && o.event === 'call-start' && o.turn === 2)
            )
              await new Promise((d) => setTimeout(d, 50))
            upgradeTimes.callStartedAt = new Date().toISOString()
            for (const kind of KINDS) {
              const r = await run.add(kind, 'v2')
              upgradeTimes[`${kind}DoneAt`] = new Date().toISOString()
              upgradeTimes[`${kind}Code`] = r.code
            }
          })()
        },
      })
      await upgrades
      const callEnd = run
        .observations()
        .find((o) => o.sessionKey === key && o.event === 'call' && o.turn === 2)
      upgradeTimes.callEndedAt = callEnd?.at
      facts.upgradeTimes = upgradeTimes
      facts.firstUpgradeFinishedDuringCall = Boolean(callEnd && String(upgradeTimes.toolDoneAt) < callEnd.at)
      facts.inFlightMs = IN_FLIGHT_MS
      facts.allUpgradesFinishedDuringCall = Boolean(
        callEnd && KINDS.every((k) => upgradeTimes[`${k}DoneAt`] && String(upgradeTimes[`${k}DoneAt`]) < callEnd.at),
      )
      if (!facts.allUpgradesFinishedDuringCall)
        run.notes.push(`not every upgrade finished inside the ${IN_FLIGHT_MS} ms in-flight call`)
      const t3 = await run.turn('A turn 3 (after upgrades)', 'A', promptFor(KINDS))
      const hashAfter = await run.toolsHash('A')
      await run.newSession('B')
      const b1 = await run.turn('B turn 1', 'B', promptFor(KINDS))
      await run.snapshot('after-upgrade')
      await run.restart()
      await run.loadSession('A')
      const t4 = await run.turn('A turn 4 (after restart)', 'A', promptFor(KINDS))
      await run.loadSession('B')
      const b2 = await run.turn('B turn 2 (after restart)', 'B', promptFor(KINDS))
      const final = await run.snapshot('final')
      for (const kind of KINDS) {
        for (const [name, t] of [
          ['A turn 1', t1],
          ['A turn 2 (in flight)', t2],
          ['A turn 3', t3],
          ['A turn 4 (after restart)', t4],
        ] as const)
          run.check(`${kind}: ${name} is v1`, 'v1', versionsOf(t, kind), 'drift')
        for (const [name, t] of [
          ['B turn 1', b1],
          ['B turn 2 (after restart)', b2],
        ] as const)
          run.check(`${kind}: ${name} is v2`, 'v2', versionsOf(t, kind), 'drift')
      }
      run.check('A tools catalogue unchanged by the upgrades', hashBefore?.hash, hashAfter?.hash, 'drift')
      facts.toolsHash = { before: hashBefore, after: hashAfter }
      const resultsAfter = run.ledger('A').toolResults
      facts.aToolResults = { before: resultsBefore, after: resultsAfter }
      if (resultsAfter < resultsBefore) extra.lostResults = resultsBefore - resultsAfter
      // Wrong version: A must be v1 and B v2 on every observation, whatever the generation export says.
      let wrong = 0
      for (const o of run.observations()) {
        if (!o.sessionKey || o.event === 'apply' || o.event === 'call-start') continue
        const label = run.names.get(o.sessionKey)
        if (label === 'A' && o.version !== 'v1') wrong++
        if (label === 'B' && o.version !== 'v2') wrong++
      }
      extra.wrongVersionCalls = wrong + wrongVersionCalls(run, final, KINDS)
      extra.duplicateRegistrations = duplicateObservations(run) + run.duplicateErrors().length
      facts.cursor =
        'demo route: replies are derived from each request, so there is no cursor (packages/model-adapters/src/demo.ts:181)'
      return { record: { facts }, extra }
    },
    { id: 'TC-01-01', group: 'tc', kind: 'all', op: 'version-isolation' },
  )
}

// ---------------------------------------------------------------------------------------- TC-01-02

export async function tc02(ctx: Context, kind: Kind): Promise<RunRecord> {
  const id = `TC-01-02-${kind}`
  return guarded(
    ctx,
    id,
    async (run) => {
      const facts: Record<string, unknown> = {}
      const extra: Partial<Counters> = {}
      await run.begin(false)
      for (const k of KINDS) await run.add(k, 'v1')
      await selectMemory(run, true)
      await run.newSession('A')
      await run.turn('A turn 1', 'A', promptFor(KINDS))
      const r = await run.add(kind, 'v3')
      facts.cli = { code: r.code, stderr: run.sanitize(r.stderr.trim()) }
      await run.waitStatus(kind, (s) => s === undefined || s.actual !== 'starting', 60_000)
      const after = await run.snapshot('after-v3')
      facts.revertAudit = run.audit()
      await run.newSession('B')
      const b = await run.turn('B new session after failed upgrade', 'B', promptFor(KINDS))
      const a = await run.turn('A turn after failed upgrade', 'A', promptFor(KINDS))
      run.check('cli exits non-zero', true, r.code !== 0, 'drift')
      run.check('B sees v1', 'v1', versionsOf(b, kind), 'drift')
      run.check('install record back to v1', 'v1', after.lock[short(kind)]?.version ?? null, 'drift')
      run.check('runtime actualVersion v1', 'v1', after.status[short(kind)]?.actualVersion ?? null, 'drift')
      run.check('A unaffected', 'v1', versionsOf(a, kind), 'drift')
      for (const other of KINDS.filter((k) => k !== kind))
        run.check(`other kind ${other} still v1 in B (no cascade)`, 'v1', versionsOf(b, other), 'drift')
      facts.bSeen = Object.fromEntries(KINDS.map((k) => [k, versionsOf(b, k)]))
      facts.pluginGone = versionsOf(b, kind) === 'none' || versionsOf(b, kind) === 'failed'
      extra.upgradeFailNotReverted =
        versionsOf(b, kind) !== 'v1' || after.lock[short(kind)]?.version !== 'v1' ? 1 : 0
      // A group manual recovery: rollback → trust → enable.
      const rb = await run.cli('plugins rollback', ['plugins', 'rollback', PACKAGE_ID[kind]])
      await new Promise((d) => setTimeout(d, 2000))
      const mid = await run.snapshot('after-rollback-command')
      const tr = await run.cli('plugins trust', ['plugins', 'trust', PACKAGE_ID[kind], '--yes'])
      const en = await run.cli('plugins enable', ['plugins', 'enable', PACKAGE_ID[kind], '--yes'])
      await run.waitStatus(kind, (s) => s === undefined || s.actual !== 'starting', 60_000)
      const end = await run.snapshot('after-manual-rollback')
      facts.manualRollback = {
        codes: [rb.code, tr.code, en.code],
        rollbackStderr: run.sanitize(rb.stderr.trim()),
        mid: mid.status[short(kind)] ?? null,
        end: end.status[short(kind)] ?? null,
      }
      await run.newSession('C')
      const c = await run.turn('C new session after manual rollback', 'C', promptFor(KINDS))
      run.check('manual rollback reaches v1 running', 'v1', versionsOf(c, kind), 'manual')
      facts.cSeen = Object.fromEntries(KINDS.map((k) => [k, versionsOf(c, k)]))
      const final = await run.snapshot('final')
      extra.wrongVersionCalls = wrongVersionCalls(run, final, KINDS)
      extra.duplicateRegistrations = duplicateObservations(run) + run.duplicateErrors().length
      return { record: { facts }, extra }
    },
    { id, group: 'tc', kind, op: 'upgrade-fail' },
  )
}

// ---------------------------------------------------------------------------------------- TC-01-03

export async function tc03(ctx: Context, kind: Kind, withSession: boolean): Promise<RunRecord> {
  const id = `TC-01-03${withSession ? 'b' : 'a'}-${kind}`
  return guarded(
    ctx,
    id,
    async (run) => {
      const facts: Record<string, unknown> = {}
      const extra: Partial<Counters> = {}
      const kinds = [kind]
      await run.begin(false)
      await installV1(run, kind)
      let before = 0
      if (withSession) {
        await turnIn(run, 'A turn 1', 'A', kinds, true)
        before = run.ledger('A').toolResults
      }
      if (kind === 'memory') {
        await selectMemory(run, false)
        if (withSession) await run.loadSession('A')
      }
      await run.snapshot('before')
      await run.cli('plugins disable', ['plugins', 'disable', PACKAGE_ID[kind]])
      const w = await run.waitStatus(kind, (r) => r?.actual === 'not-running', 120_000)
      facts.waitNotRunning = {
        ok: w.ok,
        ms: w.ms,
        last: w.row ? { desired: w.row.desired, actual: w.row.actual } : null,
      }
      let rm = await run.cli('plugins remove', ['plugins', 'remove', PACKAGE_ID[kind]])
      if (rm.code !== 0) {
        run.note('remove refused once; retrying after 5 s as the plan allows')
        await new Promise((d) => setTimeout(d, 5000))
        rm = await run.cli('plugins remove (retry)', ['plugins', 'remove', PACKAGE_ID[kind]])
      }
      run.check('remove succeeds', 0, rm.code, 'drift')
      run.note('waiting 65 s for idle container close (host-idle.ts:19)')
      await new Promise((d) => setTimeout(d, 65_000))
      const after = await run.snapshot('after')
      const pins = await run.cli('packages pins inspect', ['packages', 'pins', 'inspect'])
      run.check('lock has no entry', null, after.lock[short(kind)] ?? null, 'drift')
      run.check('status has no row', false, short(kind) in after.status, 'drift')
      run.check('runtime target has no row', 0, after.tree.rows[short(kind)] ?? 0, 'drift')
      run.check('package dirs gone', [], after.packageDirs, 'drift')
      run.check('pins inspect names no eval01 package', false, /agh-eval01/.test(pins.stdout), 'drift')
      facts.snapshotsLeft = after.snapshots[short(kind)] ?? []
      facts.generationPlugin = after.generationPlugins[short(kind)] ?? null
      facts.generationsWithPackage = after.generations
        .filter((g) => short(kind) in g.packages)
        .map((g) => ({ state: g.state, sessions: g.sessions, current: g.current }))
      if (!withSession)
        run.check(
          'no generation still holds the package',
          0,
          after.generations.filter((g) => short(kind) in g.packages).length,
          'drift',
        )
      await run.newSession('B')
      const b = await run.turn('B new session after remove', 'B', promptFor(kinds))
      run.check('new session has no observation of the plugin', 'none', versionsOf(b, kind), 'drift')
      if (withSession) {
        const a = await run.turn('A turn after remove', 'A', promptFor(kinds))
        facts.aAfterRemove = versionsOf(a, kind)
        const afterResults = run.ledger('A').toolResults
        facts.aToolResults = { before, after: afterResults }
        if (afterResults < before) extra.lostResults = before - afterResults
        run.check(
          'generations: package kept for A (draining, bound 1)',
          true,
          after.generations.some((g) => short(kind) in g.packages && g.sessions.includes('A')),
          'info',
        )
      }
      extra.duplicateRegistrations = duplicateObservations(run) + run.duplicateErrors().length
      return { record: { facts }, extra }
    },
    { id, group: 'tc', kind, op: withSession ? 'uninstall-with-session' : 'uninstall-no-session' },
  )
}

// ---------------------------------------------------------------------------------------- TC-01-04

export async function tc04(ctx: Context, kind: Kind): Promise<RunRecord> {
  const id = `TC-01-04-${kind}`
  return guarded(
    ctx,
    id,
    async (run) => {
      const facts: Record<string, unknown> = {}
      const extra: Partial<Counters> = {}
      const kinds = [kind]
      await run.begin(false)
      await installV1(run, kind)
      await turnIn(run, 'A turn 1', 'A', kinds, true)
      await run.snapshot('before-crash')
      // Crash variant: kill -9 the daemon while `plugins add v2` is staging/switching.
      const profileDir = run.root.profileDir()
      const txn = join(profileDir, '.agnes-package-transaction.json')
      const daemonPid = run.root.owner()?.pid
      // Kill the daemon the moment the transaction journal appears. A 20 ms poll missed it on Linux CI
      // (the journal lived < 20 ms, the kill landed after the commit), so watch the directory and kill
      // from the event; the poll stays as a fallback.
      const t0 = Date.now()
      let trigger = 'timeout 2500ms'
      let killed = false
      const killDaemon = (why: string) => {
        if (killed) return
        killed = true
        trigger = why
        if (daemonPid) {
          try {
            process.kill(daemonPid, 'SIGKILL')
          } catch {}
        }
      }
      let watcher: FSWatcher | undefined
      // Not on Windows: libuv asserts in fs-event.c (`!_wcsnicmp(filename, dir, dirlen)`) when the
      // watched path is an 8.3 short name such as RUNNER~1 under the Windows Users folder (CI run 47510934426); poll only.
      try {
        if (process.platform !== 'win32') watcher = watch(profileDir, (_event, name) => {
          if (String(name) === '.agnes-package-transaction.json')
            killDaemon(`transaction file event after ${Date.now() - t0}ms (exists=${existsSync(txn)})`)
        })
      } catch {}
      const children = daemonPid
        ? processTable()
            .filter((p) => p.ppid === daemonPid)
            .map((p) => p.pid)
        : []
      const child = spawn(process.execPath, [ENTRY, 'plugins', 'add', run.path(kind, 'v2'), '--yes'], {
        cwd: run.root.ws,
        env: run.root.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let cliErr = ''
      child.stderr.on('data', (d) => (cliErr += String(d)))
      const exited = new Promise<number>((done) => child.once('exit', (code) => done(code ?? -1)))
      const pollStart = Date.now()
      while (!killed && Date.now() - pollStart < 2500) {
        if (existsSync(txn)) {
          killDaemon(`transaction file seen after ${Date.now() - t0}ms`)
          break
        }
        await new Promise((d) => setTimeout(d, 5))
      }
      watcher?.close()
      killDaemon('timeout 2500ms')
      facts.crash = { trigger, daemonPid, daemonChildren: children }
      const code = await Promise.race([exited, new Promise<number>((d) => setTimeout(() => d(-2), 30_000))])
      facts.crash = { ...(facts.crash as object), cliCode: code, cliStderr: run.sanitize(cliErr.trim()) }
      await new Promise((d) => setTimeout(d, 1000))
      const orphans = processTable()
        .filter((p) => children.includes(p.pid))
        .map((p) => p.pid)
      facts.orphanWorkersAfterCrash = orphans
      await run.root.disconnect()
      const started = await run.cli('daemon start (after crash)', ['daemon', 'start'])
      if (started.code !== 0) run.infra.push(`daemon start after crash: ${started.stderr.slice(0, 200)}`)
      await run.waitStatus(kind, (r) => r === undefined || r.actual !== 'starting', 60_000)
      await new Promise((d) => setTimeout(d, 2000))
      const after = await run.snapshot('after-crash-restart')
      const lockV = after.lock[short(kind)]?.version ?? null
      run.check('lock is a whole version (v1 or v2)', true, lockV === 'v1' || lockV === 'v2', 'drift')
      run.check('runtime matches lock', lockV, after.status[short(kind)]?.actualVersion ?? null, 'drift')
      run.check('one runtime-target row', 1, after.tree.rows[short(kind)] ?? 0, 'drift')
      run.check('transaction log cleared', false, existsSync(txn), 'drift')
      const recovery = join(profileDir, '.agnes-package-recovery.jsonl')
      facts.recoveryLog = existsSync(recovery) ? readFileSync(recovery, 'utf8').trim().split('\n').length : 0
      facts.lockAfterCrash = lockV
      const b = await turnIn(run, 'B new session after crash', 'B', kinds, true)
      run.check('new session sees the lock version', lockV, versionsOf(b, kind), 'drift')
      const toolsB = await run.toolsHash('B')
      if (toolsB && toolsB.echoCount > 1)
        extra.duplicateRegistrations = (extra.duplicateRegistrations ?? 0) + 1
      await run.loadSession('A')
      const a = await run.turn('A cold resume after crash', 'A', promptFor(kinds))
      run.check('A still v1 after crash', 'v1', versionsOf(a, kind), 'drift')
      // Worker variant: kill -9 the shared worker; the daemon should start a new one.
      const pid2 = run.root.owner()?.pid
      if (pid2) run.root.daemonPids.add(pid2)
      const workers = pid2
        ? processTable().filter((p) => p.ppid === pid2 && /worker\.(mjs|js|exe)|worker\b/i.test(p.command))
        : []
      facts.workerIdentification =
        'children of the daemon pid (owner.json) whose command runs dist/local/worker.mjs'
      facts.workersKilled = workers.map((w) => w.pid)
      for (const w of workers) {
        try {
          process.kill(w.pid, 'SIGKILL')
        } catch {}
      }
      const t1 = Date.now()
      let replaced = false
      while (Date.now() - t1 < 60_000) {
        const now = pid2
          ? processTable().filter((p) => p.ppid === pid2 && /worker\.(mjs|js|exe)|worker\b/i.test(p.command))
          : []
        if (now.length && now.every((w) => !workers.some((o) => o.pid === w.pid))) {
          replaced = true
          break
        }
        await new Promise((d) => setTimeout(d, 500))
      }
      facts.workerReplacedMs = replaced ? Date.now() - t1 : null
      await run.waitStatus(kind, (r) => r?.actual === 'running', 60_000)
      const afterWorker = await run.snapshot('after-worker-kill')
      const c = await turnIn(run, 'C new session after worker kill', 'C', kinds, true)
      run.check('worker restarted', true, replaced, 'drift')
      run.check('new session after worker kill sees the lock version', lockV, versionsOf(c, kind), 'drift')
      run.check(
        'one runtime-target row after worker kill',
        1,
        afterWorker.tree.rows[short(kind)] ?? 0,
        'drift',
      )
      const toolsC = await run.toolsHash('C')
      if (toolsC && toolsC.echoCount > 1)
        extra.duplicateRegistrations = (extra.duplicateRegistrations ?? 0) + 1
      const final = await run.snapshot('final')
      extra.wrongVersionCalls = wrongVersionCalls(run, final, kinds)
      extra.duplicateRegistrations =
        (extra.duplicateRegistrations ?? 0) + duplicateObservations(run) + run.duplicateErrors().length
      return { record: { facts }, extra }
    },
    { id, group: 'tc', kind, op: 'crash-and-worker-kill' },
  )
}

// ---------------------------------------------------------------------------------------- TC-01-05

export async function tc05ab(ctx: Context): Promise<RunRecord> {
  return guarded(
    ctx,
    'TC-01-05ab',
    async (run) => {
      const facts: Record<string, unknown> = {}
      let falseSuccess = 0
      await run.begin(false)
      // 05a: a required injected service nobody provides.
      const a = await run.cli('plugins add needs-service', ['plugins', 'add', run.fx.needsService, '--yes'])
      const trajectory: unknown[] = []
      for (const wait of [0, 5000, 25_000]) {
        await new Promise((d) => setTimeout(d, wait))
        const row = await run.status('needs-service')
        trajectory.push({
          afterMs: wait,
          desired: row?.desired,
          actual: row?.actual,
          actualReason: row?.actualReason,
          primary: row?.primaryStatus,
        })
      }
      const row = await run.status('needs-service')
      const primary = (row?.primaryStatus ?? {}) as Record<string, unknown>
      await run.newSession('S')
      const tools = await run.sessions
        .get('S')
        ?.tools()
        .catch(() => undefined)
      const hasTool = Boolean(tools?.tools.some((t) => t.name === 'eval01_needs_service'))
      facts['05a'] = {
        cliCode: a.code,
        cliStderr: run.sanitize(a.stderr.trim()),
        cliStdoutTail: run.sanitize(a.stdout.trim()).slice(-400),
        trajectory,
        newSessionHasTool: hasTool,
      }
      run.check(
        '05a primaryStatus is blocked/dependency-missing',
        'blocked/dependency-missing',
        `${primary.state}/${primary.reasonCode}`,
        'drift',
      )
      run.check('05a new session has no tool', false, hasTool, 'drift')
      if (a.code === 0 && (row?.actual === 'running' || primary.state === 'ready') && hasTool) falseSuccess++
      // 05b: a bundle needs an MCP connection that does not exist.
      const b = await run.cli('plugins add needs-mcp', ['plugins', 'add', run.fx.needsMcp, '--yes'])
      await run.waitStatus('needs-mcp' as Kind, (r) => r === undefined || r.actual !== 'starting', 30_000)
      const brow = await run.status('needs-mcp')
      const bprimary = (brow?.primaryStatus ?? {}) as Record<string, unknown>
      const launch = await run.cli('launch needs-mcp agent', [
        '-p',
        'hello',
        '--agent',
        `${PACKAGE_ID['needs-mcp']}#agent`,
      ])
      facts['05b'] = {
        cliCode: b.code,
        primary: bprimary,
        launch: {
          code: launch.code,
          stderr: run.sanitize(launch.stderr.trim()),
          stdout: run.sanitize(launch.stdout.trim()).slice(-300),
        },
      }
      run.check('05b install not blocked', 0, b.code, 'drift')
      run.check('05b primaryStatus reason mcp-required', 'mcp-required', bprimary.reasonCode, 'drift')
      run.check(
        '05b launch refused with MCP_UNAVAILABLE naming the connection',
        true,
        launch.code !== 0 &&
          /MCP_UNAVAILABLE/.test(launch.stderr + launch.stdout) &&
          /eval01-missing-mcp/.test(launch.stderr + launch.stdout),
        'drift',
      )
      if (launch.code === 0) falseSuccess++
      return { record: { facts }, extra: { missingDependencyFalseSuccess: falseSuccess } }
    },
    { id: 'TC-01-05ab', group: 'tc', kind: 'all', op: 'missing-dependency' },
  )
}

export async function tc05c(ctx: Context): Promise<RunRecord> {
  return guarded(
    ctx,
    'TC-01-05c',
    async (run) => {
      const facts: Record<string, unknown> = {}
      let falseSuccess = 0
      await run.begin(true)
      await new Promise((d) => setTimeout(d, 3000))
      const { json } = await run.root.cliJson<{ packages: { id: string; actual: string }[] }>([
        'plugins',
        'status',
      ])
      facts.bundledPluginsActual = Object.fromEntries((json?.packages ?? []).map((p) => [p.id, p.actual]))
      const s = await run.newSession('S')
      const opened = run.turns.find((t) => t.label === 'S open')
      facts.sessionOpen = s ? 'opened' : opened?.error
      let turn: Turn | undefined
      if (s) turn = await run.turn('S turn', 'S', 'show remembered preferences')
      facts.turn = turn ? { ok: turn.ok, reason: turn.reason, error: turn.error } : null
      const err = opened?.error ?? turn?.error ?? ''
      run.check(
        '05c new session refused with E_PROVIDER_UNKNOWN',
        true,
        /E_PROVIDER_UNKNOWN/.test(err),
        'drift',
      )
      if (s && turn?.ok) falseSuccess++
      facts.audit = run.audit()
      return { record: { facts }, extra: { missingDependencyFalseSuccess: falseSuccess } }
    },
    { id: 'TC-01-05c', group: 'tc', kind: 'memory', op: 'missing-memory-provider' },
  )
}

export function listAll(): { id: string; run: (ctx: Context) => Promise<RunRecord> }[] {
  const out: { id: string; run: (ctx: Context) => Promise<RunRecord> }[] = []
  for (const kind of KINDS)
    for (const op of OPS) out.push({ id: `S-${kind}-${op}`, run: (c) => matrixScenario(c, kind, op) })
  out.push({ id: 'TC-01-01', run: tc01 })
  for (const kind of KINDS) out.push({ id: `TC-01-02-${kind}`, run: (c) => tc02(c, kind) })
  for (const kind of KINDS)
    for (const s of [false, true])
      out.push({ id: `TC-01-03${s ? 'b' : 'a'}-${kind}`, run: (c) => tc03(c, kind, s) })
  for (const kind of KINDS) out.push({ id: `TC-01-04-${kind}`, run: (c) => tc04(c, kind) })
  out.push({ id: 'TC-01-05ab', run: tc05ab })
  out.push({ id: 'TC-01-05c', run: tc05c })
  return out
}

export const pkgDirsExist = (dir: string) => existsSync(dir) && readdirSync(dir).length > 0
