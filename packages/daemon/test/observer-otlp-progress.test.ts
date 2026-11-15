import { expect, it } from 'vitest'
import type { OtlpFrontier } from '../src/supervisor/observer-otlp-frontier.js'
import { createOtlpProgress, createOtlpRecordBudget } from '../src/supervisor/observer-otlp-progress.js'

const digest = 'a'.repeat(64)
function fixture(frontier?: OtlpFrontier) {
  const data = new Map<string, unknown>()
  const index = {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      if (value === null) data.delete(key)
      else data.set(key, structuredClone(value))
    },
    next: async <T>(prefix: string, after?: string) =>
      [...data.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .find(([key]) => key.startsWith(prefix) && (!after || key > after)) as [string, T] | undefined,
    transaction: async <T>(work: () => Promise<T>) => work(),
  }
  const budget = createOtlpRecordBudget()
  const progress = createOtlpProgress({
    index,
    budget,
    key: 'session',
    sourceBinding: digest,
    projectionGeneration: 'generation-1',
    ...(frontier ? { frontier } : {}),
  })
  return { progress, budget, data, index }
}
it('admits only ordered new semantic changes and retains later drained jobs behind the original prefix', async () => {
  const t = fixture()
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  expect(await t.progress.scan(11, undefined, { throughSeq: 13, integrityDigest: digest })).toBeUndefined()
  const first = await t.progress.scan(
    12,
    { changeDigest: digest, cut: { turn: 'old' } },
    { throughSeq: 13, integrityDigest: digest },
  )
  const second = await t.progress.scan(
    13,
    { changeDigest: 'b'.repeat(64), cut: { turn: 'new' } },
    { throughSeq: 13, integrityDigest: digest },
  )
  expect(first).toBeDefined()
  expect(second).toBeDefined()
  await t.progress.drained(second!)
  expect(t.progress.snapshot()).toMatchObject({ A: 13, D: 10, scanThrough: 13 })
  expect(t.budget.health().records).toBe(3)
  await t.progress.drained(first!)
  expect(t.progress.snapshot()).toMatchObject({ A: 13, D: 13 })
  expect(t.budget.health().records).toBe(1)
  await expect(
    t.progress.scan(12, { changeDigest: digest, cut: {} }, { throughSeq: 13, integrityDigest: digest }),
  ).rejects.toThrow()
})
it('does not advance past capacity and fences old completion across a known projection reset', async () => {
  const t = fixture()
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  const release = t.budget.reserve({ payload: 'held' }, 510)
  const job = await t.progress.scan(
    11,
    { changeDigest: digest, cut: {} },
    { throughSeq: 13, integrityDigest: digest },
  )
  expect(job).toBeDefined()
  await expect(
    t.progress.scan(12, { changeDigest: digest, cut: {} }, { throughSeq: 13, integrityDigest: digest }),
  ).rejects.toThrow('observerOtlpCapacity')
  expect(t.progress.snapshot()?.scanThrough).toBe(11)
  t.progress.fence()
  await t.progress.drained(job!)
  expect(t.progress.snapshot()?.D).toBe(10)
  expect(t.budget.health().records).toBe(512)
  await t.progress.verify()
  await t.progress.retire({ throughSeq: 13, integrityDigest: digest })
  expect(t.budget.health().records).toBe(510)
  release()
})
it('refuses missing or corrupt enrolled progress instead of resetting admission to zero', async () => {
  const t = fixture()
  await expect(t.progress.load({ throughSeq: 10, integrityDigest: digest })).rejects.toThrow(
    'observerOtlpProgressUnknown',
  )
  t.data.set('otlp/progress/session', { A: 0 })
  await expect(t.progress.load({ throughSeq: 10, integrityDigest: digest })).rejects.toThrow(
    'observerOtlpProgressUnknown',
  )
})

it('binds the exact immutable changed snapshot independently of a later verified source head', async () => {
  const { readOtlpCanonicalView } = await import('../src/supervisor/observer-otlp-view.js')
  const cut = { streamId: 's', turnId: digest, turnStartSeq: 4, sourceCut: 8, rulesDigest: digest }
  const base = { cut, projectionGeneration: 'g', sourceProof: { throughSeq: 20, integrityDigest: digest } }
  const read = async (cursor?: string) => ({
    ...base,
    entries: cursor ? [{ call: { seq: 2 } }] : [{ call: { seq: 1 } }],
    ...(cursor ? {} : { cursor: 'next' }),
  })
  const first = await readOtlpCanonicalView(read as never)
  expect(first?.nonempty).toBe(true)
  expect(first?.first.sourceProof.throughSeq).toBe(20)
  const { sha256Hex, jcs } = await import('@agnes/protocol')
  expect(first?.changeDigest).toBe(
    sha256Hex(jcs({ cut, entries: [{ call: { seq: 1 } }, { call: { seq: 2 } }] })),
  )
  const empty = await readOtlpCanonicalView(async () => ({ ...base, entries: [] }) as never)
  expect(empty?.nonempty).toBe(false)
  await expect(
    readOtlpCanonicalView(
      async (cursor) =>
        ({ ...(await read(cursor)), ...(cursor ? { projectionGeneration: 'replacement' } : {}) }) as never,
    ),
  ).rejects.toThrow('observerOtlpSnapshotChanged')
})

it.each([undefined, { callSeq: 11, definitionFingerprint: digest, version: 'sha256' }])(
  'keeps canonical optional tool proof JSON-safe without fabricating proof (%s)',
  async (toolProof) => {
    const { createUsageManagement } = await import('../src/supervisor/observer-usage-management.js')
    const { inspectJsonData } = await import('@agnes/protocol')
    const cut = { streamId: 's', turnId: digest, turnStartSeq: 10, sourceCut: 11, rulesDigest: digest }
    const context = {
      canPublish: () => true,
      ready: async () => ({
        index: { get: async () => ({ generation: 'g', throughSeq: 20, integrityDigest: digest }) },
      }),
      generation: 'g',
      key: (id: string) => id,
      status: async () => ({ state: 'active' }),
      projector: async () => ({
        changedCalls: async () => ({ cut, entries: [] }),
        toolProof: async () => toolProof,
      }),
    }
    const owner = createUsageManagement(context as never, {} as never)
    const page = await owner.canonical({ sessionId: 's', sourceCut: 11, limit: 64 })
    expect(inspectJsonData(page, 1024 * 1024).ok).toBe(true)
    expect(Object.hasOwn(page!, 'toolProof')).toBe(toolProof !== undefined)
    if (toolProof) expect(page?.toolProof).toEqual(toolProof)
  },
)

it.each(['missing', 'corrupt', 'held'] as const)(
  'never grants reset credit for %s enrolled progress/original work',
  async (mode) => {
    const t = fixture()
    await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
    const id = await t.progress.scan(
      11,
      { changeDigest: digest, cut: {} },
      { throughSeq: 11, integrityDigest: digest },
    )
    t.progress.fence()
    if (mode === 'missing') t.data.delete('otlp/progress/session')
    if (mode === 'corrupt') t.data.set('otlp/progress/session', { version: 2 })
    if (mode !== 'held') {
      await t.progress.drained(id!)
      await expect(t.progress.verify()).rejects.toThrow()
    } else {
      await t.progress.verify()
      await expect(t.progress.retire({ throughSeq: 11, integrityDigest: digest })).rejects.toThrow()
    }
    expect(t.budget.health().records).toBe(2)
  },
)

it('keeps empty live delivery ahead of later semantic accounting in the original drained prefix and persists cursor admission', async () => {
  const { descriptor } = await import('./fixtures/observer-otlp-descriptor.js')
  const t = fixture(),
    proof = { throughSeq: 12, integrityDigest: digest }
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  const delivery = (seq: number, id: string) => ({
    descriptor,
    lane: 'live' as const,
    ownerGeneration: 'owner',
    workerGeneration: 1,
    hostIncarnation: digest,
    ordinal: 0,
    cursor: null,
    cut: {
      streamId: descriptor.grant.streamId,
      turnId: descriptor.logicalTurnId,
      turnStartSeq: 11,
      sourceCut: seq,
      rulesDigest: descriptor.grant.rulesDigest,
    },
    job: {
      jobId: id,
      scopeId: digest,
      sourceCut: seq,
      sourceSeq: seq,
      projectionGeneration: descriptor.projectionGeneration,
      changeDigest: digest,
      sourceProof: proof,
    },
  })
  const first = delivery(11, 'b'.repeat(64)),
    second = delivery(12, 'c'.repeat(64))
  const live = await t.progress.scan(11, undefined, proof, first)
  const accounting = await t.progress.scan(12, { cut: second.cut, changeDigest: digest }, proof, second)
  expect(live).toBe(first.job.jobId)
  expect(t.progress.snapshot()).toMatchObject({ A: 12, D: 10 })
  await t.progress.page(live!, { jobId: first.job.jobId, ordinal: 0, cursor: undefined }, 'next')
  const stored = t.data.get(`otlp/progress/session/job/${live}`) as {
    delivery: { ordinal: number; cursor: string }
  }
  expect(stored.delivery).toMatchObject({ ordinal: 1, cursor: 'next' })
  await expect(
    t.progress.page(live!, { jobId: first.job.jobId, ordinal: 0, cursor: undefined }, 'next'),
  ).rejects.toThrow()
  await t.progress.drained(accounting!)
  expect(t.progress.snapshot()?.D).toBe(10)
  expect(t.budget.health().records).toBe(3)
  await t.progress.drained(live!)
  expect(t.progress.snapshot()?.D).toBe(12)
  expect(t.budget.health().records).toBe(1)
})

it('retains page-write uncertainty and refuses more publication without retrying the original cursor', async () => {
  const { descriptor } = await import('./fixtures/observer-otlp-descriptor.js')
  const t = fixture(),
    proof = { throughSeq: 11, integrityDigest: digest }
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  const cut = {
    streamId: descriptor.grant.streamId,
    turnId: descriptor.logicalTurnId,
    turnStartSeq: 11,
    sourceCut: 11,
    rulesDigest: descriptor.grant.rulesDigest,
  }
  const delivery = {
    descriptor,
    cut,
    lane: 'live' as const,
    ownerGeneration: 'owner',
    workerGeneration: 1,
    hostIncarnation: digest,
    ordinal: 0,
    cursor: null,
    job: {
      jobId: 'b'.repeat(64),
      scopeId: digest,
      sourceCut: 11,
      sourceSeq: 11,
      projectionGeneration: descriptor.projectionGeneration,
      changeDigest: digest,
      sourceProof: proof,
    },
  }
  const id = await t.progress.scan(11, undefined, proof, delivery)
  t.index.transaction = async (work) => {
    await work()
    throw Error('original index write unknown')
  }
  await expect(
    t.progress.page(id!, { jobId: delivery.job.jobId, ordinal: 0, cursor: undefined }, 'next'),
  ).rejects.toThrow('original index write unknown')
  expect(t.progress.current()).toBe(false)
  await expect(
    t.progress.page(id!, { jobId: delivery.job.jobId, ordinal: 0, cursor: undefined }, 'next'),
  ).rejects.toThrow()
  await expect(t.progress.drained(id!)).rejects.toThrow()
  expect(t.budget.health().records).toBe(2)
})
it('funds maximum page cursor before admitting a delivery and never scans past refused capacity', async () => {
  const { descriptor } = await import('./fixtures/observer-otlp-descriptor.js')
  const t = fixture(),
    proof = { throughSeq: 11, integrityDigest: digest }
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  const held = t.budget.reserve({ held: 'old original work' }, 511)
  const cut = {
    streamId: descriptor.grant.streamId,
    turnId: descriptor.logicalTurnId,
    turnStartSeq: 11,
    sourceCut: 11,
    rulesDigest: descriptor.grant.rulesDigest,
  }
  const delivery = {
    descriptor,
    cut,
    lane: 'live' as const,
    ownerGeneration: 'owner',
    workerGeneration: 1,
    hostIncarnation: digest,
    ordinal: 0,
    cursor: null,
    job: {
      jobId: 'b'.repeat(64),
      scopeId: digest,
      sourceCut: 11,
      sourceSeq: 11,
      projectionGeneration: descriptor.projectionGeneration,
      changeDigest: digest,
      sourceProof: proof,
    },
  }
  await expect(t.progress.scan(11, undefined, proof, delivery)).rejects.toThrow('observerOtlpCapacity')
  expect(t.progress.snapshot()?.scanThrough).toBe(10)
  expect(t.data.has(`otlp/progress/session/job/${delivery.job.jobId}`)).toBe(false)
  held()
  await t.progress.scan(11, undefined, proof, delivery)
  const charged = t.budget.health().bytes
  await t.progress.page(
    delivery.job.jobId,
    { jobId: delivery.job.jobId, ordinal: 0, cursor: undefined },
    'x'.repeat(4096),
  )
  expect(t.budget.health().bytes).toBe(charged)
})

it('compacts more than 512 individually published live cuts into one pending original range while D stays held', async () => {
  const { descriptor } = await import('./fixtures/observer-otlp-descriptor.js')
  const t = fixture(),
    proof = { throughSeq: 1000, integrityDigest: digest }
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  let range: string | undefined
  const seen: number[] = []
  for (let seq = 11; seq <= 524; seq++) {
    const terminal = seq === 524,
      cut = {
        streamId: descriptor.grant.streamId,
        turnId: descriptor.logicalTurnId,
        turnStartSeq: 11,
        sourceCut: terminal ? 523 : seq,
        rulesDigest: descriptor.grant.rulesDigest,
      }
    const wire = {
      jobId: seq.toString(16).padStart(64, '0'),
      scopeId: digest,
      sourceCut: cut.sourceCut,
      sourceSeq: seq,
      projectionGeneration: descriptor.projectionGeneration,
      changeDigest: digest,
      sourceProof: proof,
      ...(terminal ? { completion: 'turn-end' as const } : {}),
    }
    const delivery = {
      descriptor,
      cut,
      job: wire,
      lane: 'live' as const,
      ownerGeneration: 'owner',
      workerGeneration: 1,
      hostIncarnation: digest,
      ordinal: 0,
      cursor: null,
    }
    const id = await t.progress.scan(
      seq,
      terminal ? undefined : { cut, changeDigest: digest },
      proof,
      delivery,
    )
    range ??= id
    expect(id).toBe(range)
    await t.progress.page(id!, { jobId: wire.jobId, ordinal: 0, cursor: undefined }, undefined)
    await t.progress.complete(id!, wire.jobId)
    seen.push(seq)
    expect(t.budget.health().records).toBe(2)
    expect(t.progress.snapshot()?.D).toBe(10)
  }
  expect(seen).toEqual(Array.from({ length: 514 }, (_, index) => 11 + index))
  expect([...t.data.keys()].filter((key) => key.startsWith('otlp/progress/session/job/'))).toHaveLength(1)
  expect(t.progress.snapshot()).toMatchObject({ A: 523, D: 10, scanThrough: 524 })
  await expect(
    t.progress.page(range!, { jobId: 'b'.repeat(64), ordinal: 0, cursor: undefined }, undefined),
  ).rejects.toThrow()
  await t.progress.drained(range!)
  expect(t.progress.snapshot()?.D).toBe(523)
  expect(t.budget.health().records).toBe(1)
})

it.each([
  'callback',
  'scope',
  'owner',
  'worker',
  'host',
  'revision',
  'config',
  'source',
  'projection',
  'unknown-write',
] as const)('never compacts away an original %s obligation or changed binding', async (mode) => {
  const { indexedDelivery } = await import('./fixtures/observer-otlp-descriptor.js')
  const t = fixture(),
    first = indexedDelivery(11),
    next = indexedDelivery(12),
    proof = first.job.sourceProof
  await t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
  const id = await t.progress.scan(11, { cut: first.cut, changeDigest: digest }, proof, first)
  await t.progress.page(id!, { jobId: first.job.jobId, ordinal: 0, cursor: undefined }, undefined)
  if (mode !== 'callback') await t.progress.complete(id!, first.job.jobId)
  if (mode === 'scope') next.job.scopeId = 'b'.repeat(64)
  if (mode === 'owner') next.ownerGeneration = 'other-owner'
  if (mode === 'worker') next.workerGeneration = 2
  if (mode === 'host') next.hostIncarnation = 'b'.repeat(64)
  if (mode === 'revision') {
    next.lane = 'revision'
    next.job.completion = 'revision'
  }
  if (mode === 'config') next.descriptor = { ...next.descriptor, configurationDigest: 'b'.repeat(64) }
  if (mode === 'source') next.descriptor = { ...next.descriptor, sourceBinding: 'b'.repeat(64) }
  if (mode === 'projection') {
    next.descriptor = { ...next.descriptor, projectionGeneration: 'other' }
    next.job.projectionGeneration = 'other'
  }
  if (mode === 'unknown-write')
    t.index.transaction = async (work) => {
      await work()
      throw Error('range publication unknown')
    }
  const admitting = t.progress.scan(12, { cut: next.cut, changeDigest: digest }, proof, next)
  if (mode === 'config' || mode === 'source' || mode === 'projection' || mode === 'unknown-write') {
    await expect(admitting).rejects.toThrow()
    expect(t.progress.snapshot()?.scanThrough).toBe(11)
    expect(t.budget.health().records).toBe(mode === 'unknown-write' ? 3 : 2)
    if (mode === 'unknown-write') {
      expect(t.progress.current()).toBe(false)
      await expect(t.progress.drained(id!)).rejects.toThrow()
      expect(t.budget.health().records).toBe(3)
    }
  } else {
    const second = await admitting
    expect(second).not.toBe(id)
    expect(t.budget.health().records).toBe(3)
    expect(t.progress.snapshot()?.D).toBe(10)
  }
})

it.each(['drained', 'unknown-baseline', 'extra-field'] as const)(
  'funds closed retained frontier metadata until its original Session ownership is removed (%s)',
  async (mode) => {
    const { descriptor } = await import('./fixtures/observer-otlp-descriptor.js')
    const metadata: OtlpFrontier = {
      sessionId: 's',
      root: {
        supported: true,
        throughSeq: 10,
        integrityDigest: digest,
        startDigest: digest,
        sourceBinding: digest,
        grantActorDigest: digest,
        otlpGrants: 1,
        grant: descriptor.grant,
      },
      grant: descriptor.grant,
      captureEpoch: 1,
      ownerGeneration: 'owner',
      workerGeneration: 1,
      hostIncarnation: digest,
    }
    if (mode === 'extra-field') {
      Object.assign(metadata, { unknownAuthority: true })
      expect(() => fixture(metadata)).toThrow('observerOtlpProgressUnknown')
      return
    }
    const t = fixture(metadata)
    if (mode === 'unknown-baseline')
      t.index.transaction = async (work) => {
        await work()
        throw Error('baseline publication unknown')
      }
    const baseline = t.progress.baseline(10, { throughSeq: 10, integrityDigest: digest })
    if (mode === 'unknown-baseline') {
      await expect(baseline).rejects.toThrow('baseline publication unknown')
      expect(t.budget.health().records).toBe(1)
      await expect(t.progress.verify()).rejects.toThrow()
      expect(() => t.progress.releaseFrontier()).toThrow()
      expect(t.budget.health().records).toBe(1)
      return
    }
    await baseline
    expect(t.data.get('otlp/progress/session')).toMatchObject({ frontier: metadata })
    const { jcs } = await import('@agnes/protocol')
    expect(t.budget.health().bytes).toBeGreaterThan(
      3 * Buffer.byteLength(jcs(metadata)) + 2 * Buffer.byteLength(jcs(metadata.grant)),
    )
    t.progress.fence()
    await t.progress.verify()
    await t.progress.retire({ throughSeq: 10, integrityDigest: digest })
    expect(t.budget.health().records).toBe(1)
    expect(t.progress.current()).toBe(false)
    // Only the owner that removed the already-fenced/drained Session can release its shared charge.
    t.progress.releaseFrontier()
    expect(t.progress.snapshot()).toBeUndefined()
    expect(t.budget.health()).toEqual({ records: 0, bytes: 0 })
  },
)
