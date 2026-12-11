// Local budget proxy of the compaction acceptance kit.
//
// AGH is pointed at http://127.0.0.1:<port>/run/<runId>/ (OpenAI chat-completions). For every request the
// run's director decides what happens:
//   forward  - send it to the real upstream (the key is added here, AGH never sees it), stream the answer
//              back, record the provider's usage; refused with 402 once the item budget would be exceeded
//              (the hard stop);
//   reply    - answer from a script (text and/or tool calls): scripted history turns and the deterministic
//              stand-in summariser; costs nothing;
//   error    - answer with an HTTP error (summary-failure replays).
// Any decision can carry `hold`, a promise the driver resolves: the answer is kept back until then. That is
// the event barrier of the race replays: ordering is fixed by events, not by wall-clock sleeps.
//
// Every request is written to the run's capture directory (gzip JSON: the exact messages sent to the model
// and the answer), and every request, answer and client abort goes to a timeline on one monotonic clock.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { allUsage, costOf, estTokens, type Prices, type UsageRow } from './common.js'

export type FlatMessage = { role: string; text: string; toolCalls?: { name: string; args: string }[] }
export type ParsedRequest = {
  runId: string
  seq: number
  path: string
  body: Record<string, unknown>
  /** `primary`: the request offers tools (a model step of the agent). `side`: no tools (summary, title). */
  kind: 'primary' | 'side'
  stream: boolean
  system: string
  messages: FlatMessage[]
  lastUser: string
  estInput: number
}
type Hold = { hold?: Promise<void>; tag?: string }
export type Decision =
  | ({ kind: 'forward' } & Hold)
  | ({
      kind: 'reply'
      text?: string
      toolCalls?: { name: string; args: unknown }[]
      usage?: { input?: number; output?: number; cacheRead?: number }
    } & Hold)
  | ({ kind: 'error'; status: number; message?: string } & Hold)
export type Director = (req: ParsedRequest) => Decision | Promise<Decision>
export type TimelineEvent = {
  t: number
  type: 'request' | 'answer-start' | 'answer-end' | 'client-abort' | 'refused'
  runId: string
  seq: number
  kind: string
  tag?: string
  status?: number
}
type Run = {
  director: Director
  captureDir?: string
  onEvent?: (event: TimelineEvent) => void
  requests: number
  maxRequests: number
}

function partText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : '',
    )
    .join('')
}

function flatten(body: Record<string, unknown>): { system: string; messages: FlatMessage[] } {
  const raw = Array.isArray(body.messages) ? (body.messages as Record<string, unknown>[]) : []
  const system: string[] = []
  const messages: FlatMessage[] = []
  for (const m of raw) {
    const role = String(m.role ?? '')
    const text = partText(m.content)
    if (role === 'system' || role === 'developer') {
      system.push(text)
      continue
    }
    const calls = Array.isArray(m.tool_calls)
      ? (m.tool_calls as { function?: { name?: string; arguments?: string } }[]).map((c) => ({
          name: String(c.function?.name ?? ''),
          args: String(c.function?.arguments ?? ''),
        }))
      : undefined
    messages.push({ role, text, ...(calls?.length ? { toolCalls: calls } : {}) })
  }
  return { system: system.join('\n\n'), messages }
}

const sse = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`

function scriptedChunks(
  model: string,
  id: string,
  d: Extract<Decision, { kind: 'reply' }>,
  usage: { prompt_tokens: number; completion_tokens: number; cached: number },
): string[] {
  const base = { id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }
  const out = [sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })]
  if (d.text)
    out.push(sse({ ...base, choices: [{ index: 0, delta: { content: d.text }, finish_reason: null }] }))
  const calls = d.toolCalls ?? []
  calls.forEach((call, index) => {
    out.push(
      sse({
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index,
                  id: `call_${id.slice(-8)}_${index}`,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      }),
    )
  })
  out.push(sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }] }))
  out.push(
    sse({
      ...base,
      choices: [],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.prompt_tokens + usage.completion_tokens,
        prompt_tokens_details: { cached_tokens: usage.cached },
      },
    }),
  )
  out.push('data: [DONE]\n\n')
  return out
}

function scriptedJson(
  model: string,
  id: string,
  d: Extract<Decision, { kind: 'reply' }>,
  usage: { prompt_tokens: number; completion_tokens: number; cached: number },
) {
  const calls = (d.toolCalls ?? []).map((call, index) => ({
    id: `call_${id.slice(-8)}_${index}`,
    type: 'function',
    function: { name: call.name, arguments: JSON.stringify(call.args) },
  }))
  return {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: d.text ?? '', ...(calls.length ? { tool_calls: calls } : {}) },
        finish_reason: calls.length ? 'tool_calls' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
      prompt_tokens_details: { cached_tokens: usage.cached },
    },
  }
}

/** Reads usage and the visible answer out of an OpenAI answer (SSE stream or one JSON document). */
function digestAnswer(text: string, stream: boolean) {
  let input: number | null = null
  let output: number | null = null
  let cacheRead: number | null = null
  let content = ''
  const toolCalls: { name: string; args: string }[] = []
  const takeUsage = (u: Record<string, unknown> | undefined | null) => {
    if (!u) return
    if (typeof u.prompt_tokens === 'number') input = u.prompt_tokens
    if (typeof u.completion_tokens === 'number') output = u.completion_tokens
    const details = u.prompt_tokens_details as { cached_tokens?: unknown } | undefined
    if (typeof details?.cached_tokens === 'number') cacheRead = details.cached_tokens
    else if (typeof u.prompt_cache_hit_tokens === 'number') cacheRead = u.prompt_cache_hit_tokens
  }
  if (!stream) {
    try {
      const doc = JSON.parse(text) as Record<string, unknown>
      takeUsage(doc.usage as Record<string, unknown>)
      const message = (doc.choices as { message?: Record<string, unknown> }[] | undefined)?.[0]?.message
      content = partText(message?.content)
      for (const c of (message?.tool_calls as { function?: { name?: string; arguments?: string } }[]) ?? [])
        toolCalls.push({ name: String(c.function?.name ?? ''), args: String(c.function?.arguments ?? '') })
    } catch {
      /* not JSON: an error page */
    }
    return { input, output, cacheRead, content, toolCalls }
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      const doc = JSON.parse(data) as Record<string, unknown>
      takeUsage(doc.usage as Record<string, unknown>)
      const delta = (doc.choices as { delta?: Record<string, unknown> }[] | undefined)?.[0]?.delta
      if (typeof delta?.content === 'string') content += delta.content
      for (const c of (delta?.tool_calls as {
        index?: number
        function?: { name?: string; arguments?: string }
      }[]) ?? []) {
        const at = c.index ?? toolCalls.length
        toolCalls[at] ??= { name: '', args: '' }
        if (c.function?.name) toolCalls[at]!.name += c.function.name
        if (c.function?.arguments) toolCalls[at]!.args += c.function.arguments
      }
    } catch {
      /* a partial line */
    }
  }
  return { input, output, cacheRead, content, toolCalls }
}

export type ProxyOptions = {
  port: number
  upstream: string
  /** The real key; added to forwarded requests only. Never logged. */
  key: string
  prices: Prices
  /** Hard stop: directory whose usage-*.jsonl files (one level deep) count against `budgetUsd`. */
  budgetDir: string
  budgetUsd: number
  usageLog: string
}

export async function startProxy(o: ProxyOptions) {
  const runs = new Map<string, Run>()
  const started = performance.now()
  const now = () => Math.round((performance.now() - started) * 10) / 10
  let seq = 0
  let stopped = false
  let inFlightUsd = 0
  mkdirSync(o.budgetDir, { recursive: true })
  const spent = () => costOf(allUsage(o.budgetDir), o.prices)

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      void handle(req, res, Buffer.concat(chunks)).catch((error) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: `eval proxy failure: ${String(error)}` } }))
      })
    })
  })

  async function handle(req: http.IncomingMessage, res: http.ServerResponse, raw: Buffer) {
    const match = /^\/run\/([^/]+)(\/.*)$/.exec(req.url ?? '')
    const run = match ? runs.get(decodeURIComponent(match[1]!)) : undefined
    if (!match || !run) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unknown eval run' } }))
      return
    }
    const runId = decodeURIComponent(match[1]!)
    const path = match[2]!
    const mySeq = ++seq
    let body: Record<string, unknown> = {}
    try {
      body = JSON.parse(raw.toString('utf8') || '{}') as Record<string, unknown>
    } catch {
      /* forwarded as is */
    }
    const flat = flatten(body)
    const tools = Array.isArray(body.tools) ? (body.tools as unknown[]) : []
    const parsed: ParsedRequest = {
      runId,
      seq: mySeq,
      path,
      body,
      kind: tools.length ? 'primary' : 'side',
      stream: body.stream === true,
      system: flat.system,
      messages: flat.messages,
      lastUser: [...flat.messages].reverse().find((m) => m.role === 'user')?.text ?? '',
      estInput: estTokens(JSON.stringify(body.messages ?? '')) + estTokens(JSON.stringify(tools)),
    }
    const t0 = now()
    const wall = new Date().toISOString()
    let aborted = false
    // The client read the stream terminator and hung up before the upstream closed: a complete answer.
    let finishedEarly = false
    let answerText = ''
    let tag: string | undefined
    const upstreamAbort = new AbortController()
    res.on('close', () => {
      if (res.writableFinished) return
      upstreamAbort.abort()
      if (answerText.includes('data: [DONE]')) {
        finishedEarly = true
        return
      }
      aborted = true
      run.onEvent?.({ t: now(), type: 'client-abort', runId, seq: mySeq, kind: parsed.kind, ...(tag ? { tag } : {}) })
    })
    run.requests += 1
    let decision: Decision
    if (run.requests > run.maxRequests) decision = { kind: 'error', status: 400, message: 'eval request cap', tag: 'cap' }
    else decision = await run.director(parsed)
    tag = decision.tag
    run.onEvent?.({ t: t0, type: 'request', runId, seq: mySeq, kind: parsed.kind, ...(tag ? { tag } : {}) })
    if (decision.hold) await Promise.race([decision.hold, new Promise<void>((r) => res.on('close', () => r()))])

    const model = String(body.model ?? '')
    let status = 200
    let usage: UsageRow['usage'] = 'none'
    let mode: UsageRow['mode'] = decision.kind === 'forward' ? 'forward' : 'scripted'
    let counts: { input: number | null; output: number | null; cacheRead: number | null } = {
      input: null,
      output: null,
      cacheRead: null,
    }
    let answer: { content: string; toolCalls: { name: string; args: string }[] } = { content: '', toolCalls: [] }

    if (aborted) {
      status = 499
    } else if (decision.kind === 'forward') {
      const estimate = (parsed.estInput * o.prices.input + 2000 * o.prices.output) / 1e6
      if (stopped || spent() + inFlightUsd + estimate > o.budgetUsd) {
        stopped = true
        mode = 'refused'
        status = 402
        run.onEvent?.({ t: now(), type: 'refused', runId, seq: mySeq, kind: parsed.kind, status })
        res.writeHead(402, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'compaction-eval budget hard stop', type: 'eval_budget' } }))
      } else {
        inFlightUsd += estimate
        try {
          const upstream = await fetch(o.upstream.replace(/\/$/, '') + path, {
            method: req.method ?? 'POST',
            headers: {
              'content-type': 'application/json',
              accept: String(req.headers.accept ?? '*/*'),
              authorization: `Bearer ${o.key}`,
            },
            body: raw,
            signal: upstreamAbort.signal,
          })
          status = upstream.status
          res.writeHead(status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' })
          run.onEvent?.({ t: now(), type: 'answer-start', runId, seq: mySeq, kind: parsed.kind, status, ...(tag ? { tag } : {}) })
          const decoder = new TextDecoder()
          if (upstream.body)
            for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
              answerText += decoder.decode(chunk, { stream: true })
              res.write(chunk)
            }
          res.end()
          const digest = digestAnswer(answerText, parsed.stream && status === 200)
          counts = digest
          answer = digest
          usage = digest.input === null ? 'estimated' : 'reported'
        } catch (error) {
          // Whatever arrived is digested: a provider bills an answer the client stopped reading.
          const digest = digestAnswer(answerText, parsed.stream && status === 200)
          if (answerText) {
            counts = digest
            answer = digest
            usage = digest.input === null ? 'none' : 'reported'
          }
          if (!finishedEarly) {
            status = aborted ? 499 : 502
            if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ error: { message: `upstream failure: ${String(error).slice(0, 200)}` } }))
          } else if (!res.writableEnded) res.end()
        } finally {
          inFlightUsd -= estimate
        }
      }
    } else if (decision.kind === 'error') {
      status = decision.status
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: decision.message ?? 'scripted failure', type: 'eval_scripted' } }))
    } else {
      const out = estTokens((decision.text ?? '') + JSON.stringify(decision.toolCalls ?? []))
      const u = {
        prompt_tokens: decision.usage?.input ?? parsed.estInput,
        completion_tokens: decision.usage?.output ?? out,
        cached: decision.usage?.cacheRead ?? 0,
      }
      counts = { input: u.prompt_tokens, output: u.completion_tokens, cacheRead: u.cached }
      usage = 'estimated'
      answer = {
        content: decision.text ?? '',
        toolCalls: (decision.toolCalls ?? []).map((c) => ({ name: c.name, args: JSON.stringify(c.args) })),
      }
      const id = `chatcmpl-eval-${mySeq.toString().padStart(8, '0')}`
      run.onEvent?.({ t: now(), type: 'answer-start', runId, seq: mySeq, kind: parsed.kind, status, ...(tag ? { tag } : {}) })
      if (parsed.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        for (const chunk of scriptedChunks(model, id, decision, u)) res.write(chunk)
        res.end()
      } else {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(scriptedJson(model, id, decision, u)))
      }
    }
    const t1 = now()
    run.onEvent?.({ t: t1, type: 'answer-end', runId, seq: mySeq, kind: parsed.kind, status, ...(tag ? { tag } : {}) })
    const row: UsageRow = {
      runId,
      seq: mySeq,
      at: wall,
      mode,
      kind: tag ?? parsed.kind,
      status,
      ms: Math.round(t1 - t0),
      input: counts.input,
      output: counts.output,
      cacheRead: counts.cacheRead,
      estInput: parsed.estInput,
      usage,
    }
    appendFileSync(o.usageLog, `${JSON.stringify(row)}\n`)
    if (run.captureDir) {
      const { messages: _m, tools: _t, ...params } = body
      writeFileSync(
        join(run.captureDir, `req-${String(mySeq).padStart(5, '0')}.json.gz`),
        gzipSync(
          JSON.stringify({
            seq: mySeq,
            runId,
            at: wall,
            t0,
            t1,
            kind: parsed.kind,
            tag: tag ?? null,
            mode,
            status,
            params,
            toolNames: tools.map((t) => (t as { function?: { name?: string } }).function?.name ?? ''),
            toolsBytes: Buffer.byteLength(JSON.stringify(tools)),
            system: flat.system,
            messages: flat.messages,
            answer,
            usage: counts,
            errorBody: status === 200 ? undefined : answerText.slice(0, 500).replaceAll(o.key, '[key]'),
          }),
        ),
      )
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(o.port, '127.0.0.1', () => resolve())
  })

  return {
    port: o.port,
    now,
    baseUrl: (runId: string) => `http://127.0.0.1:${o.port}/run/${encodeURIComponent(runId)}/`,
    register(
      runId: string,
      director: Director,
      options: { captureDir?: string; onEvent?: (event: TimelineEvent) => void; maxRequests?: number } = {},
    ) {
      if (options.captureDir) mkdirSync(options.captureDir, { recursive: true })
      runs.set(runId, {
        director,
        requests: 0,
        maxRequests: options.maxRequests ?? 60,
        ...(options.captureDir ? { captureDir: options.captureDir } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      })
    },
    setDirector(runId: string, director: Director) {
      const run = runs.get(runId)
      if (run) run.director = director
    },
    unregister(runId: string) {
      runs.delete(runId)
    },
    spent,
    get stopped() {
      return stopped
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}
export type EvalProxy = Awaited<ReturnType<typeof startProxy>>
