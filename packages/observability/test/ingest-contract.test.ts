import { createHash } from 'node:crypto'
import { jcs, sha256Hex } from '@agnes/protocol'
import { expect, it } from 'vitest'
import * as subject from '../src/ingest-contract.js'
import { openUsageReceiverFixture as openFixture } from './fixtures/ingest-fixture.js'

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missingFixtureValue')
  return value
}

const draft = {
  version: 'agh-observer-ingest/1' as const,
  channel: 'usage' as const,
  destinationId: 'synthetic-destination',
  streamId: 'synthetic-stream',
  epoch: 1,
  rulesDigest: 'a'.repeat(64),
  firstPreparedAt: '2026-11-01T00:00:00.000Z',
  records: [{ recordId: 'b'.repeat(64), recordDigest: 'c'.repeat(64) }],
}

it('binds canonical manifest bytes to the batch identity and header', () => {
  expect(subject.createIngestManifest(draft)).toEqual({
    ...draft,
    batchId: sha256Hex(jcs(draft)),
  })
})

const api = {
  ...subject,
  createIngestManifest(value: unknown) {
    return subject.createIngestManifest(value as subject.IngestManifestDraft)
  },
}
const manifest = () =>
  api.createIngestManifest({
    ...draft,
    records: [...draft.records, { recordId: 'd'.repeat(64), recordDigest: 'e'.repeat(64) }],
  })
const ack = (request = manifest()) => ({
  version: request.version,
  channel: 'usage' as const,
  destinationId: request.destinationId,
  streamId: request.streamId,
  epoch: request.epoch,
  batchId: request.batchId,
  durable: true as const,
  accepted: request.channel === 'usage' ? request.records.map((pair) => ({ ...pair })) : [],
})

it('round trips a closed canonical header and rejects invalid manifest identities and shapes', () => {
  const request = manifest()
  const header = api.encodeIngestManifest(request)
  expect(Buffer.from(header, 'base64url').toString()).toBe(jcs(request))
  expect(api.decodeIngestManifest(header)).toEqual(request)
  expect(() => api.validateIngestManifest({ ...request, batchId: 'f'.repeat(64) })).toThrow(
    'invalidIngestManifest',
  )
  expect(() =>
    api.decodeIngestManifest(Buffer.from(jcs({ ...request, extra: true })).toString('base64url')),
  ).toThrow('invalidIngestManifest')
  for (const value of [
    { ...request, batchId: 'f'.repeat(64) },
    { ...draft, extra: 'private' },
    { ...draft, epoch: -1 },
    { ...draft, destinationId: 'x'.repeat(129) },
    { ...draft, firstPreparedAt: '2026-02-30T00:00:00Z' },
    { ...draft, records: [...draft.records, ...draft.records] },
    {
      ...draft,
      records: Array.from({ length: 65 }, (_, index) => ({
        recordId: sha256Hex(String(index)),
        recordDigest: 'c'.repeat(64),
      })),
    },
  ])
    expect(() => api.createIngestManifest(value)).toThrow('invalidIngestManifest')
  for (const value of [
    `${header}=`,
    'x'.repeat(21847),
    Buffer.from(` ${jcs(request)}`).toString('base64url'),
    Buffer.from('{"channel":"usage","channel":"trajectory"}').toString('base64url'),
    Buffer.from('{').toString('base64url'),
    Buffer.from([0xff]).toString('base64url'),
  ])
    expect(() => api.decodeIngestManifest(value)).toThrow('invalidIngestManifest')
})

it('accepts only a duplicate-free ordered usage subset and returns an immutable snapshot', () => {
  const request = manifest()
  const response = ack(request)
  response.accepted = [required(response.accepted[1])]
  const validated = api.validateIngestAck(request, JSON.stringify(response))
  expect(validated).toEqual(response)
  required(response.accepted[0]).recordDigest = '0'.repeat(64)
  expect(validated.channel === 'usage' && validated.accepted[0]?.recordDigest).toBe('e'.repeat(64))
  expect(Object.isFrozen(validated)).toBe(true)
  expect(api.validateIngestAck(request, { ...ack(request), accepted: [] })).toMatchObject({ accepted: [] })
})

it.each([
  ['destination', { destinationId: 'other' }],
  ['stream', { streamId: 'other' }],
  ['epoch', { epoch: 2 }],
  ['batch', { batchId: 'f'.repeat(64) }],
  ['version', { version: 'other' }],
  ['channel', { channel: 'trajectory' }],
  ['durability', { durable: false }],
  ['unknown key', { extra: 'private' }],
  ['unknown identity', { accepted: [{ recordId: 'f'.repeat(64), recordDigest: 'c'.repeat(64) }] }],
  ['digest mismatch', { accepted: [{ recordId: 'b'.repeat(64), recordDigest: 'f'.repeat(64) }] }],
  ['pair unknown key', { accepted: [{ ...draft.records[0], extra: true }] }],
  ['identical duplicate', { accepted: [...draft.records, ...draft.records] }],
  [
    'contradictory duplicate',
    { accepted: [...draft.records, { ...draft.records[0], recordDigest: '0'.repeat(64) }] },
  ],
])('refuses the whole usage ack for %s', (_name, change) => {
  const request = manifest()
  expect(() => api.validateIngestAck(request, { ...ack(request), ...change })).toThrow('invalidIngestAck')
})

it('refuses out-of-order subsets, generic success, malformed, oversized and structurally excessive responses', () => {
  const request = manifest()
  const response = ack(request)
  for (const value of [
    { ...response, accepted: [...response.accepted].reverse() },
    { status: 200 },
    undefined,
    'OK',
    '{',
    ' '.repeat(65537),
    new Uint8Array(65537),
    new Uint8Array([0xff]),
    `${'['.repeat(65)}0${']'.repeat(65)}`,
    JSON.stringify(response).replace('"durable":true', '"durable":false,"durable":true'),
    {
      ...response,
      get secret() {
        throw new Error('must not invoke getter')
      },
    },
  ])
    expect(() => api.validateIngestAck(request, value)).toThrow('invalidIngestAck')
})

it('binds a complete trajectory ack to the common batch and full range without defining payload envelopes', () => {
  const frame = {
    ...draft,
    channel: 'trajectory' as const,
    fromSeq: 4,
    toSeq: 8,
    sourceDigest: 'b'.repeat(64),
    payloadDigest: 'c'.repeat(64),
    frameIndex: 0,
    frameCount: 2,
    frameDigest: 'd'.repeat(64),
  }
  const { records: _records, ...input } = frame
  const request = api.createIngestManifest(input)
  const { frameIndex: _index, frameCount: _count, frameDigest: _digest, ...common } = input
  expect(request.batchId).toBe(sha256Hex(jcs(common)))
  const next = api.createIngestManifest({ ...input, frameIndex: 1, frameDigest: 'e'.repeat(64) })
  expect(next.batchId).toBe(request.batchId)
  const response = {
    version: request.version,
    channel: request.channel,
    destinationId: request.destinationId,
    streamId: request.streamId,
    epoch: request.epoch,
    batchId: request.batchId,
    payloadDigest: input.payloadDigest,
    durable: true,
    acceptedThrough: 8,
  }
  expect(api.validateIngestAck(next, response)).toEqual(response)
  for (const change of [
    { acceptedThrough: 7 },
    { acceptedThrough: 9 },
    { payloadDigest: 'f'.repeat(64) },
    { accepted: [] },
  ])
    expect(() => api.validateIngestAck(request, { ...response, ...change })).toThrow('invalidIngestAck')
  for (const change of [{ fromSeq: 9 }, { frameIndex: 2 }, { frameCount: 0 }])
    expect(() => api.createIngestManifest({ ...input, ...change })).toThrow('invalidIngestManifest')
})

type Receiver = Awaited<ReturnType<typeof openFixture>>

it('durably accepts retained bytes before response loss and deduplicates across epochs after cold fixture reopen', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { usageRequest } = await import('./fixtures/usage-records.js')
  const directory = await mkdtemp(join(tmpdir(), 'agh-ingest-fixture-'))
  let receiver: Receiver | undefined
  try {
    const request = usageRequest()
    expect(request.records.map((record) => record.cost.usdMicros)).toEqual([100, 150])
    receiver = await openFixture(directory, { now: () => 100 })
    const header = api.encodeIngestManifest(request.manifest)
    await expect(receiver.receive(header, request.body, { loseResponse: true })).rejects.toThrow(
      'responseLost',
    )
    await receiver.close()
    receiver = await openFixture(directory, { now: () => 1000 })
    const response = await receiver.receive(header, request.body)
    expect(response.status).toBe(200)
    expect(api.validateIngestAck(request.manifest, response.body)).toMatchObject({
      accepted: request.manifest.channel === 'usage' ? request.manifest.records : [],
    })
    const newer = usageRequest([required(request.records[1])], 2)
    expect((await receiver.receive(api.encodeIngestManifest(newer.manifest), newer.body)).status).toBe(200)
    const retained = required(
      receiver.retained(
        newer.manifest.destinationId,
        newer.manifest.streamId,
        required(newer.records[0]).recordId,
      ),
    )
    expect(Buffer.from(retained.bytes)).toEqual(newer.body)
    expect(retained.bytes.at(-1)).toBe(10)
    expect(retained.recordDigest).toBe(createHash('sha256').update(retained.bytes).digest('hex'))
    expect(retained.lastAcceptedAt).toBe(1000)
    expect(receiver.current('synthetic-stream', required(newer.records[0]).turnId, 1)?.cost.usdMicros).toBe(
      150,
    )
  } finally {
    await receiver?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('persists partial subsets, preserves maximum revisions, and refuses identity conflicts without changing current spend', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { usageRequest } = await import('./fixtures/usage-records.js')
  const directory = await mkdtemp(join(tmpdir(), 'agh-ingest-fixture-'))
  let receiver: Receiver | undefined
  try {
    const request = usageRequest()
    receiver = await openFixture(directory)
    const header = api.encodeIngestManifest(request.manifest)
    const partial = await receiver.receive(header, request.body, { acceptIndices: [1] })
    const expected = { accepted: [request.manifest.channel === 'usage' && request.manifest.records[1]] }
    expect(api.validateIngestAck(request.manifest, partial.body)).toMatchObject(expected)
    expect(
      receiver.retained(
        request.manifest.destinationId,
        request.manifest.streamId,
        required(request.records[0]).recordId,
      ),
    ).toBeUndefined()
    await receiver.close()
    receiver = await openFixture(directory)
    expect((await receiver.receive(header, request.body, { acceptIndices: [0, 1] })).body).toEqual(
      partial.body,
    )
    const older = usageRequest([required(request.records[0])])
    expect((await receiver.receive(api.encodeIngestManifest(older.manifest), older.body)).status).toBe(200)
    expect(receiver.current('synthetic-stream', required(request.records[0]).turnId, 1)?.cost.usdMicros).toBe(
      150,
    )
    const conflict = usageRequest([
      { ...required(request.records[1]), cost: { ...required(request.records[1]).cost, usdMicros: 999 } },
    ])
    expect(await receiver.receive(api.encodeIngestManifest(conflict.manifest), conflict.body)).toEqual({
      status: 409,
      body: { reason: 'identityConflict' },
    })
    expect(receiver.current('synthetic-stream', required(request.records[0]).turnId, 1)?.cost.usdMicros).toBe(
      150,
    )
  } finally {
    await receiver?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('refuses body substitutions, noncanonical or unknown record fields and bounded request violations', async () => {
  const { mkdtemp, rm, readFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { usageRequest } = await import('./fixtures/usage-records.js')
  const directory = await mkdtemp(join(tmpdir(), 'agh-ingest-fixture-'))
  const receiver = await openFixture(directory)
  try {
    const request = usageRequest()
    const header = api.encodeIngestManifest(request.manifest)
    for (const body of [
      request.body.subarray(1),
      request.body.subarray(0, -1),
      Buffer.from(request.body.toString().replace('100', '999')),
      Buffer.from(' '.repeat(256 * 1024 + 1)),
      Buffer.from(`${'x'.repeat(16 * 1024)}\n`),
    ])
      await expect(receiver.receive(header, body)).rejects.toThrow('invalidUsageRequest')
    const bom = Buffer.from([0xef, 0xbb, 0xbf])
    const laterRecordAt = request.body.indexOf(10) + 1
    for (const body of [
      Buffer.concat([bom, request.body]),
      Buffer.concat([request.body.subarray(0, laterRecordAt), bom, request.body.subarray(laterRecordAt)]),
    ])
      await expect.soft(receiver.receive(header, body)).rejects.toThrow('invalidUsageRequest')
    const first = required(request.records[0])
    for (const record of [
      { ...first, extra: 'private' },
      { ...first, streamId: 'other' },
      { ...first, rulesDigest: 'f'.repeat(64) },
    ]) {
      const body = Buffer.from(`${jcs(record)}\n`)
      const manifest = api.createIngestManifest({
        ...draft,
        rulesDigest: request.manifest.rulesDigest,
        records: [{ recordId: record.recordId, recordDigest: sha256Hex(body.toString()) }],
      })
      await expect(receiver.receive(api.encodeIngestManifest(manifest), body)).rejects.toThrow(
        'invalidUsageRequest',
      )
    }
    for (const noncanonical of [
      Buffer.from(` ${jcs(first)}\n`),
      Buffer.concat([bom, Buffer.from(`${jcs(first)}\n`)]),
      Buffer.from(`${jcs(first)}\r\n`),
    ]) {
      const matching = api.createIngestManifest({
        ...draft,
        rulesDigest: first.rulesDigest,
        records: [
          { recordId: first.recordId, recordDigest: createHash('sha256').update(noncanonical).digest('hex') },
        ],
      })
      await expect(receiver.receive(api.encodeIngestManifest(matching), noncanonical)).rejects.toThrow(
        'invalidUsageRequest',
      )
    }
    for (const record of request.records) {
      expect.soft(receiver.current(record.streamId, record.turnId, record.schemaVersion)).toBeUndefined()
      expect
        .soft(receiver.retained(request.manifest.destinationId, record.streamId, record.recordId))
        .toBeUndefined()
    }
    expect.soft(await readFile(join(directory, 'accepted.jsonl'))).toHaveLength(0)
    const literal = usageRequest([{ ...first, policyVersion: 'v\uFEFF1' }])
    expect((await receiver.receive(api.encodeIngestManifest(literal.manifest), literal.body)).status).toBe(
      200,
    )
    const retained = required(
      receiver.retained(literal.manifest.destinationId, first.streamId, first.recordId),
    )
    expect(Buffer.from(retained.bytes)).toEqual(literal.body)
    expect(retained.bytes.at(-1)).toBe(10)
    expect(retained.recordDigest).toBe(createHash('sha256').update(retained.bytes).digest('hex'))
  } finally {
    await receiver.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('withholds durable acknowledgement until file sync and refuses recovered unsynced complete lines when recovery sync fails', async () => {
  const { mkdtemp, rm, appendFile, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { usageRequest } = await import('./fixtures/usage-records.js')
  const directory = await mkdtemp(join(tmpdir(), 'agh-ingest-fixture-'))
  let release!: () => void
  let reached!: () => void
  const reachedSync = new Promise<void>((resolve) => {
    reached = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let receiver: Receiver | undefined
  try {
    const request = usageRequest()
    receiver = await openFixture(directory, {
      beforeSync: async (phase) => {
        if (phase === 'accept') {
          reached()
          await gate
          throw new Error('syncFailed')
        }
      },
    })
    let returned = false
    const accepting = receiver.receive(api.encodeIngestManifest(request.manifest), request.body).then(() => {
      returned = true
    })
    const refusal = expect(accepting).rejects.toThrow('syncFailed')
    await reachedSync
    expect(returned).toBe(false)
    release()
    await refusal
    expect(receiver.current('synthetic-stream', required(request.records[0]).turnId, 1)).toBeUndefined()
    await expect(receiver.receive(api.encodeIngestManifest(request.manifest), request.body)).rejects.toThrow(
      'fixtureUnavailable',
    )
    await receiver.close()
    await expect(
      openFixture(directory, {
        beforeSync: async () => {
          throw new Error('recoverySyncFailed')
        },
      }),
    ).rejects.toThrow('recoverySyncFailed')
    await appendFile(join(directory, 'accepted.jsonl'), '{"partial":')
    receiver = await openFixture(directory)
    expect((await receiver.receive(api.encodeIngestManifest(request.manifest), request.body)).status).toBe(
      200,
    )
    expect(receiver.current('synthetic-stream', required(request.records[0]).turnId, 1)?.cost.usdMicros).toBe(
      150,
    )
    await receiver.close()
    const journal = join(directory, 'accepted.jsonl')
    const committed = await readFile(journal, 'utf8')
    const rows = committed
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { body: string })
    const last = required(rows.at(-1))
    last.body = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(last.body, 'base64url'),
    ]).toString('base64url')
    const corruptedBytes = rows.map((row) => `${jcs(row)}\n`).join('')
    await writeFile(journal, corruptedBytes)
    await expect
      .soft(
        openFixture(directory).then(async (reopened) => {
          await reopened.close()
          return 'reopened'
        }),
      )
      .rejects.toThrow('invalidUsageRequest')
    expect(await readFile(journal, 'utf8')).toBe(corruptedBytes)
    await writeFile(journal, committed)
    await appendFile(journal, '{"unexpected":true}\n')
    const corrupted = await readFile(journal)
    await expect(openFixture(directory)).rejects.toThrow('invalidUsageRequest')
    expect(await readFile(journal)).toEqual(corrupted)
  } finally {
    release()
    await receiver?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('snapshots mutable caller buffers before asynchronous admission', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { usageRequest } = await import('./fixtures/usage-records.js')
  const directory = await mkdtemp(join(tmpdir(), 'agh-ingest-fixture-'))
  const receiver = await openFixture(directory)
  try {
    const request = usageRequest()
    const retainedBytes = Buffer.from(request.body)
    const pending = receiver.receive(api.encodeIngestManifest(request.manifest), request.body)
    request.body.fill(0)
    expect((await pending).status).toBe(200)
    const retry = await receiver.receive(api.encodeIngestManifest(request.manifest), retainedBytes)
    expect(api.validateIngestAck(request.manifest, retry.body)).toMatchObject({ durable: true })
  } finally {
    await receiver.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('enforces structural JSON limits at depth 64 and 65,536 nodes before schema recursion', () => {
  const atDepth = `${'['.repeat(64)}0${']'.repeat(64)}`
  expect(subject.parseIngestJson(atDepth, 65536)).toBeDefined()
  expect(() => subject.parseIngestJson(`[${atDepth}]`, 65536)).toThrow('invalidIngestJson')
  const atNodes = `[${Array(65535).fill('0').join(',')}]`
  expect(subject.parseIngestJson(atNodes, 256 * 1024)).toHaveLength(65535)
  expect(() => subject.parseIngestJson(atNodes.replace(']', ',0]'), 256 * 1024)).toThrow('invalidIngestJson')
})
