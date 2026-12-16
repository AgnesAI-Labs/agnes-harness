import { platformFacts } from '@agnes/core-effects/effects/platform-facts'
import { withResultHookRetention } from '@agnes/core-effects/effects/tool-dispatch'
import { boundTyped, type RetentionAttempt } from '@agnes/core-effects/effects/tool-result'
import type { HookContext, HookHandler } from '@agnes/extension-api'
import { unavailableProjections } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import { HookBlockedError } from '../src/hooks/block.js'
import { HOOK_UNHANDLED, HookEngine } from '../src/hooks/engine.js'
import { type SessionHookInputs, SessionHookPort } from '../src/hooks/port.js'
import { createLoopContext } from '../src/loop/ports.js'
import { deriveRequest } from '../src/request/derive.js'
import { createEnvelopeCache } from '../src/request/envelope-cache.js'
import { isLedgerRequest } from '../src/request/mint.js'
import { fixture } from './helpers/context-pipeline.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const platform = platformFacts(fakeSeams().platform)
const meta = { source: 'agnes/test', trust: 'trusted' as const }
const ctx = (): HookContext => ({
  session: { key: 's', lane: 'main', workspaceRoot: '/workspace' },
  projections: unavailableProjections,
  replayed: false,
  signal: new AbortController().signal,
  lease: { expiresAt: '2099-01-01T00:00:00Z', scope: {}, budget: { remaining: 10 } },
  log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
  platform,
})
const setup = (
  overrides: Partial<SessionHookInputs> = {},
  diag: ConstructorParameters<typeof HookEngine>[0]['diag'] = () => undefined,
) => {
  const engine = new HookEngine({ diag, onFailure: () => undefined, platform })
  const overflow: unknown[] = []
  const ignoredPlans: unknown[] = []
  const port = new SessionHookPort(engine, {
    context: ctx,
    budget: () => ({ remaining: 17, cap: 20 }),
    surface: () => [{ seq: 3, type: 'user/message' }],
    surfaceDigest: () => ({ nodes: 1, tokensEstimate: 123 }),
    verifierTier: () => 2,
    contextOverflow: (value) => {
      overflow.push(value)
    },
    compactPlanIgnored: (value) => {
      ignoredPlans.push(value)
    },
    ...overrides,
  })
  return { engine, port, overflow, ignoredPlans }
}
const make = () =>
  deriveRequest({
    kind: 'turn',
    merged: { tools: [], sections: [], runtimeContext: {}, conflicts: [] },
    surface: [],
    disclosed: [],
    model: { slot: 'primary', route: 'local', model: 'm' },
    contract: { contract_id: 'agnes-model-contract@0', parser_version: '1' },
    nonce: 'a'.repeat(32),
    envelopeCache: createEnvelopeCache(),
    envelopeNonceFor: () => undefined,
  })
const tool = {
  toolUseId: 't',
  name: 'read',
  args: { path: 'a' },
  actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
  taint: false,
  resolvedPolicy: {
    isReadOnly: true,
    isDestructive: false,
    replay: 'safe' as const,
    requiresApproval: 'never' as const,
    approvalScopes: [],
    policyVersion: 'static-v1',
  },
  executionDomain: 'workspace' as const,
  definitionFingerprint: 'a'.repeat(64),
  policyHash: 'b'.repeat(64),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe' as const,
    costHint: undefined,
    deferLoading: undefined,
    requiresApproval: undefined,
  },
}

it('abandons a stopping-only signal and ignores a late continue', async () => {
  const controller = new AbortController()
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let finish!: (value: { action: 'continue'; note: string }) => void
  const pending = new Promise<{ action: 'continue'; note: string }>((resolve) => {
    finish = resolve
  })
  const f = setup({ turnStoppingScope: (run) => run(controller.signal) })
  let hookSignal: AbortSignal | undefined
  f.engine.on(
    'turn_stopping',
    (_p, ctx) => {
      hookSignal = ctx.signal
      entered()
      return pending
    },
    meta,
  )
  const result = f.port.turnStopping({ turn: 1, step: 1, proposedReason: 'completed' })
  await started
  controller.abort()
  const aborted = hookSignal?.aborted
  finish({ action: 'continue', note: 'late work' })
  expect(await result).toEqual({ action: 'stop' })
  expect(aborted).toBe(true)
})

it.each(['verifier', 'hook', 'loop', 'parent'] as const)(
  'withholds a historical result revoked at the %s boundary',
  async (boundary) => {
    const seen: string[] = []
    const { session, log, revoke } = await fixture([textTurn('ready')], {
      assembly: boundary === 'parent' ? 'legacy' : 'layered',
      summary: 'legacy',
      tool: readTool(async () => ({ content: [{ type: 'text', text: 'private history' }] })),
    })
    const { engine, port } = setup()
    session.hooks = port
    let entered!: () => void, release!: () => void
    const stopped = new Promise<void>((r) => {
      entered = r
    })
    const wait = new Promise<void>((r) => {
      release = r
    })
    const pause = async () => {
      entered()
      await wait
    }
    if (boundary === 'verifier') {
      const verify = session.d.runtime.verify.bind(session.d.runtime)
      vi.spyOn(session.d.runtime, 'verify').mockImplementation(async (...args) => {
        if (args[0] === 'tool') await pause()
        return verify(...args)
      })
    }
    for (const receiver of ['one', 'two']) {
      engine.on(
        'tool_result',
        async (p) => {
          if (JSON.stringify(p.result).includes('private history')) seen.push('hook-' + receiver)
          if (boundary === 'hook' && receiver === 'one') await pause()
          return {}
        },
        meta,
      )
      session.loopEvents.on('after_tool_result', async (p) => {
        if (JSON.stringify(p.result).includes('private history')) seen.push('loop-' + receiver)
        if (boundary === 'loop' && receiver === 'one') await pause()
        return {}
      })
    }
    if (boundary === 'parent') {
      const parent = readTool(async (_, ctx) => {
        const value = await ctx.tools.invoke('read', {}, { signal: ctx.signal })
        if (JSON.stringify(value).includes('private history')) seen.push('parent')
        return { content: [] }
      }) as import('@agnes/extension-api').ToolDef
      session.d.registry.add({ ...parent, name: 'parent' }, { source: 'fixture/parent', trust: 'builtin' })
      const append = log.append.bind(log)
      vi.spyOn(log, 'append').mockImplementation(async (rows, opts) => {
        const ack = await append(rows, opts)
        if (rows.some((r) => r.type === 'tool/result' && JSON.stringify(r.data).includes('private history')))
          await pause()
        return ack
      })
    }
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Read history.' }] })
    await session.acceptInput()
    const ctx = await createLoopContext(session)
    const chooseFrom = await ctx.prepareRequest()
    const signal = new AbortController().signal
    await ctx.model.complete(chooseFrom, signal)
    const pending = ctx.tools.execute(
      { name: boundary === 'parent' ? 'parent' : 'read', args: {}, invocationId: 'receipt' },
      signal,
      { chooseFrom },
    )
    await stopped
    revoke()
    release()
    const response = await pending
    expect(JSON.stringify(response)).not.toContain('private history')
    const allowed = ['hook-one', 'hook-two', 'loop-one', 'loop-two']
    expect(seen).toEqual(allowed.slice(0, { verifier: 0, hook: 1, loop: 3, parent: 4 }[boundary]))
    expect(await log.scan({ type: 'effect/settled', limit: 4 })).toHaveLength(boundary === 'parent' ? 3 : 2)
  },
)
describe('SessionHookPort', () => {
  it('completes a turn after a context timeout and persists its diagnostic, then recovers on refresh', async () => {
    vi.useFakeTimers()
    try {
      const { session, log } = await openSession({ provider: fakeProvider([textTurn('done')]) })
      const { engine, port } = setup({}, (name, data) => session.diag(name, data))
      let hang = true
      engine.on(
        'context',
        async () => {
          if (hang) await new Promise(() => {})
          return { additionalContext: 'recovered' }
        },
        meta,
      )
      session.hooks = port
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
      const running = session.run({ until: 'turn-end', signal: new AbortController().signal })
      await vi.advanceTimersByTimeAsync(1501)
      expect((await running).reason).toBe('completed')
      expect((await log.scan({ type: 'x/core/hook-failed', limit: 10 })).map((e) => e.data)).toEqual([
        { event: 'context', source: 'agnes/test', message: 'hook execution failed', failure: 'timeout' },
      ])
      hang = false
      expect(await port.refreshContext([])).toMatchObject({ additionalContext: 'recovered' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('preserves deliberate blocked context policy decisions', async () => {
    const { engine, port } = setup()
    engine.on(
      'context',
      () => {
        throw new HookBlockedError('policy denied')
      },
      {
        source: 'agnes/prompt',
        trust: 'builtin',
        contextBlocking: true,
      },
    )
    await expect(port.context([])).rejects.toThrow('policy denied')
  })
  it('keeps no-extension defaults and the original minted request', async () => {
    const { port } = setup(),
      request = make()
    await expect(port.beforeStep({ turn: 1, step: 1, depth: 0 })).resolves.toEqual({})
    await expect(port.toolCall(tool)).resolves.toEqual({ allow: true })
    await expect(port.turnStopping({ turn: 1, step: 1, proposedReason: 'completed' })).resolves.toEqual({
      action: 'stop',
    })
    await expect(port.context([])).resolves.toEqual({
      sections: [],
      additionalContext: '',
      untrustedContext: '',
    })
    const existing = [{ id: 'additional-context', order: 199, text: 'existing', source: 'caller' }]
    await expect(port.context(existing)).resolves.toEqual({
      sections: [],
      additionalContext: '',
      untrustedContext: '',
    })
    expect(await port.beforeRequest(request, 'primary', 0)).toBe(request)
  })

  it('adapts before_compact waterfall plans and the compact observation', async () => {
    const { engine, port } = setup()
    const plan = {
      keepFromSeq: 3,
      summarizeRange: [1, 2] as [number, number],
      prompts: { system: 'S', history: 'H' },
      maxTokens: 100,
      details: { readFiles: [], modifiedFiles: [] },
    }
    const seen: unknown[] = []
    engine.on('before_compact', () => plan, meta)
    engine.on(
      'compact',
      (payload) => {
        seen.push(payload)
      },
      meta,
    )
    const payload = {
      contextTokens: 90,
      contextWindow: 100,
      reserveTokens: 10,
      reason: 'threshold' as const,
      getSurface: () => [{ seq: 1, type: 'user/message' as const }],
    }
    await expect(port.beforeCompact(payload)).resolves.toEqual({ kind: 'handled', plan })
    await port.compact({ replaceSeq: 8, range: [1, 2], tokensBefore: 90, tokensAfter: 20 })
    expect(seen).toEqual([{ replaceSeq: 8, range: [1, 2], tokensBefore: 90, tokensAfter: 20 }])
  })

  it('distinguishes no before_compact handler, all-null opt-out, one plan, and multiple plans', async () => {
    const payload = {
      contextTokens: 90,
      contextWindow: 100,
      reserveTokens: 10,
      reason: 'threshold' as const,
      getSurface: () => [{ seq: 1, type: 'user/message' as const }],
    }
    const empty = setup()
    await expect(empty.port.beforeCompact(payload)).resolves.toEqual({ kind: 'unhandled' })

    const dynamicSkip = setup()
    dynamicSkip.engine.on('before_compact', () => HOOK_UNHANDLED as never, meta)
    await expect(dynamicSkip.port.beforeCompact(payload)).resolves.toEqual({ kind: 'unhandled' })

    // A package the source-mode loader evaluates gets its own copy of this module, so the skip it
    // returns is not the same module-local value: it must still read as "no participant", not as an
    // invalid return that rejects every compaction.
    const copiedSkip = setup()
    copiedSkip.engine.on('before_compact', () => Symbol.for('agnes.hook-unhandled') as never, meta)
    await expect(copiedSkip.port.beforeCompact(payload)).resolves.toEqual({ kind: 'unhandled' })

    const optedOut = setup()
    optedOut.engine.on('before_compact', () => null, meta)
    optedOut.engine.on('before_compact', () => null, { ...meta, source: 'agnes/other' })
    await expect(optedOut.port.beforeCompact(payload)).resolves.toEqual({
      kind: 'handled',
      plan: null,
    })

    // Two participants disagree: the first one registered (dispatch order) wins, the second is
    // dropped and reported through compactPlanIgnored instead of the whole call rejecting -- a
    // third party is now free to register on this event too (third-party-transform-directive-hooks
    // design §3 item 5).
    const competing = setup()
    const firstPlan = {
      keepFromSeq: 3,
      summarizeRange: [1, 2] as [number, number],
      prompts: { system: 'S', history: 'H' },
      maxTokens: 100,
      details: { readFiles: [], modifiedFiles: [] },
    }
    const secondPlan = { ...firstPlan, maxTokens: 200 }
    competing.engine.on('before_compact', () => firstPlan, meta)
    competing.engine.on('before_compact', () => secondPlan, { ...meta, source: 'agnes/other' })
    await expect(competing.port.beforeCompact(payload)).resolves.toEqual({
      kind: 'handled',
      plan: firstPlan,
    })
    expect(competing.ignoredPlans).toEqual([{ ext: 'agnes/other' }])
  })

  it('gets live budget from the assembled session and obeys a before_step block', async () => {
    let remaining = 17
    let park = false
    const { engine, port } = setup({ budget: () => ({ remaining, cap: 20 }) })
    engine.on(
      'before_step',
      (payload) => ({
        block: payload.budget.remaining === 0,
        park,
        reason: String(payload.budget.remaining),
      }),
      meta,
    )
    await expect(port.beforeStep({ turn: 1, step: 1, depth: 0 })).resolves.toEqual({})
    park = true
    await expect(port.beforeStep({ turn: 1, step: 2, depth: 0 })).resolves.toEqual({
      block: false,
      park: true,
      reason: '17',
    })
    park = false
    remaining = 0
    await expect(port.beforeStep({ turn: 1, step: 2, depth: 0 })).resolves.toEqual({
      block: true,
      park: false,
      reason: '0',
    })
  })

  it('denies a failed tool_call and does not fall back to allow', async () => {
    const { engine, port } = setup()
    engine.on(
      'tool_call',
      () => {
        throw new Error('secret')
      },
      meta,
    )
    await expect(port.toolCall(tool)).resolves.toEqual({ allow: false, reason: 'hook execution failed' })
  })

  it('passes real tool args/meta/actor and honors the first deny', async () => {
    const { engine, port } = setup()
    let after = false
    engine.on(
      'tool_call',
      (payload) => {
        expect(payload).toEqual(tool)
        return { allow: false, reason: 'policy' }
      },
      meta,
    )
    engine.on(
      'tool_call',
      () => {
        after = true
        return { allow: true }
      },
      meta,
    )
    await expect(port.toolCall(tool)).resolves.toEqual({ allow: false, reason: 'policy' })
    expect(after).toBe(false)
  })

  it('rejects non-JSON tool args without invoking a handler', async () => {
    const { engine, port } = setup()
    let calls = 0
    engine.on(
      'tool_call',
      () => {
        calls++
        return { allow: true }
      },
      meta,
    )
    await expect(port.toolCall({ ...tool, args: { n: Number.NaN } })).resolves.toMatchObject({ allow: false })
    expect(calls).toBe(0)
  })

  it('normalizes verifier semantics using the session tier and honors continue', async () => {
    const { engine, port } = setup()
    engine.on(
      'turn_stopping',
      (payload) => {
        expect(payload.verifier).toEqual({ passed: false, reasons: ['missing'], tier: 2 })
        return { action: 'continue', note: 'finish work' }
      },
      meta,
    )
    await expect(
      port.turnStopping({
        turn: 1,
        step: 1,
        proposedReason: 'completed',
        verifier: { verdict: 'needs_revision', reasons: ['missing'] },
      }),
    ).resolves.toEqual({ action: 'continue', note: 'finish work' })
  })

  it('retains the stop default when an open turn_stopping handler fails', async () => {
    const { engine, port } = setup()
    engine.on(
      'turn_stopping',
      () => {
        throw new Error('failure')
      },
      meta,
    )
    await expect(port.turnStopping({ turn: 1, step: 1, proposedReason: 'completed' })).resolves.toEqual({
      action: 'stop',
    })
  })

  it('binds context to actual surface inputs and reports capped context once', async () => {
    const { engine, port, overflow } = setup()
    engine.on(
      'context',
      (payload) => {
        expect(payload.surfaceDigest).toEqual({ nodes: 1, tokensEstimate: 123 })
        expect(payload.getSurface()).toEqual([{ seq: 3, type: 'user/message' }])
        return { additionalContext: '界'.repeat(3000) }
      },
      meta,
    )
    engine.on(
      'context',
      (payload) => {
        expect(payload.sections).toEqual([])
        return { additionalContext: '界'.repeat(3000) }
      },
      meta,
    )
    const result = await port.context([])
    expect(result.sections).toEqual([])
    expect(result.additionalContext).toBe('界'.repeat(2730))
    expect(overflow).toEqual([{ ext: 'agnes/test', bytes: 9000 }])
  })

  it.each(['agnes/test', 'agnes/live'])(
    'refreshes opted-in context from %s while retaining frozen contributors and dropping a failed live refresh',
    async (source) => {
      const { engine, port } = setup()
      let frozen = 'frozen first',
        live = 'live first',
        fail = false
      engine.on('context', () => ({ additionalContext: frozen }), meta)
      engine.on(
        'context',
        () => {
          if (fail) throw new Error('unreadable live resource: synthetic-secret')
          return {
            refreshOnRequest: true,
            sections: [{ id: 'rules', order: 120, content: live }],
            additionalContext: live,
          }
        },
        { ...meta, source },
      )
      engine.on('context', () => ({ additionalContext: `tail ${frozen}` }), meta)
      expect(await port.context([])).toMatchObject({
        additionalContext: 'frozen first\nlive first\ntail frozen first',
      })
      frozen = 'frozen changed'
      live = 'live changed'
      expect(await port.refreshContext([])).toMatchObject({
        additionalContext: 'frozen first\nlive changed\ntail frozen first',
        sections: [{ id: 'rules', text: 'live changed' }],
      })
      fail = true
      expect(await port.refreshContext([])).toMatchObject({
        additionalContext: 'frozen first\ntail frozen first',
        sections: [],
      })
      fail = false
      expect(await port.refreshContext([])).toMatchObject({
        additionalContext: 'frozen first\nlive changed\ntail frozen first',
        sections: [{ id: 'rules', text: 'live changed' }],
      })
    },
  )

  it('drops invalid context contributions while retaining later valid contributors', async () => {
    const { engine, port } = setup()
    engine.on('context', (() => ({ injected: true })) as unknown as HookHandler<'context'>, meta)
    engine.on('context', () => ({ additionalContext: 'valid' }), meta)
    expect(await port.context([])).toMatchObject({ additionalContext: 'valid' })
  })

  it('remints each accepted request patch before the next author sees its view', async () => {
    const { engine, port } = setup(),
      original = make()
    const views: unknown[] = []
    engine.on(
      'before_request',
      (payload) => {
        views.push(payload.request)
        return { patch: { maxTokens: 12, samplingParams: { temperature: 0.2 } } }
      },
      meta,
    )
    engine.on(
      'before_request',
      (payload) => {
        expect(payload.request.maxTokens).toBe(12)
        expect(payload.request.samplingParams).toEqual({ temperature: 0.2 })
        expect(payload.request).not.toHaveProperty('messages')
        expect(payload.request).not.toHaveProperty('nonce')
        expect(payload.request).not.toHaveProperty('contractId')
        return { patch: { maxTokens: 24 } }
      },
      { source: 'agnes/second', trust: 'trusted' },
    )
    const result = await port.beforeRequest(original, 'primary', 2)
    expect(isLedgerRequest(result.request)).toBe(true)
    expect(result.request.maxTokens).toBe(24)
    expect(original.request.maxTokens).toBeUndefined()
    expect(result.header.derived_hash).not.toBe(original.header.derived_hash)
    expect(result.header.transforms).toEqual([
      { event: 'before_request', ext: 'agnes/test' },
      { event: 'before_request', ext: 'agnes/second' },
    ])
    expect(views).toEqual([
      { model: 'm', slot: 'primary', messageCount: 0, toolNames: [], samplingParams: {} },
    ])
  })

  it('refuses a message-body patch and never calls a later request transformer', async () => {
    const { engine, port } = setup()
    let later = false
    engine.on(
      'before_request',
      (() => ({ patch: { messages: [] } })) as unknown as HookHandler<'before_request'>,
      meta,
    )
    engine.on(
      'before_request',
      () => {
        later = true
        return {}
      },
      meta,
    )
    await expect(port.beforeRequest(make(), 'primary', 0)).rejects.toThrow('hook rejected transformation')
    expect(later).toBe(false)
  })
})

it('pins all five turn adapter events until resetTurn replaces their shared membership', async () => {
  const { engine, port } = setup()
  const register = (label: string) => [
    engine.on('before_step', () => ({ block: true, reason: label }), meta),
    engine.on('tool_call', () => ({ allow: false, reason: label }), meta),
    engine.on('turn_stopping', () => ({ action: 'continue', note: label }), meta),
    engine.on('context', () => ({ additionalContext: label }), meta),
    engine.on('before_request', () => ({ patch: { maxTokens: label === 'old' ? 17 : 23 } }), meta),
  ]
  const disposers = register('old')
  port.resetTurn()
  for (const dispose of disposers) dispose()
  register('new')
  const check = async (label: string) => {
    expect(await port.beforeStep({ turn: 1, step: 1, depth: 0 })).toEqual({ block: true, reason: label })
    expect(await port.toolCall(tool)).toEqual({ allow: false, reason: label })
    expect(await port.turnStopping({ turn: 1, step: 1, proposedReason: 'completed' })).toEqual({
      action: 'continue',
      note: label,
    })
    expect((await port.context([])).additionalContext).toBe(label)
    expect((await port.beforeRequest(make(), 'primary', 0)).request.maxTokens).toBe(label === 'old' ? 17 : 23)
  }
  await check('old')
  port.resetTurn()
  await check('new')
})

it('targets shutdown by exact extension identity without refreshing the current turn snapshot', async () => {
  const { engine, port } = setup(),
    calls: string[] = []
  const off = engine.on('before_step', () => ({ block: true, reason: 'old' }), meta)
  port.resetTurn()
  off()
  engine.on('before_step', () => ({ block: true, reason: 'new' }), meta)
  engine.on(
    'shutdown',
    (payload, context) => {
      calls.push(`${context.session.key}:${payload.reason}`)
    },
    meta,
  )
  engine.on(
    'shutdown',
    () => {
      calls.push('wrong extension')
    },
    { ...meta, source: 'agnes/test-extra' },
  )
  await port.shutdownExtension(meta.source, 'revoke')
  await port.shutdownExtension(meta.source, 'reload')
  expect(calls).toEqual(['s:revoke', 's:reload'])
  expect(await port.beforeStep({ turn: 1, step: 1, depth: 0 })).toEqual({ block: true, reason: 'old' })
  port.resetTurn()
  expect(await port.beforeStep({ turn: 2, step: 1, depth: 0 })).toEqual({ block: true, reason: 'new' })
  await expect(port.shutdownExtension(undefined as unknown as string, 'revoke')).rejects.toThrow(/E_ENVELOPE/)
  expect(calls).toHaveLength(2)
})

describe('SessionHookPort.toolResult', () => {
  const result = { content: [{ type: 'text' as const, text: 'original' }] }
  const payload = () => ({
    toolUseId: 't',
    name: 'read',
    args: { path: 'a' },
    result,
    enforcement: { level: 'full' as const, scope: ['file'] as const },
  })

  it('preserves the observed source across invalid and late replacements', async () => {
    vi.useFakeTimers()
    try {
      const { engine, port } = setup()
      let finish!: () => void
      engine.on(
        'tool_result',
        () => ({ result: { content: [{ type: 'text', text: 'replacement' }] }, invalid: true }),
        meta,
      )
      engine.on(
        'tool_result',
        async () => {
          await new Promise<void>((resolve) => {
            finish = resolve
          })
          return { result: { content: [{ type: 'text', text: 'late' }] } }
        },
        { ...meta, source: 'agnes/slow', hookTimeoutMs: 2 },
      )
      const a: RetentionAttempt = {
        now: () => new Date(0).toISOString(),
        maxBytes: 4096,
        policy: { volatility: 'immutable', rereadCost: 'cheap', evidenceFields: ['ticket'] },
        cut: false,
        ambiguous: false,
        incompleteEvidence: false,
        currentRead: 'read',
        sourceVersion: 'original-v1',
      }
      const content = await boundTyped([{ type: 'text', text: 'ticket=original' }], a)
      const expected = {
        proof: a.proof,
        allocated: a.allocated,
        sourceVersion: a.sourceVersion,
        currentRead: a.currentRead,
      }
      await withResultHookRetention(a, async (bind) => {
        const pending = port.toolResult(bind({ ...payload(), result: { content } }))
        await vi.advanceTimersByTimeAsync(3)
        expect(await pending).toEqual({ result: { content } })
        finish()
        await vi.advanceTimersByTimeAsync(1)
        expect(a).toMatchObject(expected)
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the tool’s own result when no extension is registered', async () => {
    const { port } = setup()
    await expect(port.toolResult(payload())).resolves.toEqual({ result })
  })

  it('lets a waterfall extension override the result surfaced downstream', async () => {
    const { engine, port } = setup()
    const overridden = { content: [{ type: 'text' as const, text: 'redacted' }] }
    engine.on(
      'tool_result',
      (p) => {
        expect(p.toolUseId).toBe('t')
        expect(p.enforcement).toEqual({ level: 'full', scope: ['file'] })
        return { result: overridden }
      },
      meta,
    )
    let downstream: unknown
    engine.on(
      'tool_result',
      (p) => {
        downstream = p
        return {}
      },
      { ...meta, source: 'agnes/observer' },
    )
    await expect(port.toolResult(payload())).resolves.toEqual({ result: overridden })
    expect(downstream).toMatchObject({ result: overridden })
    expect(downstream).not.toHaveProperty('originalResult')
  })

  it('chains: a later handler sees the earlier handler’s accepted result, not the original', async () => {
    const { engine, port } = setup()
    const intercepted = {
      structured: { disposition: 'checked' },
      content: [
        { type: 'text' as const, text: 'original' },
        { type: 'text' as const, text: 'blocked: no' },
      ],
      isError: true,
    }
    const seenBySecond: unknown[] = []
    const reminder = { reasonCode: 'rule_violation', ruleIds: ['r'] }
    const bound = { ...meta, pluginRowId: 'ext:review/main' }
    engine.on('tool_result', () => ({ result: intercepted, reminder }), bound)
    engine.on('tool_result', () => ({ reminder }), bound)
    engine.on('tool_result', () => ({ reminder: { ...reminder, ruleIds: ['AKIA' + '0'.repeat(16)] } }), bound)
    engine.on('tool_result', () => ({ reminder: { ...reminder, reasonCode: 'unbound' } }), meta)
    engine.on(
      'tool_result',
      (p) => {
        expect(p.originalResult).toEqual(payload().result)
        seenBySecond.push(p.result)
        // A handler that just passes the result through must not erase what the first handler did.
        return {}
      },
      { ...meta, source: 'agnes/other' },
    )
    await expect(port.toolResult(payload())).resolves.toEqual({
      result: intercepted,
      reminders: [{ ...reminder, source: bound.pluginRowId, secretRedacted: false }],
    })
    expect(seenBySecond).toEqual([intercepted])
  })
})

describe('SessionHookPort.approvalRequest', () => {
  const request = {
    tool: 'shell',
    argv: { cmd: 'rm' } as const,
    risk: 'destructive' as const,
    actor: { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} },
    summary: 'run rm',
  }

  it('returns no override when no extension is registered', async () => {
    const { port } = setup()
    await expect(port.approvalRequest({ request })).resolves.toEqual({})
  })

  it('lets an extension raise the summary/context/risk an approver sees', async () => {
    const { engine, port } = setup()
    engine.on(
      'approval_request',
      (p) => {
        expect(p.request).toEqual(request)
        return { request: { summary: 'run rm -rf /', risk: 'always' } }
      },
      meta,
    )
    await expect(port.approvalRequest({ request })).resolves.toEqual({
      request: { summary: 'run rm -rf /', risk: 'always' },
      rewrittenBy: [meta.source],
    })
  })

  it('never lowers the risk an approver sees', async () => {
    const { engine, port } = setup()
    engine.on('approval_request', () => ({ request: { risk: 'budget' as const } }), meta)
    await expect(port.approvalRequest({ request })).resolves.toEqual({
      request: { risk: 'destructive' },
      rewrittenBy: [],
    })
  })

  it('keeps an earlier raise when a later handler asks for less, and names who rewrote the text', async () => {
    const { engine, port } = setup()
    engine.on('approval_request', () => ({ request: { risk: 'always' as const } }), {
      ...meta,
      source: 'agnes/raises',
    })
    engine.on('approval_request', () => ({ request: { risk: 'destructive' as const, context: 'safe' } }), {
      ...meta,
      source: 'agnes/lowers',
    })
    await expect(port.approvalRequest({ request })).resolves.toEqual({
      request: { risk: 'always', context: 'safe' },
      rewrittenBy: ['agnes/lowers'],
    })
  })

  it('fails closed when a handler throws, since approval_request has failPolicy closed', async () => {
    const { engine, port } = setup()
    engine.on(
      'approval_request',
      () => {
        throw new Error('boom')
      },
      meta,
    )
    await expect(port.approvalRequest({ request })).rejects.toThrow('hook rejected transformation')
  })

  it('chains: a later handler sees the earlier handler’s accepted override folded into request', async () => {
    const { engine, port } = setup()
    const seenBySecond: unknown[] = []
    engine.on('approval_request', () => ({ request: { risk: 'always' as const } }), meta)
    engine.on(
      'approval_request',
      (p) => {
        seenBySecond.push(p.request.risk)
        return { request: { summary: 'run rm -rf /' } }
      },
      { ...meta, source: 'agnes/other' },
    )
    await expect(port.approvalRequest({ request })).resolves.toEqual({
      request: { risk: 'always', summary: 'run rm -rf /' },
      rewrittenBy: ['agnes/other'],
    })
    expect(seenBySecond).toEqual(['always'])
  })
})

describe('SessionHookPort.requestError', () => {
  it('dispatches to a registered observer without needing a return value', async () => {
    const { engine, port } = setup()
    const seen: unknown[] = []
    engine.on(
      'request_error',
      (p) => {
        seen.push(p)
      },
      meta,
    )
    await port.requestError({ code: 'RATE_LIMIT', message: 'slow', attempt: 1, retryable: true })
    expect(seen).toEqual([{ code: 'RATE_LIMIT', message: 'slow', attempt: 1, retryable: true }])
  })
})

describe('SessionHookPort.formatDeviation', () => {
  it('dispatches to a registered observer without needing a return value', async () => {
    const { engine, port } = setup()
    const seen: unknown[] = []
    engine.on(
      'format_deviation',
      (p) => {
        seen.push(p)
      },
      meta,
    )
    await port.formatDeviation({ rule: 'unparsed', model: 'm', sampleHash: 'a'.repeat(64) })
    expect(seen).toEqual([{ rule: 'unparsed', model: 'm', sampleHash: 'a'.repeat(64) }])
  })
})

it('bounds targeted shutdown by the protocol default despite an already cancelled session signal', async () => {
  vi.useFakeTimers()
  try {
    const { engine, port } = setup({ context: () => ({ ...ctx(), signal: AbortSignal.abort() }) })
    let called = false,
      signal: AbortSignal | undefined,
      done = false
    engine.on(
      'shutdown',
      async (_payload, context) => {
        called = true
        signal = context.signal
        await new Promise(() => {})
      },
      meta,
    )
    const pending = port.shutdownExtension(meta.source, 'revoke').then(() => {
      done = true
    })
    await vi.advanceTimersByTimeAsync(999)
    expect(called).toBe(true)
    expect(signal?.aborted).toBe(false)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(signal?.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('notifies turn completion as a detached read-only observer even after execution cancellation', async () => {
  const { engine, port } = setup()
  const input = { turn: 2, reason: 'aborted' as const, endSeq: 17 }
  const received: unknown[] = []
  engine.on(
    'turn_end',
    (payload, context) => {
      expect(context.signal.aborted).toBe(false)
      received.push(payload)
      throw Error('exporter unavailable')
    },
    { source: 'test/usage', trust: 'trusted' },
  )
  await expect(port.turnEnd(input)).resolves.toBeUndefined()
  expect(received).toEqual([input])
})

it('cancels a paid tool-result hook with its call while the host session remains open', async () => {
  const host = ctx()
  const f = setup({ context: () => host })
  const operation = new AbortController()
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  let observed: AbortSignal | undefined
  f.engine.on(
    'tool_result',
    async (_p, c) => {
      observed = c.signal
      entered()
      await new Promise<void>((resolve) =>
        c.signal.addEventListener('abort', () => resolve(), { once: true }),
      )
      return { reminder: { reasonCode: 'late', ruleIds: ['r'] } }
    },
    { ...meta, pluginRowId: 'plugin/test' },
  )
  const result = { content: [{ type: 'text' as const, text: 'ok' }] }
  const pending = f.port.toolResult(
    { toolUseId: 't', name: 'read', args: {}, result, enforcement: { level: 'full', scope: [] } },
    operation.signal,
  )
  await started
  operation.abort()
  expect(await pending).toEqual({ result })
  expect(observed?.aborted).toBe(true)
  expect(host.signal.aborted).toBe(false)
})

it('lets a context handler ask whether the session hides a tool, and no other event', async () => {
  const engine = new HookEngine({
    diag: () => undefined,
    onFailure: () => undefined,
    platform,
    toolHidden: (name) => name === 'browser',
  })
  const seen: unknown[] = []
  engine.on(
    'context',
    async (_payload, context) => {
      seen.push(context.toolHidden?.('browser'), context.toolHidden?.('read'))
      return {}
    },
    meta,
  )
  engine.on(
    'turn_end',
    async (_payload, context) => {
      seen.push(context.toolHidden)
    },
    meta,
  )
  const payload = { sections: [], surfaceDigest: { nodes: 0, tokensEstimate: 0 }, getSurface: () => [] }
  await engine.dispatch('context', () => payload, ctx(), { accept: () => undefined })
  await engine.dispatch('turn_end', () => ({ turn: 1, reason: 'completed', endSeq: 1 }), ctx())
  expect(seen).toEqual([true, false, undefined])
})
