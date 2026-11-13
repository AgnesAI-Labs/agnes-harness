import { createHash } from 'node:crypto'
import { jcs, type ObserverGrant } from '@agnes/protocol'
import {
  createIngestManifest,
  INGEST_LIMITS,
  validateIngestAck,
  validateIngestManifest,
} from './ingest-contract.js'
import type {
  UsageDeliveryReason,
  UsageDeliveryResult,
  UsageManifest,
  UsageSenderOptions,
} from './usage-delivery-contract.js'
import type { UsageSlot } from './usage-home-scheduler.js'
import type { UsagePair } from './usage-store.js'

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
function fail(reason: UsageDeliveryReason): never {
  throw Error(reason)
}
const reasons = new Set<UsageDeliveryReason>([
  'receiverUnverified',
  'observerGrantInactive',
  'observerRequestFenced',
  'observerClockRegression',
  'replayWindowExpired',
  'replayWindowUnknown',
  'usageDeliveryUnavailable',
  'usageDeliveryInvalid',
  'usageDeliveryAuth',
  'usageDeliveryConflict',
  'usageDeliveryWire',
  'usageDeliveryBusy',
  'usageDeliveryStopped',
  'storageBlocked',
])
const reason = (error: unknown): UsageDeliveryReason => {
  const value = error instanceof Error ? error.message : ''
  return reasons.has(value as UsageDeliveryReason)
    ? (value as UsageDeliveryReason)
    : 'usageDeliveryUnavailable'
}
const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      clearTimeout(timer)
      reject(Error('usageDeliveryStopped'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    timer.unref()
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
const pairsOf = (manifest: UsageManifest): UsagePair[] =>
  manifest.records.map((pair) => ({ recordId: pair.recordId, digest: pair.recordDigest }))

function createUsageBatch(options: UsageSenderOptions) {
  let lastObserved = 0
  const checkTime = (first?: string) => {
    const now = (options.now ?? Date.now)()
    if (!Number.isSafeInteger(now) || now < 0) fail('observerClockRegression')
    if (now < lastObserved - 300_000) fail('observerClockRegression')
    lastObserved = Math.max(now, lastObserved)
    if (first !== undefined) {
      const at = Date.parse(first)
      if (!Number.isFinite(at) || new Date(at).toISOString() !== first) fail('replayWindowUnknown')
      if (now < at - 300_000) fail('observerClockRegression')
      if (now - at >= 90 * 86_400_000) fail('replayWindowExpired')
    }
    return new Date(now).toISOString()
  }
  const manifestFor = (
    grant: ObserverGrant,
    pairs: readonly UsagePair[],
    firstPreparedAt: string,
  ): UsageManifest =>
    createIngestManifest({
      version: 'agh-observer-ingest/1',
      channel: 'usage',
      destinationId: grant.destinationId,
      streamId: grant.streamId,
      epoch: grant.epoch,
      rulesDigest: grant.rulesDigest,
      firstPreparedAt,
      records: pairs.map((pair) => ({ recordId: pair.recordId, recordDigest: pair.digest })),
    }) as UsageManifest
  const checkedManifest = (grant: ObserverGrant, value: UsageManifest) => {
    const manifest = validateIngestManifest(value)
    if (
      manifest.channel !== 'usage' ||
      grant.channel !== 'usage' ||
      manifest.destinationId !== grant.destinationId ||
      manifest.streamId !== grant.streamId ||
      manifest.epoch !== grant.epoch ||
      manifest.rulesDigest !== grant.rulesDigest
    )
      fail('usageDeliveryInvalid')
    checkTime(manifest.firstPreparedAt)
    return manifest as UsageManifest
  }
  const read = async (input: readonly UsagePair[], exact: boolean, signal: AbortSignal) => {
    if (
      !Array.isArray(input) ||
      input.length < 1 ||
      input.length > 64 ||
      new Set(input.map((p) => p.recordId)).size !== input.length
    )
      fail('usageDeliveryInvalid')
    const pairs: UsagePair[] = [],
      body = new Uint8Array(INGEST_LIMITS.usageBodyBytes)
    let size = 0
    for (const pair of input) {
      signal.throwIfAborted()
      if (!/^[a-f0-9]{64}$/.test(pair.recordId) || !/^[a-f0-9]{64}$/.test(pair.digest))
        fail('usageDeliveryInvalid')
      const bytes = await options.store.read(pair.recordId)
      signal.throwIfAborted()
      if (
        !bytes.length ||
        bytes.length > INGEST_LIMITS.recordBytes ||
        bytes.at(-1) !== 10 ||
        digest(bytes) !== pair.digest
      )
        fail('usageDeliveryInvalid')
      if (size + bytes.length > body.length) {
        if (exact) fail('usageDeliveryInvalid')
        break
      }
      body.set(bytes, size)
      size += bytes.length
      pairs.push({ ...pair })
    }
    if (!pairs.length) fail('usageDeliveryInvalid')
    // The view owns the single assembly buffer; the restricted transport owns the second snapshot.
    return { pairs, body: body.subarray(0, size) }
  }
  const accept = async (
    grant: ObserverGrant,
    manifest: UsageManifest,
    receipt: unknown,
    signal: AbortSignal,
  ) => {
    let checked: ReturnType<typeof validateIngestAck>
    try {
      checked = validateIngestAck(manifest, receipt)
    } catch {
      return fail('usageDeliveryWire')
    }
    if (checked.channel !== 'usage' || !checked.accepted.length) fail('usageDeliveryWire')
    signal.throwIfAborted()
    await options.store.accept(
      grant,
      checked.accepted.map((pair) => ({ recordId: pair.recordId, digest: pair.recordDigest })),
    )
    signal.throwIfAborted()
  }
  const batch = async (
    grant: ObserverGrant,
    signal: AbortSignal,
  ): Promise<UsageDeliveryResult | 'empty' | 'progress'> => {
    signal.throwIfAborted()
    // Never spend an original preparation window without an approved current receiver/grant.
    if (!options.owner) fail('receiverUnverified')
    await options.owner.ready(grant, signal)
    signal.throwIfAborted()
    checkTime()
    const recovered = await options.owner.recover(grant, signal)
    signal.throwIfAborted()
    if (!recovered || !['empty', 'selection', 'prepared', 'receipt'].includes(recovered.kind))
      fail('replayWindowUnknown')
    if (recovered.kind === 'receipt') {
      await accept(grant, checkedManifest(grant, recovered.manifest), recovered.receipt, signal)
      return 'progress'
    }
    let original: UsageManifest | undefined
    if (recovered.kind === 'prepared') original = checkedManifest(grant, recovered.manifest)
    const selection = original
      ? pairsOf(original)
      : recovered.kind === 'selection'
        ? recovered.pairs
        : await options.store.pending(grant, 64)
    signal.throwIfAborted()
    if (!selection.length) {
      if (recovered.kind !== 'empty') fail('replayWindowUnknown')
      return 'empty'
    }
    const { pairs, body } = await read(selection, recovered.kind !== 'empty', signal)
    const first =
      original?.firstPreparedAt ?? (recovered.kind === 'selection' ? recovered.firstPreparedAt : checkTime())
    checkTime(first)
    // Validate manifest bounds before durably preparing a fresh selection.
    manifestFor(grant, pairs, first)
    const prepared = await options.store.prepare(grant, pairs)
    signal.throwIfAborted()
    if (recovered.kind !== 'empty' && prepared.firstPreparedAt !== first) fail('replayWindowUnknown')
    checkTime(prepared.firstPreparedAt)
    const manifest = original ?? manifestFor(grant, pairs, prepared.firstPreparedAt)
    await options.owner.prepared(grant, manifest, digest(body), signal)
    signal.throwIfAborted()
    options.state('sending')
    const request = new AbortController()
    const deadline = setTimeout(() => request.abort(), 30_000)
    deadline.unref()
    let result: UsageDeliveryResult
    try {
      result = await options.owner.deliver(grant, manifest, body, AbortSignal.any([signal, request.signal]))
      signal.throwIfAborted()
      if (request.signal.aborted) return { kind: 'retry' }
    } catch (error) {
      if (request.signal.aborted && !signal.aborted) return { kind: 'retry' }
      throw error
    } finally {
      clearTimeout(deadline)
    }
    if (result.kind === 'committed') {
      await accept(grant, manifest, result.receipt, signal)
      return 'progress'
    }
    return result
  }
  return batch
}

/** One sender owns one session; construction and all owner ports are backend-only composition. */
export function createUsageSender(options: UsageSenderOptions) {
  const lifetime = new AbortController(),
    batch = createUsageBatch(options)
  let active: Promise<void> | undefined, activeGrant: string | undefined
  const run = async (grant: ObserverGrant, signal: AbortSignal, slot: UsageSlot) => {
    let attempt = 0
    try {
      for (;;) {
        const result = await slot(() => batch(grant, signal))
        if (result === 'empty') {
          options.state('idle')
          return
        }
        if (result === 'progress') {
          attempt = 0
          continue
        }
        if (result.kind === 'blocked') {
          options.state(reasons.has(result.reason) ? result.reason : 'usageDeliveryUnavailable')
          return
        }
        if (result.kind !== 'retry') fail('usageDeliveryWire')
        if (result.status === 401 || result.status === 403) fail('usageDeliveryAuth')
        if (result.status === 409) fail('usageDeliveryConflict')
        if (
          result.status !== undefined &&
          result.status !== 429 &&
          (!Number.isInteger(result.status) || result.status < 500 || result.status > 599)
        )
          fail('usageDeliveryWire')
        const random = (options.random ?? Math.random)()
        const jitter = Number.isFinite(random) ? Math.max(0, Math.min(1, random)) : 0
        const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt++, 5))
        let delay = Math.min(30_000, Math.floor(base * (1 + 0.2 * jitter)))
        if (
          (result.status === 429 || result.status === 503) &&
          typeof result.retryAfterMs === 'number' &&
          Number.isSafeInteger(result.retryAfterMs) &&
          result.retryAfterMs >= 0
        )
          delay = Math.max(delay, Math.min(300_000, result.retryAfterMs))
        options.state('retrying')
        await (options.wait ?? wait)(delay, signal)
        signal.throwIfAborted()
      }
    } catch (error) {
      options.state(signal.aborted ? 'usageDeliveryStopped' : reason(error))
    }
  }
  return {
    drain(input: ObserverGrant, caller: AbortSignal): Promise<void> {
      if (lifetime.signal.aborted) return Promise.resolve()
      const grant = structuredClone(input),
        key = jcs(grant)
      if (active) {
        if (activeGrant !== key) return Promise.reject(Error('observerRequestFenced'))
        return active
      }
      activeGrant = key
      const signal = AbortSignal.any([lifetime.signal, caller])
      active = options.scheduler
        .session(options.sessionId, signal, (slot) => run(grant, signal, slot))
        .catch((error: unknown) => {
          options.state(signal.aborted ? 'usageDeliveryStopped' : reason(error))
        })
        .finally(() => {
          active = undefined
          activeGrant = undefined
        })
      return active
    },
    async stop(): Promise<void> {
      lifetime.abort()
      await active
    },
  }
}
