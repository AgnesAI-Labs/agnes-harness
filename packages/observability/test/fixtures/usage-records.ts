import { observerRecordBytes, projectObserverTurn } from '@agnes/core-ledger/project/observer-usage'
import { type EventEnvelope, jcs, type ObserverProjectionRules, sha256Hex } from '@agnes/protocol'
import { createIngestManifest } from '../../src/ingest-contract.js'

export const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
const rulesDigest = sha256Hex(jcs(rules))
const event = (seq: number, type: string, data: unknown): EventEnvelope =>
  ({
    seq,
    type,
    data,
    lane: 'main',
    id: `synthetic-${seq}`,
    ts: `2026-11-01T00:00:0${seq}.000Z`,
    actor: { id: 'synthetic', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
    v: 1,
  }) as EventEnvelope
export function usageRecords() {
  const events = [
    event(1, 'x/observer/rules', { rules, rulesDigest }),
    event(2, 'x/observer/identity', { streamId: 'synthetic-stream', rulesDigest, rulesEventSeq: 1 }),
    event(3, 'x/observer/rules-boundary', { rulesDigest, effectiveAfterSeq: 3 }),
    event(4, 'turn/start', { turn: 1, trigger: 'user' }),
    event(5, 'cost/ledger', {
      purpose: 'inference',
      effectId: 'a',
      model: 'synthetic',
      billing: { usdMicros: 100, source: 'gateway', subscription: false },
    }),
    event(6, 'turn/end', { turn: 1, reason: 'completed' }),
    event(7, 'cost/ledger', {
      purpose: 'inference',
      effectId: 'b',
      model: 'synthetic',
      adjustment: { of: 5, delta: 0, usdMicrosDelta: 50, reason: 'settled' },
    }),
  ]
  return [6, 7].map((sourceCut) =>
    projectObserverTurn({
      streamId: 'synthetic-stream',
      turnStartSeq: 4,
      sourceCut,
      events,
      rules,
    }),
  )
}
export function usageRequest(records = usageRecords(), epoch = 1) {
  const bytes = records.map(observerRecordBytes)
  return {
    manifest: createIngestManifest({
      version: 'agh-observer-ingest/1',
      channel: 'usage',
      destinationId: 'synthetic-destination',
      streamId: 'synthetic-stream',
      epoch,
      rulesDigest,
      firstPreparedAt: '2026-11-01T00:00:00.000Z',
      records: records.map((record, index) => ({
        recordId: record.recordId,
        recordDigest: sha256Hex(new TextDecoder().decode(bytes[index])),
      })),
    }),
    body: Buffer.concat(bytes),
    records,
  }
}
export { observerRecordBytes }
