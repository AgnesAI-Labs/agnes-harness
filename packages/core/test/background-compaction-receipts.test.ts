import { PiTerminalEvidence } from '@agnes/ai/testkit'
import type { CostLedger } from '@agnes/extension-api/seams'
import { contextTransportQuota } from '@agnes/host/testkit/context-quota'
import { expect, it, vi } from 'vitest'
import { backgroundCompaction } from '../src/loop/background-compaction.js'
import { keepRawReceipt, recoverSummaryReceipts } from '../src/loop/late-receipt.js'
import { namespacedInvocationId } from '../src/loop/scoped-side-call.js'
import { barrier, cleanup, fixture, pressure, prompt, run } from './background-compaction-fixture.js'

it.each([true, false])(
  'recovers late pricing and previous adjustments only when raw totals determine a charge (%s)',
  async (flat) => {
    const rates = { input: 200000, output: 400000, cacheWrite: 200000, cacheRead: flat ? 200000 : 0 }
    const f = await fixture({
      delegate: true,
      ancestorCap: 2_000_000_000n,
      omitRawBuckets: true,
      sideModel: { cost: rates },
    })
    const baseline = (await f.storage.scopeForChild('middle'))!.settledMicro
    f.startJob()
    await f.started.promise
    const ready = barrier()
    const off = f.s.d.log.observeCommitted(['cost/ledger'], (rows) => {
      if (rows.some((r) => (r.data as CostLedger).purpose === 'side-call')) ready.release()
    })
    f.s.ac.abort()
    await ready.promise
    off()
    const costs = await f.s.scan({ type: 'cost/ledger', limit: 10 })
    const original = costs.find((r) => (r.data as CostLedger).purpose === 'side-call')!
    const data = original.data as CostLedger
    expect(data.credits).toBeGreaterThan(0)
    await f.s.append([
      f.s.ev('cost/ledger', {
        ...data,
        adjustment: { of: original.seq, delta: 0.5, reason: 'prior estimate' },
      }),
    ])
    f.reply.release()
    await f.drain()
    await f.s.close()
    const { session: s } = await f.open()
    cleanup.push(() => s.close())
    const bill = await recoverSummaryReceipts(s, s.lastSeq)
    expect(bill.unknown).toBe(!flat)
    expect(bill.settled).toMatchObject([{ reason: 'cancelled', credits: flat ? 4 : 0 }])
    const paid = (await s.scan({ type: 'x/core/compaction-attempt', limit: 1 }))[0]!.data as {
      tree: { permitId: string }
    }
    expect((await f.storage.peekReservation!(paid.tree.permitId))?.status).toBe(flat ? 'settled' : 'held')
    expect((await f.storage.scopeForChild('middle'))!.settledMicro - baseline).toBe(flat ? 4_000_000n : 0n)
    const changes = (await s.scan({ type: 'cost/ledger', limit: 10 }))
      .map((r) => (r.data as CostLedger).adjustment?.delta)
      .filter((x) => x !== undefined)
    expect(changes).toEqual(flat ? [0.5, 4 - data.credits! - 0.5] : [0.5])
    if (flat) {
      const latestCost = (await s.scan({ type: 'cost/ledger', order: 'desc', limit: 1 }))[0]!
        .data as CostLedger
      expect(latestCost.effectId).not.toBe(data.effectId)
      expect(latestCost.adjustment?.of).toBe(original.seq)
      await s.append([s.ev('cost/ledger', latestCost)])
      const ui = await s.projectUI()
      const adjusted = ui.turns?.find((t) => t.usage.calls.some((call) => call.id === data.effectId))
      expect(adjusted?.usage.credits?.amount).toBe(4)
      expect(ui.usage?.credits?.amount).toBe(5)
      expect((await s.projectUI(s.lastSeq - 1)).usage?.credits?.amount).toBe(5)
    }
    const head = s.lastSeq
    expect(await recoverSummaryReceipts(s, head)).toEqual(bill)
    expect(s.lastSeq).toBe(head)
  },
)

it.each([
  { factor: 100, flat: true },
  { factor: 100, flat: false },
  { factor: null, flat: false },
])(
  'uses frozen deployment credits and observed cache buckets after reopen ($factor, flat $flat)',
  async ({ factor, flat }) => {
    const f = await fixture({
      delegate: true,
      ancestorCap: 402_000_000n,
      creditsPerUsd: factor ?? 1,
      originalCredits: 400,
      tokens: flat
        ? { input: 200000, cacheRead: 0, cacheWrite: 0, output: 400000 }
        : { input: 100000, cacheRead: 50000, cacheWrite: 50000, output: 400000 },
      sideModel: { cost: { input: 10, cacheRead: flat ? 10 : 5, cacheWrite: flat ? 10 : 15, output: 5 } },
    })
    if (factor === null) {
      // Persist the legacy attempt shape before append so cold replay really reads an unpriced attempt.
      const ev = f.s.ev.bind(f.s)
      vi.spyOn(f.s, 'ev').mockImplementation((type, data, extra) => {
        if (type !== 'x/core/compaction-attempt') return ev(type, data, extra)
        const { pricing: _legacy, ...legacy } = data as Record<string, unknown>
        return ev(type, legacy, extra)
      })
    }
    vi.spyOn(f.s.d.runtime, 'billingProjected').mockImplementation(async ({ model }) => ({
      credits: model === 'side-model' ? 400 : 1,
      creditSource: 'estimated',
    }))
    const baseline = (await f.storage.scopeForChild('middle'))!.settledMicro
    f.startJob()
    await f.started.promise
    if (flat) f.s.ac.abort()
    f.reply.release()
    await f.policy.wait()
    await f.policy.apply()
    await f.drain()
    await f.s.close()
    const { session: s } = await f.open()
    cleanup.push(() => s.close())
    for (let replay = 0; replay < 2; replay++) {
      expect((await recoverSummaryReceipts(s, s.lastSeq)).unknown).toBe(factor === null)
      const paid = (await s.scan({ type: 'x/core/compaction-attempt', limit: 1 }))[0]!.data as {
        tree: { permitId: string }
      }
      expect((await f.storage.peekReservation!(paid.tree.permitId))?.status).toBe(factor ? 'settled' : 'held')
      const costs = (await s.scan({ type: 'cost/ledger', limit: 10 })).map((r) => r.data as CostLedger)
      expect(costs.find((r) => r.purpose === 'side-call')?.credits).toBe(400)
      expect(costs.filter((r) => r.adjustment).map((r) => r.adjustment)).toMatchObject(
        factor ? [{ delta: 0, usdMicrosDelta: 4_000_000, fillsBilling: true }] : [],
      )
      const middle = (await f.storage.scopeForChild('middle'))!
      expect(middle.settledMicro - baseline).toBe(factor ? 400_000_000n : 0n)
      expect(middle.capMicro - middle.settledMicro - middle.heldMicro).toBeLessThanOrEqual(2_000_000n)
    }
  },
)

it.each([
  { input: 1000, output: 100, observed: false, flat: false, micro: null },
  { input: 1000, output: 100, observed: false, flat: false, gateway: true, micro: 4100 },
  { input: 1000, output: 100, observed: true, flat: false, micro: 1100 },
  { input: 123, output: 0, observed: false, flat: true, micro: 123 },
])(
  'settles $input input at exact microcredits only with sufficient evidence ($observed, flat $flat)',
  async ({ input, output, observed, flat, micro, gateway }) => {
    const f = await fixture({
      delegate: true,
      omitRawBuckets: !observed,
      tokens: { input, output, cacheRead: 0, cacheWrite: 0 },
      sideModel: { cost: { input: 1, output: 1, cacheRead: flat ? 1 : 4, cacheWrite: flat ? 1 : 9 } },
      originalCredits: gateway ? 0.0041 : (input + output) / 1e6,
      ...(gateway ? { gateway } : {}),
    })
    const baseline = (await f.storage.scopeForChild('middle'))!
    f.reply.release()
    f.startJob()
    await f.drain()
    expect(await f.policy.apply()).toMatchObject({ kind: 'applied' })
    await f.drain()
    const [disposition] = await f.s.scan({ type: 'x/core/compaction-disposition', limit: 1 })
    expect(disposition?.data).toMatchObject({ credits: micro === null ? null : micro / 1e6 })
    const [paid] = await f.s.scan({ type: 'x/core/compaction-attempt', limit: 1 })
    const { tree } = paid!.data as { tree: { permitId: string } }
    expect((await f.storage.peekReservation!(tree.permitId))?.status).toBe(
      micro === null ? 'held' : 'settled',
    )
    expect((await f.storage.scopeForChild('middle'))!.settledMicro - baseline.settledMicro).toBe(
      BigInt(micro ?? 0),
    )
  },
)

it('admits foreground input while receipt recovery is paging its fixed cut', async () => {
  const f = await fixture()
  f.startJob()
  await f.started.promise
  f.reply.release()
  await f.policy.wait()
  await f.policy.apply()
  await f.drain()
  await f.s.close()
  const { session: s } = await f.open()
  cleanup.push(() => s.close())
  const scan = s.d.log.scan.bind(s.d.log)
  const entered = barrier(),
    resume = barrier()
  vi.spyOn(s.d.log, 'scan').mockImplementation(async (q) => {
    if (Array.isArray(q.type) && q.type.includes('cost/ledger')) {
      entered.release()
      await resume.promise
    }
    return scan(q)
  })
  const recovery = recoverSummaryReceipts(s, s.lastSeq)
  await entered.promise
  try {
    await s.enqueue('next-step', prompt('new while scanning'))
    expect(JSON.stringify(s.latest('inbox'))).toContain('new while scanning')
  } finally {
    resume.release()
  }
  await recovery
})

it('replays 36 historical summary effects in a single paged pass, including an unfinished disposition', async () => {
  const f = await fixture()
  const count = 36
  for (let i = 1; i <= count; i++) {
    const ticketId = 'prior-owner:' + i
    const effectId = 'side:' + namespacedInvocationId('core:compaction', ticketId + ':0')
    const requestHash = 'f'.repeat(64)
    const logicalId = 'logical-' + i
    const intent = f.s.lastSeq + 1
    const attemptId = 'physical-' + i
    const tokens = { input: 123, output: 0, cacheRead: 0, cacheWrite: 0 }
    const amount = 0.000123
    const cost = { effectId, purpose: 'side-call', model: 'm', creditSource: 'estimated', credits: 0, tokens }
    const disposition = f.s.ev(
      'x/core/compaction-disposition',
      { effectId, ticketId, requestHash, logicalId, reason: 'stale', credits: amount },
      { ignorable: true, sourceEventSeqs: [intent] },
    )
    await f.s.append([
      f.s.ev('effect/intent', { effectId, kind: 'side-call', replay: 'never' }),
      f.s.ev(
        'x/core/side-call-intent',
        {
          binding: { effectId, auditBindingHash: requestHash, compaction: { logicalId, segment: 0 } },
          audit: { caller: 'core:compaction' },
        },
        { ignorable: true },
      ),
      f.s.ev(
        'x/core/compaction-attempt',
        {
          effectId,
          logicalId,
          ordinal: 1,
          segment: 0,
          attemptId,
          pricing: {
            unit: 'USD/1M tokens',
            rounding: 'nearest-microcredit',
            creditsPerUsd: 1,
            rates: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
          },
        },
        { ignorable: true },
      ),
      f.s.ev(
        'x/core/compaction-usage',
        { effectId, attemptId, provider: 'fixture', account: 'fixture', inputTotal: 123, output: 0 },
        { ignorable: true, sourceEventSeqs: [intent + 2] },
      ),
      f.s.ev('cost/ledger', cost),
      f.s.ev('effect/settled', { effectId, outcome: 'ok' }),
      f.s.ev('cost/ledger', {
        ...cost,
        effectId: 'adjust-' + i,
        credits: amount,
        adjustment: { of: intent + 4, delta: amount, reason: 'measured' },
      }),
      ...(i === count ? [] : [disposition]),
    ])
  }
  await f.s.close()
  const { session } = await f.open()
  cleanup.push(() => session.close())
  const scan = f.storage.scan.bind(f.storage)
  let visited = 0
  const cut = session.lastSeq
  vi.spyOn(f.storage, 'scan').mockImplementation(async (key, query) => {
    const rows = await scan(key, query)
    visited += rows.length
    return rows
  })
  const result = await recoverSummaryReceipts(session, cut)
  expect(result.settled).toHaveLength(count)
  expect(result.unknown).toBe(false)
  expect(result.settled.every((r) => r.credits === 0.000123)).toBe(true)
  expect(visited).toBeLessThanOrEqual(cut + 5)
  expect(await session.scan({ type: 'x/core/compaction-disposition', limit: count })).toHaveLength(count)
})

it('persists the two zero-dispatch failure cooldown through a reopen', async () => {
  const f = await fixture()
  const freeze = f.producer.freeze.bind(f.producer)
  f.producer.freeze = async (...args) => {
    const draft = (await freeze(...args))!
    return {
      ...draft,
      render: async () => {
        throw Error('invalid fixture render')
      },
    }
  }
  for (let i = 0; i < 2; i++) {
    await f.s.enqueue('next-step', prompt('steer ' + i))
    f.startJob()
    await f.drain()
    expect(f.policy.jobState).toBe('failed')
  }
  expect(await f.s.scan({ type: 'x/core/compaction-attempt', limit: 2 })).toEqual([])
  expect(await f.s.scan({ type: 'x/core/compaction-ticket-end', limit: 4 })).toHaveLength(2)
  await f.s.close()
  const { session: s } = await f.open()
  cleanup.push(() => s.close())
  await run(s)
  const policy = backgroundCompaction(s)
  policy.producer = f.producer
  const frozen = vi.spyOn(f.producer, 'freeze')
  for (const expected of [0, 1]) {
    await s.enqueue('next-turn', prompt('round ' + expected))
    await s.acceptInput()
    policy.start(pressure, true)
    while (policy.pending.size) await Promise.all([...policy.pending])
    expect(frozen.mock.calls.length).toBe(expected)
    await run(s)
  }
})

it('corrects an old revoked accounting row once when the writer published a replacement', async () => {
  const f = await fixture()
  f.startJob()
  await f.started.promise
  f.reply.release()
  await f.policy.wait()
  expect(await f.policy.apply()).toMatchObject({ kind: 'applied' })
  await f.drain()
  const [row] = await f.s.scan({ type: 'x/core/compaction-disposition', limit: 1 })
  if (!row?.sourceEventSeqs) throw Error('missing receipt binding')
  await f.s.append([
    f.s.ev(
      row.type,
      { ...(row.data as object), reason: 'cancelled', miss: 'stale' },
      { ignorable: true, sourceEventSeqs: row.sourceEventSeqs },
    ),
  ])
  await f.s.close()
  const { session: s } = await f.open()
  cleanup.push(() => s.close())
  expect((await recoverSummaryReceipts(s, s.lastSeq)).settled).toMatchObject([{ reason: 'adopted' }])
  const head = s.lastSeq
  await recoverSummaryReceipts(s, head)
  expect(s.lastSeq).toBe(head)
  expect((await s.scan({ type: row.type, order: 'desc', limit: 1 }))[0]).toMatchObject({
    data: { reason: 'adopted' },
    sourceEventSeqs: row.sourceEventSeqs,
  })
})

it.each(['before-open', 'after-open', 'at-query', 'before-abort', 'late-cache'])(
  'replays a spooled terminal %s without starting generation',
  async (timing) => {
    let flush: (() => void) | undefined
    let deliverHits: () => void, deliverSplit: () => void
    const lateCache = timing === 'late-cache'
    const f = await fixture({
      beforeReply(options, id) {
        if (timing !== 'before-abort') return
        expect(options.signal.aborted).toBe(false)
        const observe = new PiTerminalEvidence('openai-completions').streamObserver(
          options.observeTerminal!,
          options.signal,
          () => id,
          'fixture',
          'fixture',
        )
        observe({
          choices: [{ finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
          },
        })
        flush = observe.flush
      },
      holdDrain: true,
      delegate: true,
      creditsPerUsd: 100,
      lateTerminal(options, id) {
        expect(options.signal.aborted).toBe(true)
        if (lateCache) {
          const report = options.observeTerminal!.observeLateUsage!
          const terminal = {
            attemptId: id,
            provider: 'fixture',
            account: 'fixture',
            finishReasons: ['stop'],
            inputTotal: 1000,
            output: 100,
          }
          const withHits = { ...terminal, cachedRead: 200 }
          deliverHits = () => report(withHits)
          deliverSplit = () =>
            report({ ...terminal, buckets: { input: 700, cacheRead: 200, cacheWrite: 100, output: 100 } })
          report(terminal)
          return
        }
        if (flush) {
          flush()
          return
        }
        const observe = new PiTerminalEvidence('openai-completions').streamObserver(
          options.observeTerminal!,
          options.signal,
          () => id,
          'fixture',
          'fixture',
        )
        observe({ choices: [{ finish_reason: 'stop' }] })
        observe({
          choices: [],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 100,
            prompt_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
          },
        })
      },
      sideModel: { cost: { input: 1, output: 1, cacheRead: 4, cacheWrite: lateCache ? 1 : 9 } },
    })
    const baseline = (await f.storage.scopeForChild('middle'))!.settledMicro
    const estimatedUsd = timing === 'after-open'
    const ev = f.s.ev.bind(f.s)
    vi.spyOn(f.s, 'ev').mockImplementation((type, data, extra) => {
      const cost = data as CostLedger
      if (type === 'cost/ledger' && cost.purpose === 'side-call' && !cost.adjustment)
        return ev(
          type,
          {
            ...cost,
            tokens: { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 },
            ...(estimatedUsd
              ? { billing: { source: 'estimated', subscription: false, usdMicros: 1100 } }
              : {}),
          },
          extra,
        )
      return ev(type, data, extra)
    })
    const store = contextTransportQuota(f.dir).sideCallQuota
    const kept = barrier()
    const replayed = barrier()
    let ownerId = ''
    const spool = {
      pendingReceiptEffects: store.pendingReceiptEffects,
      receiptWatermark: store.receiptWatermark,
      readReceipts: store.readReceipts,
      keepReceipt(owner: string, effect: string, attempt: string, body: string) {
        ownerId = owner
        store.keepReceipt(owner, effect, attempt, body)
        kept.release()
      },
      ackReceipt(owner: string, effect: string, attempt: string, body?: string) {
        store.ackReceipt(owner, effect, attempt, body)
        replayed.release()
      },
    }
    Object.assign(f.s.d.sideCallQuota!, spool)
    f.startJob()
    await f.started.promise
    await f.s.close()
    expect(f.s.d.log.isClosed).toBe(true)
    if (timing === 'before-open') {
      f.reply.release()
      await kept.promise
    }
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const { session: s } = await f.open()
      cleanup.push(() => s.close())
      await s.catchUpSummaryReceipts!(true)
      if (timing !== 'before-open') {
        expect(store.pendingReceiptEffects(ownerId)).toEqual([])
        f.reply.release()
        await kept.promise
        if (lateCache) {
          // The first terminal lacks a priceable split. The store must retain it until
          // the cumulative hit count arrives, even after totals were written to the ledger.
          await s.catchUpSummaryReceipts!(true)
          expect(store.pendingReceiptEffects(ownerId)).toHaveLength(1)
          expect((await f.storage.scopeForChild('middle'))!.settledMicro).toBe(baseline)
          deliverHits!()
          await s.catchUpSummaryReceipts!(true)
          expect(store.pendingReceiptEffects(ownerId)).toEqual([])
          expect((await f.storage.scopeForChild('middle'))!.settledMicro - baseline).toBe(170000n)
          const usage = await s.scan({ type: 'x/core/compaction-usage', limit: 4 })
          expect(usage).toMatchObject([
            { data: { inputTotal: 1000, output: 100 } },
            { data: { cachedRead: 200, bucketSource: 'transport' } },
          ])
          expect(usage[1]?.data).not.toHaveProperty('buckets')
          deliverSplit!()
          deliverHits!()
          await s.catchUpSummaryReceipts!(true)
        } else if (timing === 'at-query') await s.projectUI()
        else await vi.advanceTimersByTimeAsync(1000)
      }
      await replayed.promise
      expect((await f.storage.scopeForChild('middle'))!.settledMicro - baseline).toBe(
        lateCache ? 170000n : 250000n,
      )
      expect(await s.scan({ type: 'x/core/compaction-disposition', order: 'desc', limit: 1 })).toMatchObject([
        { data: { credits: lateCache ? 0.17 : 0.25 } },
      ])
      expect(await s.scan({ type: 'x/core/compaction-usage', order: 'desc', limit: 1 })).toMatchObject([
        {
          data: {
            provider: 'fixture',
            account: 'fixture',
            inputTotal: 1000,
            output: 100,
            buckets: { input: 700, cacheRead: 200, cacheWrite: 100, output: 100 },
          },
        },
      ])
      const costs = (await s.scan({ type: 'cost/ledger', limit: 50 }))
        .map((r) => r.data as CostLedger)
        .filter((c) => c.purpose === 'side-call')
      const original = costs.find((c) => !c.adjustment)!
      expect(original.billing?.usdMicros).toBe(estimatedUsd ? 1100 : undefined)
      const adjustments = costs.flatMap((c) => (c.adjustment ? [c.adjustment] : []))
      expect(adjustments).toHaveLength(lateCache ? 2 : 1)
      expect(adjustments[0]).toMatchObject({
        usdMicrosDelta: lateCache ? 1700 : estimatedUsd ? 1400 : 2500,
        ...(!estimatedUsd ? { fillsBilling: true } : {}),
      })
      expect(adjustments.at(-1)).toMatchObject({
        tokensDelta: { input: -300, output: 100, cacheRead: 200, cacheWrite: 100 },
      })
      if (lateCache) expect(adjustments.at(-1)?.delta).toBeCloseTo(0, 12)
      const head = s.lastSeq
      await recoverSummaryReceipts(s, head)
      expect(s.lastSeq).toBe(head)
      expect(store.pendingReceiptEffects(ownerId)).toEqual([])
      if (lateCache) {
        // A duplicate receipt from another writer cannot downgrade a detailed split.
        const [, hits] = await s.scan({ type: 'x/core/compaction-usage', limit: 3 })
        const data = hits!.data as { effectId: string; attemptId: string }
        // Read-count receipts originally used the plain attempt key.
        store.keepReceipt(ownerId, data.effectId, data.attemptId, JSON.stringify(data))
        await recoverSummaryReceipts(s, head)
        expect(store.pendingReceiptEffects(ownerId)).toEqual([])
        const replay = (cachedRead: number) => {
          keepRawReceipt(
            s,
            { session: s.key, lane: s.lane, incarnation: s.d.log.contextIdentity!.incarnation },
            { effectId: data.effectId, attemptIds: [data.attemptId] },
            [s.ev('x/core/compaction-usage', { ...data, cachedRead }, { ignorable: true })],
          )
          return recoverSummaryReceipts(s, s.lastSeq)
        }
        await replay(200)
        expect(store.pendingReceiptEffects(ownerId)).toEqual([])
        await expect(replay(199)).rejects.toMatchObject({ code: 'E_RELATION' })
        expect(s.lastSeq).toBe(head)
      }
    } finally {
      vi.useRealTimers()
    }
    f.physical.release()
    await f.drain()
  },
)
