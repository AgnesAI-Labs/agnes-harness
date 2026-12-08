import { sha256Hex } from '@agnes/core-common/request/hash'
import { withPhase } from '@agnes/core-common/step/op-state'
import { expect, it, vi } from 'vitest'
import {
  releaseTreeReservationHandle,
  reserveTakeoverBudget,
  reserveTreeBudgetHandle,
} from '../src/child/runtime-budget.js'
import { compactionGate } from '../src/loop/background-compaction.js'
import { bindStrictPrimaryWire, measurePrimaryWire } from '../src/loop/background-primary-wire.js'
import { cleanup, fixture } from './background-compaction-fixture.js'

it.each([null, 100])('enforces the delegated ancestor cap even with preset cap %s', async (treeCap) => {
  const f = await fixture({ delegate: true })
  f.s.preset.treeBudgetCredits = treeCap
  const child = (await f.storage.lookupByKey(f.s.key))!
  expect(child.ancestorScopeIds).toContain('child:middle')
  const scope = (await f.storage.scopeForChild('middle'))!
  const used = await f.storage.reserve({
    effectId: 'another',
    requestHash: sha256Hex('other'),
    rootTaskId: child.rootTaskId,
    writerGeneration: 1,
    scopeIds: child.ancestorScopeIds,
    qMicro: scope.capMicro - scope.settledMicro - scope.heldMicro,
  })
  expect(used.ok).toBe(true)
  f.startJob()
  await f.drain()
  expect(
    await f.s.scan({ type: ['x/core/compaction-attempt', 'x/core/side-call-intent'], limit: 2 }),
  ).toEqual([])
  expect(f.wires.filter((w) => w.route === 'side-route')).toHaveLength(0)
})

it.each([false, true])(
  'moves the held foreground permit to the paid takeover while a competitor cannot acquire it (reopen %s)',
  async (reopen) => {
    const f = await fixture({ delegate: true })
    const child = (await f.storage.lookupByKey(f.s.key))!
    const target = { route: 'default', model: 'm' }
    const escrow = await reserveTakeoverBudget(f.s, sha256Hex('logical'), target, 1000, null)
    const scope = (await f.storage.scopeForChild('middle'))!
    const competitor = {
      rootTaskId: child.rootTaskId,
      scopeIds: child.ancestorScopeIds,
      writerGeneration: 1,
      requestHash: sha256Hex('other'),
    }
    const paid = await f.storage.reserve({
      ...competitor,
      effectId: 'competitor',
      qMicro: scope.capMicro - scope.settledMicro - scope.heldMicro,
    })
    expect(paid.ok).toBe(true)
    const op = f.s.op()!
    await f.s.transition(
      [],
      withPhase(op, { kind: 'compaction', reason: 'threshold', effectIds: ['sync'], resumeAfter: op.phase }),
    )
    expect((await f.storage.reserve({ ...competitor, effectId: 'steal', qMicro: 1n })).ok).toBe(false)
    let owner = f.s
    if (reopen) {
      await f.s.close()
      owner = (await f.open()).session
      cleanup.push(() => owner.close())
    }
    const claim = () =>
      reserveTreeBudgetHandle(
        owner,
        escrow.credits,
        target,
        { effectId: 'sync', requestHash: sha256Hex('sync') },
        100,
      )
    const [claimed, retry] = await Promise.all([claim(), claim()])
    expect(retry).toEqual(claimed)
    if (claimed.status !== 'reserved') throw Error('takeover lost its escrow')
    if (!reopen) await escrow.release()
    expect((await f.storage.peekReservation!(claimed.handle.permitId))?.status).toBe('held')
    expect((await f.storage.reserve({ ...competitor, effectId: 'steal', qMicro: 1n })).ok).toBe(false)
    await releaseTreeReservationHandle(owner, claimed.handle)
    expect((await f.storage.reserve({ ...competitor, effectId: 'next', qMicro: 1n })).ok).toBe(true)
  },
)

it.each(['before-reserve', 'after-reserve', 'owner-close'] as const)(
  'recovers the original takeover reservation after %s',
  async (mode) => {
    const f = await fixture({ delegate: true })
    const reserve = f.storage.reserve.bind(f.storage)
    vi.spyOn(f.storage, 'reserve').mockImplementation(async (request) => {
      if (request.effectId.startsWith('takeover-') && mode !== 'owner-close') {
        if (mode === 'after-reserve') await reserve(request)
        throw new Error('writer lost between escrow and reserve acknowledgement')
      }
      return reserve(request)
    })
    f.startJob()
    if (mode === 'owner-close') {
      await f.started.promise
      f.reply.release()
      await f.policy.wait()
    } else await f.drain()
    const [intent] = await f.s.scan({ type: 'x/core/compaction-escrow', limit: 1 })
    const { reservation, target, upper } = intent!.data as {
      reservation: { rootTaskId: string; effectId: string; requestHash: string }
      target: { route: string; model: string }
      upper: number
    }
    const lookup = () =>
      f.storage.lookupReservationByIdentity!(
        reservation.rootTaskId,
        reservation.effectId,
        reservation.requestHash,
      )
    const op = f.s.op()!
    await f.s.transition(
      [],
      withPhase(op, {
        kind: 'compaction',
        reason: 'overflow',
        effectIds: ['takeover-sync'],
        resumeAfter: op.phase,
      }),
    )
    await f.s.close()
    await f.drain()
    const before = await lookup()
    expect(before?.status).toBe(mode === 'before-reserve' ? undefined : 'held')
    vi.mocked(f.storage.reserve).mockRestore()
    const { session: s } = await f.open()
    cleanup.push(() => s.close())
    const result = await reserveTreeBudgetHandle(
      s,
      upper,
      target,
      { effectId: 'takeover-sync', requestHash: sha256Hex('sync') },
      100,
    )
    expect(result.status).toBe('reserved')
    if (result.status !== 'reserved') throw Error('missing takeover funds')
    expect(result.handle.permitId).toBe((await lookup())!.permitId)
    if (before) expect(result.handle.permitId).toBe(before.permitId)
    await releaseTreeReservationHandle(s, result.handle)
  },
)

it.each([
  'escaping',
  'contract-escape',
  'byte-cap',
  'physical-unknown',
  'soft-window',
  'thinking-reserve',
] as const)('rejects %s on the final wire before opening a paid intent', async (mode) => {
  const f = await fixture({
    omitSideWindow: mode === 'physical-unknown',
    ...(mode === 'byte-cap'
      ? { sideModel: { inputLimits: { maxRequestBytes: 32 } } }
      : mode === 'contract-escape'
        ? { sideModel: { contract_id: 'contract-v1' } }
        : {}),
  })
  if (mode !== 'physical-unknown')
    f.s.preset.model.contextWindow = {
      compaction: mode === 'soft-window' ? 100 : mode === 'contract-escape' ? 1309 : 600,
    }
  const finalMeasurements: number[] = []
  const freeze = f.producer.freeze.bind(f.producer)
  f.producer.freeze = async (...args) => {
    const draft = (await freeze(...args))!
    const render = draft.render
    draft.render = async (plan) => {
      const projected = await render(plan)
      if (mode === 'thinking-reserve') projected.segments[0]!.sampling = { thinking: 'high', maxTokens: 800 }
      if (mode === 'contract-escape') {
        const original = projected.segments[0]!
        original.system = ''
        original.contractId = 'contract-v1'
        original.messages = [
          {
            role: 'tool_result',
            toolUseId: 'id',
            isError: false,
            content: [{ type: 'text', text: '"'.repeat(12) }],
          },
        ]
        const bytes = (w: typeof original) =>
          Buffer.byteLength(JSON.stringify({ system: w.system, messages: w.messages, tools: w.tools }))
        const prefix = 'c'.repeat(1024) + '\n'
        expect(bytes(original) + Buffer.byteLength(prefix) + 128).toBe(1308)
        f.count.mockImplementation(async (w) => {
          const tokens = bytes(w) + (w.contractId === 'contract-v1' ? Buffer.byteLength(prefix) : 0)
          finalMeasurements.push(bytes(w) + 128, tokens + 128)
          return { source: 'provider', boundHash: w.derivedHash, tokens }
        })
      }
      if (mode === 'escaping')
        projected.segments[0]!.messages = [
          {
            role: 'tool_result',
            isError: false,
            toolUseId: 'call',
            content: [{ type: 'text', text: '"\\'.repeat(200) }],
          },
        ]
      return projected
    }
    return draft
  }
  f.startJob()
  await f.drain()
  expect(f.policy.jobState).toBe('failed')
  if (mode === 'contract-escape') expect(finalMeasurements).toEqual([537, 1562])
  expect((await f.s.scan({ type: 'x/core/compaction-ticket-end', limit: 1 }))[0]?.data).toMatchObject({
    reason: 'budget',
  })
  expect(
    await f.s.scan({ type: ['x/core/side-call-intent', 'x/core/compaction-attempt'], limit: 2 }),
  ).toEqual([])
})

it('rejects a changed frozen target in the physical callback immediately before fetch', async () => {
  const mutation = vi.fn((model: { maxTokens: number }) => {
    model.maxTokens++
  })
  const f = await fixture({ beforeSideFetch: mutation })
  f.startJob()
  await f.drain()
  expect(mutation).toHaveBeenCalledOnce()
  expect(await f.s.scan({ type: 'x/core/side-call-intent', limit: 1 })).toHaveLength(1)
  expect(f.wires.filter((w) => w.route === 'side-route')).toEqual([])
})

it('measures system, schemas and effective tail on the exact primary wire and rejects a changed send', async () => {
  const f = await fixture()
  const project = await f.producer.primaryProjection!(f.s)
  f.count.mockImplementation(async (w) => ({
    source: 'provider',
    boundHash: w.derivedHash,
    tokens: w.system.length + JSON.stringify(w.tools).length,
  }))
  const measure = () => measurePrimaryWire(f.s, project, 100, 10)
  expect(compactionGate(await measure(), { state: 'empty' }).choice).toBe('continue-original')
  bindStrictPrimaryWire(f.s, project.wire)
  const changed = { ...project.wire, system: 'only system changed'.repeat(8) }
  expect(() => bindStrictPrimaryWire(f.s, changed)).toThrow()
  project.wire.tools = [
    { name: 'inspect', description: 'schema disclosure'.repeat(30), parameters: { type: 'object' } },
  ] as typeof project.wire.tools
  expect(compactionGate(await measure(), { state: 'empty' }).choice).toBe('takeover')
  expect(() => bindStrictPrimaryWire(f.s, project.wire)).toThrow()
  f.count.mockImplementation(async (w) => ({ source: 'provider', boundHash: w.derivedHash, tokens: 0 }))
  await expect(measure()).rejects.toThrow('invalid strict primary count')
})

it('uses a local wire bound without a completed source, and refuses N=1 before freezing', async () => {
  const first = await fixture({ noSource: true })
  const projection = await first.producer.primaryProjection!(first.s)
  await measurePrimaryWire(first.s, projection, 10000, 100)
  bindStrictPrimaryWire(first.s, projection.wire)
  const bound = vi
    .spyOn(first.s.d.provider, 'localBounds')
    .mockReturnValue({ inputTokens: 2050, requestBytes: 2050 })
  await measurePrimaryWire(first.s, projection, 512, 128)
  expect(() => bindStrictPrimaryWire(first.s, projection.wire)).toThrow()
  bound.mockReturnValue(undefined)
  await measurePrimaryWire(first.s, projection, 512, 128)
  expect(() => bindStrictPrimaryWire(first.s, projection.wire)).toThrow()
  expect(first.count).not.toHaveBeenCalled()
  const f = await fixture()
  Object.assign(f.s.d.sideCallQuota!, { hasBackgroundSlot: () => false })
  const frozen = vi.spyOn(f.producer, 'freeze')
  f.startJob()
  await f.drain()
  expect(frozen).not.toHaveBeenCalled()
  expect(await f.s.scan({ type: 'x/core/side-call-intent', limit: 1 })).toEqual([])
})

it.each([null, 100])(
  'refuses to freeze a delegated ticket with no child-control binding (cap %s)',
  async (cap) => {
    const f = await fixture({ delegate: true })
    f.s.preset.treeBudgetCredits = cap
    vi.spyOn(f.storage, 'lookupByKey').mockResolvedValue(null)
    const frozen = vi.spyOn(f.producer, 'freeze')
    f.startJob()
    await f.drain()
    expect(frozen).not.toHaveBeenCalled()
    expect(await f.s.scan({ type: 'x/core/compaction-attempt', limit: 1 })).toEqual([])
  },
)
