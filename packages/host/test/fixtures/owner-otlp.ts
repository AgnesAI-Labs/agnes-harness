import { observabilityDestinationKey } from '@agnes/observability'
import type { ObservabilityObservationContext } from '@agnes/observability/contract'
import type { EventEnvelope, ObserverProjectionRules } from '@agnes/protocol'
import type { Host, ObserverAssemblyOptions } from '../../src/index.js'

const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
const actor = { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} }

/**
 * The home owner's half of OTLP session export for an in-process Host. A Host without an owner
 * never exports session telemetry; this fixture supplies the live destination scope and export
 * grant, then sends the committed ledger through the same backend `deliver` operation the daemon
 * uses. `content` additionally grants the scope's content permission.
 */
export function ownerOtlpExport(input: { endpoint: string; privateRoot: string; content?: boolean }) {
  const lifetime = new AbortController()
  const context: ObservabilityObservationContext = {
    scope: Object.freeze({
      signal: lifetime.signal,
      destinationKey: observabilityDestinationKey({ enabled: true, endpoint: input.endpoint }),
      authorizeSend: async (signal: AbortSignal) => signal.throwIfAborted(),
      beforeSend: () => !lifetime.signal.aborted,
      ...(input.content ? { contentAllowed: () => !lifetime.signal.aborted } : {}),
    }),
  }
  let stream: string | undefined
  const observer: ObserverAssemblyOptions = {
    privateRoot: input.privateRoot,
    rules: (version) => (version === rules.rulesVersion ? rules : undefined),
    authorize: async () => ({ actor, policy: { revision: 0, telemetryDisabled: false, destinations: [] } }),
    integrityAt: async () => 'a'.repeat(64),
    fenceRequests() {},
    continuity: {
      inspect: async () =>
        stream ? { state: 'continuous', continuityId: 'synthetic' } : { state: 'continuationRequired' },
      enroll: async (_id, value) => {
        stream = value
      },
      witness: async () => undefined,
    },
    authorizeExport: async () => {},
    canonicalExport: async (_id, { sourceCut }) => ({
      cut: {
        streamId: 'synthetic-stream',
        turnId: 'b'.repeat(64),
        turnStartSeq: 1,
        sourceCut,
        rulesDigest: 'c'.repeat(64),
      },
      projectionGeneration: 'synthetic-generation',
      sourceProof: { throughSeq: sourceCut, integrityDigest: 'd'.repeat(64) },
      destinationId: 'synthetic-collector',
      page: { entries: [] },
      context,
    }),
  }
  /** Delivers every committed event of each session, a bounded page at a time, as the owner does. */
  async function deliver(
    host: Host,
    sessions: readonly { readonly key: string; readonly lastSeq: number }[],
  ): Promise<void> {
    const backend = host.observerBackend
    if (!backend) throw new Error('missing Observer backend')
    const signal = new AbortController().signal
    for (const { key, lastSeq: toSeq } of sessions) {
      const privacy = await backend(key, 'privacy', {}, signal)
      for (let fromSeq = 1; fromSeq <= toSeq; ) {
        const page = (await backend(
          key,
          'scan',
          { fromSeq, toSeq, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
          signal,
        )) as { events: EventEnvelope[]; nextSeq: number }
        const last = page.events.at(-1)
        if (!last) break
        await backend(key, 'deliver', { toSeq: last.seq, events: page.events, privacy }, signal)
        fromSeq = page.nextSeq
      }
    }
  }
  return { observer, deliver, close: () => lifetime.abort() }
}
