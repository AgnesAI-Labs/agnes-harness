import { createHash } from 'node:crypto'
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

it('sends trajectory frames on their own channel: 202 stores a frame, only the final frame acknowledges', async () => {
  const transport = createIngestTransport({
    destination: {
      id: 'fixture',
      origin: 'https://receiver.example',
      channels: ['usage', 'trajectory'],
      secretRef: 'fixture-secret',
    },
    resolveSecret: async () => 'synthetic',
  })
  const frame = Buffer.from('{"kind":"omission"}\n')
  const digest = createHash('sha256').update(frame).digest('hex')
  const frames = (index: number) =>
    createIngestManifest({
      version: 'agh-observer-ingest/1',
      channel: 'trajectory',
      destinationId: 'fixture',
      streamId: 'stream',
      epoch: 1,
      rulesDigest: 'a'.repeat(64),
      firstPreparedAt: '2026-11-01T00:00:00.000Z',
      fromSeq: 4,
      toSeq: 9,
      sourceDigest: 'b'.repeat(64),
      payloadDigest: 'c'.repeat(64),
      frameIndex: index,
      frameCount: 2,
      frameDigest: digest,
    }) as Extract<ReturnType<typeof createIngestManifest>, { channel: 'trajectory' }>
  const ack = {
    version: 'agh-observer-ingest/1',
    channel: 'trajectory',
    destinationId: 'fixture',
    streamId: 'stream',
    epoch: 1,
    batchId: frames(1).batchId,
    payloadDigest: 'c'.repeat(64),
    durable: true,
    acceptedThrough: 9,
  }
  // Frame fields never change the batch identity.
  expect(frames(0).batchId).toBe(frames(1).batchId)
  let status = 202,
    body: unknown = { stored: true }
  network.post = async (input: any) => {
    expect(input.channel).toBe('trajectory')
    expect(network.options.beforeSend({ ...input, channel: 'usage' })).toBe(false)
    expect(network.options.beforeSend(input)).toBe(true)
    return { kind: 'response', status, ack: Buffer.from(JSON.stringify(body)) }
  }
  const send = (index: number, bytes = frame) =>
    transport.requestFrame(frames(index), bytes, new AbortController().signal, () => true)
  expect(await send(0)).toEqual({ kind: 'stored' })
  // A final frame still missing earlier frames is retried; an early ack is a wire error.
  expect(await send(1)).toEqual({ kind: 'retry' })
  status = 200
  body = ack
  expect(await send(0)).toEqual({ kind: 'blocked', reason: 'usageDeliveryWire' })
  expect(await send(1)).toMatchObject({ kind: 'receipt', receipt: ack })
  for (const [code, result] of [
    [409, { kind: 'blocked', reason: 'usageDeliveryConflict' }],
    [429, { kind: 'retry', status: 429 }],
    [503, { kind: 'retry', status: 503 }],
  ] as const) {
    status = code
    expect(await send(1)).toEqual(result)
  }
  // Wrong bytes for the manifest never reach the network.
  network.post = async () => {
    throw Error('unexpected request')
  }
  expect(await send(1, Buffer.from('other'))).toEqual({ kind: 'blocked', reason: 'usageDeliveryInvalid' })
  await transport.close()
})
