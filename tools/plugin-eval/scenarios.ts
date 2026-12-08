// The lifecycle matrix and acceptance cases shared by both product builds.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { diffPaths, restartView, type V } from './export.ts'
import { sourceUpdate, tc04, tc05ab, tc05c } from './fault-scenarios.ts'
import { KINDS, type Kind, PACKAGE_ID } from './fixtures.ts'
import { promptFor, versionsOf } from './harness.ts'
import {
  builtinActual,
  type Context,
  type Counters,
  duplicateObservations,
  expectSeen,
  expectState,
  guarded,
  installV1,
  type RunRecord,
  selectMemory,
  short,
  turnIn,
  wrongVersionCalls,
} from './scenario-common.ts'

export type { Context, Counters, RunRecord } from './scenario-common.ts'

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
      const memoryDisable = kind === 'memory' && op === 'disable'
      const builtinBefore = memoryDisable ? await builtinActual(run) : null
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
        const result = await run.cli('plugins disable', ['plugins', 'disable', PACKAGE_ID[kind]])
        opCode = result.code
        if (memoryDisable) {
          run.check(
            'disable refused with memory provider reference',
            true,
            result.code !== 0 && result.stderr.includes('providers.memory:eval01-memory'),
            'drift',
          )
          const current = await builtinActual(run)
          const prior = Object.entries(builtinBefore ?? {}).filter(([, value]) => value === 'running')
          run.check(
            'running builtins stay running after disable refusal',
            true,
            prior.length > 0 && prior.every(([id]) => current?.[id] === 'running'),
            'drift',
          )
        } else await run.waitStatus(kind, (r) => r?.actual !== 'running' && r?.actual !== 'starting', 30_000)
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
        const rb = await run.cli('plugins rollback', ['plugins', 'rollback', PACKAGE_ID[kind], '--yes'])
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
          rb.code === 0 &&
            mid.status[short(kind)]?.version === 'v1' &&
            mid.status[short(kind)]?.actualVersion === 'v1' &&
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
      if (!memoryDisable && op !== 'upgrade-fail' && op !== 'rollback' && op !== 'uninstall')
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
        disable: memoryDisable
          ? {
              installed: 'v1',
              desired: 'enabled',
              actual: 'running',
              trusted: true,
              actualVersion: 'v1',
              treeRows: 1,
              fresh: 'v1',
              boundA: 'v1',
            }
          : {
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
      const t2 = await run.turn(
        'A turn 2 (in-flight call during upgrades)',
        'A',
        promptFor(KINDS, IN_FLIGHT_MS),
        {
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
        },
      )
      await upgrades
      const callEnd = run
        .observations()
        .find((o) => o.sessionKey === key && o.event === 'call' && o.turn === 2)
      upgradeTimes.callEndedAt = callEnd?.at
      facts.upgradeTimes = upgradeTimes
      facts.firstUpgradeFinishedDuringCall = Boolean(callEnd && String(upgradeTimes.toolDoneAt) < callEnd.at)
      facts.inFlightMs = IN_FLIGHT_MS
      facts.allUpgradesFinishedDuringCall = Boolean(
        callEnd &&
          KINDS.every((k) => upgradeTimes[`${k}DoneAt`] && String(upgradeTimes[`${k}DoneAt`]) < callEnd.at),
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
      for (const k of KINDS) {
        const installed = await run.add(k, 'v1')
        if (installed.code !== 0) {
          run.check(`install ${k} v1 before upgrade`, 0, installed.code, 'drift')
          return { record: { facts }, extra }
        }
      }
      await selectMemory(run, true)
      await run.newSession('A')
      await run.turn('A turn 1', 'A', promptFor(KINDS))
      const r = await run.add(kind, 'v3')
      facts.cli = { code: r.code, stderr: run.sanitize(r.stderr.trim()) }
      await run.waitStatus(kind, (s) => s === undefined || s.actual !== 'starting', 60_000)
      const after = await run.snapshot('after-v3')
      const journal = JSON.parse(
        readFileSync(join(run.root.home, 'daemon', 'package-operations', 'operations.json'), 'utf8'),
      ) as {
        operations: { operation: { operation: string; packageId: string; state: string } }[]
      }
      const terminal = journal.operations
        .map((row) => row.operation)
        .findLast((operation) => operation.operation === 'update' && operation.packageId === PACKAGE_ID[kind])
      run.check(
        'v3 reached plugin activation',
        true,
        run.observations().some((row) => row.kind === kind && row.version === 'v3' && row.event === 'apply'),
        'drift',
      )
      run.check('failed update terminal state', 'rolled-back', terminal?.state, 'drift')
      run.check('cli reports restored v1', true, /rolled back to 1\.0\.0/.test(r.stderr), 'drift')
      run.check('status.version restored to v1', 'v1', after.status[short(kind)]?.version, 'drift')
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
      if (terminal?.state === 'rolled-back') {
        const final = await run.snapshot('final')
        extra.duplicateRegistrations = duplicateObservations(run) + run.duplicateErrors().length
        extra.wrongVersionCalls = wrongVersionCalls(run, final, KINDS)
        return { record: { facts }, extra }
      }
      // Manual recovery measures the A arm after recording the failed operation.
      const rb = await run.cli('plugins rollback', ['plugins', 'rollback', PACKAGE_ID[kind], '--yes'])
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
      let disabled = await run.cli('plugins disable', ['plugins', 'disable', PACKAGE_ID[kind]])
      if (withSession && kind === 'memory') {
        const providerBlocker =
          disabled.code !== 0 && disabled.stderr.includes('providers.memory:eval01-memory')
        run.check('first disable names the selected provider', true, providerBlocker, 'drift')
        if (providerBlocker) {
          const session = run.sessionKey('A')
          if (!session) throw new Error('No session to close')
          await run.root.closeEvalSession(session)
          run.sessions.delete('A')
          run.note('Session A closed and its memory provider left the live catalog of the same worker.')
          disabled = await run.cli('plugins disable (after A closed)', [
            'plugins',
            'disable',
            PACKAGE_ID[kind],
          ])
          run.check('disable succeeds after A closes', 0, disabled.code, 'drift')
        }
      }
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
      if (withSession && run.sessions.has('A')) {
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

export function listAll(): { id: string; run: (ctx: Context) => Promise<RunRecord> }[] {
  const out: { id: string; run: (ctx: Context) => Promise<RunRecord> }[] = []
  for (const kind of KINDS)
    for (const op of OPS) out.push({ id: `S-${kind}-${op}`, run: (c) => matrixScenario(c, kind, op) })
  out.push({ id: 'S-tool-source-update', run: sourceUpdate })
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
