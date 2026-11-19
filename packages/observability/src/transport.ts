import { deploymentFetch } from '@agnes/system-node/deployment-network'
import {
  type ObservabilityConfig,
  observabilityDestinationKey,
  observabilityEndpoints,
  resolveHeaders,
  validateObservability,
} from './config.js'
import { observabilityContentAllowed } from './content.js'
import type {
  ObservabilityExportScope,
  ObservabilityHealth,
  ObservabilityObservationContext,
} from './contract.js'
import { aggregateMetrics } from './metrics.js'
import { validExportScope } from './scope.js'

export type Resource = Record<string, string>
type Signal = 'traces' | 'metrics' | 'logs'
type Row = {
  signal: Signal
  value: unknown
  resource: Resource
  size: number
  queuedAt: number
  config: ObservabilityConfig
  generation: number
  content: boolean
  scopes: readonly ObservabilityExportScope[]
}
const attributes = (values: Resource) =>
  Object.entries(values).map(([key, stringValue]) => ({ key, value: { stringValue } }))

/** One bounded queue, including in-flight records. Collector failures never escape to execution. */
export class OtlpTransport {
  private queue: Row[] = []
  private readonly seals = new WeakMap<
    ObservabilityExportScope,
    { promise: Promise<void>; resolve(): void }
  >()
  private readonly drainingScopes = new Set<ObservabilityExportScope>()
  readonly lifetimeDrained?: Promise<void>
  private resolveLifetime: (() => void) | undefined
  drainScope(scope: ObservabilityExportScope): Promise<void> {
    const previous = this.seals.get(scope)
    if (previous) return previous.promise
    if (this.drainingScopes.size >= 512) return Promise.reject(Error('observerScopeCapacity'))
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    this.seals.set(scope, { promise, resolve })
    this.drainingScopes.add(scope)
    this.completedScopes()
    return promise
  }
  private completedScopes(): void {
    for (const scope of this.drainingScopes) {
      if (this.inFlight?.scopes.includes(scope) || this.queue.some((row) => row.scopes.includes(scope)))
        continue
      this.drainingScopes.delete(scope)
      this.seals.get(scope)?.resolve()
    }
    if (this.closed && !this.pending && !this.inFlight && !this.queue.length) this.resolveLifetime?.()
  }
  private bytes = 0
  private inFlight:
    | {
        generation: number
        count: number
        bytes: number
        retired: boolean
        scopes: readonly ObservabilityExportScope[]
      }
    | undefined
  private readonly scopeListeners = new Map<ObservabilityExportScope, () => void>()
  private readonly metricEnds = new Map<string, string>()
  private pending: Promise<void> | undefined
  // Set while the active exchange waits only on an original scope authorization or network execution.
  // That original keeps the exchange's slot and proofs until it settles; an unproved one settles only
  // with its owning process, so disposal must not join it.
  private originalWait = false
  private readonly originalWaiters = new Set<() => void>()
  private closed = false
  private closing: Promise<void> | undefined
  private readonly abort = new AbortController()
  private captureAbort = new AbortController()
  private generation = 0
  private timer: ReturnType<typeof setTimeout> | undefined
  // Queue age and retry deadlines share one monotonic clock; wall time is only for health dates.
  private retryAt = 0
  private attempts = 0
  private lastExportAt: string | undefined
  private lastStatus: ObservabilityHealth['status'] = 'idle'
  dropped = 0
  failures = 0
  constructor(
    private config: ObservabilityConfig,
    private readonly owner: { requireAuthorization?: boolean } = {},
  ) {
    this.config = validateObservability(config)
    if (owner.requireAuthorization)
      this.lifetimeDrained = new Promise((resolve) => {
        this.resolveLifetime = resolve
      })
    this.schedule()
  }
  configure(config: ObservabilityConfig): void {
    const next = validateObservability(config)
    const destination = (value: ObservabilityConfig) =>
      JSON.stringify([value.endpoint, value.tracesEndpoint, value.metricsEndpoint, value.logsEndpoint])
    if (
      !next.enabled ||
      destination(next) !== destination(this.config) ||
      this.config.redaction !== next.redaction
    ) {
      this.generation++
      this.captureAbort.abort()
      this.captureAbort = new AbortController()
      this.dropped += this.queue.length
      this.queue = []
      this.bytes = 0
      this.metricEnds.clear()
      this.clearScopeListeners()
      this.retryAt = 0
      this.attempts = 0
      this.lastStatus = 'idle'
      this.completedScopes()
    }
    this.config = next
    this.schedule()
  }
  private batchSize(config = this.config): number {
    return config.batchSize ?? Math.min(512, config.queueSize ?? 1024)
  }
  private schedule(): void {
    clearTimeout(this.timer)
    this.timer = undefined
    const first = this.queue[0]
    if (this.closed || this.closing || this.pending || !first) return
    const threshold =
      this.queue.length >= this.batchSize(first.config)
        ? performance.now()
        : first.queuedAt + (first.config.batchMs ?? 5000)
    this.timer = setTimeout(
      () => void this.flush(false),
      Math.max(0, Math.ceil(Math.max(threshold, this.retryAt) - performance.now())),
    )
    this.timer.unref()
  }
  health(): ObservabilityHealth {
    return {
      status: this.closed ? 'closed' : this.lastStatus,
      queued: this.queue.length,
      dropped: this.dropped,
      failures: this.failures,
      ...(this.lastExportAt ? { lastExportAt: this.lastExportAt } : {}),
    }
  }
  private clearScopeListeners(): void {
    for (const [scope, listener] of this.scopeListeners) scope.signal.removeEventListener('abort', listener)
    this.scopeListeners.clear()
  }
  private releaseScopeListeners(): void {
    for (const [scope, listener] of this.scopeListeners) {
      if (this.queue.some((row) => row.scopes.includes(scope))) continue
      scope.signal.removeEventListener('abort', listener)
      this.scopeListeners.delete(scope)
    }
  }
  private purgeScope(scope: ObservabilityExportScope): void {
    const removed = this.queue.filter((row) => row.scopes.includes(scope))
    this.queue = this.queue.filter((row) => !row.scopes.includes(scope))
    this.bytes -= removed.reduce((total, row) => total + row.size, 0)
    this.dropped += removed.length
    if (this.inFlight?.scopes.includes(scope)) this.inFlight.retired = true
    this.releaseScopeListeners()
    this.completedScopes()
    this.schedule()
  }
  add(
    signal: Signal,
    value: unknown,
    resource: Resource = {},
    context?: ObservabilityObservationContext,
    content = false,
  ): void {
    this.enqueue(signal, value, resource, context?.scope ? [context.scope] : [], content)
  }
  /** The trusted caller supplies metadata and both original turn scopes. */
  addPairedTrace(
    value: unknown,
    resource: Resource,
    parent: ObservabilityExportScope,
    child: ObservabilityExportScope,
  ): void {
    this.enqueue('traces', value, resource, [parent, child], false)
  }
  private enqueue(
    signal: Signal,
    value: unknown,
    resource: Resource,
    scopes: readonly ObservabilityExportScope[],
    content: boolean,
  ): void {
    if (this.closed || this.closing || !this.config.enabled) return
    if (
      (this.owner.requireAuthorization && !scopes.length) ||
      (scopes.length === 2 && scopes[0] === scopes[1]) ||
      scopes.some(
        (scope) =>
          !validExportScope(scope) ||
          this.seals.has(scope) ||
          scope.signal.aborted ||
          scope.destinationKey !== observabilityDestinationKey(this.config),
      ) ||
      (content && scopes.some((scope) => !observabilityContentAllowed(scope)))
    ) {
      this.dropped++
      return
    }
    const encoded = JSON.stringify([value, resource])
    const size = Buffer.byteLength(encoded) + 512
    // Revoked rows leave the eligible queue, but their request retains capacity until settlement.
    const retired =
      this.inFlight && (this.inFlight.retired || this.inFlight.generation !== this.generation)
        ? this.inFlight
        : undefined
    if (
      this.queue.length + (retired?.count ?? 0) >= (this.config.queueSize ?? 1024) ||
      this.bytes + (retired?.bytes ?? 0) + size > 1024 * 1024
    ) {
      this.dropped++
      return
    }
    const captured = JSON.parse(encoded) as [unknown, Resource]
    this.queue.push({
      signal,
      value: captured[0],
      resource: captured[1],
      size,
      queuedAt: performance.now(),
      config: this.config,
      generation: this.generation,
      content,
      scopes,
    })
    this.bytes += size
    for (const scope of scopes) {
      if (this.scopeListeners.has(scope)) continue
      const listener = () => this.purgeScope(scope)
      this.scopeListeners.set(scope, listener)
      scope.signal.addEventListener('abort', listener, { once: true })
      if (scope.signal.aborted) listener()
    }
    this.schedule()
  }
  flush(force = true): Promise<void> {
    if (this.pending) return this.pending
    const first = this.queue[0]
    if (this.closed || !first) return Promise.resolve()
    if (
      performance.now() < this.retryAt ||
      (!force &&
        this.queue.length < this.batchSize(first.config) &&
        performance.now() - first.queuedAt < (first.config.batchMs ?? 5000))
    ) {
      this.schedule()
      return Promise.resolve()
    }
    clearTimeout(this.timer)
    this.pending = this.drain().finally(() => {
      this.pending = undefined
      this.completedScopes()
      this.schedule()
    })
    return this.pending
  }
  private async drain(): Promise<void> {
    const generation = this.generation
    let remaining = this.queue.length
    while (!this.closed && remaining > 0 && this.queue.length) {
      const first = this.queue[0]!
      const rows: Row[] = []
      for (const row of this.queue) {
        if (
          row.signal !== first.signal ||
          row.config !== first.config ||
          row.scopes.length !== first.scopes.length ||
          row.scopes.some((scope, index) => scope !== first.scopes[index]) ||
          row.content !== first.content ||
          JSON.stringify(row.resource) !== JSON.stringify(first.resource) ||
          rows.length >= Math.min(512, remaining, this.batchSize(first.config))
        )
          break
        rows.push(row)
      }
      const resource = {
        attributes: attributes({
          'service.name': 'agnes-harness',
          'service.version': '0.0.0',
          ...first.resource,
        }),
      }
      const scope = { name: '@agnes/observability', version: '1.0.0' }
      const values =
        first.signal === 'metrics'
          ? aggregateMetrics(
              rows.map((row) => row.value),
              new Map(this.metricEnds),
            )
          : rows.map((row) => row.value)
      const body = JSON.stringify(
        first.signal === 'traces'
          ? { resourceSpans: [{ resource, scopeSpans: [{ scope, spans: values }] }] }
          : first.signal === 'logs'
            ? { resourceLogs: [{ resource, scopeLogs: [{ scope, logRecords: values }] }] }
            : { resourceMetrics: [{ resource, scopeMetrics: [{ scope, metrics: values }] }] },
      )
      const reservation = {
        generation,
        retired: false,
        scopes: first.scopes,
        count: rows.length,
        bytes: rows.reduce((size, row) => size + row.size, 0),
      }
      this.inFlight = reservation
      let result: number | 'retry'
      try {
        result = await this.send(first, body, rows.length)
      } finally {
        this.inFlight = undefined
        this.completedScopes()
      }
      if (generation !== this.generation || reservation.retired) return
      if (result === 'retry') {
        this.failures++
        this.lastStatus = 'backoff'
        this.retryAt =
          performance.now() +
          Math.ceil(Math.min(30000, 1000 * 2 ** Math.min(this.attempts++, 5) * (1 + Math.random() * 0.2)))
        return
      }
      remaining -= rows.length
      this.queue.splice(0, rows.length)
      this.bytes -= reservation.bytes
      this.releaseScopeListeners()
      this.completedScopes()
      if (first.signal === 'metrics' && result === 0)
        aggregateMetrics(
          rows.map((row) => row.value),
          this.metricEnds,
        )
      this.dropped += result
      if (result) {
        this.failures++
        this.lastStatus = 'rejected'
      } else {
        this.lastStatus = 'ok'
        this.lastExportAt = new Date().toISOString()
      }
      this.attempts = 0
      this.retryAt = 0
    }
  }
  private async send(row: Row, body: string, count: number): Promise<number | 'retry'> {
    let originalDrain: Promise<void> | undefined
    try {
      const config = row.config
      const endpoint = observabilityEndpoints(config)[['traces', 'metrics', 'logs'].indexOf(row.signal)]!
      const headers = { ...resolveHeaders(config), 'content-type': 'application/json' }
      const refusal = new AbortController()
      const signal = AbortSignal.any([
        refusal.signal,
        this.abort.signal,
        this.captureAbort.signal,
        ...row.scopes.map((scope) => scope.signal),
        AbortSignal.timeout(config.timeoutMs ?? 3000),
      ])
      if (row.scopes.length < 2) {
        try {
          for (const scope of row.scopes) await this.original(scope.authorizeSend(signal))
        } catch {
          return count
        }
      } else {
        // Invoke both originals even if one throws synchronously, then join every settlement.
        const authorizations = row.scopes.map((scope) => {
          try {
            return Promise.resolve(scope.authorizeSend(signal)).catch((error) => {
              refusal.abort()
              throw error
            })
          } catch (error) {
            refusal.abort()
            return Promise.reject(error)
          }
        })
        const settled = await this.original(Promise.allSettled(authorizations))
        if (settled.some((result) => result.status === 'rejected')) return count
      }
      const current = () =>
        !signal.aborted &&
        row.generation === this.generation &&
        !(this.owner.requireAuthorization && !row.scopes.length) &&
        row.scopes.every(
          (scope) =>
            !scope.signal.aborted &&
            scope.destinationKey === observabilityDestinationKey(config) &&
            scope.destinationKey === observabilityDestinationKey(this.config),
        )
      if (!current() || (row.content && row.scopes.some((scope) => !observabilityContentAllowed(scope))))
        return count
      // Both final owner gates are strictly synchronous; no await separates them from execute.
      let allowed = true
      for (const scope of row.scopes) {
        try {
          const result: unknown = scope.beforeSend()
          if (result !== true) {
            if (result instanceof Promise) void result.catch(() => undefined)
            allowed = false
          }
        } catch {
          allowed = false
        }
      }
      // A gate may revoke either scope or reconfigure the destination.
      if (!allowed || !current()) return count
      const request: RequestInit = { method: 'POST', headers, body, redirect: 'error', signal }
      const execution = row.scopes.length ? deploymentFetch.execute?.(endpoint, request) : undefined
      if (row.scopes.length && !execution) return count
      if (execution) originalDrain = execution.drained
      const response = await (execution?.result ?? deploymentFetch(endpoint, request))
      if (!response.ok) {
        await response.body?.cancel()
        return [429, 502, 503, 504].includes(response.status) ? 'retry' : count
      }
      const reader = response.body?.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (reader) {
          const next = await reader.read()
          if (next.done) break
          total += next.value.byteLength
          if (total > 64 * 1024) {
            await reader.cancel()
            return count
          }
          chunks.push(next.value)
        }
      } finally {
        reader?.releaseLock()
      }
      const text = Buffer.concat(chunks).toString('utf8')
      let partial: Record<string, unknown> | undefined
      try {
        const response: unknown = text ? JSON.parse(text) : {}
        if (!response || typeof response !== 'object' || Array.isArray(response)) return count
        const value = (response as { partialSuccess?: unknown }).partialSuccess
        if (value !== undefined) {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return count
          partial = value as Record<string, unknown>
        }
      } catch {
        return count
      }
      const field =
        row.signal === 'traces'
          ? 'rejectedSpans'
          : row.signal === 'logs'
            ? 'rejectedLogRecords'
            : 'rejectedDataPoints'
      const value = partial && Object.hasOwn(partial, field) ? partial[field] : 0
      if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return count
      const rejected = Number(value)
      if (!Number.isSafeInteger(rejected) || rejected < 0) return count
      // Aggregated points do not identify which source rows were refused. Count all as uncertain.
      return row.signal === 'metrics' && rejected > 0 ? count : Math.min(count, rejected)
    } catch {
      return 'retry'
    } finally {
      // This is the SAME original HTTP/body execution; unknown completion cannot start a retry.
      if (originalDrain) await this.original(originalDrain)
    }
  }
  /** Returns the same original promise, so awaiting it keeps the exchange's exact ordering. */
  private original<T>(work: Promise<T>): Promise<T> {
    const original = Promise.resolve(work)
    const resumed = () => {
      this.originalWait = false
    }
    this.originalWait = true
    for (const wake of this.originalWaiters) wake()
    void original.then(resumed, resumed)
    return original
  }
  /** The active drain's own work: finished, or reduced to waiting on an original it must keep. */
  private ownWork(): Promise<void> {
    const pending = this.pending
    if (!pending || this.originalWait) return Promise.resolve()
    return new Promise((resolve) => {
      const wake = () => {
        this.originalWaiters.delete(wake)
        resolve()
      }
      this.originalWaiters.add(wake)
      void pending.then(wake, wake)
    })
  }
  dispose(): Promise<void> {
    this.closing ??= this.close()
    return this.closing
  }
  private async close(): Promise<void> {
    clearTimeout(this.timer)
    let expire!: () => void
    const expired = new Promise<void>((resolve) => {
      expire = resolve
    })
    const deadline = setTimeout(() => {
      this.closed = true
      this.abort.abort()
      expire()
    }, this.config.timeoutMs ?? 3000)
    try {
      if (this.config.shutdownPolicy !== 'discard') {
        while (!this.closed && this.queue.length) {
          await Promise.race([this.flush(), expired])
          if (this.retryAt > performance.now())
            await new Promise((resolve) =>
              setTimeout(resolve, Math.min(50, this.retryAt - performance.now())),
            )
        }
      }
    } finally {
      this.closed = true
      this.abort.abort()
      await this.ownWork()
      clearTimeout(deadline)
      // A retained exchange keeps its slot, scope seals and lifetime proof until its original settles.
      // Its rows are counted below; a late completion must not touch this closed accounting again.
      if (this.inFlight) this.inFlight.retired = true
      this.dropped += this.queue.length
      this.queue = []
      this.bytes = 0
      this.clearScopeListeners()
      this.completedScopes()
    }
  }
}
