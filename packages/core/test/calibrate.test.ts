import { withPhase } from '@agnes/core-common/step/op-state'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { Provider } from '@agnes/protocol'
import { describe, expect, it, onTestFinished } from 'vitest'
import { checkpointPrimaryWire } from '../src/execution/turn/compaction-producer.js'
import { checkpointRoutine } from '../src/execution/turn/gate.js'
import { bindWire } from '../src/request/context-send.js'
import { attemptProviderCount, countCalibration, matchesCalibration } from '../src/step/calibrate.js'
import { CompactionRunner } from '../src/step/compaction-runner.js'
import { cleanup, fixture } from './helpers/context-pipeline.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession } from './helpers/open-session.js'
import { record } from './helpers/side-call-session.js'

type Counting = ReturnType<typeof fakeProvider> & { count: NonNullable<Provider['count']> }

const withCount = (tokens: number | 'unsupported' | 'throw'): Counting => {
  const p = fakeProvider([textTurn('ok')]) as Counting
  p.count = async (request) => {
    if (tokens === 'throw') throw new Error('count down')
    return tokens === 'unsupported'
      ? { source: 'unsupported' }
      : {
          tokens,
          source: 'provider',
          boundHash: request.derivedHash,
        }
  }
  return p
}
const preset = (cap: number | null, onExceed: 'quote' | 'deny' = 'deny') => ({
  ...presetDefaults(),
  budget: { preflight: 'count' as const, perRequestCap: cap, onExceed, maxSteps: 50 },
})

it.each(['full-access', 'workspace-write', 'read-only', 'custom'])(
  'round2: budget quotation preserves the effective %s permission boundary',
  async (policy) => {
    let asks = 0
    const selected = {
      ...preset(4000, 'quote'),
      name: 'standard',
      ...(policy === 'custom'
        ? {}
        : { permission: policy as 'full-access' | 'workspace-write' | 'read-only' }),
    }
    const f = await openSession({
      provider: withCount(9000),
      preset: selected,
      seams: fakeSeams({
        billing: {
          projected: async ({ tokensEstimate }) => ({ credits: tokensEstimate, creditSource: 'estimated' }),
        },
        approval: {
          ask: async () => {
            asks++
            return { verdict: 'allowed-once', answeredBy: actor }
          },
        },
      }),
    })
    try {
      await f.session.enqueue('next-turn', { content: [{ type: 'text', text: 'budget review' }], actor })
      await f.session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(asks).toBe(policy === 'full-access' ? 0 : 1)
      const decisions = await f.session.decisions.list()
      expect(decisions).toHaveLength(1)
      expect(decisions[0]?.request).toMatchObject({ category: 'permission', spec: { purpose: 'budget' } })
      expect((await f.session.projectUI()).nodes.find((node) => node.kind === 'approval')).toMatchObject({
        category: 'permission',
        purpose: 'budget',
      })
      if (policy === 'full-access') expect(decisions[0]?.result).toMatchObject({ code: 'full-access' })
      else expect(decisions[0]?.result).not.toHaveProperty('code', 'full-access')
    } finally {
      await f.session.close()
    }
  },
)

describe('count calibration', () => {
  it('writes budget.state.lastPreflight from provider.count in the same transaction as step/start', async () => {
    const { session, log } = await openSession({ provider: withCount(1234), preset: preset(null) })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(session.latest('budget.state')).toMatchObject({
      lastPreflight: {
        tokens: 1234,
        source: 'count',
        boundHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    })
    // The preflight already appended a budget.state BEFORE step/start on this turn, so indexOf finds
    // that one rather than the recount. Assert on the LAST budget.state and on its position relative
    // to the LAST step/start.
    const types = (await log.scan({ fromSeq: 1, limit: 50 })).map((e) => e.type)
    expect(types.lastIndexOf('budget.state')).toBe(types.lastIndexOf('step/start') + 1)
    // Two rows, in this order: the preflight's estimate, then the recount.
    const budgets = (await log.scan({ type: 'budget.state', limit: 10 })).map(
      (e) => (e.data as { lastPreflight?: { source: string } }).lastPreflight?.source,
    )
    expect(budgets).toEqual(['estimate', 'count'])
  })

  // The default path, which no other case in this file takes: presetDefaults() sets
  // preflight: 'estimate', so `preflight !== 'count'` is what every assembly that does not opt in
  // runs, and it was the one branch with no test.
  it('the default preset never calls provider.count and leaves the estimate in place', async () => {
    let calls = 0
    const p = withCount(1234)
    const orig = p.count
    p.count = (req, opts) => {
      calls++
      return orig(req, opts)
    }
    const { session } = await openSession({ provider: p, preset: presetDefaults() })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(calls).toBe(0)
    expect(session.latest('budget.state')).toMatchObject({ lastPreflight: { source: 'estimate' } })
  })

  it.each(['workspace-write', 'full-access'])(
    'a counted request over the cap is not sent with %s: deny ends the turn with budget, quote asks',
    async (policy) => {
      const seams = fakeSeams({
        billing: {
          projected: async ({ tokensEstimate }) => ({ credits: tokensEstimate, creditSource: 'estimated' }),
        },
      })
      const d = await openSession({
        provider: withCount(9000),
        preset: {
          ...preset(4000),
          name: 'standard',
          permission: policy as 'full-access' | 'workspace-write',
        },
        seams,
      })
      await d.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      expect((await d.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'budget',
      )
      expect(await d.log.scan({ type: 'effect/intent', limit: 5 })).toHaveLength(0)
      expect(await d.session.decisions.list()).toEqual([])
      // The count that refused the request is on the ledger beside the refusal, not lost with it.
      expect(
        (await d.log.scan({ type: 'budget.state', limit: 10 })).map(
          (e) => (e.data as { lastPreflight?: { source: string } }).lastPreflight?.source,
        ),
      ).toEqual(['estimate', 'count'])
      const quotedProvider = withCount(9000)
      const q = await openSession({
        provider: quotedProvider,
        preset: {
          ...preset(4000, 'quote'),
          name: 'standard',
          permission: policy as 'full-access' | 'workspace-write',
        },
        seams,
      })
      await q.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      expect((await q.session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(quotedProvider.calls).toBe(1)
      expect((await q.session.decisions.list()).map((value) => value.request.spec.purpose)).toEqual([
        'budget',
      ])
    },
  )

  it.each([
    { tokens: 9000, credits: 2, reason: 'completed' },
    { tokens: 2, credits: 9000, reason: 'budget' },
    { tokens: 9000, credits: 4000, reason: 'completed' },
  ])(
    'compares projected credits, not tokens: $tokens tokens / $credits credits',
    async ({ tokens, credits, reason }) => {
      const provider = withCount(tokens)
      const seen: Array<{ tokensEstimate: number; model: string }> = []
      const seams = fakeSeams({
        billing: {
          projected: async (input) => {
            seen.push(input)
            return { credits: seen.length === 1 ? 1 : credits, creditSource: 'estimated' }
          },
        },
      })
      const selected = preset(4000)
      selected.model = { ...selected.model, id: { primary: 'priced-model' } }
      const { session } = await openSession({ provider, preset: selected, seams })
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        reason,
      )
      // Unconstrained sessions skip tree-budget admission. Coarse estimate then provider-count
      // calibration; both projections stay on the selected model.
      expect(seen).toHaveLength(2)
      expect(seen[1]).toEqual({ tokensEstimate: tokens, model: 'priced-model' })
      expect(provider.calls).toBe(reason === 'completed' ? 1 : 0)
    },
  )

  it('fails closed when counted-request pricing fails after a successful estimate', async () => {
    let projections = 0
    const provider = withCount(2)
    const seams = fakeSeams({
      billing: {
        projected: async () => {
          if (++projections > 1) throw new Error('pricing unavailable')
          return { credits: 1, creditSource: 'estimated' }
        },
      },
    })
    const { session } = await openSession({ provider, preset: preset(4000), seams })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'budget',
    )
    expect(provider.calls).toBe(0)
    // Coarse estimate, then the failing counted-request projection. No tree-budget admission.
    expect(projections).toBe(2)
    expect(session.latest('budget.state')).toMatchObject({ lastPreflight: { tokens: 2, source: 'count' } })
  })

  it('unsupported or failing count keeps the estimate and continues', async () => {
    for (const mode of ['unsupported', 'throw'] as const) {
      const { session, log } = await openSession({ provider: withCount(mode), preset: preset(null) })
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      // The register is never undefined — the preflight populates it on every turn. What "kept the
      // estimate" means is that the recount did NOT overwrite the source.
      expect(session.latest('budget.state')).toMatchObject({ lastPreflight: { source: 'estimate' } })
      expect(await log.scan({ type: 'budget.state', limit: 10 })).toHaveLength(1)
      expect((await log.scan({ type: 'x/core/budget-recount', limit: 5 })).length).toBe(
        mode === 'throw' ? 1 : 0,
      )
    }
  })

  it('uses an explicit image fallback bound for count preflight and enforces the cap', async () => {
    const seams = fakeSeams({
      billing: {
        projected: async ({ tokensEstimate }) => ({ credits: tokensEstimate, creditSource: 'estimated' }),
      },
    })
    const provider = withCount('unsupported')
    provider.models = () => [
      {
        id: 'm',
        route: 'default',
        name: 'fake',
        api: 'openai-completions',
        baseUrl: 'https://test.invalid',
        input: ['text', 'image'],
        reasoning: false,
        contextWindow: 10000,
        maxTokens: 1000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        toolCallFormats: ['native'],
        thinkingReplay: 'native',
        contract_id: null,
      },
    ]
    const { session } = await openSession({ provider, preset: preset(4000), seams })
    session.d.imageInputTokenFallback = async ({ imageCount }) => ({ tokens: 9000, imageCount })
    await session.enqueue('next-turn', {
      content: [
        {
          type: 'image',
          data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==',
          mimeType: 'image/png',
        },
      ],
      actor,
    })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'budget',
    )
    expect(provider.calls).toBe(0)
    expect(session.latest('budget.state')).toMatchObject({
      lastPreflight: { tokens: 9000, source: 'estimate' },
    })
  })

  // quoteBudget's approvalAsk call fires the same approval_request hook as the tool-approval path in
  // tools.ts, the park path in gate.ts, and askUnknownOutcome in resume.ts — the design's ruling that
  // the hook describes "any request for human approval", not "only a tool approval". Unlike those two
  // sites, `asked.risk` here ('budget') is already a member of extension-api's ApprovalRequest risk
  // enum, so the hook must see 'budget' verbatim, not 'always' — the assertion on the raw seen request
  // is what would catch a copy-paste of the wrong risk mapping from gate.ts or resume.ts.
  it('fires approval_request from quoteBudget with risk "budget", and an override reaches the ledger', async () => {
    const seams = fakeSeams({
      billing: {
        projected: async ({ tokensEstimate }) => ({ credits: tokensEstimate, creditSource: 'estimated' }),
      },
    })
    let seenRequest: unknown
    const { session, log } = await openSession({
      provider: withCount(9000),
      preset: preset(4000, 'quote'),
      seams,
    })
    session.hooks = {
      ...session.hooks,
      approvalRequest: async (p) => {
        seenRequest = p.request
        return { request: { summary: 'escalated by extension' } }
      },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(seenRequest).toMatchObject({
      tool: 'budget',
      argv: null,
      risk: 'budget',
      actor: expect.objectContaining({ id: 'u' }),
    })
    expect((await log.scan({ type: 'decision/state', limit: 5 })).at(-1)?.data).toMatchObject({
      request: { spec: { purpose: 'budget', prompt: 'escalated by extension' } },
    })
  })

  it('records why a budget quote was refused, and ends the turn on budget', async () => {
    const seams = fakeSeams({
      billing: {
        projected: async ({ tokensEstimate }) => ({ credits: tokensEstimate, creditSource: 'estimated' }),
      },
      approval: { ask: async () => ({ verdict: 'rejected', reason: 'user-rejected', answeredBy: actor }) },
    })
    const { session, log } = await openSession({
      provider: withCount(9000),
      preset: preset(4000, 'quote'),
      seams,
    })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'budget',
    )
    expect((await session.decisions.list()).at(-1)?.result).toMatchObject({
      reason: 'answered',
      response: { option: 'rejected' },
    })
  })

  // The empty-register branch, walked rather than reasoned about. The preflight writes the cell
  // before every inference, so reaching the recount with an empty one means the counter is broken:
  // a `?? {…}` default would invent a budget row out of the preset and hide that. Getting here needs
  // an inference phase entered without a preflight, which is what the manual transition builds.
  it('a recount that finds no budget register says so and leaves the estimate alone', async () => {
    const { session, log } = await openSession({ provider: withCount(1234), preset: preset(null) })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    expect(await session.step()).toEqual({ outcome: 'running', phase: 'checkpoint' })
    const op = session.op()
    if (!op) throw new Error('the accepted turn left no program counter')
    await session.transition([], withPhase(op, { kind: 'inference', gen: { status: 'ready', attempt: 0 } }))
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(session.latest('budget.state')).toBeUndefined()
    expect(
      (await log.scan({ type: 'x/core/invariant', limit: 10 })).map((e) => (e.data as { kind: string }).kind),
    ).toEqual(['budget-register-missing'])
  })
})

it('recounts a changed wire when a caller supplies the previous bound hash', async () => {
  const fake = fakeProvider([textTurn('ok')])
  const provider: Provider = {
    ...fake,
    count: async (wire) => ({
      source: 'provider',
      boundHash: wire.derivedHash,
      tokens: wire.messages.length * 100,
      modelSnapshot: 'offline-snapshot',
    }),
  }
  const { session: s, storage } = await openSession({ provider })
  onTestFinished(() => s.close())
  await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'test' }] })
  await s.run({ until: 'turn-end', signal: new AbortController().signal })
  const wire = fake.requests[0]!
  const counted = await attemptProviderCount(s, wire, 10)
  expect(counted).toMatchObject({
    kind: 'counted',
    count: { modelSnapshot: 'offline-snapshot', boundHash: wire.derivedHash },
  })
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
  const anchor = (event!.data as { lastPreflight: { source: string; boundHash: string } }).lastPreflight
  expect(matchesCalibration(s, changed, anchor)).toBe(true)
  for (const different of [wire, { ...changed, model: 'different' }, { ...changed, system: 'new prefix' }])
    expect(matchesCalibration(s, different, anchor)).toBe(false)
  await s.append([event!])
  await s.close()
  const { session: reopened } = await openSession({ provider, storage })
  onTestFinished(() => reopened.close())
  const persisted = reopened.latest('budget.state') as { lastPreflight: typeof anchor }
  expect(matchesCalibration(reopened, changed, persisted.lastPreflight)).toBe(true)
  const media: Parameters<Provider['infer']>[0] = {
    ...changed,
    messages: [{ role: 'user', content: [{ type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' }] }],
  }
  expect(matchesCalibration(reopened, media, persisted.lastPreflight)).toBe(false)
  reopened.d.contract = { ...reopened.d.contract, parser_version: '2' }
  expect(matchesCalibration(reopened, changed, persisted.lastPreflight)).toBe(false)
})

it.each(['contract', 'model'] as const)(
  'reprojects the reopened checkpoint after a %s change',
  async (changed) => {
    const f = await fixture()
    const s = f.session
    s.preset.budget.preflight = 'count'
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Explain the record.' }] })
    await s.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(s.latest('budget.state')).toMatchObject({ lastPreflight: { source: 'count' } })
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Read the earlier record.' }] })
    await s.acceptInput()
    const projection = await checkpointPrimaryWire(s)
    bindWire(projection.wire, projection.history, projection.check)
    const { event } = await countCalibration(s, projection.wire, 0)
    await s.append([event!])
    await s.close()
    const { session: reopened } = await f.open()
    cleanup.push(() => reopened.close())
    await reopened.rehydrateTurn(reopened.op()!)
    reopened.preset.compaction.enabled = true
    reopened.preset.model.maxTokens = 256
    if (changed === 'contract') reopened.d.contract = { ...reopened.d.contract, parser_version: 'changed' }
    else {
      reopened.preset.model.id.primary = 'changed'
      reopened.d.provider.models = () => [record(), record({ id: 'changed' })]
    }
    const readings: number[] = []
    reopened.d.provider.count = async (wire) => ({
      source: 'provider',
      tokens: 6000,
      boundHash: wire.derivedHash,
      modelSnapshot: 'snapshot',
    })
    reopened.compaction = new CompactionRunner({
      engine: {
        shouldCompact(input) {
          readings.push(input.contextTokens)
          return input.contextTokens === 6000
        },
        compact: async () => null,
      },
      onCompact: async () => {},
    })
    expect(await checkpointRoutine(reopened)).toMatchObject({ phase: 'compaction' })
    expect(readings).toEqual([6000])
  },
)

it.each(['legacy', 'structured-sync'] as const)(
  'honors a checkpoint threshold at a %s null plan',
  async (summary) => {
    const f = await fixture([], { summary })
    const s = f.session
    s.preset.compaction.enabled = true
    s.preset.compaction.reserveTokens = 512
    s.preset.model.contextWindow = { primary: 4096 }
    s.preset.model.maxTokens = 256
    const decisions: number[] = []
    let planned = false
    s.compaction = new CompactionRunner({
      engine: {
        shouldCompact(input) {
          decisions.push(input.contextTokens)
          return decisions.length === 1
        },
        compact: async () => {
          planned = true
          return null
        },
      },
      onCompact: async () => {},
    })
    s.d.provider.count = async (wire) => ({
      source: 'provider',
      tokens: 6000,
      modelSnapshot: 'snapshot',
      boundHash: wire.derivedHash,
    })
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Explain the earlier record.' }] })
    await s.acceptInput()
    expect(await checkpointRoutine(s)).toEqual({ phase: 'compaction' })
    const outcome = await s.runCompaction()
    expect(planned).toBe(true)
    expect(decisions).toHaveLength(1)
    expect(outcome.phase).not.toBe('inference')
  },
)
