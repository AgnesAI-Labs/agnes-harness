import type { CostLedger } from '@agnes/protocol'

const purposes = new Set([
  'inference',
  'compaction',
  'verifier',
  'subagent',
  'media',
  'tool',
  'title',
  'approval-guardian',
  'side-call',
])
type Metric = (
  name: string,
  value: number,
  kind: 'sum' | 'histogram',
  tags: Record<string, string>,
  monotonic?: boolean,
) => void
const creditMicros = (value: number) => Math.sign(value) * Math.round(Math.abs(value) * 1e6)
export function recordCostMetrics(row: CostLedger, lane: string, metric: Metric) {
  const tags = {
    'agh.lane': lane === 'main' || lane === 'refinement' || lane === 'maintenance' ? lane : 'other',
    ...(purposes.has(row.purpose) ? { 'agh.cost.purpose': row.purpose } : {}),
    ...(row.creditSource === 'gateway' || row.creditSource === 'estimated'
      ? { 'agh.cost.source': row.creditSource }
      : {}),
  }
  if (row.adjustment) {
    if (row.adjustment.usdMicrosDelta !== undefined)
      metric('agh.cost.adjustment_usd_micros', row.adjustment.usdMicrosDelta, 'sum', tags, false)
    metric('agh.cost.adjustment_credits_micros', creditMicros(row.adjustment.delta), 'sum', tags, false)
    return
  }
  for (const [key, name] of [
    ['input', 'input'],
    ['output', 'output'],
    ['cacheRead', 'cache_read'],
    ['cacheWrite', 'cache_write'],
    ['reasoning', 'reasoning'],
  ] as const) {
    const value = row.tokens?.[key]
    if (value !== undefined) metric('agh.tokens.' + name, value, 'sum', tags)
  }
  if (row.billing) metric('agh.cost.usd_micros', row.billing.usdMicros, 'sum', tags)
  if (row.credits !== undefined) metric('agh.cost.credits_micros', creditMicros(row.credits), 'sum', tags)
  const ttft = row.timing?.ttftMs ?? row.timing?.firstOutputMs
  const duration = row.timing?.durationMs ?? row.timing?.providerCallMs
  if (ttft !== undefined) metric('agh.model.ttft', ttft, 'histogram', tags)
  if (duration !== undefined) metric('agh.model.duration', duration, 'histogram', tags)
}
