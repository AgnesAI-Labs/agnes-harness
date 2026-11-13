import { expect, it, vi } from 'vitest'
import { createIngestManifest, encodeIngestManifest } from '../src/ingest-contract.js'
import { createIngestTransport } from '../src/ingest-transport.js'

const network = vi.hoisted(() => ({ options: undefined as any, post: undefined as any }))
vi.mock('@agnes/system-node/telemetry-network', () => ({
  createTelemetryNetwork: (options: unknown) => {
    network.options = options
    return { post: (input: unknown) => network.post(input), close: async () => {} }
  },
}))
const manifest = createIngestManifest({
  version: 'agh-observer-ingest/1',
  channel: 'usage',
  destinationId: 'fixture',
  streamId: 'stream',
  epoch: 1,
  rulesDigest: 'a'.repeat(64),
  firstPreparedAt: '2026-11-01T00:00:00.000Z',
  records: [{ recordId: 'b'.repeat(64), recordDigest: 'c'.repeat(64) }],
})
const ack = {
  version: manifest.version,
  channel: 'usage',
  destinationId: manifest.destinationId,
  streamId: manifest.streamId,
  epoch: manifest.epoch,
  batchId: manifest.batchId,
  durable: true,
  accepted: manifest.channel === 'usage' ? manifest.records : [],
}
it('issues a receipt only from its exact request after strict final network approval and valid response', async () => {
  const transport = createIngestTransport({
    destination: {
      id: 'fixture',
      origin: 'https://receiver.example',
      channels: ['usage'],
      secretRef: 'fixture-secret',
    },
    resolveSecret: async () => 'synthetic',
  })
  let current = true
  network.post = async (input: any) => {
    expect(input.manifest).toBeInstanceOf(Uint8Array)
    expect(Buffer.from(input.manifest).toString('base64url')).toEqual(encodeIngestManifest(manifest))
    expect(network.options.beforeSend({ ...input, admissionId: 'forged' })).toBe(false)
    expect(network.options.beforeSend(input)).toBe(current)
    expect(network.options.beforeSend(input)).toBe(false)
    return { kind: 'response', status: 200, ack: Buffer.from(JSON.stringify(ack)) }
  }
  const request = () =>
    transport.request(
      manifest as any,
      Buffer.from('canonical\n'),
      new AbortController().signal,
      () => current,
    )
  expect(await request()).toMatchObject({ kind: 'receipt', receipt: ack })
  current = false
  expect(await request()).toEqual({ kind: 'blocked', reason: 'observerRequestFenced' })
  current = true
  network.post = async (input: any) => {
    network.options.beforeSend(input)
    return { kind: 'response', status: 200, ack: Buffer.from('{}') }
  }
  expect(await request()).toEqual({ kind: 'blocked', reason: 'usageDeliveryWire' })
  await transport.close()
})
