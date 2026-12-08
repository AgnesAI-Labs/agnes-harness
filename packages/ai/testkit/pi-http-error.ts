import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PiAdapter } from '../src/adapters/pi/index.js'
import { fakeModel } from './fake-adapter.js'
import { fakeRequest } from './faux-provider.js'

const qwen = { code: 'invalid_parameter_error', message: 'Range of input length should be [1, 8192]' }
const openai = {
  code: 'context_length_exceeded',
  type: 'invalid_request_error',
  param: 'messages',
  message: 'Your input exceeds the context window of this model',
}

type ErrorCase = readonly [label: string, error: object, overflow: boolean, envelope?: object]

const sharedRouteErrors: readonly ErrorCase[] = [
  ['OpenAI length', openai, true],
  ['explicit length without a message', { code: 'context_length_exceeded' }, true],
  ...[
    'No API key available for this request',
    'Unauthorized API key',
    'API key is required.',
    'Invalid token',
    ...[401, 403].flatMap((status) => [
      `Upstream returned status code ${status}.`,
      `Upstream returned status code: ${status}.`,
    ]),
    'max_tokens must be a positive integer.',
    'The max_tokens parameter must be greater than zero.',
    'Account configuration error',
    'Unrelated failure',
    'Service unavailable',
    'Billing account suspended',
    'You have exceeded your monthly spending limit.',
    'Your account has exceeded its monthly limit of 50,000 tokens.',
    'The monthly account token limit has been exceeded.',
    'Your account exceeded its token usage limit.',
    'The number of concurrent requests exceeds model capacity.',
    'Unexpected end of JSON input.',
    'Request body was truncated.',
    'The HTTP response body was truncated.',
    'The response body was truncated.',
    'The response body (including the final message) was truncated.',
    'The response body, including the final message, was truncated.',
    'The prompt (HTTP 401: Invalid credentials) was truncated.',
    'Input JSON was truncated.',
    'No evidence of a billing error was found, but service unavailable: maintenance.',
    '账单异常，请处理。',
    'Malformed JSON: request body was truncated before the closing brace.',
    '本月费用超过账户信用上限，请充值。',
    'Model capacity is temporarily unavailable.',
    'Service unavailable: scheduled maintenance.',
    'Billing account suspended due to nonpayment.',
    'Invalid request: max_tokens must be a positive integer.',
  ].flatMap((message): ErrorCase[] => [
    [`only ${message}`, { ...openai, message }, false],
    [`length followed by ${message}`, { ...openai, message: `${openai.message}. ${message}` }, false],
    [`detail with ${message}`, { ...openai, details: [{ message }] }, false],
  ]),
  ...[
    'Automatic truncation is forbidden for this model.',
    'Truncation of the input is disabled.',
    'The prompt cannot be truncated automatically.',
    'The prompt was truncated to leave room for the response.',
    'The prompt cannot be truncated automatically when a JSON response is requested.',
    ...["'", '’'].flatMap((quote) => [
      `The prompt exceeds the model${quote}s token budget limit.`,
      `The prompt${quote}s token budget limit is 8192 tokens.`,
    ]),
    'The input exceeds its token budget limit.',
    '输入长度超过模型的上下文窗口，请缩短输入后重试。',
    'The prompt exceeds model capacity.',
    'Please reduce the max_tokens to 2048.',
    'Please reduce your max_tokens to 2048.',
  ].flatMap((message): ErrorCase[] => [
    [`only ${message}`, { ...openai, message }, true],
    [`length followed by ${message}`, { ...openai, message: `${openai.message}. ${message}` }, true],
  ]),
  ['bare parameter name', { ...openai, message: 'The client omitted max_tokens.' }, false],
  ['non-string window diagnostic', { ...openai, message: 17 }, false],
  ['tagged length', openai, true, { type: 'error' }],
  ['tagged length plus auth', openai, false, { type: 'error', details: [{ message: 'Forbidden' }] }],
  ['tagged length plus status', openai, false, { type: 'error', status: 503 }],
  ...['HTTP 401: Invalid credentials', 'HTTP 403: Permission denied'].flatMap((message): ErrorCase[] => [
    [`OpenAI code with ${message}`, { ...openai, message }, false],
    [`OpenAI detail with ${message}`, { ...openai, details: [{ message }] }, false],
  ]),
  ...[
    'No API key change is required. Reduce the number of input tokens.',
    'No invalid token was found.',
    '账单状态正常。',
    '没有任何欠费。',
    'No evidence of a billing error was found.',
    'No evidence of an invalid token was found.',
    'No billing error occurred.',
    'No service unavailable error occurred.',
    'Reduce the max_tokens parameter.',
    'Reduce the input by 401 tokens.',
    ...[401, 402, 403].map((count) => `Input tokens: ${count}, requested output tokens: 8192.`),
    '403-token reduction required.',
    'Maximum context length: 403,200 tokens.',
    'No API key is required for this endpoint. Reduce the number of input tokens.',
  ].map(
    (explanation): ErrorCase => [
      explanation,
      { ...openai, message: `${openai.message}. ${explanation}` },
      true,
    ],
  ),
  [
    'OpenAI length mentioning tokens and parameters',
    {
      ...openai,
      message: `${openai.message} by 403 tokens. Adjust the max_tokens parameter to avoid an invalid parameter error.`,
    },
    true,
  ],
]

export const contextWindowErrors: readonly ErrorCase[] = [
  ...sharedRouteErrors,
  ['Qwen length', qwen, true],
  ['Qwen prefixed length diagnostic', { ...qwen, message: 'Invalid parameter: ' + qwen.message }, true],
  ['Qwen input parameter', { ...qwen, param: 'input' }, true],
  ['Qwen plus refusal', { ...qwen, innererror: { code: 'content_filter' } }, false],
  ['Qwen plus auth', { ...qwen, details: [{ code: 'authentication_error' }] }, false],
  [
    'Qwen plus parameter',
    { ...qwen, details: [{ code: 'invalid_parameter_error', message: 'unknown temperature' }] },
    false,
  ],
  ['Qwen plus unknown', { ...qwen, details: [{ code: 'UnknownProviderError' }] }, false],
  ['Qwen conflicting status', { ...qwen, status: 503 }, false],
  ['Qwen detail with conflicting status', { ...qwen, details: [{ statusCode: 429 }] }, false],
  ['Qwen under a generic wrapper', { code: 'BadRequest', innererror: qwen }, true],
  ['Qwen under refusal', { code: 'content_filter', innererror: qwen }, false],
  [
    'OpenAI with a refusal message',
    { ...openai, message: 'Request was rejected by the content filter.' },
    false,
  ],
  ['OpenAI plus refusal', { ...openai, details: [{ code: 'content_filter' }] }, false],
  ['refusal with sibling status', { code: 'content_filter' }, false, { status: 503 }],
  ['refusal with inner status', { code: 'content_filter', status: 503 }, false],
  ['OpenAI with sibling auth details', openai, false, { details: [{ code: 'authentication_error' }] }],
  ['OpenAI with inner auth details', { ...openai, details: [{ code: 'authentication_error' }] }, false],
  ['Qwen with sibling status', qwen, false, { status: 503 }],
  ...[
    'Invalid API key',
    'Incorrect API key provided',
    'Authentication failed',
    'Request rejected due to an invalid API key',
    'Unauthorized',
    'Forbidden',
    'No API key provided',
    'Invalid value for parameter: temperature',
    "Invalid value for 'temperature'",
    'Unsupported parameter: temperature',
    'Unknown parameter: top_p',
    'Invalid parameter: temperature',
    'Missing required parameter: model',
  ].flatMap((message): ErrorCase[] => [
    [`OpenAI code with ${message}`, { ...openai, message }, false],
    [`OpenAI detail with ${message}`, { ...openai, details: [{ message }] }, false],
  ]),
  ['refusal with an authentication message', { code: 'content_filter', message: 'Invalid API key' }, false],
] as const

export const windowErrorRoutes = [
  ['openai-completions', contextWindowErrors],
  ['azure-openai-responses', contextWindowErrors],
  ['openai-responses', sharedRouteErrors],
  ['anthropic-messages', sharedRouteErrors],
] as const

/** Return the error the installed SDK delivered for a single POST to a local HTTP endpoint. */
export async function piHttpError(
  api: (typeof windowErrorRoutes)[number][0],
  error: object,
  status = 400,
  envelope?: object,
) {
  const paths: string[] = []
  const server = createServer((req, res) => {
    paths.push(req.method + ' ' + new URL(req.url!, 'http://127.0.0.1').pathname)
    req.resume()
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ error, ...envelope }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
    const model = fakeModel({ id: 'fixture', route: 'local', api, baseUrl })
    const adapter = new PiAdapter({
      maxRetries: 0,
      manualRoutes: [{ route: 'local', api, baseUrl, credentialRef: 'secret://ai/local', models: [model] }],
    })
    adapter.bindCredential('local', 'fixture')
    const request = fakeRequest({ route: 'local', model: model.id })
    for await (const event of adapter.stream('local', request, {
      signal: AbortSignal.timeout(5000),
      toolNames: [],
      sessionKey: request.sessionKey,
      retry: false,
      timeoutMs: { firstToken: 5000, total: 5000 },
    })) {
      if (event.type === 'error') {
        assert.equal(paths.length, 1)
        const suffix = {
          'openai-completions': '/chat/completions',
          'openai-responses': '/responses',
          'azure-openai-responses': '/responses',
          'anthropic-messages': '/messages',
        }[api]
        assert.ok(paths[0]?.startsWith('POST ') && paths[0].endsWith(suffix), String(paths))
        assert.equal(event.response?.status, status)
        return event
      }
    }
    throw new Error('expected an error from the loopback endpoint')
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
      server.closeAllConnections()
    })
  }
}
