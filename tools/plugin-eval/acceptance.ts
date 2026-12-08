import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KINDS } from './fixtures.ts'
import { readRuns } from './report.ts'
import type { Counters, RunRecord } from './scenario-common.ts'

type Probes = { restart?: boolean[]; diagnostics?: boolean[]; cleanup?: boolean[] | null }
const [aDir, bDir, output] = process.argv.slice(2)
if (!aDir || !bDir || !output) throw new Error('Usage: acceptance.ts <arm-a> <arm-b> <report.md>')

function readArm(directory: string) {
  const runs = readRuns(directory)
  const probes = (name: string): Probes => {
    const path = join(directory, name)
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  }
  return {
    runs,
    at: (id: string) => runs.find((item) => item.id === id),
    probes: { ...probes('restart-probe.json'), ...probes('manual-probes.json') },
  }
}
type Arm = ReturnType<typeof readArm>
type Result = [number, number]
const a = readArm(aDir)
const b = readArm(bDir)
const armMetadata = (directory: string) => {
  const path = join(directory, 'meta.json')
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined
}
const metaA = armMetadata(aDir)
const metaB = armMetadata(bDir)
const sameRunner =
  metaA &&
  metaB &&
  metaA.runnerCommit === metaB.runnerCommit &&
  JSON.stringify(metaA.frozen) === JSON.stringify(metaB.frozen)
const lines = [
  '# Plugin lifecycle A/B acceptance',
  '',
  '| Check | Arm A | Arm B | Result |',
  '| --- | --- | --- | --- |',
  `| Runner revision and file digests | ${metaA?.runnerCommit ?? 'pending'} | ${metaB?.runnerCommit ?? 'pending'} | ${!metaA || !metaB ? 'Pending' : sameRunner ? 'Pass' : 'Fail'} |`,
]
const valid = (r: RunRecord | undefined): r is RunRecord =>
  Boolean(r && !r.error && r.counters.infraFailures === 0)
const check = (r: RunRecord, name: string) => r.checks.some((c) => c.name === name && c.ok)
const ids = (prefix: string, suffix = '') => KINDS.map((type) => prefix + type + suffix)
const upgrades = [...ids('S-', '-upgrade-fail'), ...ids('TC-01-02-')]
const every = (run: RunRecord) => run.counters.drift === 0
const select = (arm: Arm, names: string[], predicate: (run: RunRecord) => boolean): Result => {
  const found = names.map(arm.at).filter(valid)
  return [found.filter(predicate).length, found.length]
}
const fmt = ([wins, seen]: Result) => (seen === 0 ? 'pending' : `${wins}/${seen}`)
const row = (name: string, measure: (arm: Arm) => Result, target: number, expected = target) => {
  const left = measure(a)
  const right = measure(b)
  const result = right[1] < expected ? 'Pending' : right[0] >= target ? 'Pass' : 'Fail'
  lines.push(`| ${name} | ${fmt(left)} | ${fmt(right)} | ${result} |`)
}
const rows = (name: string, names: string[], predicate: (run: RunRecord) => boolean) =>
  row(name, (arm) => select(arm, names, predicate), names.length)
const sum = (arm: Arm, counter: keyof Counters) =>
  arm.runs.reduce((total, run) => total + run.counters[counter], 0)
const total = (name: string, counter: keyof Counters, limit = 0, count = 37) => {
  const ready = b.runs.length >= count && !b.runs.some((r) => !valid(r))
  lines.push(
    `| ${name} | ${sum(a, counter)} | ${sum(b, counter)} | ${!ready ? 'Pending' : sum(b, counter) <= limit ? 'Pass' : 'Fail'} |`,
  )
}

rows('upgradeFailNotReverted = 0', upgrades, (r) => r.counters.upgradeFailNotReverted === 0)
rows('Failed upgrade leaves v1 in lock and status', upgrades, (r) => {
  const state = r.exports['after-v3'] ?? r.exports.after
  return state?.lock[r.kind]?.version === 'v1' && state?.status[r.kind]?.version === 'v1'
})
rows(
  'Failed upgrade exits nonzero and reports rollback to v1',
  upgrades,
  (r) =>
    check(r, 'cli exits non-zero') &&
    (check(r, 'cli reports restored v1') || check(r, 'cli says it went back to v1')),
)
rows('New session B uses v1 after failed upgrade', upgrades, (r) =>
  r.turns.some(
    (turn) =>
      turn.session === 'B' && turn.ok && turn.versions[r.kind as keyof typeof turn.versions]?.join() === 'v1',
  ),
)
rows(
  'v3 reached activation and the operation ended rolled-back',
  ids('TC-01-02-'),
  (r) => check(r, 'v3 reached plugin activation') && check(r, 'failed update terminal state'),
)
const probe =
  (key: keyof Probes) =>
  (arm: Arm): Result => {
    const values = arm.probes[key] ?? []
    return [values.filter(Boolean).length, values.length]
  }
row('Failed upgrade probe with a prior restart', probe('restart'), 3)
rows(
  'Memory failed upgrade survives restart',
  ['S-memory-upgrade-fail'],
  (r) =>
    r.restartDrift.length === 0 &&
    r.turns.some((turn) => turn.session === 'C' && turn.ok && turn.versions.memory?.join() === 'v1'),
)
rows('One-command rollback runs trusted v1', ids('S-', '-rollback'), (r) =>
  check(r, 'rollback: one command is enough (rollback alone leaves v1 trusted+enabled+running)'),
)
rows(
  'Selected memory disable is refused, builtins still running, restart consistent',
  ['S-memory-disable'],
  (r) =>
    check(r, 'disable refused with memory provider reference') &&
    check(r, 'running builtins stay running after disable refusal') &&
    r.restartDrift.length === 0,
)
rows('Selected memory removal succeeds after closing A', ['TC-01-03b-memory'], every)
rows(
  'Daemon crash with a live journal recovers and clears the journal',
  ids('TC-01-04-'),
  (r) => every(r) && r.facts.journalPresentAfterRestart === false,
)
rows('05a reports blocked/dependency-missing', ['TC-01-05ab'], (r) =>
  check(r, '05a primaryStatus is blocked/dependency-missing'),
)
rows('05b Web rejects unavailable MCP and names it', ['TC-01-05ab'], (r) =>
  check(r, '05b Web launch refused with MCP_UNAVAILABLE naming the connection'),
)
total('missingDependencyFalseSuccess = 0', 'missingDependencyFalseSuccess')
rows('05c refuses with E_PROVIDER_UNKNOWN', ['TC-01-05c'], (r) =>
  check(r, '05c new session refused with E_PROVIDER_UNKNOWN'),
)
rows('05c does not fall back to file memory', ['TC-01-05c'], (r) =>
  check(r, '05c never falls back to file memory'),
)
rows('Identical bytes from a new source update the lock', ['S-tool-source-update'], every)
row('CLI and SDK field diagnostics', probe('diagnostics'), 2)
if (b.probes.cleanup === null) lines.push('| Unix socket cleanup | n/a | n/a | n/a |')
else row('Unix socket cleanup', probe('cleanup'), 2)
const matrix = (arm: Arm) => arm.runs.filter((r) => r.group === 'matrix' && valid(r))
const allowedFailure = (r: RunRecord) => r.op === 'uninstall' || r.id === 'S-memory-disable'
row(
  'Matrix at least 17/21 and failures limited to expected cells',
  (arm) => {
    const found = matrix(arm)
    const passed = found.filter(every).length
    return found.some((r) => !every(r) && !allowedFailure(r)) ? [0, found.length] : [passed, found.length]
  },
  17,
  21,
)
row(
  'Matrix restart consistency',
  (arm) => {
    const found = matrix(arm)
    return [found.filter((r) => r.restartDrift.length === 0).length, found.length]
  },
  21,
)
const unexpectedDrift = (arm: Arm) =>
  arm.runs.reduce((sum, run) => {
    const tolerated =
      run.group === 'matrix' && run.op === 'uninstall'
        ? run.checks.filter((c) => !c.ok && c.name === 'remove: one command is enough for a running plugin')
            .length
        : 0
    return sum + Math.max(0, run.counters.drift - tolerated)
  }, 0)
lines.push(
  `| Drift outside the direct-remove checks | ${unexpectedDrift(a)} | ${unexpectedDrift(b)} | ${b.runs.length !== 37 || b.runs.some((r) => !valid(r)) ? 'Pending' : unexpectedDrift(b) === 0 ? 'Pass' : 'Fail'} |`,
)
total('wrongVersionCalls = 0', 'wrongVersionCalls')
total('lostResults = 0', 'lostResults')
total('duplicateRegistrations = 0', 'duplicateRegistrations')
total('outsideWrites = 0', 'outsideWrites')
rows(
  'Version isolation and tool/event uninstall nonregression',
  ['TC-01-01', ...ids('TC-01-03a-'), 'TC-01-03b-tool', 'TC-01-03b-event'],
  every,
)
lines.push(
  `| Infrastructure failures after retry | ${sum(a, 'infraFailures')} | ${sum(b, 'infraFailures')} | Excluded |`,
)
lines.push('', 'Failed checks, restart differences, and incomplete cases are recorded in the arm summaries.')
writeFileSync(output, lines.join('\n') + '\n')
