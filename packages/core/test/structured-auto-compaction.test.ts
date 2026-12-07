import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  ResultStamp,
  StructuredSummaryV1,
  VerifiedAuthSnapshot,
} from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { Provider } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { wireInputUpperBound } from '../src/execution/turn/inference.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import { structuredBlocks } from '../src/request/structured-history.js'
import { attemptProviderCount, countCalibration } from '../src/step/calibrate.js'
import { CompactionRunner } from '../src/step/compaction.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool, writeTool } from './helpers/open-session.js'

const signal = new AbortController().signal
const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})

async function setup(
  options: {
    summary?: 'structured-sync' | 'structured-async'
    recall?: boolean
    output?: string
    terminal?: string
    previousInput?: number
    repeats?: number
    tool?: true | 'uncertain' | 'transient'
  } = {},
) {
  const pins = {
    assembly: 'layered',
    summary: options.summary ?? 'structured-sync',
    results: 'typed',
    refs: 'scoped-v1',
  } as const
  const dir = mkdtempSync(join(tmpdir(), 'agh-auto-compact-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  cleanup.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const fake = fakeProvider([textTurn('继续任务。' + '观察记录。'.repeat(options.repeats ?? 350))])
  const requests: Parameters<Provider['infer']>[0][] = []
  let toolCalled = false
  const provider: Provider = {
    models: fake.models,
    physicalSendGate: true,
    async *infer(wire, opts) {
      requests.push(wire)
      const attemptId = 'attempt-' + requests.length
      const gate = await opts.beforePhysicalSend!({
        attemptId,
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
      })
      gate?.()
      opts.onPhysicalDispatch?.()
      const summary = wire.kind === 'summary'
      const firstInference = !toolCalled && !summary
      const provider = summary
        ? fakeProvider([textTurn(options.output ?? '进展：保留委托原文。[1]')])
        : options.tool && !toolCalled
          ? fakeProvider([toolTurn(options.tool === 'uncertain' ? 'write_note' : 'read', {})])
          : options.previousInput && !firstInference
            ? fakeProvider([textTurn('已按约束继续。')])
            : fake
      if (!summary) toolCalled = true
      for await (const e of provider.infer(wire, opts)) {
        if (e.type === 'done')
          opts.observeTerminal?.({
            attemptId,
            provider: 'fixture',
            account: 'isolated',
            finishReasons: [summary ? (options.terminal ?? e.reason) : e.reason],
            inputTotal: 8,
            output: 5,
          })
        if (firstInference && options.previousInput && e.type === 'usage')
          yield { ...e, tokens: { ...e.tokens, input: options.previousInput } }
        else yield e
      }
    },
  }
  const start = {
    type: 'session/start',
    origin: 'system' as const,
    trust: 'trusted' as const,
    actor,
    data: { key: 'k', contextPipeline: pins, agnesVersion: 'test', resolvedProfileHash: null, preset: null },
  }
  const registry = new ToolRegistry()
  if (options.tool) {
    const tool =
      options.tool === 'uncertain'
        ? writeTool(async () => {
            throw new Error('uncertain after dispatch')
          })
        : options.tool === 'transient'
          ? readTool(async () => ({
              content: [
                { type: 'text', text: 'receipt=BOOK-33' },
                { type: 'text', text: 'noise'.repeat(1500) },
              ],
            }))
          : readTool()
    registry.add(tool, { source: 'agnes/base', trust: 'builtin' })
  }
  const { session: s, log } = await openSession({
    registry,
    provider,
    clock: Date.now,
    tracked: { storage, contextPipeline: pins, contextStart: [start] },
    contextRecall: options.recall ?? false,
    historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: 'a'.repeat(64) }) },
    resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => ({
      ctx: {
        principal: 'p',
        workspace: 'w',
        workspaceBindingHash: 'f'.repeat(64),
        viewSession: session,
        viewIncarnation: incarnation,
        lane,
        purpose,
      },
      current: () => true,
      snapshot: {} as VerifiedAuthSnapshot,
      deps: [],
    }),
  })
  cleanup.push(() => s.close())
  s.compaction = new CompactionRunner({
    plan: async (payload) => {
      const surface = payload.getSurface()
      const last = surface.at(-1)!
      return {
        keepFromSeq: last.seq,
        summarizeRange: [surface[0]!.seq, surface.at(-2)!.seq],
        maxTokens: 409,
        prompts: { system: '写出有依据的事实。', history: '总结此前记录。' },
        details: { readFiles: [], modifiedFiles: [] },
      }
    },
    onCompact: async () => {},
  })
  const turn = async (text: string) => {
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
    const outcome = await s.run({ until: 'turn-end', signal })
    expect(
      outcome.reason,
      JSON.stringify(await log.scan({ type: 'x/core/compaction-failed', limit: 2 })),
    ).toBe('completed')
  }
  const compact = async (id: string) => {
    await s.requestCompaction({ actor, admissionId: id })
    await s.runCompaction()
    if (s.op()) await s.run({ until: 'turn-end', signal })
    return (await log.scan({ type: 'x/core/context-summary', limit: 10 })).map(
      (e) => (e.data as unknown as { summary: StructuredSummaryV1 }).summary,
    )
  }
  return { s, log, requests, turn, compact }
}

it('preserves the original Chinese correction, receipt constraint and source identity through three adopted generations', async () => {
  const { turn, compact, requests, log } = await setup()
  const owner = '收据 BOOK-33 已登记，绝不可再次提交。'
  const old = '最早的样本量定为 361 件。'
  const next = '复议后的唯一有效样本量为 248 件。'
  await turn(owner)
  await turn(old)
  await turn(next)
  let origin: unknown
  for (let n = 1; n <= 3; n++) {
    const all = await compact('generation-' + n)
    expect(all, JSON.stringify(await log.scan({ type: 'x/core/compaction-failed', limit: 1 }))).toHaveLength(
      n,
    )
    const summary = all.at(-1)!
    expect(summary.language).toBe('zh')
    expect(summary.effects).toEqual([])
    const correction = summary.coreQuotes.find((q) => q.supersedes !== undefined)!
    const block = (id: number) => summary.sourceBlocks.find((b) => b.id === id)!
    expect(correction).toBeDefined()
    const source = block(correction.source)
    const previous = block(correction.supersedes!)
    expect(previous.origin.seq).toBeLessThan(source.origin.seq)
    expect(previous.bytes).toEqual([0, Buffer.byteLength(old)])
    expect(source.bytes).toEqual([0, Buffer.byteLength(next)])
    if (n === 1) origin = previous.origin
    expect(previous.origin).toEqual(origin)
    await turn('接着做')
    expect(requests.at(-1)?.kind).toBe('inference')
    const wire = JSON.stringify(requests.at(-1)!.messages)
    for (const quote of [owner, old, next]) expect(wire).toContain(quote)
    expect(wire).not.toMatch(/\[r1\.|history references|earlier tool outputs are elided/)
  }
})

it.each(['structured-sync', 'structured-async'] as const)(
  'keeps the source in %s when its protected minimum exceeds the visible budget, without dispatch',
  async (summary) => {
    const { s, turn, compact, requests, log } = await setup({ summary })
    s.preset.compaction.reserveTokens = 512
    await turn('禁止重做 BOOK-33。'.repeat(110))
    expect(await compact('too-large')).toEqual([])
    expect(requests.filter((w) => w.kind === 'summary')).toHaveLength(0)
    expect((await log.scan({ type: 'x/core/compaction-failed', limit: 2 }))[0]?.data).toMatchObject({
      reason: expect.stringContaining('budget'),
    })
    expect(s.surface().some((n) => n.kind === 'summary')).toBe(false)
  },
)

it.each([
  { output: '进展。[999]', terminal: 'stop' },
  { output: '摘要缺少来源。', terminal: 'stop' },
  { output: 'Progress: the work is complete [1]', terminal: 'stop' },
  { output: '{"进展":"有事实 [1]"}', terminal: 'length' },
])(
  'records the paid attempt and keeps the original after invalid text or terminal $output/$terminal',
  async (options) => {
    const { turn, compact, requests, log } = await setup(options)
    await turn('禁止重做 BOOK-33。')
    expect(await compact('invalid')).toEqual([])
    expect(requests.filter((w) => w.kind === 'summary')).toHaveLength(1)
    expect(await log.scan({ type: 'x/core/compaction-attempt', limit: 2 })).toHaveLength(1)
    expect(await log.scan({ type: 'x/core/compaction-begin', limit: 2 })).toHaveLength(0)
  },
)

it.each(['primary', 'compaction'] as const)(
  'refuses the %s window before a paid summary is sent',
  async (slot) => {
    const { s, turn, compact, requests, log } = await setup()
    await turn('禁止重做。')
    await turn('保留当前任务。')
    s.preset.compaction.reserveTokens = 512
    s.preset.model.contextWindow = { [slot]: 2048 }
    if (slot === 'primary') {
      // Keep the second turn and all its tool/prompt overhead in the primary window.
      s.compaction = new CompactionRunner({
        plan: async (p) => {
          const [first, second, third] = p.getSurface()
          return {
            summarizeRange: [first!.seq, second!.seq],
            keepFromSeq: third!.seq,
            maxTokens: 409,
            prompts: { system: '摘要', history: '进展' },
            details: { readFiles: [], modifiedFiles: [] },
          }
        },
        onCompact: async () => {},
      })
    }
    expect(await compact(slot)).toHaveLength(0)
    expect(requests.filter((w) => w.kind === 'summary')).toHaveLength(0)
    expect(await log.scan({ type: 'x/core/compaction-attempt', limit: 10 })).toHaveLength(0)
  },
)

it.each([
  { tool: true, outcome: 'ok' },
  { tool: 'uncertain', outcome: 'unknown' },
] as const)(
  'preserves a real $outcome settlement separately from an owner claim and ties its source to the receipt',
  async ({ tool, outcome }) => {
    const { turn, compact, log } = await setup({ tool })
    await turn('用户自述已付款。检查已有回执，禁止重复付款。')
    const [summary] = await compact('receipt')
    const settled = await log.scan({ type: 'effect/settled', limit: 30 })
    expect(summary?.effects).toHaveLength(1)
    const [effect] = summary!.effects
    expect(effect?.executionOutcome).toBe(outcome)
    expect(settled.find((row) => row.seq === effect!.settlementSeq)?.data).toMatchObject({
      effectId: effect!.effectId,
      outcome,
    })
    expect(summary?.sourceBlocks.find((b) => b.id === effect!.source)?.role).toBe('tool')
    expect(effect?.businessProofSeq).toBeNull()
  },
)

it.each([
  { old: '草案采用路线 MAP-120。', next: '签批 MAP-450 替代初稿。', linked: true },
  { old: '早班使用 LEV-30 校验。', next: '签署记录启用 LEV-42，并撤销前次校验点。', linked: true },
  { old: '甲样本量定为 15 件。', next: '复议后的唯一有效乙样本量为 12 件。', linked: false },
  { old: '最早的样本量定为 15 件。', next: '复议后的唯一样本量为 12 箱。', linked: false },
  { old: '草案采用路线 A-1。草案采用路线 B-1。', next: '签批 C-1 替代初稿。', linked: false },
])('only links a unique correction for $old / $next', async ({ old, next, linked }) => {
  const { turn, compact } = await setup()
  await turn(old)
  await turn(next)
  const [summary] = await compact('correction')
  expect(summary).toBeDefined()
  expect(summary!.coreQuotes.some((q) => q.supersedes !== undefined)).toBe(linked)
  expect(summary!.coverage.gaps.includes('unresolved-owner-correction')).toBe(!linked)
})

it('keeps the same-language original when an independent elision has no disposable source', async () => {
  const { s, turn, compact, requests } = await setup({ summary: 'structured-async' })
  await turn('仅限工作稿。禁止重做 BOOK-33。')
  s.compaction = new CompactionRunner({
    engine: {
      shouldCompact: () => false,
      compact: async (input) => ({
        kind: 'replacement',
        mode: 'elision',
        range: [input.conversation[0]!.seq, input.conversation[1]!.seq],
        text: '[…] [1]',
      }),
    },
    onCompact: async () => {},
  })
  expect(await compact('unmapped')).toHaveLength(0)
  expect(requests.filter((w) => w.kind === 'summary')).toHaveLength(0)
  expect(JSON.stringify(s.surface()[0]!.event.data)).toContain('禁止重做 BOOK-33')
})

it('charges recall citations and guidance only when they appear on the main wire', async () => {
  const owner = '禁止重做 BOOK-33。'
  const output = '摘要 [2]'
  const initial = await setup({ output })
  await initial.turn(owner)
  const [summary] = await initial.compact('measure')
  const history = (await freezeContextHistory(initial.s))!
  const nonce = initial.s.envelopeNonceFor(summary!.sourceBlocks[0]!.origin.seq)!
  const visible = (recall: boolean) =>
    structuredBlocks({ ...history, recall }, initial.s.lastSeq, summary!, nonce).reduce(
      (n, b) => n + Buffer.byteLength(b.text),
      0,
    )
  const blind = visible(false)
  expect(visible(true)).toBeGreaterThan(blind + 6)
  for (const recall of [false, true]) {
    const { s, compact, turn, requests } = await setup({ recall, output })
    s.preset.compaction.reserveTokens = Math.ceil((blind + 4) / 0.8)
    await turn(owner)
    expect(await compact('boundary')).toHaveLength(recall ? 0 : 1)
    expect(requests.filter((w) => w.kind === 'summary')).toHaveLength(recall ? 0 : 1)
  }
})

it('adopts an automatic threshold replacement with positive net savings and sends the retained question', async () => {
  const { s, turn, requests, log } = await setup({ previousInput: 3900, repeats: 1100 })
  await turn('禁止重做 BOOK-33。')
  s.preset.compaction.reserveTokens = 512
  s.preset.model.contextWindow = { primary: 4096 }
  await turn('请继续检查。')
  const [begin] = await log.scan({ type: 'x/core/compaction-begin', limit: 2 })
  const [end] = await log.scan({ type: 'x/core/compaction-end', limit: 2 })
  expect(begin).toBeDefined()
  expect(requests.map((r) => r.kind)).toEqual(['inference', 'summary', 'inference'])
  const before = (begin!.data as { tokensBefore: number }).tokensBefore
  const after = (end!.data as { tokensAfter: number }).tokensAfter
  expect(after).toBeLessThan(before)
  const wire = requests.findLast((r) => r.kind === 'inference')!
  expect(JSON.stringify(wire.messages)).toContain('请继续检查。')
  expect(JSON.stringify(wire.messages)).toContain('禁止重做 BOOK-33。')
  expect(wireInputUpperBound(wire)! + 512).toBeLessThanOrEqual(4096)
})

it('binds an English correction to the original sentence and field within a single user block', async () => {
  const { turn, compact } = await setup({ output: 'The count changed [2].' })
  await turn(
    'The approved sample size is 361 units. Correction: change the approved sample size from 361 units to 248 units.',
  )
  const [summary] = await compact('english-correction')
  expect(summary?.language).toBe('en')
  const [old, next] = summary!.coreQuotes
  expect(next?.supersedes).toBe(old?.source)
  expect(old!.bytes[1]).toBe(next!.bytes[0])
})

it.each([true, false])(
  'checks the typed receipt and byte proof before deterministic elision (valid=%s)',
  async (valid) => {
    const { s, turn, log, compact, requests } = await setup({ tool: 'transient' })
    await turn('检查收据，禁止重做。')
    const [row] = await log.scan({ type: 'tool/result', limit: 1 })
    // The concurrent retention producer persists these fields. The physical receipt and
    // approval on this W0 baseline are created by the normal tool settlement.
    const stamp: ResultStamp = {
      policy: { volatility: 'transient', rereadCost: 'cheap', evidenceFields: ['receipt'] },
      sourceKey: null,
      sourceVersion: null,
      refresh: null,
      observedAt: row!.ts,
      archive: null,
      deps: (await freezeContextHistory(s))!.deps,
      evidence: [{ block: 0, bytes: [0, 15], spanSha: sha256Hex(valid ? 'receipt=BOOK-33' : 'other') }],
    }
    await s.d.log.append([
      s.ev(
        'x/core/tool-retention',
        { sourceEventId: row!.id, stamp, decision: 'protected', spanComplete: true, captureComplete: true },
        { ignorable: true },
      ),
    ])
    s.compaction = new CompactionRunner({
      engine: {
        shouldCompact: () => false,
        compact: async (input) => ({
          kind: 'replacement',
          range: [input.conversation[0]!.seq, row!.seq],
          mode: 'elision',
          text: 'arbitrary plugin text',
        }),
      },
      onCompact: async () => {},
    })
    const [summary] = await compact('cheap')
    expect(requests.filter((r) => r.kind === 'summary')).toHaveLength(0)
    if (!valid) {
      expect(summary).toBeUndefined()
      expect(s.surface().some((n) => n.seq === row!.seq)).toBe(true)
      return
    }
    expect(summary?.coverage.gaps).toContain('deterministic-excerpt')
    expect(summary?.coreQuotes).toContainEqual(
      expect.objectContaining({ bytes: [0, 15], reason: 'protected-evidence' }),
    )
    await turn('请继续。')
    const rendered = JSON.stringify(requests.at(-1)!.messages)
    expect(rendered).toContain('receipt=BOOK-33')
    expect(rendered).not.toMatch(/arbitrary plugin text|noisenoise/)
  },
)

it('recounts a changed wire when a caller supplies the previous bound hash', async () => {
  const fake = fakeProvider([textTurn('ok')])
  const provider: Provider = {
    ...fake,
    count: async (wire) => ({
      source: 'provider',
      boundHash: wire.derivedHash,
      tokens: wire.messages.length * 100,
    }),
  }
  const { session: s } = await openSession({ provider })
  cleanup.push(() => s.close())
  await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'test' }] })
  await s.run({ until: 'turn-end', signal })
  const wire = fake.requests[0]!
  const counted = await attemptProviderCount(s, wire, 10)
  expect(counted.kind).toBe('counted')
  s.preset.budget.preflight = 'count'
  const changed = {
    ...wire,
    messages: [
      ...wire.messages,
      { role: 'user' as const, content: [{ type: 'text' as const, text: 'new replay content' }] },
    ],
  }
  const { event } = await countCalibration(s, changed, 10, counted)
  expect(event?.data).toMatchObject({
    lastPreflight: { tokens: changed.messages.length * 100, source: 'count' },
  })
})

it('retains the source without dispatch when the explicitly requested renderer is unavailable', async () => {
  const { turn, compact, requests } = await setup()
  await turn('请用日语总结既有进展。')
  expect(await compact('language')).toEqual([])
  expect(requests.some((r) => r.kind === 'summary')).toBe(false)
})
