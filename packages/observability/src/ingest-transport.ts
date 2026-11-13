import { createHash, randomBytes } from 'node:crypto'
import {
  createTelemetryNetwork,
  type TelemetryDestination,
  type TelemetryNetworkOptions,
} from '@agnes/system-node/telemetry-network'
import { encodeIngestManifest, validateIngestAck, validateIngestManifest } from './ingest-contract.js'
import type { UsageDeliveryResult, UsageManifest, UsageReceipt } from './usage-delivery-contract.js'

export type IngestTransportResult =
  | Exclude<UsageDeliveryResult, { kind: 'committed' }>
  | { kind: 'receipt'; receipt: UsageReceipt; nonce: string; bodyDigest: string }
/** Sole restricted-network caller. The admission key is never itself send permission. */
export function createIngestTransport(options: {
  destination: TelemetryDestination
  resolveSecret: TelemetryNetworkOptions['resolveSecret']
}) {
  const destination = structuredClone(options.destination)
  const pending = new Map<string, { beforeSend(): boolean; consumed: boolean; authorized: boolean }>()
  const network = createTelemetryNetwork({
    destinations: [destination],
    resolveSecret: options.resolveSecret,
    beforeSend(admission) {
      const request = pending.get(admission.admissionId)
      if (
        !request ||
        request.consumed ||
        admission.destinationId !== destination.id ||
        admission.channel !== 'usage'
      )
        return false
      request.consumed = true
      request.authorized = request.beforeSend() === true
      return request.authorized
    },
  })
  return {
    async request(
      manifest: UsageManifest,
      body: Uint8Array,
      signal: AbortSignal,
      beforeSend: () => boolean,
    ): Promise<IngestTransportResult> {
      const snapshot = validateIngestManifest(manifest)
      if (snapshot.channel !== 'usage' || snapshot.destinationId !== destination.id || pending.size >= 2)
        return { kind: 'blocked', reason: 'usageDeliveryInvalid' }
      const nonce = randomBytes(32).toString('hex'),
        bodyDigest = createHash('sha256').update(body).digest('hex'),
        admission = { beforeSend, consumed: false, authorized: false }
      pending.set(nonce, admission)
      try {
        // post synchronously snapshots its byte inputs before its first asynchronous operation.
        const response = await network.post({
          destinationId: destination.id,
          channel: 'usage',
          admissionId: nonce,
          body,
          manifest: Buffer.from(encodeIngestManifest(snapshot), 'base64url'),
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
        if (!admission.authorized || signal.aborted)
          return { kind: 'blocked', reason: 'observerRequestFenced' }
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
        try {
          const receipt = validateIngestAck(snapshot, response.ack)
          if (receipt.channel !== 'usage') return { kind: 'blocked', reason: 'usageDeliveryWire' }
          return { kind: 'receipt', receipt, nonce, bodyDigest }
        } catch {
          return { kind: 'blocked', reason: 'usageDeliveryWire' }
        }
      } finally {
        pending.delete(nonce)
      }
    },
    close: () => network.close(),
  }
}
