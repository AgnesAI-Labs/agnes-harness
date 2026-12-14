import { createProvider } from '@agnes/ai'
import { FakeAdapter, fakeModel, fakeRequest } from '@agnes/ai/testkit'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { withPhase } from '@agnes/core-common/step/op-state'
import { CoreError } from '@agnes/core-common/types'
import { expect, it, vi } from 'vitest'
import {
  releaseTreeReservationHandle,
  reserveTakeoverBudget,
  reserveTreeBudgetHandle,
} from '../src/child/runtime-budget.js'
import { compactionGate } from '../src/loop/background-compaction.js'
import { bindStrictPrimaryWire, measurePrimaryWire } from '../src/loop/background-primary-wire.js'
import { releaseAbandonedTakeover } from '../src/loop/background-takeover-hold.js'
import { reservePaidAttempt } from '../src/orchestrator/context-paid-attempt.js'
import { bindWire } from '../src/request/context-send.js'
import { primaryPriceGate } from '../src/request/primary-price-gate.js'
import { cleanup, fixture } from './background-compaction-fixture.js'

it.each([10000n, 110000n])(
  'quotes the full text contract through the Host wrapper with %s microcredits',
  async (remaining) => {
    const f = await fixture({
      noSource: true,
      delegate: true,
      creditsPerUsd: 100,
      primaryModel: { maxTokens: 100, cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
    })
    f.s.d.contract = { contract_id: 'model:contract', parser_version: '1' }
    f.s.preset.model.maxTokens = 100
    f.s.preset.compaction.enabled = false
    f.producer.strictThreshold = false
    const contract = 'policy '.repeat(995)
    const counts: number[] = []
    const route = {
      route: 'default',
      api: 'openai-completions',
      baseUrl: 'https://offline.invalid',
      credentialRef: 'secret://test/offline',
    }
    const adapter = new FakeAdapter({
      id: 'offline',
      routes: [route],
      models: { default: [fakeModel({ id: 'm', route: 'default', contract_id: 'model:contract' })] },
    })
    adapter.count = async (_, wire) => {
      const prefix = wire.sections?.find((section) => section.id === 'model:contract')?.text ?? ''
      expect(prefix).toBe(contract)
      const tokens = 5 + prefix.length / 7
      counts.push(tokens)
      return { tokens, source: 'provider', boundHash: wire.derivedHash, modelSnapshot: 'contract-model' }
    }
    const physical = createProvider({
      adapters: [adapter],
      routes: { primary: { route: 'default', model: 'm' } },
      contract: {
        prefixHash: () => sha256Hex(contract),
        prefixBytes: () => new TextEncoder().encode(contract),
        tools: () => [],
        syntax: () => ({ toolCallFormats: ['native'] }),
      },
      clock: Date.now,
      secrets: () => 'offline',
    })
    f.count.mockImplementation((wire) => physical.count!(wire, { signal: f.s.ac.signal }))
    vi.spyOn(f.s.d.runtime, 'billingProjected').mockResolvedValue({ credits: 0, creditSource: 'estimated' })
    const child = (await f.storage.lookupByKey(f.s.key))!
    const scope = (await f.storage.scopeForChild('middle'))!
    await f.storage.reserve({
      rootTaskId: child.rootTaskId,
      scopeIds: child.ancestorScopeIds,
      qMicro: scope.capMicro - scope.heldMicro - scope.settledMicro - remaining,
      effectId: 'other',
      requestHash: sha256Hex('other'),
      writerGeneration: 1,
    })
    const reserve = vi.spyOn(f.storage, 'reserve')
    await f.s.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(counts).toContain(1000)
    expect(reserve.mock.calls.some(([q]) => q.qMicro === 110000n)).toBe(true)
    expect(f.wires.length).toBe(remaining === 10000n ? 0 : 1)
  },
)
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

it.each([
  { remaining: 0.01, cacheRead: 1, cap: null, allowed: false },
  { remaining: 0.15, cacheRead: 4, cap: null, allowed: false },
  { remaining: 1, cacheRead: 1, cap: 0.01, allowed: false },
  { remaining: 1, cacheRead: 1, cap: 0.2, allowed: true },
])(
  'quotes exact final input and output in ancestor credits ($remaining, cache $cacheRead, cap $cap)',
  async ({ remaining, cacheRead, cap, allowed }) => {
    const cost = { input: 1, output: 1, cacheWrite: 1, cacheRead }
    const f = await fixture({
      delegate: true,
      creditsPerUsd: 100,
      sideModel: { contextWindow: 1200, maxTokens: 100, cost },
      originalCredits: 0.11,
      tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
    })
    vi.spyOn(f.s.d.runtime, 'billingProjected').mockResolvedValue({ credits: 0, creditSource: 'estimated' })
    f.count.mockImplementation(async (w) => ({ source: 'provider', boundHash: w.derivedHash, tokens: 1000 }))
    const child = (await f.storage.lookupByKey(f.s.key))!
    const before = (await f.storage.scopeForChild('middle'))!
    const competitor = await f.storage.reserve({
      rootTaskId: child.rootTaskId,
      scopeIds: child.ancestorScopeIds,
      qMicro: before.capMicro - before.settledMicro - before.heldMicro - BigInt(Math.round(remaining * 1e6)),
      effectId: 'competitor',
      requestHash: sha256Hex('competitor'),
      writerGeneration: 1,
    })
    expect(competitor.ok).toBe(true)
    const target = { route: 'side-route', model: 'side-model' }
    if (cap === null) {
      await expect(reserveTakeoverBudget(f.s, 'trial', target, 1200, null)).rejects.toMatchObject({
        code: 'E_BUDGET',
      })
      await f.s.enqueue('next-step', {
        actor: f.s.d.actor,
        content: [{ type: 'text', text: 'new operation basis' }],
      })
      await releaseAbandonedTakeover(f.s)
    }
    const freeze = f.producer.freeze.bind(f.producer)
    f.producer.freeze = async (...args) => {
      const draft = (await freeze(...args))!
      return { ...draft, plan: { ...draft.plan, maxSummaryTokens: 100 } }
    }
    f.s.preset.budget.perRequestCap = cap
    f.reply.release()
    f.startJob()
    await f.drain()
    expect(f.count.mock.calls.some(([w]) => w.route === target.route)).toBe(true)
    if (allowed) {
      expect(await f.policy.apply()).toMatchObject({ kind: 'applied' })
      await f.drain()
    }
    expect(await f.s.scan({ type: 'x/core/side-call-intent', limit: 1 })).toHaveLength(allowed ? 1 : 0)
    expect(f.wires.filter((w) => w.route === target.route)).toHaveLength(allowed ? 1 : 0)
    expect((await f.storage.scopeForChild('middle'))!.settledMicro - before.settledMicro).toBe(
      allowed ? 110000n : 0n,
    )
  },
)

it.each([false, true])('recovers claimed escrow across a crash with a physical marker %s', async (sent) => {
  const f = await fixture({ delegate: true })
  const target = { route: 'default', model: 'm' }
  const logicalId = sha256Hex('recovery')
  const before = (await f.storage.scopeForChild('middle'))!
  const escrow = await reserveTakeoverBudget(f.s, logicalId, target, 1000, null)
  const op = f.s.op()!
  const effectId = 'sync-recovery'
  const binding = { effectId, logicalId, segment: 0 }
  await f.s.transition(
    [
      f.s.ev('effect/intent', { effectId, kind: 'compaction', replay: 'never' }),
      f.s.ev('x/core/compaction-intent', binding, { ignorable: true }),
    ],
    withPhase(op, { kind: 'compaction', reason: 'threshold', effectIds: [effectId], resumeAfter: op.phase }),
  )
  const claimed = await reserveTreeBudgetHandle(
    f.s,
    escrow.credits,
    target,
    { effectId, requestHash: sha256Hex('sync') },
    100,
  )
  if (claimed.status !== 'reserved') throw Error('missing escrow')
  if (sent)
    await reservePaidAttempt(f.s, effectId, binding, {
      ...target,
      attemptId: 'physical-sync',
      sentHash: sha256Hex('sync'),
    })
  await f.s.close()
  const { session } = await f.open()
  cleanup.push(() => session.close())
  const recovered = await session.resume()
  expect(recovered.actions).toContainEqual({ effectId, action: sent ? 'unknown' : 'error' })
  await releaseAbandonedTakeover(session)
  expect((await f.storage.peekReservation!(claimed.handle.permitId))?.status).toBe(sent ? 'held' : 'released')
  const after = (await f.storage.scopeForChild('middle'))!
  expect(after.heldMicro - before.heldMicro).toBe(sent ? BigInt(Math.ceil(escrow.credits * 1e6)) : 0n)
  expect(after.settledMicro).toBe(before.settledMicro)
})

it.each([false, true, 'historical', 'historical spent'] as const)(
  'moves the held foreground permit to the paid takeover while a competitor cannot acquire it (reopen %s)',
  async (reopen) => {
    const f = await fixture({ delegate: true })
    const child = (await f.storage.lookupByKey(f.s.key))!
    const target = { route: 'default', model: 'm' }
    const historical = typeof reopen === 'string'
    if (historical) {
      // Emit the pre-owner escrow and reserve operation before the ledger computes its integrity hash.
      const append = f.s.d.log.append.bind(f.s.d.log)
      vi.spyOn(f.s.d.log, 'append').mockImplementation((rows, opts) =>
        append(
          rows.map((row) => {
            if (row.type !== 'x/core/compaction-escrow') return row
            const legacy = structuredClone(row)
            const data = legacy.data as { reservation: { owner?: unknown } }
            delete data.reservation.owner
            return legacy
          }),
          opts,
        ),
      )
      const reserve = f.storage.reserve.bind(f.storage)
      vi.spyOn(f.storage, 'reserve').mockImplementation(({ owner: _owner, ...request }) => reserve(request))
    }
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
      [
        f.s.ev('effect/intent', { effectId: 'sync', kind: 'compaction', replay: 'never' }),
        f.s.ev(
          'x/core/compaction-intent',
          { effectId: 'sync', logicalId: sha256Hex('logical'), segment: 0 },
          { ignorable: true },
        ),
      ],
      withPhase(op, { kind: 'compaction', reason: 'threshold', effectIds: ['sync'], resumeAfter: op.phase }),
    )
    expect((await f.storage.reserve({ ...competitor, effectId: 'steal', qMicro: 1n })).ok).toBe(false)
    let owner = f.s
    if (reopen) {
      if (reopen === 'historical spent') {
        await reservePaidAttempt(
          f.s,
          'sync',
          { logicalId: sha256Hex('logical'), segment: 0 },
          {
            ...target,
            attemptId: 'previous-sync',
            sentHash: sha256Hex('sent'),
          },
        )
      }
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
    if (reopen === 'historical spent') {
      await expect(claim()).rejects.toMatchObject({ code: 'E_BUDGET' })
      return
    }
    const [claimed, retry] = await Promise.all([claim(), claim()])
    expect(retry).toEqual(claimed)
    if (claimed.status !== 'reserved') throw Error('takeover lost its escrow')
    const wire = fakeRequest({ ...target, sampling: { maxTokens: claimed.handle.maxTokens! } })
    const authorize = primaryPriceGate(owner, wire, claimed.handle)
    const attempt = {
      ...target,
      attemptId: 'first',
      sentHash: sha256Hex('sent'),
      outputTokens: wire.sampling!.maxTokens!,
      pricing: claimed.handle.quote!.pricing,
    }
    const first = await authorize(attempt)
    expect(() => first?.()).not.toThrow()
    const second = await authorize({ ...attempt, attemptId: 'second' })
    expect(() => second?.()).toThrow('already dispatched')
    if (!reopen) await escrow.release()
    expect((await f.storage.peekReservation!(claimed.handle.permitId))?.status).toBe('held')
    expect((await f.storage.reserve({ ...competitor, effectId: 'steal', qMicro: 1n })).ok).toBe(false)
    await releaseTreeReservationHandle(owner, claimed.handle)
    expect((await f.storage.reserve({ ...competitor, effectId: 'next', qMicro: 1n })).ok).toBe(true)
  },
)

it('releases a side reservation when the writer dies before the intent acknowledgement', async () => {
  const f = await fixture({
    delegate: true,
    sideModel: { cost: { input: 2, output: 2, cacheRead: 2, cacheWrite: 2 } },
  })
  vi.spyOn(f.s.d.runtime, 'billingProjected').mockResolvedValue({ credits: 0, creditSource: 'estimated' })
  const before = (await f.storage.scopeForChild('middle'))!
  const reserve = f.storage.reserve.bind(f.storage)
  vi.spyOn(f.storage, 'reserve').mockImplementation(async (q) => {
    const ack = await reserve(q)
    if (q.effectId.startsWith('side:') && ack.ok) throw new Error('crash after SQLite commit')
    return ack
  })
  f.startJob()
  await f.drain()
  const [row] = await f.s.scan({ type: 'x/core/side-reservation', limit: 1 })
  const q = row!.data as { rootTaskId: string; effectId: string; requestHash: string }
  const lookup = () => f.storage.lookupReservationByIdentity!(q.rootTaskId, q.effectId, q.requestHash)
  expect((await lookup())?.status).toBe('held')
  expect(
    await f.s.scan({ type: ['x/core/side-call-intent', 'x/core/compaction-attempt'], limit: 1 }),
  ).toEqual([])
  await f.s.close()
  const { session } = await f.open()
  cleanup.push(() => session.close())
  for (let i = 0; i < 2; i++) {
    await session.catchUpSummaryReceipts!(true)
    expect((await lookup())?.status).toBe('released')
    expect((await f.storage.scopeForChild('middle'))!.heldMicro).toBe(before.heldMicro)
  }
})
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
      [f.s.ev('effect/intent', { effectId: 'takeover-sync', kind: 'compaction', replay: 'never' })],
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
  'producer-refusal',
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
      if (mode === 'producer-refusal')
        projected.admitPhysical = async (wire) => {
          expect(wire.derivedHash).not.toBe(projected.segments[0]!.derivedHash)
          throw new CoreError('E_BUDGET', 'primary minimum cannot fit')
        }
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

it.each(['admitted', 'producer-revoked', 'target-changed'])(
  'checks both bindings on the reminted tool pair before physical dispatch (%s)',
  async (mode) => {
    let revoked = false
    const f = await fixture({
      beforeSideFetch(model) {
        if (mode === 'target-changed') model.maxTokens++
        if (mode === 'producer-revoked') revoked = true
      },
    })
    const freeze = f.producer.freeze.bind(f.producer)
    let admittedHash: string | undefined
    f.producer.freeze = async (...args) => {
      const draft = (await freeze(...args))!
      const render = draft.render
      draft.render = async (plan) => {
        const prepared = await render(plan)
        const original = prepared.segments[0]!
        original.messages = [
          {
            role: 'assistant',
            content: [],
            toolCalls: [{ toolUseId: 'handoff', name: 'read', args: {}, ordinal: 0 }],
          },
          {
            role: 'tool_result',
            toolUseId: 'handoff',
            isError: false,
            content: [{ type: 'text', text: 'quoted evidence' }],
          },
        ]
        const admit = prepared.admitPhysical
        prepared.admitPhysical = async (wire) => {
          bindWire(wire, prepared.history, () => {
            if (revoked) throw Error('producer permission changed')
          })
          expect(wire.derivedHash).not.toBe(original.derivedHash)
          expect(wire.messages.map((m) => m.role)).toEqual(['user', 'user'])
          admittedHash = wire.derivedHash
          return admit(wire)
        }
        return prepared
      }
      return draft
    }
    f.reply.release()
    f.startJob()
    await f.drain()
    expect(admittedHash).toBeDefined()
    expect(await f.s.scan({ type: 'x/core/side-call-intent', limit: 1 })).toHaveLength(1)
    expect(f.wires.filter((w) => w.route === 'side-route').map((w) => w.derivedHash)).toEqual(
      mode === 'admitted' ? [admittedHash] : [],
    )
    if (mode === 'admitted') expect(await f.policy.apply()).toMatchObject({ kind: 'applied' })
  },
)

it('measures system, schemas and effective tail on the exact primary wire and rejects a changed send', async () => {
  const f = await fixture()
  const project = await f.producer.primaryProjection!(f.s)
  project.wire = { ...project.wire, sampling: { ...project.wire.sampling, maxTokens: 50 } }
  f.count.mockImplementation(async (w) => ({
    source: 'provider',
    boundHash: w.derivedHash,
    tokens: w.system.length + JSON.stringify(w.tools).length,
  }))
  const threshold = project.wire.system.length + JSON.stringify(project.wire.tools).length + 100
  const measure = () => measurePrimaryWire(f.s, project, threshold, 10)
  expect(compactionGate(await measure(), { state: 'empty' }).choice).toBe('continue-original')
  bindStrictPrimaryWire(f.s, project.wire)
  const changed = { ...project.wire, system: 'only system changed'.repeat(8) }
  expect(() => bindStrictPrimaryWire(f.s, changed)).toThrow()
  project.wire = {
    ...project.wire,
    tools: [
      { name: 'inspect', description: 'schema disclosure'.repeat(30), parameters: { type: 'object' } },
    ] as typeof project.wire.tools,
  }
  expect(compactionGate(await measure(), { state: 'empty' }).choice).toBe('takeover')
  expect(() => bindStrictPrimaryWire(f.s, project.wire)).toThrow()
  f.count.mockImplementation(async (w) => ({ source: 'provider', boundHash: w.derivedHash, tokens: 0 }))
  await expect(measure()).rejects.toThrow('invalid strict primary count')
})

it('drops both pending and measured projections after tool access is withdrawn', async () => {
  const f = await fixture()
  const project = await f.producer.primaryProjection!(f.s)
  await measurePrimaryWire(f.s, project, 100000, 100)
  bindStrictPrimaryWire(f.s, project.wire)
  await f.s.setToolFilter({ deny: ['read'] })
  expect(() => bindStrictPrimaryWire(f.s, project.wire)).toThrow('primary wire changed')
  await expect(measurePrimaryWire(f.s, project, 100000, 100)).rejects.toMatchObject({ code: 'E_BUDGET' })
})

it('uses a local wire bound without a completed source, and refuses N=1 before freezing', async () => {
  const first = await fixture({ noSource: true })
  const projection = await first.producer.primaryProjection!(first.s)
  await measurePrimaryWire(first.s, projection, 10000, 100)
  bindStrictPrimaryWire(first.s, projection.wire)
  const bound = vi
    .spyOn(first.provider, 'localBounds')
    .mockReturnValue({ inputTokens: 2050, requestBytes: 2050 })
  await measurePrimaryWire(first.s, projection, 512, 128)
  expect(() => bindStrictPrimaryWire(first.s, projection.wire)).toThrow()
  bound.mockImplementation((wire) => ({
    inputTokens: 1000,
    requestBytes: 1000,
    outputTokens: wire.sampling?.maxTokens ?? null,
  }))
  for (const [maxTokens, permitted] of [
    [400, false],
    [200, true],
    [1001, false],
  ] as const) {
    const wire = { ...projection.wire, sampling: { maxTokens } }
    expect(
      compactionGate(await measurePrimaryWire(first.s, { ...projection, wire }, 1200, 100), {
        state: 'empty',
      }).choice,
    ).toBe('continue-original')
    if (permitted) bindStrictPrimaryWire(first.s, wire)
    else expect(() => bindStrictPrimaryWire(first.s, wire)).toThrow('strict primary admission')
  }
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
