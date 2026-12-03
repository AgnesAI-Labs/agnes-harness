import type { AssistantMessage } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { classifyPiError, quotaNote } from '../src/adapters/pi/errors.js'
import { PiAdapter } from '../src/adapters/pi/index.js'
import { networkEvent, networkFailure, watchResponse } from '../src/adapters/pi/network.js'
import { AGNES_AI_BASE_URL, buffersToolCalls } from '../src/adapters/pi/providers/agnes-ai.js'
import { translateEvent } from '../src/adapters/pi/translate.js'
import { AMBIENT_CREDENTIAL_APIS } from '../src/adapters/pi/wire.js'
import type { WireEvent } from '../src/index.js'
import { memoryRetryLedger } from '../src/retry.js'
import { fakeModel, fakeRequest } from '../testkit/index.js'

type StreamImpl = NonNullable<ConstructorParameters<typeof PiAdapter>[0]['streamImpl']>

const msg = (
  errorMessage: string,
  stopReason: AssistantMessage['stopReason'] = 'error',
  usage: Partial<AssistantMessage['usage']> = {},
): AssistantMessage => ({
  role: 'assistant',
  content: [],
  api: 'openai-completions',
  provider: 'gw',
  model: 'm',
  stopReason,
  errorMessage,
  timestamp: 0,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...usage,
  },
})

describe('classifyPiError', () => {
  it('reads an account out of quota from its words, whatever status the gateway chose', () => {
    // llm.sg and other New API gateways answer an empty account with 403 and a Chinese message.
    const gateway = classifyPiError(
      msg('403 用户额度不足，剩余额度: ＄0.000000 (request id: 20261119130937288797826mFQ1ZSd8)'),
      undefined,
      403,
    )
    expect(gateway).toEqual({
      code: 'QUOTA',
      retryable: false,
      message:
        'status=403 requestId=20261119130937288797826mFQ1ZSd8 note="用户额度不足，剩余额度: ＄0.000000"',
    })
    // Passed through raw, the body is JSON; only its readable message is kept.
    const raw = classifyPiError(
      msg(
        '403 {"message":"用户额度不足，剩余额度: ＄0.000000 (request id: 20261119133117)","type":"AgnesAI_error","param":"","code":"insufficient_user_quota"}',
      ),
    )
    expect(raw.code).toBe('QUOTA')
    expect(raw.message).toBe('status=403 requestId=20261119133117 note="用户额度不足，剩余额度: ＄0.000000"')
    expect(
      classifyPiError(
        msg('429 {"error":{"message":"You exceeded your current quota.","code":"insufficient_quota"}}'),
      ).message,
    ).toBe('status=429 note="You exceeded your current quota."')
    // OpenAI's empty account is a 429 that retrying cannot fix.
    const openai = classifyPiError(
      msg('429 You exceeded your current quota, please check your plan and billing details.'),
    )
    expect(openai.code).toBe('QUOTA')
    expect(openai.retryable).toBe(false)
    expect(openai.message).toContain('note="You exceeded your current quota')
    // A plain refusal is still a rejected credential, and its text is still not forwarded.
    expect(classifyPiError(msg('403 Forbidden: key sk-abcdefgh rejected'))).toEqual({
      code: 'AUTH',
      retryable: false,
      message: 'status=403',
    })
  })

  it('keeps a throttle worded as quota retryable, and waits as long as it asks', () => {
    // Gemini and Vertex answer a per-minute limit with quota words; seconds later it succeeds.
    const gemini = classifyPiError(
      msg(
        '429 You exceeded your current quota, please check your plan and billing details. Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10. Please retry in 41.53s.',
      ),
      undefined,
      429,
    )
    expect(gemini).toMatchObject({ code: 'RATE_LIMIT', retryable: true, retryAfterMs: 41530 })
    expect(gemini.message).not.toContain('note=')
    // DashScope's throttle names an allocated quota.
    expect(
      classifyPiError(msg('429 Allocated quota exceeded, please increase your quota limit.')),
    ).toMatchObject({
      code: 'RATE_LIMIT',
      retryable: true,
    })
    expect(classifyPiError(msg('429 Requests rate limit exceeded, quota per minute reached')).code).toBe(
      'RATE_LIMIT',
    )
    // An account that has run out stays out until someone tops it up.
    expect(
      classifyPiError(msg('429 You exceeded your current quota, please check your plan and billing details.'))
        .code,
    ).toBe('QUOTA')
    expect(classifyPiError(msg('403 用户额度不足，剩余额度: ＄0.000000')).code).toBe('QUOTA')
  })

  it('keeps a quota note only when it is short and carries nothing shaped like a credential', () => {
    expect(quotaNote('402 insufficient_user_quota')).toBe('insufficient_user_quota')
    expect(quotaNote('403 insufficient quota for sk-live1234567890')).toBeUndefined()
    expect(quotaNote('403 额度不足 Bearer abc.def')).toBeUndefined()
    expect(quotaNote('403 额度不足，充值: https://pay.example/topup?token=x')).toBeUndefined()
    expect(quotaNote(`403 insufficient quota ${'很长'.repeat(100)}`)).toBeUndefined()
    expect(quotaNote('403 额度不足 c2stbGl2ZS1hYmNkZWZnaGlqa2xtbm9wcXJzdHV2')).toBeUndefined()
    expect(classifyPiError(msg('403 insufficient quota for sk-live1234567890')).message).toBe('status=403')
  })

  it.each([
    ['401 Unauthorized: invalid api key sk-abc', 'AUTH', false, undefined],
    ['429 Too Many Requests, retry-after: 7', 'RATE_LIMIT', true, 7000],
    ['rate limit exceeded', 'RATE_LIMIT', true, 1000],
    ['402 insufficient credit', 'QUOTA', false, undefined],
    ['request timed out after 30s', 'TIMEOUT', true, undefined],
    ['404 model gpt-x not found', 'NO_MODEL', false, undefined],
    ['Unexpected token < in JSON', 'FORMAT', false, undefined],
    ['503 Service Unavailable', 'TRANSPORT', true, undefined],
    ['ECONNRESET', 'TRANSPORT', true, undefined],
    ['weird failure', 'TRANSPORT', false, undefined],
  ] as const)('%s -> %s', (text, code, retryable, retryAfterMs) => {
    const c = classifyPiError(msg(text))
    expect(c.code).toBe(code)
    expect(c.retryable).toBe(retryable)
    if (retryAfterMs !== undefined) expect(c.retryAfterMs).toBe(retryAfterMs)
    // The provider's own words are never forwarded; a key quoted back in an error message would
    // otherwise land in an event that is stored and displayed.
    expect(c.message).not.toContain('sk-abc')
  })

  it('retains only allowlisted network facts from nested causes and body failures', async () => {
    const raw = Object.assign(new Error('private URL and credential'), { code: 'ECONNRESET' })
    const fact = networkFailure(new Error('fetch failed', { cause: raw }), 'connect')
    expect(fact).toEqual({ phase: 'connect', code: 'ECONNRESET', retryable: true })
    if (!fact) throw new Error('expected transport evidence')
    expect(networkEvent(fact)).toMatchObject({
      code: 'TRANSPORT',
      retryable: true,
      message: 'network phase=connect code=ECONNRESET',
    })
    expect(
      networkFailure({ code: 'UNTRUSTED', cause: { code: 'CERT_HAS_EXPIRED' } }, 'body')?.retryable,
    ).toBe(false)
    // A name that does not resolve while connecting is usually a resolver blip, and it ended whole
    // unattended turns. It is retried like EAI_AGAIN; the adapter's bounded retries still end a host
    // that never resolves with the same error. A body or stream does not resolve names.
    const dns = Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' })
    expect(networkFailure(new Error('fetch failed', { cause: dns }), 'connect')).toEqual({
      phase: 'connect',
      code: 'ENOTFOUND',
      retryable: true,
    })
    expect(networkFailure(dns, 'body')?.retryable).toBe(false)
    expect(networkFailure(new Error('private unclassified'), 'stream')).toBeUndefined()
    expect(networkFailure(new AggregateError([{ code: 'ETIMEDOUT' }]), 'connect')).toMatchObject({
      code: 'ETIMEDOUT',
      retryable: true,
    })
    let evidence: unknown
    const response = watchResponse(
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(raw)
          },
        }),
      ),
      (error) => {
        evidence = networkFailure(error, 'body')
      },
    )
    await expect(response.text()).rejects.toBe(raw)
    expect(evidence).toEqual({ phase: 'body', code: 'ECONNRESET', retryable: true })
    expect(JSON.stringify(evidence)).not.toContain('private')
  })

  it('maps context overflow and abort', () => {
    expect(classifyPiError(msg("This model's maximum context length is 8192 tokens"), 8192).code).toBe(
      'OVERFLOW',
    )
    expect(classifyPiError(msg('', 'aborted')).code).toBe('ABORTED')
  })

  // A gateway that fails with an HTML error page makes the wire library report a JSON parse error,
  // whose text matches FORMAT. The status said what happened; the text only described the symptom.
  describe('HTTP status first', () => {
    const html = 'Unexpected token \'<\', "<!DOCTYPE "... is not valid JSON 520'
    it('520 with an HTML body is a retryable TRANSPORT', () => {
      expect(classifyPiError(msg(html), undefined, 520)).toMatchObject({ code: 'TRANSPORT', retryable: true })
    })
    it('400 with unexpected token stays FORMAT', () => {
      expect(classifyPiError(msg("Unexpected token '<'"), undefined, 400)).toMatchObject({
        code: 'FORMAT',
        retryable: false,
      })
    })
    it('no status and unexpected token stays FORMAT', () => {
      expect(classifyPiError(msg("Unexpected token '<'"))).toMatchObject({ code: 'FORMAT', retryable: false })
    })
    it('401 stays AUTH', () => {
      expect(classifyPiError(msg('401 Unauthorized'), undefined, 401)).toMatchObject({
        code: 'AUTH',
        retryable: false,
      })
    })
    it('translateEvent hands the recorded wire status to the classifier', () => {
      const ev = { type: 'error', reason: 'error', error: msg(html) } as const
      const model = { contextWindow: 128_000 } as Parameters<typeof translateEvent>[1]
      const [out] = translateEvent(ev, model, () => 0, { status: 520 })
      expect(out).toMatchObject({ type: 'error', code: 'TRANSPORT', retryable: true })
      const [bare] = translateEvent(ev, model, () => 0, {})
      expect(bare).toMatchObject({ type: 'error', code: 'FORMAT', retryable: false })
    })
    it('200 status mid-stream error falls through to the text rules', () => {
      expect(classifyPiError(msg("Unexpected token '<'"), undefined, 200)).toMatchObject({
        code: 'FORMAT',
        retryable: false,
      })
    })
  })

  // A permanent misconfiguration answered as retryable is retried under backoff until the budget is
  // gone, so the two halves of every row - the code and whether to ask again - are asserted together
  // above, and the default is asserted to be the cautious one here.
  it('does not offer a retry for a failure it could not classify', () => {
    expect(classifyPiError(msg('something nobody has seen before'))).toMatchObject({
      code: 'TRANSPORT',
      retryable: false,
    })
  })
})

// The timeout cases are about a stream that hangs, not about credentials - so the fixture route
// BINDS one. Without credentialRef and a bound secret the fail-closed gate answers AUTH before the
// stream is ever opened, and a green TIMEOUT test would be evidence that the gate had been removed.
const route = {
  route: 'gw',
  api: 'openai-completions',
  baseUrl: 'https://gw.invalid',
  credentialRef: 'secret://ai/gw',
  models: [fakeModel({ id: 'm', route: 'gw', contextWindow: 8192 })],
}
const hang: StreamImpl = () =>
  (async function* () {
    await new Promise<never>(() => {})
    yield undefined as never
  })()
const scripted =
  (...events: unknown[]): StreamImpl =>
  () =>
    (async function* () {
      for (const e of events) yield e as never
    })()

function adapter(cfg: Partial<ConstructorParameters<typeof PiAdapter>[0]> & { streamImpl: StreamImpl }) {
  const a = new PiAdapter({ manualRoutes: [route], maxRetries: 0, ...cfg })
  if (cfg.manualRoutes === undefined) a.bindCredential('gw', 'k')
  return a
}
const drain = async (
  a: PiAdapter,
  over: Partial<Parameters<PiAdapter['stream']>[2]> = {},
): Promise<WireEvent[]> => {
  const out: WireEvent[] = []
  for await (const e of a.stream('gw', fakeRequest({ route: 'gw', model: 'm' }), {
    signal: new AbortController().signal,
    toolNames: [],
    sessionKey: 'k',
    timeoutMs: { firstToken: 20, total: 1000 },
    ...over,
  }))
    out.push(e)
  return out
}
const slow = { firstToken: 5000, total: 30_000 }

it('bounds nested transport retries and stops before a replacement when cancelled', async () => {
  for (const cancelled of [false, true]) {
    const ac = new AbortController()
    let attempts = 0
    const broken = async function* () {
      attempts++
      yield* []
      throw new Error('private transport body', {
        cause: Object.assign(new Error('private'), { code: 'ECONNRESET' }),
      })
    } as StreamImpl
    const out = await drain(
      adapter({
        streamImpl: broken,
        maxRetries: 1,
        sleep: async () => {
          if (cancelled) ac.abort()
        },
      }),
      { signal: ac.signal, timeoutMs: slow },
    )
    expect(attempts).toBe(cancelled ? 1 : 2)
    expect(out.at(-1)).toMatchObject({ type: 'error', code: cancelled ? 'ABORTED' : 'TRANSPORT' })
    expect(JSON.stringify(out)).not.toContain('private')
  }
})

describe('timeouts and cancellation', () => {
  // The total deadline is set far out of reach, so only the first-token one can end this. With both
  // in range the two are indistinguishable - the message is chosen from whether anything arrived,
  // not from which timer fired - and a case that cannot tell them apart tests neither.
  it('flushes bounded provisional reasoning and never replays the flushed prefix', async () => {
    let attempts = 0
    const prefix = 'r'.repeat(65536)
    const streamImpl: StreamImpl = () =>
      (async function* () {
        attempts++
        yield { type: 'thinking_delta', contentIndex: 0, delta: prefix, partial: msg('') } as const
        throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' })
      })()
    const events = await drain(adapter({ streamImpl, maxRetries: 2 }))
    expect(attempts).toBe(1)
    expect(events.filter((event) => event.type === 'thinking_delta')).toEqual([
      { type: 'thinking_delta', delta: prefix },
    ])
  })

  it('interrupts a passive attempt sink that never settles', async () => {
    vi.useFakeTimers()
    try {
      const pending = drain(adapter({ streamImpl: hang }), { reportAttempt: () => new Promise(() => {}) })
      await vi.advanceTimersByTimeAsync(1001)
      expect((await pending).at(-1)).toMatchObject({ type: 'error', code: 'TIMEOUT' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a delayed usage trailer and closes a terminal stream whose sender stays open', async () => {
    vi.useFakeTimers()
    try {
      const encoder = new TextEncoder()
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"finish_reason":"stop"}]}\n\n'))
          setTimeout(
            () =>
              controller.enqueue(encoder.encode('data: {"choices":[],"usage":{"completion_tokens":42}}\n\n')),
            400,
          )
        },
      })
      const usage = vi.fn()
      const text = watchResponse(
        new Response(source, { headers: { 'content-type': 'text/event-stream' } }),
        () => {},
        1000,
        undefined,
        usage,
      ).text()
      await vi.advanceTimersByTimeAsync(1001)
      expect(await text).toContain('"completion_tokens":42')
      expect(usage).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([undefined, 'start', 'text_start', 'thinking_start', 'toolcall_start', 'text_delta'])(
    'a stream with only %s and no output fails on the first-token deadline',
    async (type) => {
      const silent: StreamImpl = () =>
        (async function* () {
          if (type) yield { type, contentIndex: 0, delta: '', partial: msg('') } as never
          await new Promise<never>(() => {})
        })()
      const out = await drain(adapter({ streamImpl: silent }), {
        timeoutMs: { firstToken: 20, total: 60_000 },
      })
      expect(out.filter((event) => event.type !== 'text_delta')).toEqual([
        { type: 'error', reason: 'error', code: 'TIMEOUT', message: 'first token timeout', retryable: true },
      ])
    },
  )

  // And once it has spoken, the first-token deadline is spent. A model that thinks for longer than
  // that between tokens is answering, not hanging, and must not be cut off by the deadline that
  // asked whether the route was alive at all.
  it('does not hold a stream to the first-token deadline once it has started answering', async () => {
    const slowAnswer: StreamImpl = () =>
      (async function* () {
        yield { type: 'text_delta', contentIndex: 0, delta: 'a', partial: msg('') } as never
        await new Promise((resolve) => setTimeout(resolve, 120))
        yield { type: 'done', reason: 'stop', message: msg('', 'stop') } as never
      })()
    const out = await drain(adapter({ streamImpl: slowAnswer }), {
      timeoutMs: { firstToken: 20, total: 4000 },
    })
    expect(out.map((e) => e.type)).toEqual(['text_delta', 'usage', 'done'])
  })

  // Silence before the first content belongs to the first-token deadline. The idle timer measures
  // gaps inside an answer, so a short one must not cut a route off before it has said anything.
  it('does not apply the idle timer before the first content arrives', async () => {
    vi.useFakeTimers()
    try {
      const lateAnswer: StreamImpl = () =>
        (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 120))
          yield { type: 'text_delta', contentIndex: 0, delta: 'a', partial: msg('') } as never
          yield { type: 'done', reason: 'stop', message: msg('', 'stop') } as never
        })()
      const a = adapter({
        manualRoutes: [{ ...route, networkTimeouts: { streamIdleMs: 30 } }],
        streamImpl: lateAnswer,
      })
      a.bindCredential('gw', 'k')
      const pending = drain(a, { timeoutMs: { firstToken: 1000, total: 4000 } })
      await vi.advanceTimersByTimeAsync(121)
      expect((await pending).map((e) => e.type)).toEqual(['text_delta', 'usage', 'done'])
    } finally {
      vi.useRealTimers()
    }
  })

  // The Agnes gateway sends a tool call only when it is complete: silence while the model writes one
  // can come before the first content or after some text. Neither wait uses the route's idle setting
  // there: the first-content deadline bounds the first, a long watchdog the second.
  it.each([
    ['before the first content', false],
    ['after text, while a tool call is written', true],
  ] as const)('waits for the Agnes gateway past its idle setting %s', async (_label, textFirst) => {
    vi.useFakeTimers()
    try {
      const buffered: StreamImpl = () =>
        (async function* () {
          if (textFirst) yield { type: 'text_delta', contentIndex: 0, delta: 'a', partial: msg('') } as never
          await new Promise((resolve) => setTimeout(resolve, 200))
          yield { type: 'text_delta', contentIndex: 0, delta: 'b', partial: msg('') } as never
          yield { type: 'done', reason: 'stop', message: msg('', 'stop') } as never
        })()
      const timeouts = { firstToken: 20, total: 4000 }
      const agnes = { ...route, baseUrl: AGNES_AI_BASE_URL, networkTimeouts: { streamIdleMs: 30 } }
      const a = adapter({ manualRoutes: [agnes], streamImpl: buffered })
      a.bindCredential('gw', 'k')
      const pending = drain(a, { timeoutMs: timeouts })
      await vi.advanceTimersByTimeAsync(201)
      expect((await pending).at(-1)?.type).toBe('done')
      const other = adapter({
        manualRoutes: [{ ...agnes, baseUrl: 'https://gw.invalid' }],
        streamImpl: buffered,
      })
      other.bindCredential('gw', 'k')
      const cut = drain(other, { timeoutMs: timeouts })
      await vi.advanceTimersByTimeAsync(201)
      expect((await cut).at(-1)).toMatchObject({
        code: 'TIMEOUT',
        message: textFirst ? 'stream idle timeout' : 'first token timeout',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('recognises the Agnes gateway by provider id or host, not only the exact catalogue URL', () => {
    expect(buffersToolCalls('https://proxy.example/v1', 'agnes-ai')).toBe(true)
    expect(buffersToolCalls('https://api.agnes-ai.cn/v1/', undefined)).toBe(true)
    expect(buffersToolCalls('https://apihub.agnes-ai.com/v1', undefined)).toBe(true)
    expect(buffersToolCalls('https://agnes-ai.com.evil.example/v1', undefined)).toBe(false)
    expect(buffersToolCalls('https://gw.invalid', undefined)).toBe(false)
  })

  // Once a stream has spoken the first-token and first-content deadlines are spent, and only the idle
  // watchdog is left. A model that emits one token and then stops is otherwise a turn that never
  // ends. The timeout is this adapter's own error, so it carries what the HTTP response already said
  // about who answered.
  it.each(['text_delta', 'thinking_delta'] as const)(
    'a stream with %s that stops fails on the idle watchdog',
    async (type) => {
      vi.stubGlobal(
        'fetch',
        async () =>
          new Response(null, {
            headers: {
              'x-request-id': 'req-stall',
              'x-oneapi-request-id': 'oneapi-stall',
              'set-cookie': 'sid=never-recorded',
            },
          }),
      )
      const stall: StreamImpl = (_model, _context, options) =>
        (async function* () {
          await options?.fetch?.('https://gw.invalid/chat/completions', { method: 'POST', body: '{}' })
          yield { type, contentIndex: 0, delta: 'a', partial: msg('') } as never
          await new Promise<never>(() => {})
        })()
      try {
        const a = adapter({
          manualRoutes: [{ ...route, networkTimeouts: { streamIdleMs: 60 } }],
          streamImpl: stall,
        })
        a.bindCredential('gw', 'k')
        const out = await drain(a, { timeoutMs: { firstToken: 20, total: 40 } })
        expect(out).toEqual([
          { type, delta: 'a' },
          {
            type: 'error',
            reason: 'error',
            code: 'TIMEOUT',
            message: 'stream idle timeout',
            retryable: true,
            response: {
              status: 200,
              headers: { 'x-oneapi-request-id': 'oneapi-stall', 'x-request-id': 'req-stall' },
              headerNames: ['set-cookie', 'x-oneapi-request-id', 'x-request-id'],
            },
          },
        ])
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  // The request deadline bounds only the wait for the first output, so after it the idle setting alone
  // ends a stall, even when the request deadline is the shorter one.
  it.each([
    [{ requestMs: 10, streamIdleMs: 30 }, 'stream idle timeout'],
    [{ streamIdleMs: 30 }, 'stream idle timeout'],
  ] as const)('applies account deadline %j after output has started', async (networkTimeouts, message) => {
    vi.useFakeTimers()
    const stall: StreamImpl = () =>
      (async function* () {
        yield { type: 'text_delta', contentIndex: 0, delta: 'a', partial: msg('') } as never
        await new Promise<never>(() => {})
      })()
    try {
      const a = adapter({ manualRoutes: [{ ...route, networkTimeouts }], streamImpl: stall })
      a.bindCredential('gw', 'k')
      const pending = drain(a, { timeoutMs: { firstToken: 1000, total: 4000 } })
      await vi.advanceTimersByTimeAsync(31)
      expect(await pending).toEqual([
        { type: 'text_delta', delta: 'a' },
        { type: 'error', reason: 'error', code: 'TIMEOUT', message, retryable: true },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('a caller abort ends the stream as ABORTED rather than as a timeout', async () => {
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 10)
    const observed: Array<{ attemptId: string; status: string }> = []
    const out = await drain(adapter({ streamImpl: hang }), {
      signal: ac.signal,
      timeoutMs: slow,
      reportAttempt: async ({ attemptId, status }) => {
        observed.push({ attemptId, status })
      },
    })
    expect(observed.at(-1)).toEqual({ attemptId: observed[0]!.attemptId, status: 'cancelled' })
    expect(out).toEqual([
      { type: 'error', reason: 'aborted', code: 'ABORTED', message: 'aborted', retryable: false },
    ])
  })

  it.each(['error', 'throw'] as const)(
    'returns a retryable mid-stream transport %s to its caller',
    async (mode) => {
      const stream: StreamImpl = () =>
        (async function* () {
          yield {
            type: 'thinking_delta',
            delta: 'partial reasoning',
            contentIndex: 0,
            partial: msg(''),
          } as never
          if (mode === 'throw') throw new Error('private unclassified failure')
          yield { type: 'error', reason: 'error', error: msg('private unclassified failure') } as never
        })()
      const out = await drain(adapter({ streamImpl: stream }), { timeoutMs: slow })
      expect(out[0]).toMatchObject({ type: 'thinking_delta', delta: 'partial reasoning' })
      expect(out.at(-1)).toMatchObject({ type: 'error', code: 'TRANSPORT', retryable: true })
      expect(JSON.stringify(out.at(-1))).not.toContain('private')
    },
  )

  it.each([
    ['401 Unauthorized', 'error', 'AUTH'],
    ['Unexpected token in JSON', 'error', 'FORMAT'],
    ['', 'aborted', 'ABORTED'],
  ] as const)('does not retry a classified %s after model output', async (message, reason, code) => {
    const out = await drain(
      adapter({
        streamImpl: scripted(
          { type: 'thinking_delta', delta: 'partial', contentIndex: 0, partial: msg('') },
          { type: 'error', reason, error: msg(message, reason) },
        ),
      }),
      { timeoutMs: slow },
    )
    expect(out.at(-1)).toMatchObject({ type: 'error', code, retryable: false })
  })

  it.each([0, 1])('books both failed attempts when only attempt %i reports reasoning', async (reported) => {
    let index = 0
    const a = adapter({
      maxRetries: 1,
      sleep: async () => {},
      streamImpl: (...args) =>
        scripted({
          type: 'error',
          reason: 'error',
          error: msg('503 unavailable', 'error', {
            input: 30,
            output: 20,
            ...(index++ === reported ? { reasoning: 2 } : {}),
          }),
        })(...args),
    })
    const events = await drain(a, { timeoutMs: slow })
    expect(events).toMatchObject([
      { type: 'usage', tokens: { input: 60, output: 40 } },
      { type: 'error', retryable: false },
    ])
    expect(events[0]).not.toHaveProperty('tokens.reasoning')
  })
  it('discards private partial reasoning across two empty attempts and stops', async () => {
    let attempts = 0
    const a = adapter({
      maxRetries: 5,
      sleep: async () => {},
      streamImpl(...args) {
        attempts++
        return scripted(
          { type: 'thinking_delta', delta: 'unfinished', contentIndex: 0, partial: msg('') },
          { type: 'error', reason: 'error', error: msg('503 dropped', 'error', { input: 3, output: 2 }) },
        )(...args)
      },
    })
    a.bindCredential('gw', 'k')
    const recorded: unknown[] = []
    const events = await drain(a, {
      timeoutMs: slow,
      reportAttempt: async (attempt) => {
        if (attempt.providerActualTokens) recorded.push(attempt.providerActualTokens)
      },
    })
    expect(recorded).toEqual(Array(2).fill({ input: 3, output: 2, cacheRead: 0, cacheWrite: 0 }))
    expect(events).toMatchObject([
      { type: 'usage', tokens: { input: 6, output: 4 } },
      { type: 'error', retryable: false },
    ])
    expect(attempts).toBe(2)
  })

  // The default nobody walks. maxRetries defaults to 5 extra attempts, so one retryable failure
  // becomes six requests for anyone who does not pass the option. Every other case in this
  // package passes it explicitly, so the number a real assembly gets was proved by nothing.
  it('the default retry budget is 5, so a retryable failure is attempted six times', async () => {
    let attempts = 0
    const flaky: StreamImpl = () => {
      attempts++
      return (async function* () {
        yield { type: 'error', reason: 'error', error: msg('503 Service Unavailable') } as never
      })()
    }
    const a = new PiAdapter({
      manualRoutes: [route],
      streamImpl: flaky,
      sleep: async () => {},
      ledger: memoryRetryLedger(),
    })
    a.bindCredential('gw', 'k')
    await drain(a, { timeoutMs: slow })
    expect(attempts).toBe(6)
  })

  const flakyAdapter = (config: { maxRetries?: number } = {}) => {
    const count = { attempts: 0 }
    const stream: StreamImpl = () => {
      count.attempts++
      return (async function* () {
        yield { type: 'error', reason: 'error', error: msg('503 Service Unavailable') } as never
      })()
    }
    const a = new PiAdapter({
      manualRoutes: [route],
      streamImpl: stream,
      sleep: async () => {},
      ledger: memoryRetryLedger(),
      ...config,
    })
    a.bindCredential('gw', 'k')
    return { a, count }
  }

  // Only TRANSPORT keeps what the adapter says: the guard clamps RATE_LIMIT and TIMEOUT to retryable by
  // code, so those two are still asked again by the caller after the adapter has given up.
  it('hands its caller a final failure once its own retries are spent, so the caller does not ask six more times', async () => {
    const { a, count } = flakyAdapter()
    const out = await drain(a, { timeoutMs: slow })
    expect(count.attempts).toBe(6)
    expect(out.at(-1)).toMatchObject({ type: 'error', code: 'TRANSPORT', retryable: false })
  })

  it('leaves the decision to its caller when it was told not to retry or was configured not to', async () => {
    const off = flakyAdapter()
    expect((await drain(off.a, { timeoutMs: slow, retry: false })).at(-1)).toMatchObject({ retryable: true })
    expect(off.count.attempts).toBe(1)
    const none = flakyAdapter({ maxRetries: 0 })
    expect((await drain(none.a, { timeoutMs: slow })).at(-1)).toMatchObject({ retryable: true })
    expect(none.count.attempts).toBe(1)
  })
})

// The gate this task must not remove. One case per refusal, so a rewrite of stream() that drops any
// of them is red in this file rather than in a leak.
describe('credential fail-closed gate', () => {
  it('a route that neither declares keyless nor binds a credential is refused before the socket', async () => {
    const { credentialRef: _ref, ...bare } = route
    const a = new PiAdapter({ manualRoutes: [bare], streamImpl: hang, maxRetries: 0 })
    expect(await drain(a)).toEqual([
      { type: 'error', reason: 'error', code: 'AUTH', message: 'route=gw', retryable: false },
    ])
  })

  it('a route that names a credentialRef and was handed nothing is refused', async () => {
    const a = new PiAdapter({ manualRoutes: [route], streamImpl: hang, maxRetries: 0 })
    expect(await drain(a)).toEqual([
      { type: 'error', reason: 'error', code: 'AUTH', message: 'route=gw', retryable: false },
    ])
  })

  // On these apis the client library authenticates from the host itself, so honouring `keyless`
  // would ship the deployment's own cloud identity to whatever endpoint the route named - and the
  // route name is configuration. The declaration is refused rather than obeyed.
  it.each([...AMBIENT_CREDENTIAL_APIS])('keyless is refused on %s', async (api) => {
    const { credentialRef: _ref, ...rest } = route
    const a = new PiAdapter({
      manualRoutes: [{ ...rest, api, keyless: true }],
      streamImpl: hang,
      maxRetries: 0,
    })
    const e = (await drain(a))[0] as { code: string; message: string; retryable: boolean }
    expect(e.code).toBe('AUTH')
    expect(e.retryable).toBe(false)
    expect(e.message).toContain('keyless refused')
  })

  // The positive control. A gate that refuses everything proves nothing, so the same fixture with a
  // credential actually bound reaches the wire and the request carries that credential and no other.
  it.each(['openai-completions', 'openai-codex-responses'] as const)(
    'a properly bound %s route reaches the wire with its credential and deployment transport',
    async (api) => {
      const keys: Array<string | undefined> = []
      const seen: StreamImpl = (_model, _context, options) => {
        keys.push(options?.apiKey)
        if (api === 'openai-codex-responses') expect(options?.transport).toBe('sse')
        return (async function* () {
          yield { type: 'done', reason: 'stop', message: msg('', 'stop') } as never
        })()
      }
      const a = new PiAdapter({ manualRoutes: [{ ...route, api }], streamImpl: seen, maxRetries: 0 })
      a.bindCredential('gw', 'sk-bound')
      expect((await drain(a, { timeoutMs: slow })).map((e) => e.type)).toEqual(['usage', 'done'])
      expect(keys).toEqual(['sk-bound'])
    },
  )

  // A credential bound for one route is not a credential for another. Two routes on one adapter, one
  // of them keyed: the unkeyed one is refused rather than served from its neighbour's secret.
  it('does not serve one route from another route’s credential', async () => {
    const other = { ...route, route: 'other', credentialRef: 'secret://ai/other' }
    const a = new PiAdapter({ manualRoutes: [route, other], streamImpl: hang, maxRetries: 0 })
    a.bindCredential('gw', 'sk-gw')
    const out: WireEvent[] = []
    for await (const e of a.stream('other', fakeRequest({ route: 'other', model: 'm' }), {
      signal: new AbortController().signal,
      toolNames: [],
      sessionKey: 'k',
      timeoutMs: slow,
    }))
      out.push(e)
    expect(out).toEqual([
      { type: 'error', reason: 'error', code: 'AUTH', message: 'route=other', retryable: false },
    ])
  })
})

// OVERFLOW, reached the way a user reaches it: through stream(), with the context window coming from
// the route's own catalogue record rather than from a test argument.
describe('context overflow through stream()', () => {
  it('classifies an overflow the provider spelled out, with nobody passing a window', async () => {
    const a = adapter({
      streamImpl: scripted({
        type: 'error',
        reason: 'error',
        error: msg("This model's maximum context length is 8192 tokens"),
      }),
    })
    a.bindCredential('gw', 'k')
    expect((await drain(a, { timeoutMs: slow })).at(-1)).toMatchObject({
      code: 'OVERFLOW',
      retryable: false,
    })
  })

  // The half that needs the window. A provider that truncated an oversized input and stopped for
  // length says nothing about a context at all: the only signal is that the input filled the window
  // the catalogue declared. Nobody but a test ever passed that number in, which is what made this
  // arm of the classification unreachable in production.
  it('classifies a silent overflow from the record window, which no caller supplies', async () => {
    const a = adapter({
      streamImpl: scripted({
        type: 'error',
        reason: 'error',
        error: msg('', 'length', { input: 8192, output: 0 }),
      }),
    })
    a.bindCredential('gw', 'k')
    expect((await drain(a, { timeoutMs: slow })).at(-1)).toMatchObject({
      code: 'OVERFLOW',
      retryable: false,
    })
  })
})

it.each(['Provider finish_reason: content_filter', 'connection closed', 'cancelled'])(
  'preserves measured provider usage before %s',
  (message) => {
    const error = msg(message, message === 'cancelled' ? 'aborted' : 'error', {
      input: 7,
      cacheRead: 3,
      output: 5,
      reasoning: 2,
    })
    const model = { contextWindow: 4096 } as Parameters<typeof translateEvent>[1]
    expect(translateEvent({ type: 'error', reason: 'error', error }, model, () => 0)).toMatchObject([
      { type: 'usage', tokens: { input: 7, output: 5, cacheRead: 3, cacheWrite: 0, reasoning: 2 } },
      { type: 'error' },
    ])
  },
)

it('keeps billed auth rejection eligible for existing credential recovery', async () => {
  let attempts = 0,
    refreshed = 0
  const a = adapter({
    maxRetries: 1,
    sleep: async () => {},
    resolveCredential: async () => ({ apiKey: 'test' }),
    recoverRejectedAuth: async () => {
      refreshed++
      return true
    },
    streamImpl: (...args) => {
      attempts++
      return scripted({
        type: 'error',
        reason: 'error',
        error: msg('401 Unauthorized', 'error', { input: 7 }),
      })(...args)
    },
  })
  const out = await drain(a, { timeoutMs: slow })
  expect(out.filter((e) => e.type === 'usage').at(-1)).toMatchObject({ tokens: { input: 14 } })
  expect(attempts).toBe(2)
  expect(refreshed).toBe(1)
})
it.each([-1, 0.5, Number.NaN, 6])(
  'omits invalid optional reasoning count %s on failed streams',
  (reasoning) => {
    const model = { contextWindow: 4096 } as Parameters<typeof translateEvent>[1]
    const out = translateEvent(
      {
        type: 'error',
        reason: 'error',
        error: msg('connection closed', 'error', { input: 7, output: 5, reasoning }),
      },
      model,
      () => 0,
    )
    expect(out[0]).toMatchObject({ type: 'usage', tokens: { input: 7 } })
    expect(out[0]?.type === 'usage' && out[0].tokens.reasoning).toBeUndefined()
  },
)
