import type { CostLedger } from '@agnes/extension-api/seams'
import { expect, it, vi } from 'vitest'
import { backgroundCompaction } from '../src/loop/background-compaction.js'
import { recoverSummaryReceipts } from '../src/loop/late-receipt.js'
import { barrier, cleanup, fixture, pressure, prompt, run } from './background-compaction-fixture.js'

it.each([true, false])(
  'recovers late pricing and previous adjustments only when raw totals determine a charge (%s)',
  async (flat) => {
    const rates = { input: 200000, output: 400000, cacheWrite: 200000, cacheRead: flat ? 200000 : 0 }
    const f = await fixture({ delegate: true, ancestorCap: 2_000_000_000n, sideModel: { cost: rates } })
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
    expect(data.credits).toBe(1)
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
    expect(changes).toEqual(flat ? [0.5, 2.5] : [0.5])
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
      creditsPerUsd: factor,
      originalCredits: 400,
      tokens: flat
        ? { input: 200000, cacheRead: 0, cacheWrite: 0, output: 400000 }
        : { input: 100000, cacheRead: 50000, cacheWrite: 50000, output: 400000 },
      sideModel: { cost: { input: 10, cacheRead: flat ? 10 : 5, cacheWrite: flat ? 10 : 15, output: 5 } },
    })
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
      expect(costs.filter((r) => r.adjustment)).toEqual([])
      const middle = (await f.storage.scopeForChild('middle'))!
      expect(middle.settledMicro - baseline).toBe(factor ? 400_000_000n : 0n)
      expect(middle.capMicro - middle.settledMicro - middle.heldMicro).toBeLessThanOrEqual(2_000_000n)
    }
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

it('hands the original raw terminal to the recoverable quota owner when the ledger is already closed', async () => {
  const f = await fixture({ holdDrain: true })
  const saved = new Map<string, string>()
  const kept = barrier()
  const replayed = barrier()
  const spool = {
    keepReceipt(owner: string, effect: string, attempt: string, body: string) {
      const key = JSON.stringify([owner, effect, attempt])
      if (saved.has(key) && saved.get(key) !== body) throw new Error('conflicting physical receipt')
      saved.set(key, body)
      kept.release()
    },
    readReceipts(owner: string, effect: string) {
      return [...saved]
        .filter(([key]) => {
          const [o, e] = JSON.parse(key)
          return o === owner && e === effect
        })
        .map(([, data]) => data)
    },
    ackReceipt(owner: string, effect: string, attempt: string) {
      saved.delete(JSON.stringify([owner, effect, attempt]))
      replayed.release()
    },
  }
  Object.assign(f.s.d.sideCallQuota!, spool)
  f.startJob()
  await f.started.promise
  await f.s.close()
  expect(f.s.d.log.isClosed).toBe(true)
  f.reply.release()
  await kept.promise
  const { session: s } = await f.open()
  cleanup.push(() => s.close())
  await replayed.promise
  expect(await s.scan({ type: 'x/core/compaction-usage', limit: 2 })).toMatchObject([
    { data: { provider: 'fixture', account: 'fixture', inputTotal: 10, output: 5 } },
  ])
  expect(saved.size).toBe(0)
  f.physical.release()
  await f.drain()
})
