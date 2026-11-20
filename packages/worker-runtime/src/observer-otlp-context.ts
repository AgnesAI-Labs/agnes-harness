import type { ObserverLocalOtlpGuard } from '@agnes/host'
import type { ObservabilityExportScope, ObservabilityObservationContext } from '@agnes/observability/contract'
import {
  isOtlpScopeDescriptor,
  type OtlpScopeDescriptor,
  otlpAuthorizationBytes,
} from '@agnes/observability/observer'
import { inspectJsonData, jcs } from '@agnes/protocol'

export type { OtlpScopeDescriptor } from '@agnes/observability/observer'
export type OtlpContextControl = {
  version: 1
  ownerGeneration: string
  workerGeneration: number
  hostIncarnation: string
  sequence: number
  nonce: string
  scopeId: string
  operation: 'install' | 'seal' | 'fence' | 'retire'
  descriptor?: OtlpScopeDescriptor
}
type RecordScope = {
  descriptor: OtlpScopeDescriptor
  context: ObservabilityObservationContext
  abort: AbortController
  state: 'installing' | 'active' | 'sealing' | 'fenced' | 'retired'
  bytes: number
  originalDrain?: Promise<void>
  drainReady: Promise<void>
  acceptDrain(): void
  proof?: ObserverLocalOtlpGuard
  jobs: Map<string, { bytes: number; sourceSeq: number }>
  authorizations: Set<Promise<void>>
  completedThrough: number
  execution?: object
  /** Original page executions holding jobs of this scope; retirement joins them. */
  executions: Set<Promise<void>>
  /** The context reached the Host feed; only then can original provider work exist for it. */
  exposed: boolean
}
/**
 * N-2: the one closed refusal for a job or install whose scope the Worker fenced for good. Only this
 * fixed code crosses the link; Host text never does.
 */
export const OTLP_SCOPE_DEAD = 'E_OBSERVER_SCOPE_DEAD'
const scopeDeadErrors = new WeakSet<object>()
export function otlpScopeDead() {
  const error = Object.assign(Error('observerOtlpScopeDead'), { code: OTLP_SCOPE_DEAD })
  scopeDeadErrors.add(error)
  return error
}
/** Whether this Worker raised `error` itself with the closed scope-dead verdict. */
export const isOtlpScopeDead = (error: unknown) =>
  !!error && typeof error === 'object' && scopeDeadErrors.has(error)
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const bounded = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= max
const integer = (value: unknown, minimum = 0): value is number =>
  Number.isSafeInteger(value) && (value as number) >= minimum
function closed(value: object, keys: string) {
  return Object.keys(value).sort().join() === keys
}
function checked(raw: unknown): OtlpContextControl {
  const json = inspectJsonData(raw, 16 * 1024)
  if (!json.ok || !json.value || typeof json.value !== 'object') throw Error('observerOtlpControlRefused')
  const value = json.value as unknown as OtlpContextControl
  const keys = 'hostIncarnation,nonce,operation,ownerGeneration,scopeId,sequence,version,workerGeneration'
  if (
    !closed(value, value.operation === 'install' ? `descriptor,${keys}` : keys) ||
    value.version !== 1 ||
    !bounded(value.ownerGeneration, 128) ||
    !integer(value.workerGeneration, 1) ||
    !hash(value.hostIncarnation) ||
    !hash(value.scopeId) ||
    !hash(value.nonce) ||
    !integer(value.sequence, 1) ||
    !['install', 'seal', 'fence', 'retire'].includes(value.operation)
  )
    throw Error('observerOtlpControlRefused')
  if (value.operation === 'install' && !isOtlpScopeDescriptor(value.descriptor))
    throw Error('observerOtlpControlRefused')
  return structuredClone(value)
}

/** Authenticated private control owns local callbacks. Serialized descriptors never provide methods. */
export function createWorkerOtlpContexts(options: {
  prepare(
    value: OtlpScopeDescriptor,
    signal: AbortSignal,
    ownerGeneration: string,
    scope: ObservabilityExportScope,
  ): Promise<ObserverLocalOtlpGuard>
  workerGeneration: number
  hostIncarnation: string
  host(): object
  current(value: OtlpScopeDescriptor): unknown
  authorize(value: OtlpScopeDescriptor, signal: AbortSignal, scopeId: string): Promise<void>
  contentAllowed(value: OtlpScopeDescriptor): unknown
}) {
  const records = new Map<string, RecordScope>()
  let instance: object | undefined,
    owner: string | undefined,
    sequence = 0,
    bytes = 0,
    poisoned = false,
    jobCount = 0
  let outstanding = 0,
    latest: { text: string; result: Promise<unknown> } | undefined
  const fence = (id?: string) => {
    for (const record of records.values())
      if (!id || record.descriptor.sessionId === id) {
        record.state = 'fenced'
        record.abort.abort()
      }
  }
  const fail = (): never => {
    poisoned = true
    fence()
    throw Error('observerOtlpControlRefused')
  }
  const current = (record: RecordScope) => {
    try {
      const proof: unknown = record.proof?.current(),
        metadata: unknown = options.current(record.descriptor)
      if (proof instanceof Promise) void proof.catch(() => undefined)
      if (metadata instanceof Promise) void metadata.catch(() => undefined)
      return (
        !poisoned &&
        record.state !== 'retired' &&
        record.state !== 'fenced' &&
        !record.abort.signal.aborted &&
        proof === true &&
        instance === options.host() &&
        metadata === true
      )
    } catch {
      return false
    }
  }
  const install = (input: OtlpContextControl) => {
    const descriptor = input.descriptor!
    const tuple = jcs(descriptor)
    for (const record of records.values()) if (jcs(record.descriptor) === tuple) fail()
    const size = Buffer.byteLength(jcs(descriptor)) + 2 * otlpAuthorizationBytes(descriptor)
    if (records.has(input.scopeId) || records.size + jobCount >= 512 || bytes + size > 1024 * 1024) fail()
    const abort = new AbortController()
    let acceptDrain!: () => void
    const drainReady = new Promise<void>((resolve) => {
      acceptDrain = resolve
    })
    const record = {
      descriptor,
      abort,
      drainReady,
      acceptDrain,
      state: 'installing',
      bytes: size,
      jobs: new Map(),
      completedThrough: 0,
      authorizations: new Set(),
      executions: new Set(),
      exposed: false,
    } as RecordScope
    const scope: ObservabilityExportScope = Object.freeze({
      signal: abort.signal,
      destinationKey: descriptor.destinationKey,
      beforeSend: () => current(record),
      contentAllowed: () => {
        if (!current(record)) return false
        try {
          const allowed = options.contentAllowed(descriptor)
          if (allowed instanceof Promise) void allowed.catch(() => undefined)
          return allowed === true && current(record)
        } catch {
          return false
        }
      },
      authorizeSend: (signal: AbortSignal) => {
        if (signal.aborted || !current(record)) return Promise.reject(Error('observerOtlpAuthorityRefused'))
        if (record.authorizations.size >= 2) return Promise.reject(Error('observerOtlpAuthorityRetained'))
        // Exactly two fixed original tickets: one active Host action and one transport execution.
        // Registration precedes original IPC/actor invocation; no queue or authorization cache.
        const original = Promise.resolve().then(async () => {
          signal.throwIfAborted()
          if (!current(record)) throw Error('observerOtlpAuthorityRefused')
          await options.authorize(descriptor, AbortSignal.any([signal, abort.signal]), input.scopeId)
          signal.throwIfAborted()
          if (!current(record)) throw Error('observerOtlpAuthorityRefused')
        })
        record.authorizations.add(original)
        const settled = () => record.authorizations.delete(original)
        void original.then(settled, settled)
        return original
      },
    })
    record.context = Object.freeze({ scope })
    records.set(input.scopeId, record)
    bytes += size
  }
  return {
    control(raw: unknown): Promise<unknown> {
      try {
        const input = checked(raw),
          text = jcs(input)
        if (
          poisoned ||
          input.workerGeneration !== options.workerGeneration ||
          input.hostIncarnation !== options.hostIncarnation ||
          (owner !== undefined && owner !== input.ownerGeneration) ||
          (instance !== undefined && instance !== options.host())
        )
          fail()
        if (input.sequence === sequence && latest?.text === text) return latest.result
        if (input.sequence !== sequence + 1 || outstanding >= (input.operation === 'fence' ? 8 : 7)) fail()
        instance ??= options.host()
        owner ??= input.ownerGeneration
        if (input.operation === 'install') install(input)
        const record = records.get(input.scopeId) ?? fail()
        if (input.operation === 'seal' && (record.state === 'active' || record.state === 'installing'))
          record.state = 'sealing'
        if (input.operation === 'fence') {
          record.state = 'fenced'
          record.abort.abort()
        }
        if (input.operation === 'retire' && record.state !== 'sealing' && record.state !== 'fenced') fail()
        sequence = input.sequence
        outstanding++
        const result = (async () => {
          if (input.operation === 'install') {
            try {
              const proof = await options.prepare(
                record.descriptor,
                record.abort.signal,
                input.ownerGeneration,
                record.context.scope,
              )
              const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted')?.get
              if (
                !proof ||
                typeof proof.current !== 'function' ||
                !aborted ||
                aborted.call(proof.signal) !== false
              )
                throw Error('observerOtlpControlRefused')
              record.proof = proof
              const invalidate = () => record.abort.abort()
              proof.signal.addEventListener('abort', invalidate, { once: true })
              record.abort.signal.addEventListener(
                'abort',
                () => proof.signal.removeEventListener('abort', invalidate),
                { once: true },
              )
              if (proof.signal.aborted) invalidate()
              if (record.state !== 'installing' || !current(record)) throw Error('observerOtlpControlRefused')
              record.state = 'active'
            } catch {
              record.state = 'fenced'
              record.abort.abort()
              // The fenced record never became active, so nothing was installed under it.
              throw otlpScopeDead()
            }
          }
          if (input.operation === 'retire') {
            // Arrival only wakes this counted retirement; the exact original promise is
            // still required and awaited separately before any cleanup credit. A context the
            // Host feed never received has no original provider work (N-2); its page
            // executions are still joined.
            if (record.exposed) {
              await record.drainReady
              const original = record.originalDrain
              if (!original) throw Error('observerOtlpControlRefused')
              await original
            }
            if (record.executions.size) await Promise.allSettled([...record.executions])
            record.state = 'retired'
            record.abort.abort()
            await Promise.allSettled(record.authorizations)
            records.delete(input.scopeId)
            bytes -= record.bytes
            jobCount -= record.jobs.size
          }
          return {
            version: 1,
            ownerGeneration: owner,
            workerGeneration: options.workerGeneration,
            hostIncarnation: options.hostIncarnation,
            sequence: input.sequence,
            nonce: input.nonce,
            scopeId: input.scopeId,
            operation: input.operation,
          }
        })().finally(() => {
          outstanding--
        })
        latest = { text, result }
        return result
      } catch {
        poisoned = true
        fence()
        return Promise.reject(Error('observerOtlpControlRefused'))
      }
    },
    context(scopeId: string, id: string): ObservabilityObservationContext | undefined {
      const record = records.get(scopeId)
      if (record?.state !== 'active' || record.descriptor.sessionId !== id || !current(record)) return
      record.exposed = true
      return record.context
    },
    /**
     * N-2: whether this session's scope serves no further page; such a scope is fenced, so the verdict
     * is final. `failed` fences one whose original execution ended without every page. A missing or
     * foreign record is not this verdict.
     */
    refuse(scopeId: string, id: string, failed = false) {
      const record = records.get(scopeId)
      if (!record || record.descriptor.sessionId !== id) return false
      // An execution that settled without completing its jobs leaves its token: no later job is admitted.
      const stale = record.execution !== undefined && !record.executions.size
      if (!failed && record.state === 'active' && current(record) && !stale) return false
      if (record.state === 'active' || record.state === 'installing') {
        record.state = 'fenced'
        record.abort.abort()
      }
      return true
    },
    descriptor(scopeId: string, id: string) {
      const record = records.get(scopeId)
      return record?.state === 'active' && record.descriptor.sessionId === id && current(record)
        ? structuredClone(record.descriptor)
        : undefined
    },
    retainJob(
      scopeId: string,
      id: string,
      jobId: string,
      value: unknown,
      execution: object,
      settled: Promise<void>,
    ) {
      const record = records.get(scopeId),
        checked = inspectJsonData(value, 16 * 1024)
      const sourceSeq =
        checked.ok && checked.value && typeof checked.value === 'object' && !Array.isArray(checked.value)
          ? (checked.value as { sourceSeq?: unknown }).sourceSeq
          : undefined
      if (
        record?.state !== 'active' ||
        record.descriptor.sessionId !== id ||
        !current(record) ||
        !checked.ok ||
        !hash(jobId) ||
        !integer(sourceSeq, 1) ||
        sourceSeq <= record.completedThrough ||
        (record.execution !== undefined && record.execution !== execution) ||
        records.size + jobCount >= 512
      )
        throw Error('observerOtlpPageRefused')
      for (const item of records.values()) if (item.jobs.has(jobId)) throw Error('observerOtlpPageRefused')
      const size = Buffer.byteLength(jcs(checked.value))
      if (bytes + size > 1024 * 1024) throw Error('observerOtlpPageRefused')
      record.execution ??= execution
      if (!record.executions.has(settled)) {
        record.executions.add(settled)
        void settled.then(() => record.executions.delete(settled))
      }
      record.jobs.set(jobId, { bytes: size, sourceSeq: sourceSeq as number })
      record.bytes += size
      bytes += size
      jobCount++
    },
    completeJob(scopeId: string, id: string, jobId: string, execution: object) {
      const record = records.get(scopeId),
        job = record?.jobs.get(jobId)
      if (!record || !job || record.descriptor.sessionId !== id || record.execution !== execution)
        throw Error('observerOtlpPageRefused')
      record.completedThrough = Math.max(record.completedThrough, job.sourceSeq)
      record.jobs.delete(jobId)
      record.bytes -= job.bytes
      bytes -= job.bytes
      jobCount--
      if (!record.jobs.size) delete record.execution
    },
    finish(scope: ObservabilityExportScope, drained?: Promise<void>) {
      for (const record of records.values())
        if (record.context.scope === scope) {
          if (record.state === 'active') record.state = 'sealing'
          if (drained instanceof Promise && !record.originalDrain) {
            record.originalDrain = drained
            record.acceptDrain()
          }
          return
        }
    },
    fence,
    health: () => ({ records: records.size + jobCount, bytes }),
  }
}
