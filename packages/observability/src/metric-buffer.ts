import type { ObservabilityConfig } from './config.js'
import { aggregateMetrics, type Metric } from './metrics.js'
import type { Resource } from './transport.js'

type Bucket = { config: ObservabilityConfig; resource: Resource; value: Metric }
/** Delta points awaiting export, independent of the log/span queue and of any in-flight batch. */
export class MetricBuffer {
  private buckets = new Map<string, Bucket>()
  private lost: Bucket | undefined
  seriesDropped = 0
  get size() {
    return this.buckets.size + (this.lost ? 1 : 0)
  }
  add(value: Metric, resource: Resource, config: ObservabilityConfig, generation: number) {
    const data = value.sum ?? value.gauge ?? value.histogram
    const point = data?.dataPoints[0]
    if (!point || data?.dataPoints.length !== 1 || !Array.isArray(point.attributes))
      throw new Error('missing metric point')
    if (value.histogram && (!/^\d{1,19}$/.test(point.count ?? '') || !Number.isFinite(point.sum)))
      throw new Error('invalid histogram')
    if (!value.histogram && !Number.isFinite(point.asDouble)) throw new Error('invalid metric value')
    const attributes = point.attributes as Array<{ key: string }>
    if (attributes.some((attribute) => typeof attribute?.key !== 'string'))
      throw new Error('invalid metric attributes')
    attributes.sort((left, right) => left.key.localeCompare(right.key))
    const key = JSON.stringify([generation, Object.entries(resource).sort(), value.name, attributes])
    const existing = this.buckets.get(key)
    if (existing) {
      existing.value = aggregateMetrics([existing.value, value], new Map())[0]!
      return
    }
    if (this.buckets.size >= 4096) {
      this.buckets.delete(this.buckets.keys().next().value!)
      this.seriesDropped++
      const now = String(BigInt(Date.now()) * 1000000n)
      if (this.lost) {
        const recorded = this.lost.value.sum!.dataPoints[0]!
        recorded.asDouble = (recorded.asDouble ?? 0) + 1
        recorded.timeUnixNano = now
      } else {
        this.lost = {
          config,
          resource: {},
          value: {
            name: 'agh.observability.series_dropped',
            unit: '1',
            sum: {
              aggregationTemporality: 1,
              isMonotonic: true,
              dataPoints: [{ attributes: [], startTimeUnixNano: now, timeUnixNano: now, asDouble: 1 }],
            },
          },
        }
      }
    }
    this.buckets.set(key, { value, resource: { ...resource }, config })
  }
  take() {
    if (this.lost) {
      const dropped = this.lost
      this.lost = undefined
      return dropped
    }
    const first = this.buckets.entries().next().value
    if (!first) return
    this.buckets.delete(first[0])
    return first[1]
  }
  clear() {
    this.buckets.clear()
    this.lost = undefined
  }
}
