import { randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isInfraStatus } from '../../rsi-eval/infra.js'
import type { ProxyReceipt } from './ledger-outcome.js'
import { estimateCostUsd } from './pricing.js'
import { type Fingerprint, wireFingerprint } from './wire.js'

export type EvalApiProtocol = 'openai-completions' | 'openai-responses'
export type EvalReasoningEffort = 'low' | 'medium' | 'high' | 'max'

export const EVAL_MODEL = 'deepseek-v4.1-flash-1017'
export const EVAL_UPSTREAM = 'https://tokenhub.tencentmaas.com/v1'
export const EVAL_EFFORT: EvalReasoningEffort = 'medium'
export interface UsageLogRow {
  ts: string
  requestId?: string
  benchmark: string
  taskId: string
  model: string
  reasoningEffort: string
  status: number
  latencyMs: number
  retries: number
  usageReported: boolean
  promptTokens: number | null
  cachedTokens: number | null
  completionTokens: number | null
  reasoningTokens: number | null
  totalTokens: number | null
  costUsd: number | null
  requestError?: string
  infraError?: string
}

export interface EvalProxyOptions {
  captureControl?: boolean
  now?: () => number
  transport?: typeof fetch
  usageLogPath: string
  errorsLogPath: string
  model?: string
  api?: EvalApiProtocol
  upstreamBaseUrl?: string
  reasoningEffort?: EvalReasoningEffort
  apiKeyEnv?: string
  maxConcurrency?: number
  maxRetries?: number
  timeoutMs?: number
  port?: number
}

export interface EvalProxyHandle {
  readonly port: number
  readonly baseUrl: string
  readonly model: string
  readonly api: EvalApiProtocol
  readonly upstreamBaseUrl: string
  readonly reasoningEffort: EvalReasoningEffort
  registerTask(benchmark: string, taskId: string): { proxyRunBaseUrl: string; proxyCredential: string }
  drain(url?: string, timeoutMs?: number): Promise<{ incomplete: number; receipts?: ProxyReceipt[] }>
  fingerprint(): Fingerprint
  preflight(): Promise<{ ok: boolean; status: number; model?: string; usage?: unknown; error?: string }>
  records(): UsageLogRow[]
  close(): Promise<void>
}

class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []
  constructor(private readonly limit: number) {}
  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (this.active < this.limit) this.active++
    else
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          this.queue.splice(this.queue.indexOf(admit), 1)
          reject(signal.reason)
        }
        this.queue.push(admit)
        signal.addEventListener('abort', cancel, { once: true })
      })
    return () => {
      const next = this.queue.shift()
      if (next) next()
      else this.active--
    }
  }
}

export async function resolveApiKey(apiKeyEnv?: string): Promise<string> {
  if (apiKeyEnv) {
    const val = process.env[apiKeyEnv]?.trim()
    if (val) return val
    throw new Error(`Missing API key in requested environment variable: ${apiKeyEnv}`)
  }
  throw new Error('Select the credential for this upstream with --api-key-env <variable>')
}

function redactText(raw: string, secrets: string[]): string {
  let out = raw
  for (const s of secrets) {
    if (s) out = out.replaceAll(s, '[REDACTED]')
  }
  return out
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|ark|ghp|github_pat)[-_][A-Za-z0-9_-]{8,}/g, '[REDACTED]')
    .slice(0, 500)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function parseRoute(urlPath: string): { benchmark: string; taskId: string; subPath: string } {
  const clean = (urlPath ?? '/').split('?')[0] ?? '/'
  const m = clean.match(/^\/run\/([^/]+)\/([^/]+)(\/.*)$/)
  if (m) return { benchmark: decodeURIComponent(m[1]!), taskId: decodeURIComponent(m[2]!), subPath: m[3]! }
  return { benchmark: '', taskId: '', subPath: clean }
}

function extractUsageFields(u: unknown) {
  if (!isObj(u)) return null
  const ptDetails = isObj(u.prompt_tokens_details)
    ? u.prompt_tokens_details
    : isObj(u.input_tokens_details)
      ? u.input_tokens_details
      : null
  const ctDetails = isObj(u.completion_tokens_details)
    ? u.completion_tokens_details
    : isObj(u.output_tokens_details)
      ? u.output_tokens_details
      : null
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
  const fields = {
    promptTokens: count(u.prompt_tokens ?? u.input_tokens),
    cachedTokens: count(ptDetails?.cached_tokens ?? u.prompt_cache_hit_tokens),
    completionTokens: count(u.completion_tokens ?? u.output_tokens),
    reasoningTokens: count(ctDetails?.reasoning_tokens),
    totalTokens: count(u.total_tokens),
  }
  return Object.values(fields).some((value) => value !== null) ? fields : null
}

// Keep the bookkeeping deadline even when an injected transport ignores its signal.
function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}
export const canReplay = (headersSent: boolean, aborted: boolean) => !headersSent && !aborted

export function createProxyRuntime(opts: EvalProxyOptions, apiKey: string) {
  const now = opts.now ?? Date.now
  const evalModel = opts.model ?? EVAL_MODEL
  const evalApi: EvalApiProtocol = opts.api ?? 'openai-completions'
  const upstreamBaseUrl = (opts.upstreamBaseUrl ?? EVAL_UPSTREAM).replace(/\/+$/, '')
  const evalEffort: EvalReasoningEffort = opts.reasoningEffort ?? EVAL_EFFORT
  const maxRetries = opts.maxRetries ?? 4
  const timeoutMs = opts.timeoutMs ?? 180_000
  const sem = new Semaphore(opts.maxConcurrency ?? 4)
  const rows: UsageLogRow[] = []
  let firstWire: Fingerprint | undefined
  let firstControlRoute: string | undefined
  const pending = new Map<AbortController, { scope: string; done: Promise<void> }>()
  const routes = new Map<string, string>()
  const sealed = new Set<string>()
  let closing = false
  function registerTask(benchmark: string, taskId: string) {
    const path = '/run/' + encodeURIComponent(benchmark) + '/' + encodeURIComponent(taskId) + '/v1'
    if (!benchmark || !taskId || closing || sealed.has(path)) throw new Error('Inactive proxy route')
    if (opts.captureControl && benchmark !== 'audit' && benchmark !== 'preflight') firstControlRoute ??= path
    const credential = routes.get(path) ?? randomBytes(24).toString('hex')
    routes.set(path, credential)
    return { path, credential }
  }
  async function drain(url?: string, timeout = 5000) {
    const key = url && new URL(url).pathname
    if (key) {
      sealed.add(key)
      routes.delete(key)
    } else {
      closing = true
      routes.clear()
    }
    const matching = () => [...pending].filter(([, item]) => !key || key === item.scope)
    const until = Date.now() + timeout
    while (matching().length && Date.now() < until) await sleep(Math.min(20, until - Date.now()))
    const remaining = matching()
    for (const [request] of remaining) request.abort(new Error('drain deadline'))
    await Promise.all(remaining.map(([, item]) => item.done))
    return { incomplete: remaining.length }
  }

  mkdirSync(dirname(opts.usageLogPath), { recursive: true })
  mkdirSync(dirname(opts.errorsLogPath), { recursive: true })

  const recordRow = (row: UsageLogRow) => {
    rows.push(row)
    appendFileSync(opts.usageLogPath, `${JSON.stringify(row)}\n`, 'utf8')
  }

  const recordError = (benchmark: string, taskId: string, status: number, body: string) => {
    appendFileSync(
      opts.errorsLogPath,
      `${JSON.stringify({ ts: new Date().toISOString(), benchmark, taskId, status, body: redactText(body, [apiKey]) })}\n`,
      'utf8',
    )
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const { benchmark, taskId, subPath } = parseRoute(req.url ?? '/')
    const normalizedSub = subPath.startsWith('/v1/') ? subPath.slice(3) : subPath

    if (req.method === 'GET' && normalizedSub === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, model: evalModel, api: evalApi, effort: evalEffort }))
      return
    }

    if (req.method === 'GET' && normalizedSub === '/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ object: 'list', data: [{ id: evalModel, object: 'model', owned_by: 'eval' }] }),
      )
      return
    }

    const isChatCompletions = req.method === 'POST' && normalizedSub === '/chat/completions'
    const isResponses = req.method === 'POST' && normalizedSub === '/responses'
    if (!isChatCompletions && !isResponses) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `Unsupported path: ${req.method} ${subPath}` } }))
      return
    }

    const scope = req.url?.split('?')[0]?.slice(0, -normalizedSub.length) ?? ''
    const credential = routes.get(scope)
    const supplied = req.headers?.authorization?.slice('Bearer '.length)
    if (
      !credential ||
      !req.headers?.authorization?.startsWith('Bearer ') ||
      !supplied ||
      !/^[a-f0-9]{48}$/.test(supplied) ||
      !timingSafeEqual(Buffer.from(credential), Buffer.from(supplied))
    ) {
      res.writeHead(401).end()
      return
    }
    const requestId = randomBytes(16).toString('hex')
    const receiptHeader = { 'x-request-id': requestId }
    const request = new AbortController()
    const terminal = Promise.withResolvers<void>()
    pending.set(request, { scope, done: terminal.promise })
    let release: (() => void) | undefined
    let startedAt: number | undefined
    let retries = 0,
      status = 599
    let failure: string | undefined
    let usage: ReturnType<typeof extractUsageFields> = null
    const capture = (text: string) => {
      try {
        const data = JSON.parse(text)
        usage = extractUsageFields(data.response?.usage ?? data.usage) ?? usage
      } catch {
        /* SSE also contains non-JSON framing events. */
      }
    }
    let model = 'unknown',
      reasoningEffort = 'unset'
    try {
      const stopReading = () => req.destroy()
      request.signal.addEventListener('abort', stopReading, { once: true })
      let rawBody: string
      try {
        rawBody = await abortable(readBody(req), request.signal)
      } finally {
        request.signal.removeEventListener('abort', stopReading)
      }
      let payload: Record<string, unknown>
      try {
        const data: unknown = JSON.parse(rawBody)
        if (!isObj(data)) throw new Error('Expected object')
        payload = data
      } catch {
        status = 400
        failure = 'Invalid JSON request body'
        res.writeHead(status, receiptHeader).end()
        return
      }
      const isStream = payload.stream === true
      model = String(payload.model)
      reasoningEffort = String(
        isObj(payload.reasoning)
          ? (payload.reasoning.effort ?? 'unset')
          : (payload.reasoning_effort ?? 'unset'),
      )
      const targetUrl = upstreamBaseUrl + (isResponses ? '/responses' : '/chat/completions')
      release = await sem.acquire(request.signal)
      request.signal.throwIfAborted()
      if (!routes.has(scope)) {
        status = 410
        failure = 'Task route sealed'
        res.writeHead(status, receiptHeader).end()
        return
      }
      const auditProbe =
        benchmark === 'audit' &&
        taskId === 'unattended-probe' &&
        Array.isArray(payload.tools) &&
        payload.tools.length > 0
      if (!firstWire && (opts.captureControl ? scope === firstControlRoute : auditProbe))
        firstWire = wireFingerprint(payload)
      startedAt = now()
      for (;;) {
        request.signal.throwIfAborted()
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
        try {
          const upstream = await abortable(
            (opts.transport ?? fetch)(targetUrl, {
              method: 'POST',
              headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
              signal,
            }),
            signal,
          )
          status = upstream.status
          if (!upstream.ok) {
            // Once the provider rejected the request its status survives loss of the optional error body.
            const text = await abortable(upstream.text(), signal).catch(() => '')
            failure = 'HTTP ' + status
            recordError(benchmark, taskId, status, text)
            if ((status !== 429 && status < 500) || retries >= maxRetries) {
              res
                .writeHead(status, { ...receiptHeader, 'content-type': 'application/json' })
                .end(redactText(text, [apiKey]))
              break
            }
          } else {
            failure = undefined
            if (isStream) {
              res.writeHead(status, {
                ...receiptHeader,
                'content-type': upstream.headers.get('content-type') ?? 'text/event-stream',
                'cache-control': 'no-cache',
              })
              const reader = upstream.body?.getReader()
              if (reader) {
                const decoder = new TextDecoder()
                let buffer = ''
                try {
                  for (;;) {
                    const { done, value } = await abortable(reader.read(), signal)
                    if (done) break
                    res.write(value)
                    buffer += decoder.decode(value, { stream: true })
                    const lines = buffer.split('\n')
                    buffer = lines.pop() ?? ''
                    for (const line of lines) if (line.startsWith('data:')) capture(line.slice(5))
                  }
                  if (buffer.startsWith('data:')) capture(buffer.slice(5))
                } finally {
                  void reader.cancel().catch(() => {})
                  reader.releaseLock()
                }
              }
              res.end()
            } else {
              const text = await abortable(upstream.text(), signal)
              capture(text)
              res
                .writeHead(status, {
                  ...receiptHeader,
                  'content-type': upstream.headers.get('content-type') ?? 'application/json',
                })
                .end(text)
            }
            break
          }
        } catch (err) {
          if (!canReplay(res.headersSent, request.signal.aborted) || retries >= maxRetries) throw err
          recordError(benchmark, taskId, 599, String(err))
        }
        retries++
        await delay(Math.min(20000, 1000 * 2 ** retries + Math.floor(Math.random() * 500)), undefined, {
          signal: request.signal,
        })
      }
    } catch (err) {
      status = 599
      failure = redactText(String(err), [apiKey])
      recordError(benchmark, taskId, status, failure)
      if (res.headersSent) res.destroy()
      else
        res
          .writeHead(502, { ...receiptHeader, 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { message: failure } }))
    } finally {
      try {
        const measured = usage as ReturnType<typeof extractUsageFields>
        recordRow({
          requestId,
          ts: new Date().toISOString(),
          benchmark,
          taskId,
          model,
          reasoningEffort,
          status,
          retries,
          latencyMs: startedAt === undefined ? 0 : now() - startedAt,
          usageReported: measured !== null,
          ...(measured ?? {
            promptTokens: null,
            cachedTokens: null,
            completionTokens: null,
            reasoningTokens: null,
            totalTokens: null,
          }),
          costUsd:
            measured &&
            measured.promptTokens !== null &&
            measured.cachedTokens !== null &&
            measured.completionTokens !== null
              ? estimateCostUsd(
                  {
                    promptTokens: measured.promptTokens,
                    cachedTokens: measured.cachedTokens,
                    completionTokens: measured.completionTokens,
                  },
                  model,
                )
              : null,
          ...(failure ? (isInfraStatus(status) ? { infraError: failure } : { requestError: failure }) : {}),
        })
      } finally {
        pending.delete(request)
        release?.()
        terminal.resolve()
      }
    }
  }
  const fingerprint = () => {
    if (!firstWire) throw new Error('Missing first-turn wire capture')
    return firstWire
  }
  return { handle, evalModel, evalApi, upstreamBaseUrl, evalEffort, rows, drain, registerTask, fingerprint }
}

export async function startEvalProxy(opts: EvalProxyOptions): Promise<EvalProxyHandle> {
  const { handle, evalModel, evalApi, upstreamBaseUrl, evalEffort, rows, drain, registerTask, fingerprint } =
    createProxyRuntime(opts, await resolveApiKey(opts.apiKeyEnv))
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind eval proxy')
  const baseUrl = `http://127.0.0.1:${addr.port}`

  return {
    port: addr.port,
    baseUrl,
    model: evalModel,
    api: evalApi,
    upstreamBaseUrl,
    reasoningEffort: evalEffort,
    registerTask(benchmark, taskId) {
      const { path, credential } = registerTask(benchmark, taskId)
      return { proxyRunBaseUrl: baseUrl + path, proxyCredential: credential }
    },
    async preflight() {
      const endpoint = evalApi === 'openai-responses' ? 'responses' : 'chat/completions'
      const body =
        evalApi === 'openai-responses'
          ? {
              model: evalModel,
              reasoning: { effort: evalEffort },
              max_output_tokens: 64,
              store: false,
              input: 'Reply with only OK',
            }
          : {
              model: evalModel,
              reasoning_effort: evalEffort,
              max_tokens: 32,
              messages: [{ role: 'user', content: 'Reply with only OK' }],
            }
      const route = registerTask('preflight', 'ping')
      const res = await fetch(baseUrl + route.path + '/' + endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + route.credential },
        body: JSON.stringify(body),
      })
      const data = (await res.json().catch(() => ({}))) as {
        model?: string
        usage?: unknown
        error?: { message?: string }
      }
      return {
        ok: res.ok,
        status: res.status,
        ...(data.model ? { model: data.model } : {}),
        usage: data.usage,
        ...(res.ok ? {} : { error: data.error?.message ?? `HTTP ${res.status}` }),
      }
    },
    async drain(url, timeout) {
      const summary = await drain(url, timeout)
      if (!url) return summary
      const { benchmark, taskId } = parseRoute(new URL(url).pathname)
      const receipts = rows.flatMap((row) =>
        row.benchmark === benchmark && row.taskId === taskId && row.requestId
          ? [{ id: row.requestId, status: row.status }]
          : [],
      )
      return { ...summary, receipts }
    },
    fingerprint,
    records: () => [...rows],
    close: async () => {
      const closed = new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      )
      await drain()
      server.closeAllConnections()
      await closed
    },
  }
}
