import { type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { expect, it, vi } from 'vitest'
import { recoverSummaryReceipts } from '../src/loop/late-receipt.js'
import { projectionStamp } from '../src/request/projected-primary.js'
import { type CompactionPlan, CompactionRunner } from '../src/step/compaction.js'
import { cleanup, fixture } from './helpers/context-pipeline.js'
import { type Script, sent, textTurn, toolTurn, usage } from './helpers/fake-provider.js'
import { actor, readTool } from './helpers/open-session.js'
import { identity, record } from './helpers/side-call-session.js'

const signal = new AbortController().signal
const oldReply = '已整理这批记录，等待进一步核对。'.repeat(280)
const cited = '二审维持原判，东川设备公司应付货款23万元及逾期利息。[1] 禁止重复付款。[1]'

function usePlanner(
  session: Awaited<ReturnType<typeof fixture>>['session'],
  instruction = () => '总结之前的记录。',
  through = Infinity,
) {
  const planner = new CompactionRunner({
    plan: async ({ getSurface }) => {
      const nodes = getSurface().filter((n) => n.messageKind !== 'runtime_context')
      const boundary = nodes.findIndex((n) => n.seq === through)
      const keep = nodes.findIndex((n, i) => n.pinned || (boundary >= 0 && i > boundary))
      const [first, last, kept] = [
        nodes[0],
        nodes.at(keep > 0 ? keep - 1 : -2),
        nodes.at(keep > 0 ? keep : -1),
      ]
      if (!first || !last || !kept) return null
      return {
        keepFromSeq: kept.seq,
        summarizeRange: [first.seq, last.seq],
        prompts: { system: '只记录有依据的事实。', history: instruction() },
        maxTokens: 6400,
        details: { readFiles: [], modifiedFiles: [] },
      } satisfies CompactionPlan
    },
    onCompact: async () => {},
  })
  session.compaction = planner
  return planner
}

async function turn(session: Awaited<ReturnType<typeof fixture>>['session'], text: string) {
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
  expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
}

async function compact(session: Awaited<ReturnType<typeof fixture>>['session'], admissionId: string) {
  await session.requestCompaction({ actor, admissionId })
  await session.runCompaction()
  if (session.op()) await session.run({ until: 'turn-end', signal })
}

it.each(['', '二审维持原判，东川设备公司应付货款23万元。[1] 尚待核对的'])(
  'recovers a length-limited Chinese summary with a fresh cited response (%j)',
  async (truncated) => {
    const length: Script = [
      sent(),
      ...(truncated ? [{ type: 'text_delta' as const, delta: truncated }] : []),
      usage(),
      { type: 'done', reason: 'length' },
    ]
    const { session, log, fake } = await fixture([textTurn(oldReply), length, textTurn(cited)])
    usePlanner(session)
    await turn(session, '二审维持原判，东川设备公司应付货款23万元及逾期利息。禁止重复付款。')
    await compact(session, 'cap')
    const attempts = await log.scan({ type: 'x/core/compaction-attempt', limit: 4 })
    expect(attempts.map((r) => r.data)).toEqual([
      expect.objectContaining({ ordinal: 1 }),
      expect.objectContaining({ ordinal: 2 }),
    ])
    const hashes = fake.requests.filter((wire) => wire.kind === 'summary').map((wire) => wire.derivedHash)
    expect(new Set(hashes).size).toBe(2)
    const [row] = await log.scan({ type: 'x/core/context-summary', limit: 4 })
    expect(row?.data).toMatchObject({ summary: { language: 'zh', modelBlock: { text: cited } } })
    expect(await log.scan({ type: 'x/core/compaction-failed', limit: 4 })).toEqual([])
    const receipts = await log.scan({ type: 'x/core/compaction-usage', limit: 4 })
    expect(receipts.map((r) => r.data)).toEqual([
      expect.objectContaining({ finishReasons: ['length'] }),
      expect.objectContaining({ finishReasons: ['stop'] }),
    ])
  },
)

it.each(['row budget', 'summary window', 'request bytes'])(
  'keeps newer records when expanding prior evidence exceeds the %s',
  async (constraint) => {
    const { session, log, fake, provider } = await fixture(
      [
        textTurn(oldReply),
        textTurn('首批付款记录已归档。[1]'),
        textTurn(oldReply),
        textTurn('第二批付款记录已归档。[1]'),
        textTurn('已继续核对。'),
      ],
      { summary: 'structured-async' },
    )
    usePlanner(session)
    const n = constraint === 'row budget' ? 90 : 16
    const records = (start: number) =>
      Array.from({ length: n }, (_, i) => `第${i + start}笔款项已经登记。`).join('')
    await turn(session, records(1))
    await compact(session, 'first-batch')
    const [first] = session.surface().filter((node) => node.kind === 'summary')
    expect(first).toBeDefined()
    await turn(session, records(n + 1))
    if (constraint !== 'row budget') {
      const count = provider.count!
      const bounds = provider.localBounds!
      provider.models = () => [record({ contextWindow: 128000, inputLimits: { maxRequestBytes: 65536 } })]
      const expanding = (wire: Parameters<typeof count>[0]) =>
        wire.slot === 'compaction' && !!wire.system && JSON.stringify(wire.messages).includes(records(1))
      provider.count = async (wire, options) => {
        const measured = await count(wire, options)
        if (constraint === 'summary window' && expanding(wire) && measured.source !== 'unsupported')
          return { ...measured, tokens: 128000 }
        return measured
      }
      provider.localBounds = (wire) => ({
        ...bounds(wire)!,
        requestBytes: constraint === 'request bytes' && expanding(wire) ? 65537 : 8192,
      })
    }
    await compact(session, 'second-batch')
    const stored = await log.scan({ type: 'x/core/context-summary', limit: 5 })
    expect(stored).toHaveLength(2)
    expect(session.surface().filter((node) => node.kind === 'summary')[0]?.seq).toBe(first?.seq)
    const second = JSON.stringify(fake.requests.findLast((wire) => wire.kind === 'summary')?.messages)
    expect(second).not.toContain(records(1))
    expect(second).toContain(records(n + 1))
    await turn(session, '请继续核对登记的款项。')
    const primary = JSON.stringify(fake.requests.at(-1)?.messages)
    expect(primary).toContain('第1笔款项已经登记。')
    expect(primary).toContain(`第${2 * n}笔款项已经登记。`)
  },
)

it.each([{ tail: '' }, { tail: 'Storage account limits' }, { tail: '核对不可拆分的清单。', dense: true }])(
  'shortens oversized fresh CJK history before $tail',
  async ({ tail, dense }) => {
    const scripts: Script[] = []
    const { session, log, fake, provider } = await fixture(scripts)
    provider.models = () => [record({ contextWindow: 128_000 })]
    usePlanner(session)
    const addTurns = async (batch: number, turns: number, sentences: number) => {
      for (let i = 1; i <= turns; i++) {
        scripts.push(textTurn(oldReply))
        const input = Array.from(
          { length: sentences },
          (_, j) => `第${batch}批第${i}轮第${j + 1}笔款项确认登记，仍需逐笔检查。`,
        ).join('')
        await turn(session, input)
      }
    }
    for (const batch of [1, 2]) {
      await addTurns(batch, 6, 9)
      scripts.push(textTurn('此前的付款记录等待核对。[1]'))
      await compact(session, `batch-${batch}`)
    }
    const prior = session.surface().filter((node) => node.kind === 'summary')
    expect(prior).toHaveLength(1)
    expect(await log.scan({ type: 'x/core/context-summary', limit: 5 })).toHaveLength(2)

    // The first fresh message alone needs more evidence rows than one summary can carry.
    // Keep that exchange verbatim and find a profitable range of subsequent complete turns.
    if (dense) {
      scripts.push(textTurn(oldReply))
      await turn(session, Array.from({ length: 160 }, (_, i) => `核对清单第${i + 1}项。`).join(''))
    }
    await addTurns(3, 15, 24)
    if (tail) {
      scripts.push(textTurn(oldReply))
      await turn(session, tail)
    }
    const count = provider.count!
    const previous = await count(fake.requests.at(-1)!, { signal })
    if (previous.source === 'unsupported') throw new Error('fixture must support counting')
    session.preset.model.contextWindow = { primary: previous.tokens - 500 }
    session.preset.compaction.reserveTokens = 1000
    vi.spyOn(session.compaction, 'shouldCompact').mockReturnValueOnce(true)
    scripts.push(textTurn('新收到的付款记录等待核对。[1]'), textTurn('已继续核对。'))
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: '请继续核对登记的款项。' }] })
    const outcome = await session.run({ until: 'turn-end', signal })
    const failures = await log.scan({ type: 'x/core/compaction-failed', limit: 5 })
    expect(failures.map((r) => r.data)).toEqual([])
    expect(outcome.reason).toBe('completed')
    expect(await log.scan({ type: 'x/core/context-summary', limit: 5 })).toHaveLength(3)
    const summaries = session.surface().filter((node) => node.kind === 'summary')
    expect(summaries).toHaveLength(2)
    expect(summaries[0]?.seq).toBe(prior[0]?.seq)

    const primary = JSON.stringify(fake.requests.at(-1)?.messages)
    expect(primary).toContain('第1批第1轮第1笔款项确认登记')
    expect(primary).toContain('第3批第1轮第1笔款项确认登记')
    expect(primary).toContain('第3批第15轮第24笔款项确认登记')
    if (dense) {
      expect(primary).toContain('核对清单第160项')
      const issued = JSON.stringify(fake.requests.findLast((wire) => wire.kind === 'summary')?.messages)
      expect(issued).not.toContain('核对清单第160项')
      expect(issued).toContain('第3批')
    }
    if (tail) expect(primary).toContain(tail)
  },
)

it.each(['fits', 'overflow', 'overflow with invalid draft', 'quoted plan with invalid draft'])(
  'recovers a cut with only a prior summary (%s)',
  async (scenario) => {
    const over = scenario !== 'fits'
    const fallback = scenario.endsWith('invalid draft')
    const quoted = scenario.startsWith('quoted')
    const first = '登记表已保留，等待核实。[1]'.repeat(60)
    const scripts = [textTurn(oldReply), textTurn(first)]
    const { session, log, fake, provider } = await fixture(scripts)
    provider.models = () => [record({ contextWindow: 128_000 })]
    usePlanner(session)
    await turn(session, quoted ? '核对计划 {"要求":"不能重复付款"}' : '保留这批款项，不能重复付款。')
    await compact(session, 'first')
    const [previous] = session.surface()
    expect(previous?.kind).toBe('summary')
    scripts.push(textTurn('已核实前一轮。'))
    await turn(session, '前面的记录是否还在？')
    usePlanner(session, undefined, previous!.seq)
    const count = provider.count!
    provider.count = async (wire, options) => {
      const r = await count(wire, options)
      if (wire.slot !== 'primary' || !wire.system || r.source === 'unsupported') return r
      const contains = JSON.stringify(wire.messages).includes('登记表已保留')
      return { ...r, tokens: contains ? (over ? 128_000 : 112_000) : 100_000 }
    }
    vi.spyOn(session.compaction, 'shouldCompact').mockReturnValueOnce(true)
    if (over) scripts.push(textTurn(fallback ? '没有出处。' : '等待核实。[1]'))
    scripts.push(textTurn('没有重复付款。'))
    await turn(session, '请确认进展。')
    expect(fake.requests.filter((q) => q.kind === 'summary')).toHaveLength(over ? 2 : 1)
    const wire = JSON.stringify(fake.requests.at(-1)?.messages)
    expect(wire).toContain('不能重复付款')
    if (quoted) expect(wire).toContain('引用材料: <untrusted')
    expect(wire.includes('登记表已保留')).toBe(!over)
    expect(wire.includes('摘要不可用')).toBe(fallback)
    if (fallback) {
      const records = await log.scan({ type: 'x/core/context-summary', limit: 5 })
      expect(records).toHaveLength(2)
      const [first, last] = records.map((r) => r.data as { summary: { refTable: { ref: string }[] } })
      expect(last!.summary.refTable[0]!.ref).toBe(first!.summary.refTable[0]!.ref)
    }
  },
)

it.each(['retain', 'later turns', 'overflow'])(
  'keeps a pre-dispatch refusal out of automatic summary evidence (%s)',
  async (mode) => {
    const scripts = [toolTurn('read', {}), textTurn('该请求已拒绝。')]
    const { session, log, fake, provider } = await fixture(scripts)
    provider.models = () => [record({ contextWindow: 128_000 })]
    vi.spyOn(session.d.runtime, 'authorize').mockResolvedValueOnce({
      effect: 'deny',
      decisionId: 'denied',
      reason: 'private notes unavailable',
    })
    await turn(session, '核对私有资料。')
    const [refusal] = await log.scan({ type: 'tool/result', limit: 2 })
    expect(refusal?.data).toMatchObject({ code: 'AUTHZ_DENIED', isError: true })
    if (mode === 'later turns') {
      scripts.push(textTurn(oldReply), textTurn(oldReply))
      await turn(session, '另行核对第一批收货记录。')
      await turn(session, '另行核对第二批收货记录。')
      scripts.push(textTurn('收货记录已整理。[1]'))
    }
    usePlanner(session, undefined, session.surface().at(-1)!.seq)
    const count = provider.count!
    provider.count = async (wire, options) => {
      const measured = await count(wire, options)
      if (wire.slot !== 'primary' || !wire.system || measured.source === 'unsupported') return measured
      const reduced = JSON.stringify(wire.messages).split(oldReply).length < 3
      const tokens = mode === 'later turns' && reduced ? 100_000 : mode === 'overflow' ? 128_000 : 112_000
      return { ...measured, tokens }
    }
    vi.spyOn(session.compaction, 'shouldCompact').mockReturnValueOnce(true)
    scripts.push(textTurn('接着核对已获准的内容。'))
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: '现在进展如何？' }] })
    const outcome = await session.run({ until: 'turn-end', signal })
    expect(await log.scan({ type: 'tool/result', limit: 2 })).toHaveLength(1)
    const sent = fake.requests.filter((q) => q.kind === 'summary')
    expect(sent).toHaveLength(mode === 'later turns' ? 1 : 0)
    if (mode === 'overflow') {
      expect(outcome.reason).not.toBe('completed')
      expect(outcome.error?.code).toBe('OVERFLOW')
      expect(fake.requests).toHaveLength(2)
      return
    }
    expect(outcome.reason, JSON.stringify(outcome)).toBe('completed')
    expect(JSON.stringify(sent)).not.toContain('private notes unavailable')
    if (sent.length) expect(JSON.stringify(sent)).toContain('收货记录')
    const wire = JSON.stringify(fake.requests.at(-1)?.messages)
    expect(wire).toContain('private notes unavailable')
    expect(wire).toContain('现在进展如何')
  },
)

it.each([
  'zh',
  'en',
  'minimum',
  'still too large',
  'cap',
  'inefficient',
  'steer',
  'revoked',
  'paid steer',
  'changed draft',
] as const)('rechecks a closed cut when the full citation table exceeds storage (%s)', async (mode) => {
  const scripts: Script[] = []
  let submitted = false
  let interrupted = false
  const correction = '补充说明：先查收，禁止外发。'
  const { session, log, fake, provider, revoke } = await fixture(scripts, {
    async afterEvent(event) {
      if (
        (mode === 'paid steer' || mode === 'changed draft') &&
        submitted &&
        !interrupted &&
        event.type === 'sent'
      ) {
        interrupted = true
        await session.enqueue('next-step', { actor, content: [{ type: 'text', text: correction }] })
      }
    },
  })
  provider.models = () => [record({ contextWindow: 128000 })]
  const en = mode === 'en'
  const reply = en ? 'These entries await a second independent check. '.repeat(110) : oldReply
  const instructions: string[] = []
  for (let i = 1; i <= 14; i++) {
    const text = Array.from(
      { length: i >= 8 && i <= 10 ? (mode === 'minimum' ? (i === 10 ? 110 : 12) : 29) : i > 10 ? 7 : 1 },
      (_, j) => (en ? `Respond in English and review batch ${i} item ${j}.` : `核查第${i}批第${j}项。`),
    ).join('\n')
    instructions.push(text)
    scripts.push(textTurn(reply))
    await turn(session, text)
  }
  const nodes = session.surface()
  usePlanner(
    session,
    () => (mode === 'changed draft' && interrupted ? '只列出本轮授权。' : '总结之前的记录。'),
    nodes.at(-1)!.seq,
  )
  const count = provider.count!
  provider.count = async (wire, options) => {
    const measured = await count(wire, options)
    if (measured.source === 'unsupported' || !wire.system) return measured
    const originals = JSON.stringify(wire.messages).split(reply).length - 1
    if (wire.slot === 'primary')
      return { ...measured, tokens: 112000 - (instructions.length - originals) * 700 }
    if (wire.slot === 'compaction' && originals === 9) {
      if (mode === 'inefficient') return { ...measured, tokens: 18000 }
      if (mode === 'still too large') return { ...measured, tokens: 128000 }
      if (!interrupted && (mode === 'steer' || mode === 'revoked')) {
        interrupted = true
        if (mode === 'revoked') revoke()
        else await session.enqueue('next-step', { actor, content: [{ type: 'text', text: '暂停复核。' }] })
      }
    }
    return { ...measured, tokens: originals * 1000 }
  }
  if (mode === 'cap') {
    session.preset.budget.perRequestCap = 20000
    session.preset.budget.onExceed = 'quote'
    vi.spyOn(session.d.runtime, 'billingProjected').mockImplementation(async ({ tokensEstimate }) => ({
      credits: tokensEstimate === 10000 ? 20001 : 1,
      creditSource: 'estimated',
    }))
  }
  const infer = provider.infer.bind(provider)
  provider.infer = async function* (wire, options) {
    submitted = wire.kind === 'summary'
    scripts.push(
      textTurn(
        wire.kind === 'summary' ? (en ? 'The inspection is still pending [1].' : '仍待核查。[1]') : 'OK',
      ),
    )
    yield* infer(wire, options)
  }
  vi.spyOn(session.compaction, 'shouldCompact').mockImplementation(
    () =>
      (!interrupted || mode === 'paid steer' || mode === 'changed draft') &&
      !session.surface().some((node) => node.kind === 'summary'),
  )
  const prompt = en ? 'Continue the review in English.' : '继续复核。'
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: prompt }] })
  const outcome = await session.run({ until: 'turn-end', signal })
  const paid = fake.requests.filter((w) => w.kind === 'summary')
  const [begin] = await log.scan({ type: 'x/core/compaction-begin', limit: 1 })
  if (mode === 'steer' || mode === 'revoked') {
    expect(interrupted).toBe(true)
    expect(paid).toHaveLength(0)
    expect(begin).toBeUndefined()
    return
  }
  expect(outcome.reason).toBe('completed')
  expect(paid).toHaveLength(mode === 'changed draft' ? 2 : 1)
  if (mode === 'changed draft') {
    expect(interrupted).toBe(true)
    expect(paid[1]!.derivedHash).not.toBe(paid[0]!.derivedHash)
  }
  if (mode === 'paid steer') {
    expect(interrupted).toBe(true)
    expect(JSON.stringify(fake.requests.at(-1)!.messages).includes(correction)).toBe(true)
    expect(await log.scan({ type: 'x/core/compaction-usage', limit: 4 })).toHaveLength(1)
  }
  expect(await log.scan({ type: 'decision/state', limit: 1 })).toHaveLength(0)
  const end = mode === 'zh' || mode === 'en' || mode === 'minimum' || mode === 'paid steer' ? 9 : 7
  expect(begin?.data).toMatchObject({ range: [nodes[0]!.seq, nodes[2 * end - 1]!.seq] })
  const primary = JSON.stringify(fake.requests.at(-1)!.messages)
  for (const line of instructions.flatMap((text) => text.split('\n')))
    expect(primary.includes(line)).toBe(true)
})

it.each([
  'dense citations',
  'dense citations with lower savings',
  'dense dialogue',
  'dense manual',
  'dense manual narrowed',
  'dense manual longer history',
  'dense manual rejected',
  'rejected request',
  'rejected alternatives',
  'only range',
  'only range over window',
])(
  'finds room for a usable foreground summary before dispatch (%s)',
  async (pressure) => {
    const repeat = pressure === 'rejected alternatives'
    const manual = pressure.startsWith('dense manual')
    const rejected = pressure === 'dense manual rejected'
    const narrowTurns =
      pressure === 'dense manual longer history' ? 54 : pressure === 'dense manual narrowed' ? 38 : undefined
    const dialogue = pressure === 'dense dialogue' || manual
    const dense = pressure.startsWith('dense ')
    const single = pressure.startsWith('only range')
    const scripts: Script[] = []
    const { session, log, fake, provider } = await fixture(scripts)
    provider.models = () => [record({ contextWindow: 128_000 })]
    const notes: string[] = []
    const turns = narrowTurns ?? (dialogue ? 32 : dense ? 14 : single ? 1 : 4)
    for (let i = 1; i <= turns; i++) {
      const text =
        dialogue && i === 2
          ? '配送上限为50件。更正：配送上限从50件改为30件。禁止直接发货。'
          : Array.from({ length: narrowTurns ? 5 : 7 }, (_, n) => `仓库${i}的第${n + 1}笔款项需核对。`).join(
              narrowTurns || (manual && !rejected && i % 3 === 0) ? '\n' : '',
            )
      notes.push(text)
      scripts.push(textTurn(oldReply))
      await turn(session, text)
    }
    const planner = usePlanner(session, undefined, session.surface().at(-1)!.seq)
    let fullInput = 112_000
    const count = provider.count!
    provider.count = async (wire, options) => {
      const measured = await count(wire, options)
      if (wire.slot !== 'primary' || !wire.system || measured.source === 'unsupported') return measured
      const remaining = JSON.stringify(wire.messages).split(oldReply).length - 1
      const removed = notes.length - remaining
      // Retained evidence can make a longer range more expensive even though
      // it removes more of the old replies.
      if (dense && removed > 0) {
        const savings = pressure.endsWith('lower savings') ? (remaining < 7 ? 1000 : 7000) : removed * 700
        return { ...measured, tokens: fullInput - savings }
      }
      return { ...measured, tokens: removed ? 100_000 : fullInput }
    }
    const infer = provider.infer.bind(provider)
    let malformed = !dense || rejected
    provider.infer = async function* (wire, options) {
      if (wire.kind === 'summary') {
        const ids = [...JSON.stringify(wire.messages).matchAll(/\[(\d+)\] 消息/gu)]
        scripts.push(
          textTurn(
            malformed ? '未提供可核对的来源。' : '款项还需核对。' + ids.map((m) => `[${m[1]}]`).join(''),
          ),
        )
        malformed = repeat
      } else scripts.push(textTurn('正在核对。'))
      yield* infer(wire, options)
    }
    const ask = async (text: string) => {
      vi.spyOn(session.compaction, 'shouldCompact').mockReturnValueOnce(true)
      await turn(session, text)
    }
    if (manual) {
      const prior = [...session.surface()]
      if (!rejected) {
        session.compaction = new CompactionRunner({
          engine: {
            shouldCompact: () => false,
            async compact(input, ports) {
              const output = await planner.compact(input, ports)
              return output?.kind === 'plan' ? { ...output, preferCompleteCitations: true } : output
            },
          },
          onCompact: async () => {},
        })
      }
      await compact(session, 'ordinary')
      const [started] = await log.scan({ type: 'x/core/compaction-begin', limit: 1 })
      const [result] = await log.scan({ type: 'x/core/context-summary', limit: 1 })
      expect(fake.requests.filter((w) => w.kind === 'summary')).toHaveLength(1)
      expect(await log.scan({ type: 'x/core/compaction-usage', limit: 4 })).toHaveLength(1)
      expect(result?.data).toMatchObject({
        summary: { modelBlock: { text: expect.stringContaining(rejected ? '已截断' : '款项还需核对。') } },
      })
      if (!started) throw new Error('missing manual compaction')
      if (rejected) {
        expect(started.data).toMatchObject({ mode: 'elided' })
        expect(result?.data).toMatchObject({
          summary: { coverage: { gaps: expect.arrayContaining(['deterministic-excerpt']) } },
        })
        expect(await log.scan({ type: 'x/core/compaction-ticket-end', limit: 2 })).toMatchObject([
          { data: { reason: 'invalid-output' } },
        ])
      }
      const [first, last] = (started.data as { range: [number, number] }).range
      expect(first).toBe(prior[0]?.seq)
      expect(prior.find((n) => n.seq === last)?.kind).toBe('assistant')
      if (!rejected) expect(last).toBeLessThan(prior.at(-1)?.seq ?? 0)
      await turn(session, '请继续。')
      const visible = JSON.stringify(fake.requests.at(-1)?.messages)
      if (!rejected) expect(visible).toContain(oldReply)
      for (const text of notes)
        for (const sentence of text.split(/(?<=。)/u))
          if (sentence.trim()) expect(visible).toContain(sentence.trim())
      return
    }
    if (!dense) await ask('请继续核对之前的款项。')
    if (repeat) {
      await ask('修改：继续核查，不要付款。')
      await ask('禁止外发核对结果。')
      await ask('请继续。')
      const paid = fake.requests.filter((w) => w.kind === 'summary')
      expect(paid).toHaveLength(2)
      expect(new Set(paid.map((w) => w.derivedHash)).size).toBe(2)
      expect(await log.scan({ type: 'x/core/context-summary', limit: 1 })).toEqual([])
      const visible = JSON.stringify(fake.requests.at(-1)?.messages)
      for (const note of notes) expect(visible.includes(note)).toBe(true)
      expect(visible.includes('禁止外发核对结果。')).toBe(true)
      // If the original and the next answer can no longer fit together, retry becomes necessary.
      fullInput = 128_000
      malformed = false
      await ask('原文仍要保留，请继续核对。')
      expect(fake.requests.filter((w) => w.kind === 'summary')).toHaveLength(3)
      expect(await log.scan({ type: 'x/core/context-summary', limit: 1 })).toHaveLength(1)
      return
    }
    if (pressure === 'only range over window') fullInput = 128_000
    await ask('更正：仓库1的第1笔款项不再需要核对。')
    const requests = fake.requests.filter((r) => r.kind === 'summary')
    const retained = pressure === 'only range'
    expect(requests).toHaveLength(dense || retained ? 1 : 2)
    if (!dense && !single) expect(requests[0]!.derivedHash).not.toEqual(requests[1]!.derivedHash)
    const summaries = await log.scan({ type: 'x/core/context-summary', limit: 2 })
    expect(summaries).toHaveLength(retained ? 0 : 1)
    if (dense) {
      const data = summaries[0]!.data as { primaryProjection: { input: number } }
      const saved = fullInput - data.primaryProjection.input
      if (pressure.endsWith('lower savings')) expect(saved).toBe(7000)
      else expect(saved).toBeGreaterThan((notes.length / 2) * 700)
      if (dialogue) {
        expect(saved).toBe(notes.length * 700)
        const wire = JSON.stringify(fake.requests.at(-1)!.messages)
        expect(wire).toContain('更正来源')
        expect(wire).toContain('禁止直接发货。')
        expect(wire).not.toContain(oldReply)
      }
    }
    const primary = JSON.stringify(fake.requests.at(-1)!.messages)
    for (const note of notes)
      for (const [sentence] of note.matchAll(/[^。]+。/gu)) expect(primary).toContain(sentence)
    expect(primary).toContain('更正：仓库1的第1笔款项不再需要核对。')
  },
  15_000,
)

it.each([
  'success',
  'another steer',
  'steer during adoption',
  'steer during admission',
  'revoke during admission',
  'cancel during admission',
  'length',
  'auth-revoked',
  'config-changed',
  'route-changed',
  'prompt-changed',
  'unpriced',
  'inconsistent hits',
  'cancelled',
])('rechecks threshold after a steer invalidates a paid foreground summary (%s)', async (condition) => {
  const duringAdmission = condition.endsWith('during admission')
  const cancelled = condition === 'cancelled' || condition === 'cancel during admission'
  const revoked = condition === 'auth-revoked' || condition === 'revoke during admission'
  const twice = condition === 'another steer' || condition === 'steer during adoption' || duringAdmission
  const reuse = condition === 'success' || twice
  const first = '此前的付款记录等待核对，尚未确认。[1]'
  const fresh = '此前的付款记录等待核对，尚未整理。[1]'
  const correction = '插话：仅核对日期，不能发送。'
  const second = '再补充：只需列出本月的日期。'
  let instruction = '总结之前的记录。'
  let steer = false
  const { session, log, fake, revoke, provider, open } = await fixture(
    [
      textTurn(oldReply.repeat(4)),
      condition === 'length' ? [sent(), usage(), { type: 'done', reason: 'length' }] : textTurn(first),
      ...(!reuse ? [textTurn(fresh)] : []),
      textTurn('正在核对。'),
    ],
    {
      summary: 'structured-async',
      cachedRead: condition === 'inconsistent hits' ? 11 : 2,
      async afterEvent(event) {
        if (steer && event.type === 'sent') {
          steer = false
          await session.enqueue('next-step', { actor, content: [{ type: 'text', text: correction }] })
          if (condition === 'auth-revoked') revoke()
          if (condition === 'config-changed') session.preset.model.maxTokens = 255
          if (condition === 'route-changed') provider.describeRoute = () => identity('/new')
          if (condition === 'prompt-changed') instruction = '只写待核对的操作。'
          if (condition === 'cancelled') await session.abort()
        }
      },
    },
  )
  provider.models = () => [
    record({ cost: { input: 4, output: 12, cacheRead: 1, cacheWrite: condition === 'unpriced' ? 5 : 4 } }),
  ]
  usePlanner(session, () => instruction)
  await turn(session, '请登记这批款项。')
  session.preset.model.maxTokens = 256
  session.preset.compaction.reserveTokens = 900
  session.preset.model.contextWindow = { primary: 4096 }
  vi.spyOn(session.compaction, 'shouldCompact').mockImplementation(
    () => !session.surface().some((n) => n.kind === 'summary'),
  )
  if (twice) {
    let adopting = false
    const adopt = session.contextWriter.tryCommit.bind(session.contextWriter)
    vi.spyOn(session.contextWriter, 'tryCommit').mockImplementation(async (candidate, before) => {
      adopting = true
      return adopt(candidate, before)
    })
    const count = provider.count
    if (!count) throw new Error('fixture must support counting')
    provider.count = async (wire, options) => {
      // Interrupt the renewed admission, the raw-draft check or the writer's live projection.
      const checking =
        condition === 'another steer'
          ? wire.slot === 'compaction' && !wire.system && JSON.stringify(wire.messages).includes(first)
          : duringAdmission
            ? !steer && wire.slot === 'compaction' && !!wire.system
            : adopting && wire.slot === 'primary'
      if (checking) {
        provider.count = count
        await session.enqueue('next-step', { actor, content: [{ type: 'text', text: second }] })
        if (revoked) revoke()
        if (cancelled) await session.abort()
      }
      return count(wire, options)
    }
  }
  steer = true
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: '请继续核对这批款项。' }] })
  const outcome = await session.run({ until: 'turn-end', signal })
  const ends = await log.scan({ type: ['turn/end', 'x/core/compaction-failed'], limit: 8 })
  if (revoked || condition === 'config-changed' || cancelled) {
    if (revoked && duringAdmission) {
      // The existing threshold gate stops after history access is refused at admission.
      expect(outcome.reason).toBe('budget')
      expect(ends.some((r) => String((r.data as { reason?: string }).reason).startsWith('E_ENVELOPE'))).toBe(
        true,
      )
    } else expect(outcome.reason).toBe(cancelled ? 'aborted' : 'error')
    expect(fake.requests.map((wire) => wire.kind)).toEqual(['inference', 'summary'])
    expect(await log.scan({ type: 'x/core/context-summary', limit: 4 })).toEqual([])
    expect(await log.scan({ type: 'x/core/compaction-usage', limit: 4 })).toHaveLength(1)
    return
  }
  expect(outcome.reason, JSON.stringify(ends.map((row) => row.data))).toBe('completed')
  expect(fake.requests.map((wire) => wire.kind)).toEqual(
    reuse ? ['inference', 'summary', 'inference'] : ['inference', 'summary', 'summary', 'inference'],
  )
  const paid = reuse ? 1 : 2
  const usageRows = await log.scan({ type: 'x/core/compaction-usage', limit: 4 })
  expect(usageRows).toHaveLength(paid)
  const costs = (await log.scan({ type: 'cost/ledger', limit: 8 })).filter(
    (row) => (row.data as { purpose: string }).purpose === 'compaction',
  )
  expect(costs).toHaveLength(paid)
  const tickets = (await log.scan({ type: 'x/core/compaction-intent', limit: 4 })).map(
    (r) => (r.data as { ticketId: string }).ticketId,
  )
  expect(new Set(tickets).size).toBe(paid)
  const discarded = await log.scan({ type: 'x/core/compaction-ticket-end', limit: 4 })
  expect(discarded).toHaveLength(twice ? 2 : 1)
  expect(discarded[0]?.data).toMatchObject({ ticketId: tickets[0], reason: 'stale' })
  const wire = fake.requests.at(-1)
  if (!wire) throw new Error('missing final request')
  const summaries = await log.scan({ type: 'x/core/context-summary', limit: 4 })
  expect(summaries).toHaveLength(1)
  expect(summaries[0]?.data).toMatchObject({
    ticketId: reuse ? expect.any(String) : tickets[1],
    summary: { modelBlock: { text: reuse ? first : fresh } },
    primaryProjection: { wireStamp: projectionStamp(wire) },
  })
  if (reuse) {
    const [attempt] = await log.scan({ type: 'x/core/compaction-attempt', limit: 4 })
    if (!attempt) throw new Error('missing physical attempt')
    const { attemptId, sentHash } = attempt.data as { attemptId: string; sentHash: string }
    expect(usageRows[0]?.data).toMatchObject({ attemptId })
    expect(await log.scan({ type: 'x/core/compaction-begin', limit: 4 })).toMatchObject([
      { data: { reused: { ticketId: tickets[0], attemptId, sentHash } } },
    ])
    for (const stale of discarded) {
      const { ticketId, reason } = stale.data as { ticketId: string; reason: string }
      expect(reason).toBe('stale')
      expect(summaries[0]?.data).not.toMatchObject({ ticketId })
    }
  }
  const primary = JSON.stringify(wire.messages)
  expect(primary).toContain(reuse ? '尚未确认' : '尚未整理')
  expect(primary).not.toContain(reuse ? '尚未整理' : '尚未确认')
  expect(primary).toContain('请继续核对这批款项')
  expect(primary).toContain(correction)
  if (twice) expect(primary).toContain(second)
  expect(session.state.pendingEffects.size).toBe(0)
  if (condition === 'success') {
    // Two read hits cost 2, eight other inputs cost 32, five outputs cost 60.
    expect(costs[0]?.data).toMatchObject({ credits: 0.000094, creditSource: 'estimated' })
    await session.close()
    const restored = await open()
    cleanup.push(() => restored.session.close())
    await recoverSummaryReceipts(restored.session, restored.session.lastSeq)
    await recoverSummaryReceipts(restored.session, restored.session.lastSeq)
    expect(
      (await restored.log.scan({ type: 'cost/ledger', limit: 8 })).filter(
        (row) => (row.data as { purpose: string }).purpose === 'compaction',
      ),
    ).toEqual(costs)
    expect(await restored.log.scan({ type: 'x/core/context-summary', limit: 4 })).toEqual(summaries)
    expect(await restored.log.scan({ type: 'x/core/compaction-disposition', limit: 4 })).toMatchObject([
      { data: { ticketId: tickets[0], reason: 'stale', credits: 0.000094 } },
    ])
  }
})

it('finishes the turn after an async threshold takeover remeasures a smaller original', async () => {
  const reply = textTurn('Noted.')
  const report = reply.find((e) => e.type === 'usage')!
  report.tokens.input = 3700
  const { session, log, fake } = await fixture([textTurn('Ready.'), reply, textTurn('Complete.')], {
    summary: 'structured-async',
  })
  usePlanner(session)
  session.preset.model.contextWindow = { primary: 4096 }
  session.preset.model.maxTokens = 256
  session.preset.compaction.reserveTokens = 512
  await turn(session, 'Please remember the first note.')
  await turn(session, 'Add one more note.')
  expect(await log.scan({ type: 'x/core/compaction-takeover', limit: 2 })).toHaveLength(1)
  await turn(session, 'Please continue.')
  expect(fake.requests.map((r) => r.kind)).toEqual(['inference', 'inference', 'inference'])
  expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain('the first note')
})

const uncitedCases = ['invalid draft', 'oversized receipt', 'continued by hook']
it.each(['retry', 'tool reply', 'pressure', 'model change', 'authority change', 'manual', ...uncitedCases])(
  'checks the original request after a failed threshold summary (%s)',
  async (mode) => {
    const scripts: Script[] = [textTurn(oldReply)]
    const { session, provider, fake, log, revoke } = await fixture(scripts, { summary: 'structured-async' })
    usePlanner(session)
    await turn(session, '核对这批款项，不能重复付款。')
    session.preset.model.maxTokens = 256
    session.preset.model.contextWindow = { primary: 4096 }
    session.preset.compaction.reserveTokens = 900
    let tokens = 3500
    const count = provider.count!
    provider.count = async (wire, options) => {
      const reading = await count(wire, options)
      if (wire.slot !== 'primary' || !wire.system || reading.source === 'unsupported') return reading
      return {
        ...reading,
        source: 'provider',
        tokens: JSON.stringify(wire.messages).includes(oldReply) ? tokens : 800,
      }
    }
    const uncited = uncitedCases.includes(mode)
    let remainingFailures = mode === 'retry' ? 2 : 1
    let read = mode === 'tool reply'
    const infer = provider.infer.bind(provider)
    provider.infer = async function* (wire, options) {
      if (wire.kind === 'summary' && remainingFailures-- > 0)
        scripts.push(
          uncited
            ? textTurn('款项待核对。')
            : [
                sent(),
                { type: 'error', code: 'TRANSPORT', message: 'status=500', reason: 'error', retryable: true },
              ],
        )
      else if (wire.kind !== 'summary' && read) {
        scripts.push(toolTurn('read', {}))
        read = false
      } else {
        const reply = textTurn(wire.kind === 'summary' ? '这批款项待核对。[1]' : '没有重复付款。')
        // Keep the closing checkpoint above the compaction threshold even after a successful reply.
        if (uncited && wire.kind === 'inference' && remainingFailures === 0) {
          const report = reply.find((e) => e.type === 'usage')
          if (!report) throw new Error('missing fixture receipt')
          report.tokens.input = mode === 'oversized receipt' ? 4096 : tokens
        }
        scripts.push(reply)
      }
      yield* infer(wire, options)
    }
    const ask = async (prompt: string) => {
      const threshold = vi.spyOn(session.compaction, 'shouldCompact')
      threshold.mockReturnValueOnce(true)
      if (read) threshold.mockReturnValueOnce(true)
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: prompt }] })
      return session.run({ until: 'turn-end', signal })
    }
    const attempts = () => fake.requests.filter((w) => w.kind === 'summary').length
    const note = '继续核对收据。'
    if (mode === 'continued by hook')
      vi.spyOn(session.hooks, 'turnStopping').mockResolvedValueOnce({ action: 'continue', note })
    const outcome = await ask('保留这批原始记录。')
    if (mode === 'oversized receipt' || mode === 'continued by hook') {
      expect(outcome).toMatchObject({ reason: 'budget', error: { code: 'CONTEXT_WINDOW' } })
      expect(fake.requests.map((r) => r.kind)).toEqual(['inference', 'summary', 'inference'])
      expect(JSON.stringify(session.surface()).includes(note)).toBe(mode === 'continued by hook')
      return
    }
    expect(outcome.reason).toBe('completed')
    expect(attempts()).toBe(1)
    expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain(oldReply)
    if (mode === 'tool reply') {
      expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain('read:{}')
      expect(await log.scan({ type: 'tool/result', limit: 2 })).toHaveLength(1)
      return
    }
    if (mode === 'retry') {
      for (const expected of [1, 2, 2, 2]) {
        expect((await ask('请继续核对。')).reason).toBe('completed')
        expect(attempts()).toBe(expected)
        expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain(oldReply)
      }
    }
    if (mode === 'pressure') tokens = 3900
    if (mode === 'model change') provider.models = () => [record({ contextWindow: 64000 })]
    if (mode === 'authority change') revoke()
    if (mode === 'manual') await compact(session, 'requested-after-outage')
    else expect((await ask('更正：本次只核对款项，不做任何付款。')).reason).toBe('completed')
    expect(attempts()).toBe(mode === 'retry' ? 3 : 2)
    expect(await log.scan({ type: 'x/core/context-summary', limit: 5 })).toHaveLength(1)
    if (mode !== 'manual') expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain('本次只核对款项')
  },
)

it.each([
  { measured: 20000, keep: true },
  { measured: 20000, keep: false, largeReceipt: true },
  { measured: 23500, keep: false },
  { measured: 100, keep: false },
])(
  'preserves a measured tool step through an outage only when it fits ($measured, large reply=$largeReceipt)',
  async ({ measured, keep, largeReceipt }) => {
    const prose = '已验证这份记录的状态。'.repeat(1500) + 'Records for review. '.repeat(1700)
    const read = toolTurn('read', {})
    read.find((e) => e.type === 'usage')!.tokens.input = measured
    const { session, provider, fake, log } = await fixture(
      [
        textTurn(prose),
        read,
        [
          sent(),
          { type: 'error', code: 'TRANSPORT', message: 'status=500', reason: 'error', retryable: true },
        ],
        textTurn('已完成核对。'),
      ],
      largeReceipt
        ? {
            tool: readTool(async () => ({
              content: [{ type: 'text', text: '新的读取记录。'.repeat(700) }],
            })),
          }
        : {},
    )
    provider.models = () => [record({ contextWindow: 128000, maxTokens: 8192 })]
    session.preset.model.maxTokens = 8192
    session.preset.model.contextWindow = { primary: 32000 }
    session.preset.compaction.reserveTokens = 8000
    await turn(session, '这些记录仍需复核，禁止发布。')
    const through = session.surface().at(-1)!.seq
    usePlanner(session, undefined, through)
    const count = provider.count!
    provider.count = async (wire, options) => {
      const r = await count(wire, options)
      if (r.source === 'unsupported' || wire.slot !== 'primary' || !wire.system) return r
      const full = JSON.stringify(wire.messages).includes(prose)
      return {
        ...r,
        tokens: full ? (wire.messages.some((m) => m.role === 'tool_result') ? 21724 : 13000) : 990,
      }
    }
    vi.spyOn(session.compaction, 'shouldCompact').mockImplementation(
      () =>
        session.surface().at(-1)?.kind === 'tool_result' && !fake.requests.some((w) => w.kind === 'summary'),
    )
    await turn(session, '请读原件并核对状态。')
    expect(fake.requests.map((w) => w.kind)).toEqual(['inference', 'inference', 'summary', 'inference'])
    const wire = JSON.stringify(fake.requests.at(-1)!.messages)
    expect(wire).toContain('禁止发布')
    expect(wire).toContain('请读原件')
    if (largeReceipt) expect(wire).toContain('新的读取记录')
    expect(wire.includes(prose)).toBe(keep)
    expect(await log.scan({ type: 'x/core/context-summary', limit: 2 })).toHaveLength(keep ? 0 : 1)
  },
)

it.each([
  { tokens: 3450, retain: true },
  { tokens: 3840, retain: true },
  { tokens: 3900, retain: false },
  { tokens: 3840, retain: true, malformed: true },
  { tokens: 3900, retain: false, malformed: true },
  { tokens: 3450, retain: true, malformed: true, bytes: 'bare' },
  { tokens: 3450, retain: true, projectionOverflow: true },
  { tokens: 3900, retain: false, unsent: true },
  { tokens: 23200, retain: false, prior: 24400 },
  { tokens: 23200, retain: true, prior: 24400, exact: true },
])(
  'checks recovery after a failed threshold summary (input=$tokens, exact=$exact, malformed=$malformed, bytes=$bytes, unsent=$unsent)',
  async ({ tokens, retain, prior, exact, malformed, bytes, unsent, projectionOverflow }) => {
    const initial = textTurn(oldReply + '另有未核对的登记事项。'.repeat(180))
    if (prior) initial.find((e) => e.type === 'usage')!.tokens.input = prior
    const read = toolTurn('read', {})
    const { session, log, fake, provider } = await fixture(
      [
        initial,
        projectionOverflow
          ? textTurn('已登记付款信息。'.repeat(250) + '[1]')
          : malformed
            ? textTurn('缺少原始出处的摘要。')
            : [
                sent(),
                { type: 'error', code: 'TRANSPORT', message: 'status=500', reason: 'error', retryable: true },
              ],
        ...(prior ? [read] : []),
        textTurn('已按原记录继续核对。'),
      ],
      { summary: 'structured-async' },
    )
    usePlanner(session)
    if (prior) provider.models = () => [record({ contextWindow: 128000, maxTokens: 8192 })]
    await turn(session, '这批款项等待核对。'.repeat(projectionOverflow ? 107 : 1))
    if (unsent)
      provider.infer = async function* () {
        yield {
          type: 'error',
          code: 'TRANSPORT',
          message: 'service unavailable',
          reason: 'error',
          retryable: true,
        }
      }
    if (bytes) {
      provider.models = () => [record({ inputLimits: { maxRequestBytes: 65536 } })]
      provider.localBounds = (wire) => {
        const body = JSON.stringify(wire.messages)
        const over = wire.slot === 'primary' && body.includes(oldReply) && body.includes('摘要不可用')
        return {
          requestBytes: over ? 65537 : 65536,
          inputTokens: 3450,
          outputTokens: wire.sampling?.maxTokens ?? null,
        }
      }
    }
    session.preset.model.maxTokens = prior ? 8192 : 256
    session.preset.compaction.reserveTokens = prior ? 8000 : 900
    session.preset.model.contextWindow = { primary: prior ? 32000 : 4096 }
    const count = provider.count
    if (!count) throw new Error('fixture must support counting')
    provider.count = async (wire, options) => {
      const reading = await count(wire, options)
      // The primary snapshot is part of the persisted companion, even though
      // it does not count towards the display size of the summary.
      if (projectionOverflow && reading.source !== 'unsupported' && wire.slot === 'primary')
        reading.modelSnapshot = '修订'.repeat(120)
      // The cited fallback including its disclosure can be larger than the planner's
      // minimum. The provider still measures the full replacement inside the window.
      if (
        (malformed || unsent) &&
        reading.source !== 'unsupported' &&
        wire.slot === 'primary' &&
        !wire.system &&
        JSON.stringify(wire.messages).includes('摘要不可用')
      )
        return { ...reading, contentTokens: { ...reading.contentTokens, input: 721 } }
      if (reading.source !== 'unsupported' && wire.slot === 'primary' && wire.system) {
        const containsOriginal = wire.messages.some((message) =>
          message.content.some((block) => block.type === 'text' && block.text.includes(oldReply)),
        )
        const notice = JSON.stringify(wire.messages).includes('摘要不可用')
        const count = containsOriginal ? tokens + (notice ? 20 : 0) : 800
        // Only a local tokenizer can undercount the original. Its reported usage would
        // leave no room to deliver even the smallest tool reply and fund the next output.
        const verified = exact && fake.requests.some((r) => r.kind === 'summary')
        if (prior)
          read.find((e) => e.type === 'usage')!.tokens.input = containsOriginal && !verified ? prior : count
        return { ...reading, source: verified ? 'provider' : 'local-tokenizer', tokens: count }
      }
      return reading
    }
    await session.requestCompaction({ actor, admissionId: 'transport-failure' })
    const op = session.op()
    if (op?.phase.kind !== 'compaction') throw new Error('expected a compaction phase')
    const checkpoint = op.phase.resumeAfter as OpStatePhase
    if (checkpoint.kind !== 'checkpoint') throw new Error('expected a compaction checkpoint')
    await session.transition(
      [],
      withPhase(op, {
        ...op.phase,
        reason: 'threshold',
        resumeAfter: { ...checkpoint, continuation: 'need_assistant' },
      }),
    )
    const result = await session.runCompaction()
    const failures = await log.scan({ type: 'x/core/compaction-failed', limit: 5 })
    if (unsent) {
      expect(result).toEqual({ phase: 'failure_drain' })
      expect(await log.scan({ type: 'x/core/compaction-attempt', limit: 1 })).toEqual([])
      expect(await log.scan({ type: 'x/core/context-summary', limit: 1 })).toEqual([])
      return
    }
    expect(
      fake.requests.map((wire) => wire.kind),
      JSON.stringify(failures.map((r) => r.data)),
    ).toEqual(['inference', 'summary'])
    expect(result).toEqual({ phase: 'checkpoint' })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(fake.requests.map((wire) => wire.kind)).toEqual([
      'inference',
      'summary',
      'inference',
      ...(prior ? ['inference'] : []),
    ])
    if (prior) {
      expect(fake.requests.at(-1)?.sampling?.maxTokens).toBe(8192)
      expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain('read:{}')
      expect(await log.scan({ type: 'x/core/tool-result-budget', limit: 1 })).toEqual([])
    }
    const summaries = await log.scan({ type: 'x/core/context-summary', limit: 5 })
    const primary = JSON.stringify(fake.requests.at(-1)?.messages)
    expect(primary).toContain('这批款项等待核对。')
    const ui = await session.projectUI()
    if (retain) {
      expect(summaries).toEqual([])
      expect(primary).toContain(oldReply)
      expect(primary.includes('摘要不可用')).toBe(tokens !== 3840 && !bytes)
      expect(ui.nodes).toContainEqual(
        expect.objectContaining({
          kind: 'user',
          origin: 'system',
          system: expect.objectContaining({
            type: 'compaction-fallback',
            summary: expect.stringContaining('原文'),
          }),
        }),
      )
    } else {
      expect(summaries).toHaveLength(1)
      expect(summaries[0]?.data).toMatchObject({ summary: { coverage: { status: 'partial' } } })
      expect(primary).not.toContain(oldReply)
      expect(primary).toContain('摘要不可用')
      expect(ui.nodes).toContainEqual(
        expect.objectContaining({ kind: 'compaction', summary: expect.stringContaining('已截断') }),
      )
    }
  },
)
