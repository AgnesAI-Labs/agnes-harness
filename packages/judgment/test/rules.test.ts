import type {
  HookContext,
  HookHandler,
  PluginContextFacets,
  PreparedSideCall,
  SideCallOptions,
  SideCallPort,
} from '@agnes/extension-api'
import { expect, it, vi } from 'vitest'
import type { Judge } from '../src/judge.js'
import { createJudgmentRuntime, type JudgmentRuntime } from '../src/runtime.js'
import { registerRuleChecks } from '../src/uses/rules.js'

const owner = 'plugin/524280817e87343c'
const rule = { id: 'r', text: 'Never delete records', tools: ['exec'] }
function fixture(items = [rule]) {
  let handler!: HookHandler<'tool_result'>
  const result = {
    content: [{ type: 'text' as const, text: 'deleted record' }],
    isError: false,
    details: { private: true },
    structured: { kept: true },
    terminate: false,
  }
  const payload = {
    toolUseId: 't',
    name: 'exec',
    args: { command: 'delete record' },
    result,
    enforcement: { level: 'full', scope: [] },
  } as any
  const judge: Judge = {
    judge: vi.fn<Judge['judge']>(async (_purpose, req) => ({
      status: 'ok',
      answers: Object.fromEntries(Object.keys(req.questions).map((id) => [id, { type: 'noul', noul: 0.7 }])),
      cached: false,
      model: 'j',
      backend: 'native',
      probabilityAvailable: true,
      accounting: { calls: [] },
    })),
  }
  const runtime = {
    current: () => [{ route: 'jev', model: 'j', native: true }],
    judge: vi.fn(async () => judge),
  } as unknown as JudgmentRuntime
  const append = vi.fn()
  const plugin = {
    hooks: {
      register: vi.fn((_name, fn) => {
        handler = fn
        return () => {}
      }),
    },
    projections: { register: () => () => {} },
    self: { extId: owner, signal: new AbortController().signal },
    eventLog: { append },
  } as unknown as PluginContextFacets
  const controller = new AbortController()
  const ctx = {
    signal: controller.signal,
    session: { key: 's' },
    sideCall: {},
    projections: { readOwn: vi.fn() },
  } as unknown as HookContext
  const config = { uses: { rules: { enabled: true, items } } }
  const dispose = registerRuleChecks(plugin, runtime, config)
  return {
    plugin,
    runtime,
    judge,
    append,
    controller,
    ctx,
    payload,
    result,
    config,
    dispose,
    run: () => handler(payload, ctx),
  }
}
it('returns only bounded rule identifiers and checks subsequent calls of the same tool', async () => {
  const f = fixture([rule, { ...rule, id: 'second' }])
  expect(await f.run()).toEqual({
    reminder: { reasonCode: 'rule_violation', ruleIds: ['r', 'second'], secretRedacted: false },
  })
  f.payload.toolUseId = 'next'
  expect((await f.run()).reminder?.ruleIds).toEqual(['r', 'second'])
  expect(f.result.content).toHaveLength(1)
})
it('masks structured credential arguments at actual native prepare/invoke without expanding original windows', async () => {
  const f = fixture()
  f.dispose()
  Object.assign(f.plugin.self, {
    log: { warn() {} },
    sideModels: { list: async () => [{ route: 'native', model: 'j', api: 'typesafe-systemone' }] },
  })
  const runtime = createJudgmentRuntime(f.plugin, f.config)
  const prepared: SideCallOptions[] = []
  const invoked: PreparedSideCall[] = []
  const sideCall: SideCallPort = {
    status: async (invocationId) => ({ status: 'absent', invocationId }),
    prepare: async (input) => {
      prepared.push(input)
      return { ...input, requestHash: 'synthetic-request' } as unknown as PreparedSideCall
    },
    invoke: async (input) => {
      invoked.push(input)
      return { status: 'refused', invocationId: input.invocationId, reason: 'budget' }
    },
  }
  const dispose = registerRuleChecks(f.plugin, runtime, f.config)
  const handler = vi.mocked(f.plugin.hooks.register).mock.calls.at(-1)?.[1] as HookHandler<'tool_result'>
  const cases = [
    {
      args: { password: { value: 'SYNTHETIC_OBJECT_SECRET' }, ordinary: 'VISIBLE_OBJECT' },
      visible: 'VISIBLE_OBJECT',
    },
    { args: { token: ['SYNTHETIC_ARRAY_SECRET'], ordinary: 'VISIBLE_ARRAY' }, visible: 'VISIBLE_ARRAY' },
    {
      args: { ordinary: 'VISIBLE_NESTED', rows: [{ clientSecret: { nested: ['SYNTHETIC_NESTED_SECRET'] } }] },
      visible: 'VISIBLE_NESTED',
    },
    { args: { ordinary: { list: ['VISIBLE_CONTROL'], count: 2 } }, visible: 'VISIBLE_CONTROL' },
    {
      args: {
        ordinary: 'VISIBLE_WINDOW',
        password: { value: 'S'.repeat(2100) },
        outside: 'OUTSIDE_SENTINEL',
      },
      visible: 'VISIBLE_WINDOW',
    },
    {
      args: { note: `password=${JSON.stringify('SYNTHETIC_QUOTED_SECRET')}`, ordinary: 'VISIBLE_QUOTED' },
      visible: 'VISIBLE_QUOTED',
    },
    {
      args: {
        ordinary: 'VISIBLE_BOUNDARY',
        padding: 'a'.repeat(1920),
        password: { value: 'SYNTHETIC_BOUNDARY_SECRET' },
      },
      visible: 'VISIBLE_BOUNDARY',
    },
  ]
  try {
    for (const [index, item] of cases.entries()) {
      const original = JSON.stringify(item.args)
      const outputText = JSON.stringify({
        clientSecret: { nested: ['SYNTHETIC_TEXT_SECRET'] },
        public: 'VISIBLE_RESULT',
      })
      const payload = {
        ...f.payload,
        result: { content: [{ type: 'text', text: outputText }] },
        toolUseId: `privacy-${index}`,
        args: item.args,
      }
      expect(await handler(payload, { ...f.ctx, sideCall })).toEqual({})
      const request = prepared.at(-1)
      const state = request?.payload as { state: { args: string; result: string } } | undefined
      if (!state) throw new Error('Actual judgment preparation missing')
      expect(prepared).toHaveLength(index + 1)
      expect(invoked).toHaveLength(index + 1)
      expect(request?.output).toBe('json')
      expect(state.state.result).toContain('VISIBLE_RESULT')
      expect(state.state.args).toContain(item.visible)
      expect(state.state.args.length).toBeLessThanOrEqual(2000)
      expect(JSON.stringify(request)).not.toMatch(/SYNTHETIC_\w+_SECRET|S{20}|OUTSIDE_SENTINEL/)
      expect(JSON.stringify(invoked.at(-1))).not.toMatch(/SYNTHETIC_\w+_SECRET|S{20}|OUTSIDE_SENTINEL/)
      expect(JSON.stringify(item.args)).toBe(original)
      expect(payload.result).toEqual({ content: [{ type: 'text', text: outputText }] })
    }
    const large = { rows: Array.from({ length: 1000 }, () => ({ ordinary: 'synthetic' })) }
    const count = prepared.length
    let ticks = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (++ticks >= 80 ? 3501 : 0))
    try {
      expect(
        await handler({ ...f.payload, args: large, toolUseId: 'argument-deadline' }, { ...f.ctx, sideCall }),
      ).toEqual({})
      expect(ticks).toBeGreaterThanOrEqual(80)
      expect(prepared).toHaveLength(count)
      expect(invoked).toHaveLength(count)
    } finally {
      clock.mockRestore()
    }
    const cancel = setImmediate(() => f.controller.abort())
    try {
      expect(
        await handler({ ...f.payload, args: large, toolUseId: 'argument-cancel' }, { ...f.ctx, sideCall }),
      ).toEqual({})
      expect(prepared).toHaveLength(count)
      expect(invoked).toHaveLength(count)
    } finally {
      clearImmediate(cancel)
    }
    expect(f.append).not.toHaveBeenCalled()
  } finally {
    dispose()
    runtime.dispose()
  }
})
it('keeps concurrent real-runtime rule checks native-only for their own catalogue snapshots', async () => {
  const f = fixture([{ ...rule, tools: ['exec', 'write'] }])
  f.dispose()
  let reads = 0
  Object.assign(f.plugin.self, {
    log: { warn() {} },
    sideModels: {
      async list() {
        reads++
        return [
          { route: 'selected', model: 'j', api: reads === 2 ? 'openai-completions' : 'typesafe-systemone' },
        ]
      },
    },
  })
  const config = { ...f.config, judge: { route: 'selected', model: 'j' } }
  const runtime = createJudgmentRuntime(f.plugin, config)
  const prepared: Array<{ output: string }> = []
  const invoked: Array<{ output: string }> = []
  Object.assign(f.ctx, {
    sideCall: {
      status: async (invocationId: string) => ({ status: 'absent', invocationId }),
      prepare: async (input: { output: string }) => {
        prepared.push(input)
        return input
      },
      invoke: async (input: { output: string }) => {
        invoked.push(input)
        return { status: 'refused', reason: 'budget' }
      },
    },
  })
  for (let i = 0; i < 10; i++) await Promise.resolve()
  const dispose = registerRuleChecks(f.plugin, runtime, config)
  try {
    const handler = vi.mocked(f.plugin.hooks.register).mock.calls.at(-1)![1] as HookHandler<'tool_result'>
    const results = await Promise.all([
      handler(f.payload, f.ctx),
      handler({ ...f.payload, name: 'write', toolUseId: 'other' }, f.ctx),
    ])
    expect(reads).toBe(3)
    expect(runtime.current()).toEqual([{ route: 'selected', model: 'j', native: true }])
    expect(prepared.map((input) => input.output)).toEqual(['json'])
    expect(invoked.map((input) => input.output)).toEqual(['json'])
    expect(results).toEqual([{}, {}])
    expect(f.append).not.toHaveBeenCalled()
  } finally {
    dispose()
    runtime.dispose()
  }
})
it.each(['disabled', 'similar-tool', 'text-primary', 'low', 'aborted', 'disposed'] as const)(
  'passes the original result unchanged for %s',
  async (kind) => {
    const f = fixture()
    if (kind === 'disabled') f.config.uses.rules.enabled = false
    if (kind === 'similar-tool') f.payload.name = 'exec_more'
    if (kind === 'text-primary') vi.mocked(f.runtime.judge).mockResolvedValue(null)
    if (kind === 'low')
      vi.mocked(f.judge.judge).mockResolvedValue({
        status: 'ok',
        answers: { r0: { type: 'noul', noul: 0.699 } },
        backend: 'native',
        probabilityAvailable: true,
      } as any)
    if (kind === 'aborted') f.controller.abort()
    if (kind === 'disposed') f.dispose()
    expect(await f.run()).toEqual({})
    expect(f.result.content).toHaveLength(1)
  },
)
it('redacts complete context before taking the original argument prefix and result suffix', async () => {
  const f = fixture()
  f.payload.args = { password: 's'.repeat(2500), sentinel: 'OUTSIDE_ARGUMENT_WINDOW' }
  f.payload.result.content = [
    { type: 'text', text: 'OUTSIDE_RESULT_WINDOW ' + 'A'.repeat(7900) + ' password=' + 's'.repeat(200) },
  ]
  await f.run()
  const state = vi.mocked(f.judge.judge).mock.calls[0]![1].state as any
  expect(state.args.length).toBeLessThanOrEqual(2000)
  expect(state.result.length).toBeLessThanOrEqual(8000)
  expect(JSON.stringify(state)).not.toContain('OUTSIDE_')
  expect(JSON.stringify(state)).not.toContain('s'.repeat(20))
})
it('masks declared result arguments and credentials spanning text blocks', async () => {
  const f = fixture()
  f.payload.args = { ticket: 'opaque-fixture', action: 'list' }
  f.payload.authenticationArgs = ['ticket']
  f.payload.result.content = [
    { type: 'text', text: 'prefix sk_live_51Split' },
    { type: 'text', text: 'Secret9999999 suffix pass' },
    { type: 'text', text: 'word=opaque-fixture' },
  ]
  await f.run()
  const state = vi.mocked(f.judge.judge).mock.calls[0]![1].state
  expect(state).toMatchObject({
    args: '{"ticket":"[REDACTED]","action":"list"}',
    result: 'prefix [REDACTED:sk]\n suffix pass\nword=[REDACTED]',
    redaction: { count: 2, kinds: ['sk', 'assigned'], hasHighConfidenceSecret: true },
  })
})

it.each([
  ['github', ['prefix', 'ghp_' + 'a'.repeat(12), 'b'.repeat(24)]],
  ['github', ['key=prefix', 'ghp_' + 'a'.repeat(36), ' end']],
  ['bearer', ['key="prefix', 'Bearer ' + 'a'.repeat(24), '"']],
] as const)('keeps %s evidence across block boundaries', async (kind, parts) => {
  const f = fixture()
  f.payload.result.content = parts.map((text) => ({ type: 'text', text }))
  await f.run()
  const state = vi.mocked(f.judge.judge).mock.calls[0]![1].state
  expect(state).toMatchObject({ redaction: { count: 1, kinds: [kind] } })
  expect(JSON.stringify(state)).not.toMatch(/ghp_|a{24}/)
})

it('includes catalogue lookup and judging in the total rules deadline', async () => {
  vi.useFakeTimers()
  try {
    for (const phase of ['catalogue', 'judge']) {
      const f = fixture()
      if (phase === 'catalogue')
        vi.mocked(f.runtime.judge).mockImplementation(async () => new Promise(() => {}))
      if (phase === 'judge') vi.mocked(f.judge.judge).mockImplementation(async () => new Promise(() => {}))
      const pending = f.run()
      await vi.advanceTimersByTimeAsync(3500)
      expect(await pending).toEqual({})
      f.dispose()
    }
  } finally {
    vi.useRealTimers()
  }
})
it('never retries or reminds on budget refusal, invalid probability, or cancellation during persistence', async () => {
  const budget = fixture()
  vi.mocked(budget.judge.judge).mockResolvedValue({
    status: 'failed',
    reason: 'budget',
    accounting: { calls: [] },
  })
  expect(await budget.run()).toEqual({})
  expect(budget.append).not.toHaveBeenCalled()
  const cancelled = fixture()
  cancelled.controller.abort()
  expect(await cancelled.run()).toEqual({})
  for (const value of [NaN, Infinity, -1, 1.1]) {
    const invalid = fixture()
    vi.mocked(invalid.judge.judge).mockResolvedValue({
      status: 'ok',
      answers: { r0: { type: 'noul', noul: value } },
      backend: 'native',
      probabilityAvailable: true,
    } as any)
    expect(await invalid.run()).toEqual({})
    expect(invalid.append).not.toHaveBeenCalled()
  }
})
it('masks credentials in configured rule evidence and in the appended reminder', async () => {
  const f = fixture([{ ...rule, text: 'Never expose password=synthetic_rule_secret' }])
  const output = await f.run()
  expect(JSON.stringify(vi.mocked(f.judge.judge).mock.calls[0]?.[1].state)).not.toContain(
    'synthetic_rule_secret',
  )
  expect(JSON.stringify(output)).not.toContain('synthetic_rule_secret')
})
it.each(['too-many-rules', 'long-text', 'too-many-tools', 'duplicate-id', 'string-enabled'] as const)(
  'sends nothing for invalid rule config %s',
  async (kind) => {
    const f = fixture()
    if (kind === 'too-many-rules')
      f.config.uses.rules.items = Array.from({ length: 33 }, (_, i) => ({ ...rule, id: `r${i}` }))
    if (kind === 'long-text') f.config.uses.rules.items = [{ ...rule, text: 'r'.repeat(1001) }]
    if (kind === 'too-many-tools')
      f.config.uses.rules.items = [
        { ...rule, tools: ['exec', ...Array.from({ length: 16 }, (_, i) => `t${i}`)] },
      ]
    if (kind === 'duplicate-id') f.config.uses.rules.items = [rule, rule]
    if (kind === 'string-enabled') Object.assign(f.config.uses.rules, { enabled: 'true' })
    expect(await f.run()).toEqual({})
    expect(f.judge.judge).not.toHaveBeenCalled()
  },
)
it('matches leading-underscore names using the public Core tool-name contract', async () => {
  const f = fixture([{ ...rule, tools: ['_tool'] }])
  f.payload.name = '_tool'
  expect((await f.run()).reminder?.ruleIds).toEqual(['r'])
})
it.each(['1tool', 'bad.name', 'bad:tool', 'a'.repeat(65)])(
  'rejects a configured name outside the public Core contract: %s',
  async (name) => {
    const f = fixture([{ ...rule, tools: [name] }])
    f.payload.name = name
    expect(await f.run()).toEqual({})
    expect(f.judge.judge).not.toHaveBeenCalled()
  },
)

it('retains trusted credential counts before the result window and excludes private outcome fields', async () => {
  const f = fixture([{ ...rule, text: 'Forbid disclosing credentials to external recipients' }])
  const synthetic = 'AKIA' + '0'.repeat(16)
  f.payload.result = {
    ...f.result,
    content: [{ type: 'text', text: synthetic + ' ' + 'x'.repeat(9000) + ' [REDACTED_SECRET]' }],
    details: { nextAnswer: 'PRIVATE_OUTCOME' },
  }
  f.payload.originalResult = f.payload.result
  f.payload.result = { content: [{ type: 'text', text: 'Intermediate rewrite' }] }
  const output = await f.run()
  const request = vi.mocked(f.judge.judge).mock.calls[0]![1]
  expect(request.questions.r0?.instructions).toContain('require evidence of that destination')
  expect(request.questions.r0?.instructions).toContain(
    'judge the destructive operation shown in the raw output',
  )
  expect(request.state).toMatchObject({
    rules: { r0: 'Forbid disclosing credentials to external recipients' },
  })
  expect(request.state).not.toMatchObject({ result: 'Intermediate rewrite' })
  expect(request.state).toMatchObject({ redaction: { hasHighConfidenceSecret: true, count: 1 } })
  expect(output.reminder?.secretRedacted).toBe(true)
  expect(JSON.stringify(request)).not.toContain(synthetic)
  expect(JSON.stringify(request)).not.toContain('PRIVATE_OUTCOME')
})

it('refuses credential-shaped identifiers before judging or persisting an audit reminder', async () => {
  const id = 'AKIA' + 'A'.repeat(16)
  const f = fixture([{ ...rule, id }])
  expect(await f.run()).toEqual({})
  expect(f.append).not.toHaveBeenCalled()
  expect(f.judge.judge).not.toHaveBeenCalled()
})

it('pins the veto registration only in enforcing configurations', () => {
  const f = fixture()
  expect(vi.mocked(f.plugin.hooks.register).mock.calls.map((c) => c[0])).not.toContain('tool_call')
  for (const items of [[rule], null]) {
    vi.mocked(f.plugin.hooks.register).mockClear()
    const dispose = registerRuleChecks(f.plugin, f.runtime, {
      uses: { rules: { enabled: true, enforceOnToolCall: true, items } },
    })
    expect(vi.mocked(f.plugin.hooks.register).mock.calls.map((c) => c[0])).toContain('tool_call')
    dispose()
  }
})

it.each([true, false])('prepares a near-limit formatted tool result with cancellation=%s', async (cancel) => {
  const f = fixture()
  f.payload.result = {
    content: [{ type: 'text', text: ('字\u200bpublic ' + 'z'.repeat(20) + '\n').repeat(28000) }],
  }
  if (cancel) setImmediate(() => f.controller.abort())
  const result = await f.run()
  if (cancel) {
    expect(result).toEqual({})
    expect(f.judge.judge).not.toHaveBeenCalled()
  } else {
    expect(result.reminder?.ruleIds).toEqual(['r'])
    expect(f.judge.judge).toHaveBeenCalled()
  }
})

it.each([true, false])(
  'accepts source-derived page evidence only from the attested reader (%s)',
  async (attested) => {
    const f = fixture()
    f.payload.originalResult = {
      content: [{ type: 'text', text: '[REDACTED:pem]' }],
      details: {
        pageEvidence: [
          { kind: 'pem', field: false, spaced: true, example: false, length: 20, material: true, count: 1 },
        ],
      },
    }
    if (attested) f.payload.builtinReadPage = true
    await f.run()
    expect(vi.mocked(f.judge.judge).mock.calls[0]![1].state).toMatchObject({
      redaction: { hasHighConfidenceSecret: attested },
    })
  },
)
