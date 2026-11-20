import { createHash, randomBytes } from 'node:crypto'
import type { ObserverReceipt } from '@agnes/protocol'
import {
  createTelemetryNetwork,
  type TelemetryChannel,
  type TelemetryDestination,
  type TelemetryNetworkOptions,
  type TelemetryResult,
} from '@agnes/system-node/telemetry-network'
import {
  encodeIngestManifest,
  type IngestManifest,
  validateIngestAck,
  validateIngestManifest,
} from './ingest-contract.js'
import type { UsageDeliveryResult, UsageManifest, UsageReceipt } from './usage-delivery-contract.js'

export type IngestTransportResult =
  | Exclude<UsageDeliveryResult, { kind: 'committed' }>
  | { kind: 'receipt'; receipt: UsageReceipt; nonce: string; bodyDigest: string }
export type TrajectoryManifest = Extract<IngestManifest, { channel: 'trajectory' }>
export type TrajectoryReceipt = Extract<ObserverReceipt, { channel: 'trajectory' }>
/** One frame request. Only the final frame's validated ack is a receipt; 202 stores a frame only. */
export type TrajectoryFrameResult =
  | Exclude<UsageDeliveryResult, { kind: 'committed' }>
  | { kind: 'stored' }
  | { kind: 'receipt'; receipt: TrajectoryReceipt; nonce: string; bodyDigest: string }
type Pending = { channel: TelemetryChannel; beforeSend(): boolean; consumed: boolean; authorized: boolean }
type Response = Extract<TelemetryResult, { kind: 'response' }>

/** Sole restricted-network caller. The admission key is never itself send permission. */
export function createIngestTransport(options: {
  destination: TelemetryDestination
  resolveSecret: TelemetryNetworkOptions['resolveSecret']
}) {
  const destination = structuredClone(options.destination)
  const pending = new Map<string, Pending>()
  const network = createTelemetryNetwork({
    destinations: [destination],
    resolveSecret: options.resolveSecret,
    beforeSend(admission) {
      const request = pending.get(admission.admissionId)
      if (
        !request ||
        request.consumed ||
        admission.destinationId !== destination.id ||
        admission.channel !== request.channel
      )
        return false
      request.consumed = true
      request.authorized = request.beforeSend() === true
      return request.authorized
    },
  })
  // At most two requests per channel/home; the channels never borrow each other's slots.
  const busy = (channel: TelemetryChannel) =>
    [...pending.values()].filter((request) => request.channel === channel).length >= 2
  async function post<T>(
    channel: TelemetryChannel,
    manifest: IngestManifest,
    body: Uint8Array,
    signal: AbortSignal,
    beforeSend: () => boolean,
    settle: (response: Response, nonce: string, bodyDigest: string) => T,
  ): Promise<T | Exclude<UsageDeliveryResult, { kind: 'committed' }>> {
    const nonce = randomBytes(32).toString('hex'),
      bodyDigest = createHash('sha256').update(body).digest('hex'),
      admission: Pending = { channel, beforeSend, consumed: false, authorized: false }
    pending.set(nonce, admission)
    try {
      // post synchronously snapshots its byte inputs before its first asynchronous operation.
      const response = await network.post({
        destinationId: destination.id,
        channel,
        admissionId: nonce,
        body,
        manifest: Buffer.from(encodeIngestManifest(manifest), 'base64url'),
        signal,
      })
      if (response.kind === 'failure') {
        if (response.code === 'E_TELEMETRY_NETWORK' || response.code === 'E_TELEMETRY_TIMEOUT')
          return { kind: 'retry' }
        return {
          kind: 'blocked',
          reason:
            response.code === 'E_TELEMETRY_ADMISSION' || signal.aborted
              ? 'observerRequestFenced'
              : 'usageDeliveryUnavailable',
        }
      }
      if (!admission.authorized || signal.aborted) return { kind: 'blocked', reason: 'observerRequestFenced' }
      if (response.status === 429 || response.status >= 500)
        return {
          kind: 'retry',
          status: response.status,
          ...(response.retryAfterMs === undefined ? {} : { retryAfterMs: response.retryAfterMs }),
        }
      if (response.status === 401 || response.status === 403)
        return { kind: 'blocked', reason: 'usageDeliveryAuth' }
      if (response.status === 409) return { kind: 'blocked', reason: 'usageDeliveryConflict' }
      if (response.status < 200 || response.status >= 300)
        return { kind: 'blocked', reason: 'usageDeliveryWire' }
      return settle(response, nonce, bodyDigest)
    } finally {
      pending.delete(nonce)
    }
  }
  return {
    async request(
      manifest: UsageManifest,
      body: Uint8Array,
      signal: AbortSignal,
      beforeSend: () => boolean,
    ): Promise<IngestTransportResult> {
      const snapshot = validateIngestManifest(manifest)
      if (snapshot.channel !== 'usage' || snapshot.destinationId !== destination.id || busy('usage'))
        return { kind: 'blocked', reason: 'usageDeliveryInvalid' }
      return post(
        'usage',
        snapshot,
        body,
        signal,
        beforeSend,
        (response, nonce, bodyDigest): IngestTransportResult => {
          try {
            const receipt = validateIngestAck(snapshot, response.ack)
            if (receipt.channel !== 'usage') return { kind: 'blocked', reason: 'usageDeliveryWire' }
            return { kind: 'receipt', receipt, nonce, bodyDigest }
          } catch {
            return { kind: 'blocked', reason: 'usageDeliveryWire' }
          }
        },
      )
    },
    /** One retained raw frame. A non-final frame expects 202; only the final frame may acknowledge. */
    async requestFrame(
      manifest: TrajectoryManifest,
      frame: Uint8Array,
      signal: AbortSignal,
      beforeSend: () => boolean,
    ): Promise<TrajectoryFrameResult> {
      let snapshot: IngestManifest
      try {
        snapshot = validateIngestManifest(manifest)
      } catch {
        return { kind: 'blocked', reason: 'usageDeliveryInvalid' }
      }
      if (
        snapshot.channel !== 'trajectory' ||
        snapshot.destinationId !== destination.id ||
        !destination.channels.includes('trajectory') ||
        createHash('sha256').update(frame).digest('hex') !== snapshot.frameDigest ||
        busy('trajectory')
      )
        return { kind: 'blocked', reason: 'usageDeliveryInvalid' }
      const last = snapshot.frameIndex === snapshot.frameCount - 1,
        checked = snapshot
      return post(
        'trajectory',
        checked,
        frame,
        signal,
        beforeSend,
        (response, nonce, bodyDigest): TrajectoryFrameResult => {
          // A frame-stored 202 acknowledges no source sequence; on the final frame frames are missing.
          if (response.status === 202) return last ? { kind: 'retry' } : { kind: 'stored' }
          if (!last) return { kind: 'blocked', reason: 'usageDeliveryWire' }
          try {
            const receipt = validateIngestAck(checked, response.ack)
            if (receipt.channel !== 'trajectory') return { kind: 'blocked', reason: 'usageDeliveryWire' }
            return { kind: 'receipt', receipt, nonce, bodyDigest }
          } catch {
            return { kind: 'blocked', reason: 'usageDeliveryWire' }
          }
        },
      )
    },
    close: () => network.close(),
  }
}
