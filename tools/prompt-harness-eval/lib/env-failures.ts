import { STOP_REASON_TABLE } from '../../../packages/protocol/src/index.js'

export interface CellKey {
  arm: string
  model: string
  benchmark: string
  taskId: string
  rep: number
}
export interface TerminalCell extends CellKey {
  outcome: string
  strict: number | null
  lenient: number | null
  excluded?: boolean
  excludedReason?: string
  scored: boolean
  infraFailed: boolean
  blocked: boolean
}

export function cellKey(cell: CellKey) {
  if (
    ![cell.arm, cell.model, cell.benchmark, cell.taskId].every((v) => typeof v === 'string' && v.length) ||
    !Number.isSafeInteger(cell.rep) ||
    cell.rep < 1
  )
    throw new Error('Malformed cell key')
  return JSON.stringify([cell.arm, cell.model, cell.benchmark, cell.taskId, cell.rep])
}

export function assertOutcome(
  outcome: string,
  infraFailed: boolean,
  blocked: boolean,
  excluded: boolean,
  taskId: string,
) {
  if (
    typeof outcome !== 'string' ||
    !(
      Object.hasOwn(STOP_REASON_TABLE, outcome) ||
      /^(?:excluded|error(?::[\s\S]*)?|UPSTREAM_TRANSPORT|TIMEOUT_(?:MODEL_LATENCY|TOOL_LOOP)|REQUEST_CONTRACT_(?:HTTP_\d{3}|RESPONSE))$/.test(
        outcome,
      )
    )
  )
    throw new Error('Invalid terminal outcome for ' + taskId)
  if (
    (outcome === 'UPSTREAM_TRANSPORT') !== infraFailed ||
    (outcome === 'excluded') !== excluded ||
    (outcome === 'blocked') !== blocked ||
    (infraFailed && blocked) ||
    (excluded && (infraFailed || blocked))
  )
    throw new Error('Contradictory terminal outcome for ' + taskId)
}

export function assertTerminalState(row: TerminalCell) {
  const { scored, infraFailed, blocked, excluded = false, strict, lenient, outcome } = row
  const flags = [scored, infraFailed, blocked, excluded]
  if (!flags.every((v) => typeof v === 'boolean') || flags.filter(Boolean).length !== 1)
    throw new Error('Expected one terminal state for ' + cellKey(row))
  assertOutcome(outcome, infraFailed, blocked, excluded, cellKey(row))
  if (
    (excluded
      ? typeof row.excludedReason !== 'string' || !row.excludedReason.trim()
      : row.excludedReason !== undefined) ||
    (scored ? !Number.isFinite(strict) || !Number.isFinite(lenient) : strict !== null || lenient !== null)
  )
    throw new Error('Contradictory terminal state for ' + cellKey(row))
  return row
}

export function assertPlannedKeys(plan: CellKey[], actual: CellKey[], scope = 'archive') {
  const planned = new Set(plan.map(cellKey))
  const observed = new Set(actual.map(cellKey))
  if (observed.size !== actual.length || planned.size !== plan.length) throw new Error('Duplicate cell')
  for (const key of planned)
    if (!observed.has(key)) throw new Error('Missing cell in ' + scope + ' coverage: ' + key)
  for (const key of observed)
    if (!planned.has(key)) throw new Error('Unexpected cell in ' + scope + ' coverage: ' + key)
}

export function assertCoverage(plan: CellKey[], actual: TerminalCell[]) {
  assertPlannedKeys(plan, actual)
  actual.forEach(assertTerminalState)
}

export function requireQueries(ids: string[], queries: Set<string>, qrels: Set<string>) {
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate planned query')
  for (const id of ids) {
    if (!queries.has(id)) throw new Error('Missing query ' + id)
    if (!qrels.has(id)) throw new Error('Missing qrel ' + id)
  }
}

export function timeoutOutcome(toolCalls: readonly unknown[]) {
  return toolCalls.length ? 'TIMEOUT_TOOL_LOOP' : 'TIMEOUT_MODEL_LATENCY'
}
