import { afterEach, expect, it, vi } from 'vitest'
import { createIngestManifest, encodeIngestManifest } from '../src/ingest-contract.js'
import type { UsageManifest } from '../src/usage-delivery-contract.js'
import { createUsageHomeScheduler } from '../src/usage-home-scheduler.js'
import { createUsageSender } from '../src/usage-sender.js'
import { deferred, present, receipt, senderFixture, signal } from './usage-sender-fixtures.js'
import { cleanupUsageFixtures, fixture, grant, hash, record } from './usage-store-fixtures.js'

afterEach(cleanupUsageFixtures)

it('keeps local usage unprepared when the receiver has no approved contract', async () => {
  const f = await fixture()
  const store = await f.open()
  await store.put(record())
  const before = await f.options.preparation.read(new AbortController().signal)
  const states: string[] = []
  const sender = createUsageSender({
    sessionId: 'session',
    store,
    scheduler: createUsageHomeScheduler(),
    owner: {
      ready: async () => {
        throw Error('receiverUnverified')
      },
      recover: async () => {
        throw Error('must not recover')
      },
      prepared: async () => {
        throw Error('must not prepare')
      },
      deliver: async () => {
        throw Error('must not send')
      },
    },
    state: (state) => states.push(state),
  })
  await sender.drain(grant, new AbortController().signal)
  expect(states.at(-1)).toBe('receiverUnverified')
  expect(await f.options.preparation.read(new AbortController().signal)).toEqual(before)
  expect(await store.pending(grant, 64)).toHaveLength(1)
  await sender.stop()
})

it('sends retained bytes unchanged and accepts only after the owner commits its receipt', async () => {
  const f = await senderFixture()
  try {
    const expected = Buffer.concat([
      await f.store.read(record(1).recordId),
      await f.store.read(record(3).recordId),
    ])
    const entered = deferred(),
      release = deferred()
    const deliver = f.owner.deliver
    f.owner.deliver = async (...args) => {
      entered.resolve()
      await release.promise
      return deliver(...args)
    }
    const work = f.sender.drain(grant, signal())
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw Error('sender ended before owned operation')
      }),
    ])
    expect(await f.store.pending(grant, 64)).toHaveLength(2)
    release.resolve()
    await work
    expect(f.requests).toHaveLength(1)
    expect(Buffer.from(present(f.requests[0]).body)).toEqual(expected)
    expect(await f.store.pending(grant, 64)).toEqual([])
    expect(f.states.at(-1)).toBe('idle')
  } finally {
    await f.close()
  }
})

it('finishes a partial receipt then sends the remaining records with their original preparation time', async () => {
  const f = await senderFixture()
  try {
    const manifests: UsageManifest[] = []
    f.owner.deliver = async (_grant, manifest) => {
      manifests.push(manifest)
      f.recover({ kind: 'empty' })
      return { kind: 'committed', receipt: receipt(manifest, [0]) }
    }
    await f.sender.drain(grant, signal())
    expect(manifests.map((item) => item.records.map((pair) => pair.recordId))).toEqual([
      [record(1).recordId, record(3).recordId],
      [record(3).recordId],
    ])
    expect(manifests.map((item) => item.firstPreparedAt)).toEqual([
      '2026-11-01T00:00:00.000Z',
      '2026-11-01T00:00:00.000Z',
    ])
    expect(await f.store.pending(grant, 64)).toEqual([])
  } finally {
    await f.close()
  }
})

it('resumes the original prepared selection before newly pending rows', async () => {
  const f = await senderFixture()
  try {
    const pair = present((await f.store.pending(grant, 1))[0])
    const first = await f.store.prepare(grant, [pair])
    const manifest = createIngestManifest({
      version: 'agh-observer-ingest/1',
      channel: 'usage',
      destinationId: grant.destinationId,
      streamId: grant.streamId,
      epoch: grant.epoch,
      rulesDigest: grant.rulesDigest,
      ...first,
      records: [{ recordId: pair.recordId, recordDigest: pair.digest }],
    }) as UsageManifest
    f.recover({ kind: 'prepared', manifest })
    await f.sender.drain(grant, signal())
    expect(f.requests.map((item) => item.manifest.records.map((value) => value.recordId))).toEqual([
      [record(1).recordId],
      [record(3).recordId],
    ])
    expect(f.requests[0]?.manifest).toEqual(manifest)
  } finally {
    await f.close()
  }
})

it.each(['duplicate', 'wrong-batch', 'empty'] as const)(
  'retains local data for an invalid or empty %s receipt',
  async (fault) => {
    const f = await senderFixture()
    try {
      f.owner.deliver = async (_grant, manifest) => {
        const ack = receipt(manifest)
        if (fault === 'duplicate') ack.accepted.push(present(ack.accepted[0]))
        if (fault === 'wrong-batch') ack.batchId = '0'.repeat(64)
        if (fault === 'empty') ack.accepted = []
        return { kind: 'committed', receipt: ack }
      }
      await f.sender.drain(grant, signal())
      expect(await f.store.pending(grant, 64)).toHaveLength(2)
      expect(f.states.at(-1)).toBe('usageDeliveryWire')
    } finally {
      await f.close()
    }
  },
)

it('stop cancels and drains an owned writer operation even when it ignores cancellation', async () => {
  const f = await senderFixture()
  try {
    const entered = deferred(),
      release = deferred()
    f.owner.prepared = async () => {
      entered.resolve()
      await release.promise
    }
    const work = f.sender.drain(grant, signal())
    await Promise.race([
      entered.promise,
      work.then(() => {
        throw Error('sender ended before owned operation')
      }),
    ])
    let stopped = false
    const stop = f.sender.stop().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)
    release.resolve()
    await Promise.all([work, stop])
    expect(f.requests).toEqual([])
    expect(await f.store.pending(grant, 64)).toHaveLength(2)
  } finally {
    await f.close()
  }
})

it('retries the same bytes after response loss, with bounded backoff and Retry-After only for 429/503', async () => {
  const f = await senderFixture()
  try {
    const delays: number[] = [],
      bodies: string[] = [],
      manifests: UsageManifest[] = []
    const results = [
      { kind: 'retry', status: 500, retryAfterMs: 300000 },
      { kind: 'retry', status: 429, retryAfterMs: 999999 },
      ...Array.from({ length: 6 }, () => ({ kind: 'retry' as const, status: 503 })),
    ] as const
    f.owner.deliver = async (_grant, manifest, body) => {
      bodies.push(Buffer.from(body).toString('base64'))
      manifests.push(manifest)
      if (bodies.length <= results.length) return present(results[bodies.length - 1])
      f.recover({ kind: 'empty' })
      return { kind: 'committed', receipt: receipt(manifest) }
    }
    const sender = createUsageSender({
      ...f.options,
      wait: async (ms) => {
        delays.push(ms)
      },
    })
    await sender.drain(grant, signal())
    expect(delays).toEqual([1000, 300000, 4000, 8000, 16000, 30000, 30000, 30000])
    expect(new Set(bodies).size).toBe(1)
    expect(new Set(manifests.map((value) => value.batchId)).size).toBe(1)
    expect(await f.store.pending(grant, 64)).toEqual([])
    await sender.stop()
  } finally {
    await f.close()
  }
})

it.each([401, 403, 409])('keeps permanent HTTP %i failures local without retrying', async (status) => {
  const f = await senderFixture()
  try {
    f.owner.deliver = async () => ({ kind: 'retry', status })
    await f.sender.drain(grant, signal())
    expect(f.states.at(-1)).toBe(status === 409 ? 'usageDeliveryConflict' : 'usageDeliveryAuth')
    expect(await f.store.pending(grant, 64)).toHaveLength(2)
  } finally {
    await f.close()
  }
})

it('coalesces a session drain and releases its home slot during retry sleep', async () => {
  const f = await senderFixture()
  const sleeping = deferred(),
    wake = deferred(),
    sending = deferred(),
    finish = deferred()
  const scheduler = createUsageHomeScheduler()
  let attempt = 0
  const sender = createUsageSender({
    ...f.options,
    scheduler,
    wait: async () => {
      sleeping.resolve()
      await wake.promise
    },
  })
  try {
    f.owner.deliver = async (_grant, manifest) => {
      if (++attempt === 1) return { kind: 'retry' }
      sending.resolve()
      await finish.promise
      f.recover({ kind: 'empty' })
      return { kind: 'committed', receipt: receipt(manifest) }
    }
    const drain = sender.drain(grant, signal())
    expect(sender.drain(grant, signal())).toBe(drain)
    await Promise.race([
      sleeping.promise,
      drain.then(() => {
        throw Error('no retry sleep')
      }),
    ])
    const starts: string[] = [],
      held = deferred()
    const other = ['b', 'c'].map((id) =>
      scheduler.run(id, signal(), async () => {
        starts.push(id)
        await held.promise
      }),
    )
    await Promise.resolve()
    expect(starts).toEqual(['b', 'c'])
    held.resolve()
    await Promise.all(other)
    wake.resolve()
    await sending.promise
    finish.resolve()
    await drain
    expect(attempt).toBe(2)
  } finally {
    wake.resolve()
    finish.resolve()
    await sender.stop()
    await f.close()
  }
})

it('aborts an owned request at 30 seconds and waits for that request to settle', async () => {
  const f = await senderFixture(),
    entered = deferred<AbortSignal>(),
    release = deferred()
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    f.owner.deliver = async (_grant, _manifest, _body, abort) => {
      entered.resolve(abort)
      await release.promise
      return { kind: 'retry' }
    }
    const drain = f.sender.drain(grant, signal())
    const abort = await entered.promise
    await vi.advanceTimersByTimeAsync(30000)
    expect(abort.aborted).toBe(true)
    let done = false
    const stop = f.sender.stop().then(() => {
      done = true
    })
    await Promise.resolve()
    expect(done).toBe(false)
    release.resolve()
    await Promise.all([drain, stop])
  } finally {
    release.resolve()
    await f.close()
    vi.useRealTimers()
  }
})

it('refuses unknown recovery evidence instead of treating it as a fresh pending scan', async () => {
  const f = await senderFixture()
  try {
    f.owner.recover = async () => ({ kind: 'unknown' }) as never
    await f.sender.drain(grant, signal())
    expect(f.states.at(-1)).toBe('replayWindowUnknown')
    expect(f.requests).toEqual([])
  } finally {
    await f.close()
  }
})

it('reconciles a trusted durable receipt before choosing new pending rows', async () => {
  const f = await senderFixture()
  try {
    const pair = present((await f.store.pending(grant, 1))[0])
    const first = await f.store.prepare(grant, [pair])
    const manifest = createIngestManifest({
      version: 'agh-observer-ingest/1',
      channel: 'usage',
      destinationId: grant.destinationId,
      streamId: grant.streamId,
      epoch: grant.epoch,
      rulesDigest: grant.rulesDigest,
      ...first,
      records: [{ recordId: pair.recordId, recordDigest: pair.digest }],
    }) as UsageManifest
    f.owner.recover = async () =>
      (await f.store.pending(grant, 64)).some((item) => item.recordId === pair.recordId)
        ? { kind: 'receipt', manifest, receipt: receipt(manifest) }
        : { kind: 'empty' }
    await f.sender.drain(grant, signal())
    expect(f.requests.map((item) => item.manifest.records.map((value) => value.recordId))).toEqual([
      [record(3).recordId],
    ])
    expect(await f.store.pending(grant, 64)).toEqual([])
  } finally {
    await f.close()
  }
})

it.each([
  ['expired', 90 * 86400000, 'replayWindowExpired'],
  ['rollback', -300001, 'observerClockRegression'],
] as const)(
  'refuses an original prepared batch after %s without renewing its identity',
  async (_name, delta, want) => {
    const f = await senderFixture()
    try {
      const pairs = await f.store.pending(grant, 64),
        first = await f.store.prepare(grant, pairs)
      const manifest = createIngestManifest({
        version: 'agh-observer-ingest/1',
        channel: 'usage',
        destinationId: grant.destinationId,
        streamId: grant.streamId,
        epoch: grant.epoch,
        rulesDigest: grant.rulesDigest,
        ...first,
        records: pairs.map((pair) => ({ recordId: pair.recordId, recordDigest: pair.digest })),
      }) as UsageManifest
      f.recover({ kind: 'prepared', manifest })
      const sender = createUsageSender({ ...f.options, now: () => Date.parse(first.firstPreparedAt) + delta })
      await sender.drain(grant, signal())
      expect(f.states.at(-1)).toBe(want)
      expect(f.requests).toEqual([])
      expect(await f.store.pending(grant, 64)).toEqual(pairs)
      await sender.stop()
    } finally {
      await f.close()
    }
  },
)

it('keeps the lost-response batch unchanged when new pending usage arrives during backoff', async () => {
  const f = await senderFixture()
  try {
    const captured: { body: Uint8Array; manifest: UsageManifest }[] = []
    f.owner.deliver = async (_grant, manifest, body) => {
      captured.push({ body: body.slice(), manifest })
      if (captured.length === 1) {
        await expect(
          f.receiver.receive(encodeIngestManifest(manifest), body, { loseResponse: true }),
        ).rejects.toThrow('responseLost')
        return { kind: 'retry' }
      }
      const result = await f.receiver.receive(encodeIngestManifest(manifest), body)
      if (result.status !== 200) throw Error('unexpected fixture conflict')
      f.recover({ kind: 'empty' })
      return { kind: 'committed', receipt: result.body }
    }
    const sender = createUsageSender({
      ...f.options,
      wait: async () => {
        await f.store.put(record(5))
      },
    })
    await sender.drain(grant, signal())
    expect(captured).toHaveLength(3)
    expect(captured[1]).toEqual(captured[0])
    expect(captured[2]?.manifest.records.map((pair) => pair.recordId)).toEqual([record(5).recordId])
    await sender.stop()
  } finally {
    await f.close()
  }
})

it('bounds incremental canonical-byte assembly at 256 KiB before reading all 64 records', async () => {
  // Deliberately exercise the readonly byte-store contract independently of the record projector.
  const bytes = Buffer.from(`${JSON.stringify('x'.repeat(16381))}\n`)
  expect(bytes.length).toBe(16384)
  const pending = Array.from({ length: 64 }, (_, i) => ({
    recordId: (i + 1).toString(16).padStart(64, '0'),
    digest: hash(bytes),
  }))
  let read = 0,
    accepted = 0
  const batches: number[] = [],
    readsAtSend: number[] = []
  const sender = createUsageSender({
    sessionId: 'bounded',
    scheduler: createUsageHomeScheduler(),
    now: () => Date.parse('2026-11-01T00:00:00.000Z'),
    state: () => {},
    store: {
      pending: async () => pending.slice(accepted),
      read: async () => {
        read++
        return bytes
      },
      prepare: async () => ({ firstPreparedAt: '2026-11-01T00:00:00.000Z' }),
      accept: async (_grant, pairs) => {
        accepted += pairs.length
      },
    },
    owner: {
      ready: async () => {},
      recover: async () => ({ kind: 'empty' }),
      prepared: async () => {},
      deliver: async (_grant, manifest, body) => {
        batches.push(body.length)
        readsAtSend.push(read)
        return { kind: 'committed', receipt: receipt(manifest) }
      },
    },
  })
  await sender.drain(grant, signal())
  expect(batches).toEqual([262144, 262144, 262144, 262144])
  expect(readsAtSend[0]).toBeLessThanOrEqual(17)
  expect(accepted).toBe(64)
  await sender.stop()
})

it('retries a cooperative timeout rejection without mistaking it for a permanent owner failure', async () => {
  const f = await senderFixture(),
    entered = deferred(),
    release = deferred()
  const sender = createUsageSender({ ...f.options, wait: async () => release.promise })
  try {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    f.owner.deliver = async (_grant, _manifest, _body, abort) => {
      entered.resolve()
      return new Promise((_resolve, reject) =>
        abort.addEventListener('abort', () => reject(Error('private timeout detail')), { once: true }),
      )
    }
    const drain = sender.drain(grant, signal())
    await entered.promise
    await vi.advanceTimersByTimeAsync(30000)
    expect(f.states).toContain('retrying')
    release.resolve()
    await sender.stop()
    await drain
  } finally {
    release.resolve()
    await sender.stop()
    await f.close()
    vi.useRealTimers()
  }
})
