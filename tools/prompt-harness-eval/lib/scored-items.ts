import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { assertOutcome, assertTerminalState, type CellKey } from './env-failures.js'
import type { Observation } from './paired-stats.js'
import { moduleRoot } from './paths.js'

export const formats = {
  ifeval: ['ifeval-40', 'ifeval-40.jsonl'],
  longbench: ['longbench-10', 'longbench-10.jsonl'],
  bfcl: ['bfcl-40', 'bfcl-40.jsonl'],
  zh20: ['zh20', 'zh-highfreq-20.json'],
  'zh-unseen-15': ['zh-unseen-15', 'zh-unseen-15.json'],
} as const
export type Benchmark = keyof typeof formats
export const benchmarks = Object.keys(formats) as Benchmark[]
export const manifestPath = (bench: Benchmark) => join(moduleRoot, 'manifests', formats[bench][1])
export const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
export const save = (path: string, value: unknown) =>
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
export interface ScoredItem {
  arm?: string
  rep?: number
  model?: string
  benchmark?: string
  id?: string
  key?: number
  _id?: string
  scored?: boolean
  outcome?: string
  blocked?: boolean
  infraFailed?: { reason: string } | null
  excluded?: string
  strict?: { follow_all_instructions: boolean; follow_instruction_list: boolean[] } | null
  loose?: { follow_all_instructions: boolean; follow_instruction_list: boolean[] } | null
  valid?: boolean
  lenient?: boolean
  passed?: boolean
  score?: number | null
  failures?: string[]
}
export function idOf(row: ScoredItem) {
  const id = row.id ?? row.key ?? row._id
  if (id === undefined || id === '') throw new Error('Missing task ID')
  return String(id)
}
export function measurement(row: ScoredItem, bench: Benchmark, loose = false): number | null {
  if (row.infraFailed || row.blocked || row.excluded) return null
  if (row.outcome?.startsWith('TIMEOUT_') || row.outcome?.startsWith('REQUEST_CONTRACT_')) return 0
  const value = rawScore(row, bench, loose)
  if (typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value)))
    throw new Error('Missing score for ' + idOf(row))
  return Number(value)
}

export function observation(
  scope: Omit<CellKey, 'taskId' | 'benchmark'>,
  bench: Benchmark,
  row: ScoredItem,
): Observation {
  const key = { ...scope, benchmark: bench, taskId: idOf(row) }
  for (const field of ['arm', 'rep', 'model', 'benchmark'] as const)
    if (row[field] !== undefined && row[field] !== key[field])
      throw new Error('Archive identity mismatch on ' + field)
  if (row.blocked !== undefined && typeof row.blocked !== 'boolean') throw new Error('Invalid blocked state')
  if (row.infraFailed != null && row.infraFailed.reason !== 'UPSTREAM_TRANSPORT')
    throw new Error('Invalid infra classification')
  const blocked = !!row.blocked,
    infraFailed = !!row.infraFailed
  const outcome =
    row.outcome === undefined ? row.infraFailed?.reason || (blocked ? 'blocked' : 'completed') : row.outcome
  if (row.scored !== undefined && row.scored !== (!row.excluded && !blocked && !infraFailed))
    throw new Error('Contradictory score eligibility for ' + key.taskId)
  if (row.excluded !== undefined) {
    if (bench !== 'ifeval' || row.key !== 374 || typeof row.excluded !== 'string' || !row.excluded.trim())
      throw new Error('Invalid protocol exclusion')
    // Validate the producing turn before replacing its eligibility with the protocol exclusion.
    const diagnostic = { blocked, infraFailed, outcome }
    assertOutcome(outcome, infraFailed, blocked, outcome === 'excluded', key.taskId)
    const excluded = {
      ...key,
      scored: false,
      excluded: true,
      excludedReason: row.excluded,
      blocked: false,
      infraFailed: false,
      strict: null,
      lenient: null,
      outcome: 'excluded',
      ...((outcome !== 'completed' && outcome !== 'excluded') || blocked
        ? { excludedDiagnostics: diagnostic }
        : {}),
    }
    assertTerminalState(excluded)
    return excluded
  }
  return assertTerminalState({
    ...key,
    scored: !blocked && !infraFailed,
    blocked,
    infraFailed,
    outcome,
    strict: measurement(row, bench),
    lenient: measurement(row, bench, true),
  })
}

export function rawScore(row: ScoredItem, bench: Benchmark, loose: boolean) {
  return bench === 'longbench'
    ? row.score
    : bench === 'ifeval'
      ? (loose ? row.loose : row.strict)?.follow_all_instructions
      : bench === 'bfcl'
        ? loose
          ? (row.lenient ?? row.valid)
          : row.valid
        : row.passed
}
