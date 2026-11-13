import type { Host } from '@agnes/host'
import type { ObserverGrant, ObserverPrepared, ObserverReceipt } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createWorkerDeliveryLane } from '../src/observer-delivery-capabilities.js'

const grant = {
  channel: 'usage',
  destinationId: 'fixture',
  streamId: 'stream',
  epoch: 1,
  grantCut: 1,
  policyRevision: 1,
  rulesDigest: 'a'.repeat(64),
  rulesEventSeq: 1,
  continuityId: 'continuous',
} satisfies ObserverGrant
const manifest = {
  version: 'agh-observer-ingest/1',
  channel: 'usage',
  destinationId: 'fixture',
  streamId: 'stream',
  epoch: 1,
  batchId: 'b'.repeat(64),
  rulesDigest: grant.rulesDigest,
  firstPreparedAt: '2026-11-01T00:00:00.000Z',
  records: [{ recordId: 'c'.repeat(64), recordDigest: 'd'.repeat(64) }],
} satisfies ObserverPrepared
const receipt = {
  version: 'agh-observer-ingest/1',
  channel: 'usage',
  destinationId: 'fixture',
  streamId: 'stream',
  epoch: 1,
  batchId: manifest.batchId,
  durable: true,
  accepted: manifest.records,
} satisfies ObserverReceipt
const envelope = (incarnation: string, sequence: number) => ({
  incarnation,
  sequence,
  id: 's',
  nonce: 'e'.repeat(64),
  daemonGeneration: 'daemon',
  workerGeneration: 1,
  grant,
  manifest,
  bodyDigest: 'f'.repeat(64),
  checkpointDigest: '1'.repeat(64),
  origin: 'https://receiver.example',
  routeGeneration: 'approved-v1',
  credential: { kind: 'local' },
  operation: 'prepare',
})

it('consumes private clone-stable proof once and never installs it for ordinary commands', async () => {
  const host = {} as Host
  const lane = createWorkerDeliveryLane(() => host, 1)
  expect(lane.verifyPrepared('s', manifest, grant)).toBe(false)
  host.observerDelivery = (_id, _operation, input) => {
    expect(lane.verifyPrepared('other', structuredClone(input) as ObserverPrepared, grant)).toBe(false)
    expect(lane.verifyPrepared('s', structuredClone(input) as ObserverPrepared, structuredClone(grant))).toBe(
      true,
    )
    expect(lane.verifyPrepared('s', manifest, grant)).toBe(false)
    expect(lane.verifyReceipt('s', receipt, manifest)).toBe(false)
    return { result: Promise.resolve({ seq: 4 }), drained: Promise.resolve() }
  }
  const state = lane.inspect()
  expect(await lane.execute(envelope(state.incarnation, 0))).toEqual({ seq: 4 })
  await expect(lane.execute(envelope(state.incarnation, 0))).rejects.toThrow('observerDeliverySequence')
  expect(lane.verifyPrepared('s', manifest, grant)).toBe(false)
})

it('fences only delivery, waits exact original drain and rotates the lane idempotently', async () => {
  const host = {} as Host
  const lane = createWorkerDeliveryLane(() => host, 1)
  let release!: () => void, entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  host.observerDelivery = (_id, _operation, _input, context) => {
    entered()
    return {
      result: new Promise((_resolve, reject) =>
        context.signal.addEventListener('abort', () => reject(Error('canceled'))),
      ),
      drained: new Promise<void>((resolve) => {
        release = resolve
      }),
    }
  }
  const state = lane.inspect()
  const work = lane.execute(envelope(state.incarnation, 0))
  const rejected = expect(work).rejects.toThrow('canceled')
  await started
  let rotated = false
  const input = { incarnation: state.incarnation, nonce: '2'.repeat(64) }
  const reconcile = lane.reconcile(input).then((value) => {
    rotated = true
    return value
  })
  await Promise.resolve()
  expect(rotated).toBe(false)
  await expect(lane.execute(envelope(state.incarnation, 1))).rejects.toThrow('observerDeliveryFenced')
  release()
  const next = await reconcile
  await rejected
  expect(next.incarnation).not.toBe(state.incarnation)
  expect(next.sequence).toBe(0)
  expect(await lane.reconcile(input)).toEqual(next)
})
