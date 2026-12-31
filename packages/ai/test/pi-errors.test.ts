import type { AssistantMessage } from '@earendil-works/pi-ai'
import { describe, expect, it, vi } from 'vitest'
import { observeBadRequest } from '../src/adapters/pi/bad-request-response.js'
import { classifyPiError, quotaNote } from '../src/adapters/pi/errors.js'
import { PiAdapter, toPiModel } from '../src/adapters/pi/index.js'
import { networkEvent, networkFailure, watchResponse } from '../src/adapters/pi/network.js'
import { AGNES_AI_BASE_URL, buffersToolCalls } from '../src/adapters/pi/providers/agnes-ai.js'
import { translateEvent } from '../src/adapters/pi/translate.js'
import * as piWire from '../src/adapters/pi/wire.js'
import { AMBIENT_CREDENTIAL_APIS } from '../src/adapters/pi/wire.js'
import type { WireEvent } from '../src/index.js'
import { memoryRetryLedger } from '../src/retry.js'
import { contextWindowErrors, fakeModel, fakeRequest } from '../testkit/index.js'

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
  it('retains only the content refusal marker from an explicit 400 rejection', () => {
    expect(
      classifyPiError(
        msg('400 {"error":{"code":"content_policy_violation","message":"private prompt"}}'),
        undefined,
        400,
      ),
    ).toEqual({
      code: 'FORMAT',
      message: 'status=400 content_refusal',
      retryable: false,
    })
    expect(
      classifyPiError(msg('400 Invalid request: unknown parameter content_filter'), undefined, 400).message,
    ).toBe('status=400')
    expect(
      classifyPiError(msg('400 Request was rejected by the content filter'), undefined, 400).message,
    ).toBe('status=400 content_refusal')
    for (const error of [
      { code: 'content_filter' },
      { code: 'BadRequest', innererror: { code: 'ResponsibleAIPolicyViolation' } },
      { type: 'invalid_request_error', code: 'content_filter' },
    ])
      for (const status of [undefined, 400, '400'])
        expect(classifyPiError(msg(JSON.stringify({ error: { ...error, status } })), undefined, 400)).toEqual(
          {
            code: 'FORMAT',
            message: 'status=400 content_refusal',
            retryable: false,
          },
        )
    const detail = 'Request was rejected due to content filter configuration being invalid'
    const leaf = { code: 'content_filter' }
    const wrapped = { status: 400, code: 'BadRequest', innererror: leaf }
    const deep = Array.from({ length: 12 }).reduce<object>((cause) => ({ cause }), leaf)
    for (const body of [
      JSON.stringify({ error: { status: 400, cause: deep } }),
      ...[undefined, null, []].map((error) =>
        JSON.stringify({ type: 'error', error, code: 'context_length_exceeded' }),
      ),
      JSON.stringify({ type: 'error', code: 'InvalidArgument', error: { code: 'context_length_exceeded' } }),
      JSON.stringify({ type: 'error', error: { type: 'error', code: 'context_length_exceeded' } }),
      ...[401, 403, 422, 429, '429', 503, '503'].flatMap((status) =>
        [leaf, wrapped].map((error) => JSON.stringify({ error: { ...error, status } })),
      ),
      JSON.stringify({ error: { ...wrapped, innererror: { ...leaf, status: 503 } } }),
      JSON.stringify({ error: { ...wrapped, details: [{ code: 'InvalidArgument', status: 503 }] } }),
      JSON.stringify({ error: { ...wrapped, details: [{ code: 'AuthenticationError', status: 429 }] } }),
      JSON.stringify({ error: { ...wrapped, details: [{ message: 'incomplete' }, { status: 503 }] } }),
      JSON.stringify({ error: { ...leaf, message: '503' + 'x'.repeat(32_768) } }),
      ...['InvalidArgument', 'authentication_error', 'UnknownProviderError'].map((code) =>
        JSON.stringify({
          error: {
            code: 'BadRequest',
            status: 400,
            innererror: { code: 'ResponsibleAIPolicyViolation' },
            details: [{ code }],
          },
        }),
      ),
      JSON.stringify({
        error: { code: 'content_filter', metadata: { nested: { code: 'InvalidArgument' } } },
      }),
      JSON.stringify({ error: { code: 'content_filter', errors: [{ error: { code: 'InvalidArgument' } }] } }),
      JSON.stringify({
        error: {
          code: 'content_filter',
          status: 400,
          details: Array.from({ length: 65 }, () => ({ code: 'content_filter' })),
        },
      }),
      ...['InvalidArgument', 'invalid_parameter', 'authentication_error', 'model_not_found'].map((code) =>
        JSON.stringify({ error: { status: 400, code, innererror: { code: 'content_filter' } } }),
      ),
      JSON.stringify({
        error: { code: 'BadRequest', param: 'content_filter', innererror: { code: 'content_filter' } },
      }),
      JSON.stringify({ error: { code: 'invalid_parameter', message: detail } }),
      JSON.stringify({ code: 'invalid_parameter', message: 'Request was rejected by the content filter' }),
    ]) {
      expect(classifyPiError(msg(`400 ${body}`), undefined, 400)).toEqual({
        code: 'FORMAT',
        message: 'status=400',
        retryable: false,
      })
    }
    // Change the diagnostic alone while keeping the provider's explicit overflow code.
    for (const diagnostic of [
      'HTTP 401',
      'status_code=403',
      'Status code: 401',
      'Rejected. 403: insufficient privileges',
      'Invalid credentials',
      'Bad access token',
      'Authentication token was revoked',
      'Credentials are not configured',
      'No credentials were supplied',
      'No API key.',
      'Authorization required',
      'Access denied',
      'Request is forbidden',
      'You are unauthorized',
      'Forbidden access',
      'Unauthorized operation',
    ]) {
      const error = { code: 'context_length_exceeded', message: diagnostic }
      expect(classifyPiError(msg(JSON.stringify({ error })), 8192, 400), diagnostic).toEqual({
        code: 'FORMAT',
        message: 'status=400',
        retryable: false,
      })
    }
    for (const code of ['context_length_exceeded', 'model_context_window_exceeded', 'request_too_large']) {
      for (const [message, expected] of [
        ['A different service rejected the operation.', 'FORMAT'],
        ['Bearer token expired', 'FORMAT'],
        ['The service could not renew your credentials or session tokens.', 'FORMAT'],
        ['API context is missing.', 'FORMAT'],
        ['The response mentioned max_completion_tokens.', 'FORMAT'],
        ['A max_tokens value was supplied.', 'FORMAT'],
        ['Request body was truncated before the closing brace.', 'FORMAT'],
        ['The prompt was truncated (the response body was truncated).', 'FORMAT'],
        ['The prompt was truncated when the response body was truncated.', 'FORMAT'],
        ['The prompt’s token budget limit is 8192 and the usage limit was exceeded.', 'FORMAT'],
        ['Model capacity was reported.', 'FORMAT'],
        ['The input mentions model capacity.', 'FORMAT'],
        ['The account exceeds the limit of 100.', 'FORMAT'],
        ['This exceeds model capacity.', 'FORMAT'],
        ['Input was accepted. The account exceeded its monthly limit.', 'FORMAT'],
        ['The request size exceeds the limit of 100.', 'OVERFLOW'],
        ['The conversation exceeds the available size limit.', 'OVERFLOW'],
        ['The input is too large.', 'OVERFLOW'],
        ['The conversation was too long.', 'OVERFLOW'],
        ['The account is too large.', 'FORMAT'],
        ['The record is unchanged, 413 bytes remain.', 'FORMAT'],
        ['The request exceeded the character limit.', 'OVERFLOW'],
        ['Number of messages exceeds the available capacity.', 'OVERFLOW'],
        ['The input exceeds its token budget limit.', 'OVERFLOW'],
        ['You exceeded your monthly token budget limit.', 'FORMAT'],
        ['The input was accepted. Truncation is disabled.', 'FORMAT'],
        ['Input was accepted, but truncation is disabled.', 'FORMAT'],
        ['Prompt is too long. No record of any authentication failure.', 'OVERFLOW'],
        ['Prompt is too long. It was not due to an invalid token.', 'OVERFLOW'],
        ['Prompt is too long. Never encountered an authentication error.', 'OVERFLOW'],
        ['Prompt is too long. 并非任何账单异常。', 'OVERFLOW'],
        ['The input exceeds the available capacity.', 'OVERFLOW'],
        ['The prompt was truncated.', 'OVERFLOW'],
        ['The model truncated the input.', 'OVERFLOW'],
        ['提示词已被截断。', 'OVERFLOW'],
        ['Prompt is too long. No invalid JSON parse error occurred.', 'OVERFLOW'],
        ['输入长度超过上下文窗口。没有欠费。', 'OVERFLOW'],
        ['输出超过账户上限。', 'FORMAT'],
        ['响应序列化时发生截断。', 'FORMAT'],
        ['Input truncation is disabled.', 'OVERFLOW'],
        ['请缩短输入或启用自动截断。', 'OVERFLOW'],
        ['Lower your max_output_tokens.', 'OVERFLOW'],
        ['Decrease our max_completion_tokens to 2048.', 'OVERFLOW'],
        ['Prompt is too long. This was not a JSON parse error.', 'OVERFLOW'],
        ['Prompt is too long. The request ended without a billing failure.', 'OVERFLOW'],
        ['Prompt is too long. No model capacity is temporarily unavailable.', 'OVERFLOW'],
        ['Reduce max_tokens to fit the model.', 'OVERFLOW'],
        ['The max_output_tokens parameter must be at most 8192.', 'OVERFLOW'],
        ['The prompt length is 49500.', 'OVERFLOW'],
        ['   ', 'OVERFLOW'],
        ['Requested output: 512 tokens.', 'OVERFLOW'],
        ['Input length: 2048.', 'OVERFLOW'],
        ['403-token reduction required.', 'OVERFLOW'],
        ['Prompt is too long. This was not an invalid token.', 'OVERFLOW'],
        ['Prompt is too long. Retrying without an invalid token is allowed.', 'OVERFLOW'],
        ['Prompt is too long. No authentication failure was reported.', 'OVERFLOW'],
        ['Prompt is too long. This is not an authentication failure.', 'OVERFLOW'],
        ['Prompt is too long. The max_tokens parameter must be at most 8000.', 'OVERFLOW'],
      ]) {
        const error = { code, message }
        expect(classifyPiError(msg(JSON.stringify({ error })), 8192, 400).code, `${code}: ${message}`).toBe(
          expected,
        )
      }
    }
    for (const message of [null, 403, ['ignored'], { diagnostic: 'unreadable' }]) {
      const error = { code: 'context_length_exceeded', message }
      expect(classifyPiError(msg(JSON.stringify({ error })), 8192, 400).code).toBe('FORMAT')
    }
    for (const fault of [
      'Forbidden API key',
      'API key is not available',
      'Bearer token expired',
      'The field "top_k" must be a non-negative integer',
      'response_format must be one of the supported values',
      'Parameter options cannot be null',
      'Expected an array for field tools',
      'The temperature argument is not a number',
      'max_tokens should be >= 1',
      'Validation error: Details: Expected a number for parameter temperature',
      'Request_error: error: max_tokens must be a positive integer',
      'No billing issue occurred, but the gateway is temporarily unavailable',
      'Unexpected token while reading JSON',
      'Unexpected end of JSON',
      'Unterminated string in JSON at position 17',
      'Failed to parse JSON',
      'JSON decoding error',
      'JSON deserialisation error',
      'The parallel requests limit was reached',
      'Your account exceeded its token usage limit',
      'The number of parallel requests exceeds capacity',
      'The billing limit has been exceeded',
      '没有任何欠费，但账户被冻结。',
      'No evidence of an invalid token was found, but the API key was revoked.',
      'No billing error occurred, but Unauthorized.',
      'Quota exceeded for this account',
      'The request timed out at the gateway',
      'The service is overloaded',
      'Rate limit exceeded, retry in one minute',
      "Model 'gpt-4.1' not found",
    ]) {
      const error = { code: 'context_length_exceeded', message: `Prompt is too long. ${fault}.` }
      expect(classifyPiError(msg(JSON.stringify({ error })), 8192, 400).code, fault).toBe('FORMAT')
    }
    const numericLimit = {
      code: 'context_length_exceeded',
      message: 'Maximum context length: 403,200 tokens.',
    }
    expect(classifyPiError(msg(JSON.stringify({ error: numericLimit })), 8192, 400).code).toBe('OVERFLOW')
    for (const [label, error, overflow, envelope] of contextWindowErrors)
      expect(classifyPiError(msg(JSON.stringify({ error, ...envelope })), 8192, 400), label).toEqual({
        code: overflow ? 'OVERFLOW' : 'FORMAT',
        message: 'status=400',
        retryable: false,
      })
    expect(classifyPiError(msg(detail), undefined, 400).message).not.toContain('content_refusal')
    for (const [status, code] of [
      [429, 'RATE_LIMIT'],
      [503, 'TRANSPORT'],
    ] as const)
      expect(
        classifyPiError(
          msg(JSON.stringify({ error: { message: 'temporarily unavailable' } })),
          undefined,
          status,
        ),
      ).toMatchObject({ code, retryable: true })
    expect(classifyPiError(msg('400 malformed request'), undefined, 400).message).toBe('status=400')
  })

  it('accepts only complete 400 diagnostics from the matching SDK route', () => {
    const refusal = '{"error":{"code":"content_filter"}}'
    const blocked = '{"error":{"code":"content_filter","status":429}}'
    for (const [api, provider, prefix] of [
      ['azure-openai-responses', 'gw', 'Azure OpenAI API error'],
      ['openai-responses', 'openai', 'OpenAI API error'],
      ['openai-responses', 'gw', 'gw API error'],
      ['mistral-conversations', 'mistral', 'Mistral API error'],
    ] as const) {
      const classify = (text: string) => classifyPiError({ ...msg(text), api, provider }, undefined, 400)
      for (const body of [refusal, '400 ' + refusal])
        expect(classify(prefix + ' (400): ' + body)).toMatchObject({
          message: 'status=400 content_refusal',
          retryable: false,
        })
      for (const diagnostic of [
        prefix + ' (400): ' + blocked,
        prefix + ' (503): ' + refusal,
        prefix + ' (400): 429 ' + refusal,
        'unexpected SDK error (400): ' + refusal,
        prefix + ' (400): {"status":503',
        prefix + ' (400): ' + refusal + '... [truncated 12 chars]',
        'invalid 503 document',
        'Azure OpenAI API error: prompt is too long',
      ])
        expect(classify(diagnostic)).toEqual({ code: 'FORMAT', message: 'status=400', retryable: false })
    }
  })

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
    ['No API key found for this provider', 'AUTH', false, undefined],
    ['429 Too Many Requests, retry-after: 7', 'RATE_LIMIT', true, 7000],
    ['rate limit exceeded', 'RATE_LIMIT', true, undefined],
    ['402 insufficient credit', 'QUOTA', false, undefined],
    ['request timed out after 30s', 'TIMEOUT', true, undefined],
    ['404 model gpt-x not found', 'NO_MODEL', false, undefined],
    ['bad request: malformed JSON', 'FORMAT', false, undefined],
    ['content_refusal: parse error', 'FORMAT', false, undefined],
    ['422 unexpected token', 'FORMAT', false, undefined],
    ['408 status code (no body)', 'TIMEOUT', true, undefined],
    ['Unexpected token < in JSON', 'TRANSPORT', true, undefined],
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

  it('requires a complete bounded HTTP body and leaves the SDK response readable', async () => {
    const body = JSON.stringify({ error: { code: 'content_filter' } })
    const model = toPiModel(route, route.models[0]!, {})
    const observe = (res: Response, signal = new AbortController().signal) =>
      observeBadRequest(res, model, signal)
    const response = (content: BodyInit, headers: Record<string, string> = {}) =>
      new Response(content, { status: 400, headers: { 'content-type': 'application/json', ...headers } })
    const bytes = new TextEncoder().encode(body)
    for (const size of [32_768, 32_769]) {
      const padded = body.padEnd(size)
      const res = response(padded)
      expect(await observe(res)).toBe(size === 32_768 ? 'refusal' : 'conflict')
      expect(await res.text()).toBe(padded)
    }
    const used = response(body)
    await used.text()
    for (const res of [
      used,
      response('{'),
      response(new Uint8Array([...bytes, 0xff])),
      response(body, { 'content-length': String(bytes.length + 1) }),
      response('content_filter'),
      response(
        new ReadableStream({
          start(c) {
            c.error(new Error('private'))
          },
        }),
      ),
    ])
      expect(await observe(res)).toBe('conflict')
    const abort = new AbortController()
    const stalled = response(
      new ReadableStream({
        start(c) {
          c.enqueue(bytes)
        },
      }),
    )
    const pending = observe(stalled, abort.signal)
    abort.abort()
    expect(await pending).toBe('conflict')
    await stalled.body?.cancel()
  })

  it('retains only allowlisted network facts from nested causes and body failures', async () => {
    const raw = Object.assign(new Error('private URL and credential'), { code: 'ECONNRESET' })
    const wrapped = new TypeError('terminated')
    expect(networkFailure(new Error('body failed', { cause: wrapped }), 'body')).toEqual({
      phase: 'body',
      code: 'TRANSPORT',
      retryable: true,
    })
    expect(
      networkFailure(new Error('terminated', { cause: { code: 'CERT_HAS_EXPIRED' } }), 'body')?.retryable,
    ).toBe(false)
    expect(networkFailure({ cause: { code: 'TRANSPORT' } }, 'stream')).toEqual({
      phase: 'stream',
      code: 'TRANSPORT',
      retryable: true,
    })
    expect(networkFailure(new Error('account terminated'), 'body')).toBeUndefined()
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
    it.each([undefined, 200, 400, 401, 402, 403, 404, 422])(
      'limits packet recovery to successful streams or absent status (%s)',
      (status) => {
        for (const message of [
          'Unexpected end of JSON input',
          'Malformed packet',
          'SyntaxError',
          "Expected property name or '}' in JSON at position 1",
        ]) {
          expect(classifyPiError(msg(message), undefined, status).retryable).toBe(
            status === undefined || status === 200,
          )
        }
      },
    )
    it.each(['请求超时', ''])('uses the observed timeout status regardless of body', (body) => {
      expect(classifyPiError(msg(body), undefined, 408)).toMatchObject({ code: 'TIMEOUT', retryable: true })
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
      expect(bare).toMatchObject({ type: 'error', code: 'TRANSPORT', retryable: true })
    })
    it('200 status mid-stream error falls through to the text rules', () => {
      expect(classifyPiError(msg("Unexpected token '<'"), undefined, 200)).toMatchObject({
        code: 'TRANSPORT',
        retryable: true,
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

it.each([
  ['construction', 0, false],
  ['construction', 1, false],
  ['iterator acquisition', 0, false],
  ['iterator acquisition', 1, false],
  ['iterator acquisition', 1, true],
] as const)('ends failed %s with maxRetries=%i and cancelled=%s', async (stage, maxRetries, cancelled) => {
  const caller = new AbortController()
  const diagnostic = 'private synthetic stream failure'
  const fail = () => {
    if (cancelled) caller.abort()
    throw new Error(diagnostic, { cause: { code: 'ECONNRESET' } })
  }
  const close = vi.fn()
  const sleep = vi.fn(async () => {})
  const reportRetry = vi.fn()
  let attemptSignal: AbortSignal | undefined
  const streamImpl = vi.fn<StreamImpl>((_model, _context, options) => {
    attemptSignal = options?.signal
    if (stage === 'construction') return fail()
    return { [Symbol.asyncIterator]: fail, return: close }
  })
  const observed: Array<{ attemptId: string; status: string; closed: boolean }> = []
  const events = await drain(adapter({ streamImpl, maxRetries, sleep }), {
    signal: caller.signal,
    timeoutMs: slow,
    reportRetry,
    reportAttempt: async ({ attemptId, status }) => {
      observed.push({ attemptId, status, closed: attemptSignal?.aborted ?? false })
    },
  })
  expect(events).toEqual([
    cancelled
      ? { type: 'error', reason: 'aborted', code: 'ABORTED', message: 'aborted', retryable: false }
      : {
          type: 'error',
          reason: 'error',
          code: 'TRANSPORT',
          message: 'network phase=stream code=ECONNRESET',
          retryable: false,
        },
  ])
  expect(observed).toEqual([
    { attemptId: expect.any(String), status: 'not-sent', closed: false },
    { attemptId: observed[0]?.attemptId, status: cancelled ? 'cancelled' : 'unknown', closed: true },
  ])
  expect(streamImpl).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
  expect(sleep).not.toHaveBeenCalled()
  expect(reportRetry).not.toHaveBeenCalled()
})

it('keeps a synchronous payload refusal classified as FORMAT during stream construction', async () => {
  const a = adapter({
    maxRetries: 1,
    manualRoutes: [
      { ...route, models: [fakeModel({ id: 'm', route: 'gw', inputLimits: { maxRequestBytes: 16 } })] },
    ],
    streamImpl(model, _context, options) {
      void options?.onPayload?.({ messages: [], synthetic: 'private fixture payload' }, model)
      throw new Error('expected a local payload refusal')
    },
  })
  a.bindCredential('gw', 'k')
  expect(await drain(a, { timeoutMs: slow })).toEqual([
    {
      type: 'error',
      reason: 'error',
      code: 'FORMAT',
      message: 'The model request exceeds 16 bytes. Reduce images or start a new conversation.',
      retryable: false,
    },
  ])
})

it.each(['construction', 'iterator acquisition', 'fetch entered', 'abort', 'exhausted'] as const)(
  'retries a synchronous DNS failure only while dispatch is still excluded (%s)',
  async (stage) => {
    const caller = new AbortController()
    const fail = () => {
      throw new Error('synthetic DNS failure', { cause: { syscall: 'getaddrinfo', code: 'EAI_AGAIN' } })
    }
    const completed = scripted({ type: 'done', reason: 'stop', message: msg('', 'stop') })
    const impl = vi.spyOn(piWire, 'streamOverApi').mockImplementationOnce((_model, _context, options) => {
      if (stage === 'fetch entered') void options?.fetch?.('invalid local test URL').catch(() => {})
      if (stage === 'iterator acquisition') return { [Symbol.asyncIterator]: fail } as never
      return fail()
    })
    impl.mockImplementation((...args) => completed(...args) as never)
    const sleep = vi.fn(async () => {
      if (stage === 'abort') caller.abort()
    })
    const retry = vi.fn()
    try {
      const a = new PiAdapter({ manualRoutes: [route], maxRetries: stage === 'exhausted' ? 0 : 1, sleep })
      a.bindCredential('gw', 'k')
      const events = await drain(a, { signal: caller.signal, timeoutMs: slow, reportRetry: retry })
      if (stage === 'construction' || stage === 'iterator acquisition') {
        expect(events.at(-1)).toMatchObject({ type: 'done' })
        expect(impl).toHaveBeenCalledTimes(2)
        expect(retry).toHaveBeenCalledWith(expect.objectContaining({ code: 'TRANSPORT' }))
      } else {
        expect(events).toMatchObject([
          stage === 'abort'
            ? { type: 'error', code: 'ABORTED', retryable: false }
            : { type: 'error', code: 'TRANSPORT', retryable: false },
        ])
        expect(impl).toHaveBeenCalledTimes(1)
      }
    } finally {
      impl.mockRestore()
    }
  },
)

it.each([
  { maxRetries: 0, cancelled: false, expected: 1, retryable: true },
  { maxRetries: 1, cancelled: false, expected: 2, retryable: false },
  { maxRetries: 1, cancelled: true, expected: 1, retryable: false },
])(
  'keeps next() transport retry and cleanup with maxRetries=$maxRetries and cancelled=$cancelled',
  async ({ maxRetries, cancelled, expected, retryable }) => {
    const ac = new AbortController()
    let attempts = 0
    const closed: Array<boolean | undefined> = []
    const out = await drain(
      adapter({
        streamImpl: (_model, _context, options) => ({
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              attempts++
              throw new Error('private transport body', { cause: { code: 'ECONNRESET' } })
            },
            return: async () => {
              closed.push(options?.signal?.aborted)
              return { done: true, value: undefined }
            },
          }),
        }),
        maxRetries,
        sleep: async () => {
          if (cancelled) ac.abort()
        },
      }),
      { signal: ac.signal, timeoutMs: slow },
    )
    expect(attempts).toBe(expected)
    expect(closed).toEqual(Array(expected).fill(true))
    expect(out).toMatchObject([{ type: 'error', code: cancelled ? 'ABORTED' : 'TRANSPORT', retryable }])
    expect(JSON.stringify(out)).not.toContain('private')
  },
)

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

  it.each(['error', 'throw', 'end', 'packet', 'syntax', 'tool'] as const)(
    'returns a mid-stream %s after a pre-content retry without appending another answer',
    async (mode) => {
      let attempts = 0
      const stream: StreamImpl = () =>
        (async function* () {
          if (++attempts === 1) {
            yield { type: 'error', reason: 'error', error: msg('503') } as const
            return
          }
          if (mode === 'tool') {
            yield { type: 'toolcall_start', contentIndex: 0, partial: msg('') } as const
            yield { type: 'toolcall_delta', delta: 'partial', contentIndex: 0, partial: msg('') } as const
            throw new TypeError('terminated')
          }
          yield { type: 'text_delta', delta: 'partial', contentIndex: 0, partial: msg('') } as const
          if (mode === 'throw') throw new Error('private unclassified failure')
          if (mode === 'syntax') throw new SyntaxError('private damaged packet')
          if (mode !== 'end')
            yield {
              type: 'error',
              reason: 'error',
              error: msg(mode === 'packet' ? 'Unexpected end of JSON input' : 'private unclassified failure'),
            } as const
        })()
      const out = await drain(adapter({ streamImpl: stream, maxRetries: 2, sleep: async () => {} }), {
        timeoutMs: slow,
      })
      expect(out).toMatchObject([
        { type: mode === 'tool' ? 'toolcall_delta' : 'text_delta', delta: 'partial' },
        { type: 'error', code: 'TRANSPORT', retryable: true },
      ])
      expect(attempts).toBe(2)
      expect(JSON.stringify(out.at(-1))).not.toContain('private')
    },
  )
  it.each([
    ['401 Unauthorized', 'error', 'AUTH'],
    ['400 Unexpected token in JSON', 'error', 'FORMAT'],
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

  it('asks four times when the connection keeps dropping under held-back reasoning', async () => {
    let attempts = 0
    const a = adapter({
      maxRetries: 5,
      sleep: async () => {},
      streamImpl: () =>
        (async function* () {
          attempts++
          yield { type: 'thinking_delta', delta: 'unfinished', contentIndex: 0, partial: msg('') } as const
          throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
        })(),
    })
    a.bindCredential('gw', 'k')
    expect(await drain(a, { timeoutMs: slow })).toMatchObject([
      {
        type: 'error',
        code: 'TRANSPORT',
        message: 'network phase=stream code=UND_ERR_SOCKET',
        retryable: false,
      },
    ])
    expect(attempts).toBe(4)
  })

  // The caller retries it, and asks for smaller steps because the answer had started.
  it('hands a response that goes silent under held-back reasoning to the caller', async () => {
    let attempts = 0
    const a = adapter({
      manualRoutes: [{ ...route, networkTimeouts: { streamIdleMs: 20 } }],
      maxRetries: 5,
      sleep: async () => {},
      streamImpl: () =>
        (async function* () {
          attempts++
          yield { type: 'thinking_delta', delta: 'unfinished', contentIndex: 0, partial: msg('') } as const
          await new Promise<never>(() => {})
        })(),
    })
    a.bindCredential('gw', 'k')
    expect(await drain(a, { timeoutMs: slow })).toMatchObject([
      { type: 'thinking_delta', delta: 'unfinished' },
      { type: 'error', code: 'TIMEOUT', message: 'stream idle timeout', retryable: true },
    ])
    expect(attempts).toBe(1)
  })

  // A restarting gateway cuts the open responses and then refuses the next ones for a moment.
  it('keeps the transport budget for a failure that discarded nothing after two drops', async () => {
    let attempts = 0
    const a = adapter({
      maxRetries: 5,
      sleep: async () => {},
      streamImpl: () =>
        (async function* () {
          attempts++
          if (attempts <= 2) {
            yield { type: 'thinking_delta', delta: 'unfinished', contentIndex: 0, partial: msg('') } as const
            throw Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' })
          }
          if (attempts === 3) yield { type: 'error', reason: 'error', error: msg('503 unavailable') } as const
          else {
            yield { type: 'text_delta', delta: 'recovered', contentIndex: 0, partial: msg('') } as const
            yield { type: 'done', reason: 'stop', message: msg('') } as const
          }
        })(),
    })
    a.bindCredential('gw', 'k')
    const events = await drain(a, { timeoutMs: slow })
    expect(events.filter((event) => event.type !== 'usage')).toMatchObject([
      { type: 'text_delta', delta: 'recovered' },
      { type: 'done' },
    ])
    expect(attempts).toBe(4)
  })

  // The default nobody walks. maxRetries defaults to 5 extra attempts, so one retryable failure
  // becomes six requests for anyone who does not pass the option. Every other case in this
  // package passes it explicitly, so the number a real assembly gets was proved by nothing.
  it.each([
    '503 Service Unavailable',
    'Unexpected end of JSON input',
    'terminated',
    'socket closed',
    'unexpected EOF',
    'TRANSPORT',
    'Stream ended without finish_reason',
    'silent EOF',
  ])('bounds persistent %s at six requests', async (message) => {
    let attempts = 0
    const flaky: StreamImpl = () => {
      attempts++
      return (async function* () {
        if (message !== 'silent EOF') yield { type: 'error', reason: 'error', error: msg(message) } as never
      })()
    }
    const a = new PiAdapter({
      manualRoutes: [route],
      streamImpl: flaky,
      sleep: async () => {},
      ledger: memoryRetryLedger(),
    })
    a.bindCredential('gw', 'k')
    expect((await drain(a, { timeoutMs: slow })).at(-1)).toMatchObject({ retryable: false })
    expect(attempts).toBe(6)
  })

  it.each([
    'terminated',
    'socket closed',
    'unexpected EOF',
    'TRANSPORT',
    'Stream ended without finish_reason',
  ])('bounds billed or visible generation for %s', async (message) => {
    for (const visible of [false, true]) {
      for (const output of [0, 8]) {
        let attempts = 0
        const a = adapter({
          maxRetries: 5,
          sleep: async () => {},
          streamImpl: () =>
            (async function* () {
              attempts++
              if (visible)
                yield { type: 'text_delta', contentIndex: 0, delta: 'a', partial: msg('') } as never
              yield {
                type: 'error',
                reason: 'error',
                error: msg(message, 'error', { input: 0, output }),
              } as never
            })(),
        })
        a.bindCredential('gw', 'k')
        expect((await drain(a, { timeoutMs: slow })).at(-1)).toMatchObject({ type: 'error' })
        expect(attempts).toBe(visible ? 1 : output ? 2 : 6)
      }
    }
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
