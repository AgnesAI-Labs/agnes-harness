import { type OpStatePhase, withPhase } from '@agnes/core-common/step/op-state'
import { expect, it, vi } from 'vitest'
import { type CompactionPlan, CompactionRunner } from '../src/step/compaction.js'
import { fixture } from './helpers/context-pipeline.js'
import { type Script, sent, textTurn, usage } from './helpers/fake-provider.js'
import { actor } from './helpers/open-session.js'
import { record } from './helpers/side-call-session.js'

const signal = new AbortController().signal
const oldReply = '已整理这批记录，等待进一步核对。'.repeat(280)
const cited = '二审维持原判，东川设备公司应付货款23万元及逾期利息。[1] 禁止重复付款。[1]'

function usePlanner(session: Awaited<ReturnType<typeof fixture>>['session']) {
  session.compaction = new CompactionRunner({
    plan: async ({ getSurface }) => {
      const nodes = getSurface().filter((n) => n.messageKind !== 'runtime_context')
      const [first, last, kept] = [nodes[0], nodes.at(-2), nodes.at(-1)]
      if (!first || !last || !kept) return null
      return {
        keepFromSeq: kept.seq,
        summarizeRange: [first.seq, last.seq],
        prompts: { system: '只记录有依据的事实。', history: '总结之前的记录。' },
        maxTokens: 6400,
        details: { readFiles: [], modifiedFiles: [] },
      } satisfies CompactionPlan
    },
    onCompact: async () => {},
  })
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

it('compacts newer Chinese records when merging protected evidence exceeds the row budget', async () => {
  const { session, log, fake } = await fixture(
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
  const records = (start: number) =>
    Array.from({ length: 90 }, (_, i) => `第${i + start}笔款项已经登记。`).join('')
  await turn(session, records(1))
  await compact(session, 'first-batch')
  const [first] = session.surface().filter((node) => node.kind === 'summary')
  expect(first).toBeDefined()
  await turn(session, records(91))
  await compact(session, 'second-batch')
  const stored = await log.scan({ type: 'x/core/context-summary', limit: 5 })
  expect(stored).toHaveLength(2)
  expect(session.surface().filter((node) => node.kind === 'summary')[0]?.seq).toBe(first?.seq)
  await turn(session, '请继续核对登记的款项。')
  const primary = JSON.stringify(fake.requests.at(-1)?.messages)
  expect(primary).toContain('第1笔款项已经登记。')
  expect(primary).toContain('第180笔款项已经登记。')
})

it('shortens oversized fresh CJK history', async () => {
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

  await addTurns(3, 15, 24)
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
})

it.each([3450, 3900])(
  'continues the same threshold turn after a summary HTTP 500 (%s input tokens)',
  async (tokens) => {
    const { session, log, fake, provider } = await fixture(
      [
        textTurn(oldReply + '另有未核对的登记事项。'.repeat(180)),
        [
          sent(),
          { type: 'error', code: 'TRANSPORT', message: 'status=500', reason: 'error', retryable: true },
        ],
        textTurn('已按原记录继续核对。'),
      ],
      { summary: 'structured-async' },
    )
    usePlanner(session)
    await turn(session, '这批款项等待核对。')
    session.preset.model.maxTokens = 256
    session.preset.compaction.reserveTokens = 900
    session.preset.model.contextWindow = { primary: 4096 }
    const count = provider.count
    if (!count) throw new Error('fixture must support counting')
    provider.count = async (wire, options) => {
      const reading = await count(wire, options)
      if (reading.source !== 'unsupported' && wire.slot === 'primary' && wire.system) {
        const containsOriginal = wire.messages.some((message) =>
          message.content.some((block) => block.type === 'text' && block.text.includes(oldReply)),
        )
        return { ...reading, tokens: containsOriginal ? tokens : 800 }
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
    expect(
      fake.requests.map((wire) => wire.kind),
      JSON.stringify(failures.map((r) => r.data)),
    ).toEqual(['inference', 'summary'])
    expect(result).toEqual({ phase: 'checkpoint' })
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect(fake.requests.map((wire) => wire.kind)).toEqual(['inference', 'summary', 'inference'])
    const summaries = await log.scan({ type: 'x/core/context-summary', limit: 5 })
    const primary = JSON.stringify(fake.requests.at(-1)?.messages)
    expect(primary).toContain('这批款项等待核对。')
    if (tokens === 3450) {
      expect(summaries).toEqual([])
      expect(primary).toContain(oldReply)
    } else {
      expect(summaries).toHaveLength(1)
      expect(summaries[0]?.data).toMatchObject({ summary: { coverage: { status: 'partial' } } })
      expect(primary).not.toContain(oldReply)
    }
  },
)
