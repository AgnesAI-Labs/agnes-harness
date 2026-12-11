// Front proxy of the item 06 kit: scripted replies for free, real model calls under a hard budget stop.
//
// AGH's route points at `http://127.0.0.1:<port>/run/<runId>/`. For every chat-completions request the
// runner's handler for that run id decides:
//
//   * a scripted reply (history replay, the 16 reference checks): answered here as an OpenAI
//     chat-completions SSE stream, in the shape of the product's own loopback fixture
//     (packages/cli/sea/fixtures/openai-server.mjs). Nothing leaves the machine and nothing is charged.
//     The reply carries a `usage` estimated with the product's own rule (ceil(cjk/1.7 + other/4),
//     packages/extension-api/src/tokens.ts), because AGH anchors its compaction threshold on the usage the
//     model reports;
//   * anything else is a real call: forwarded unchanged to tools/rsi-eval/usage-proxy.ts (which records
//     token usage per run id and never logs a header or a key), after the budget check.
//
// Hard stop: before a real call is forwarded, the cost of every usage row in the usage directory (all
// runs of this item: smoke, full, judge) is priced; at or above the budget the call is refused with 402
// and `stopped()` turns true. A run id can also be capped on real calls (`capReal`).
//
// `requests.jsonl` keeps one line per request: run id, scripted or real, message count, tool count, sizes
// and (with `trace`) the first characters of the system prompt and of the last message. Never a header.

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { join } from 'node:path'
import { startUsageProxy } from '../../rsi-eval/usage-proxy.js'

export type Prices = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type ChatMessage = {
  role: string
  content?: unknown
  tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[]
  tool_call_id?: string
}
export type ChatBody = { model?: string; messages?: ChatMessage[]; tools?: unknown[]; stream?: boolean }
export type Scripted =
  | { text: string }
  | { toolCalls: { name: string; args: Record<string, unknown> }[] }
/** Returns a scripted reply, or undefined for a real call. */
export type Handler = (body: ChatBody) => Scripted | undefined
export type UsageRow = {
  ts: string
  runId: string
  status: number
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  usage: string
}

export const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
          .join('')
      : ''

/** The product's token estimate: ceil(cjk / 1.7 + other / 4). */
export function estimateTokens(text: string): number {
  let cjk = 0
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0
    if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++
  }
  return Math.ceil(cjk / 1.7 + (text.length - cjk) / 4)
}

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T)
}

export function usageRows(dir: string): UsageRow[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => /^usage.*\.jsonl$/.test(name))
    .flatMap((name) => readJsonl<UsageRow>(join(dir, name)))
}

export function costOf(rows: UsageRow[], prices: Prices) {
  const t = { requests: rows.length, unknown: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 }
  for (const row of rows) {
    if (row.usage === 'unknown') t.unknown += 1
    t.input += row.input ?? 0
    t.output += row.output ?? 0
    t.cacheRead += row.cacheRead ?? 0
    t.cacheWrite += row.cacheWrite ?? 0
  }
  t.costUsd =
    (t.input * prices.input + t.output * prices.output + t.cacheRead * prices.cacheRead + t.cacheWrite * prices.cacheWrite) /
    1_000_000
  return t
}

export type RequestShape = {
  messages: number
  tools: number
  bytes: number
  needleAt: number[]
  /** Where the watched text sits: the role of each message that carries it and the text around it. */
  needleIn?: { index: number; role: string; around: string }[]
  tail: { role: string; chars: number; head: string }[]
}
export type BudgetProxy = {
  port: number
  usageLog: string
  script(runId: string, handler: Handler | undefined): void
  capReal(runId: string, max: number, reached: () => void): void
  uncap(runId: string): void
  /** Real calls forwarded for the run id, and how long each took (ms), oldest first. */
  real(runId: string): number[]
  scripted(runId: string): number
  /**
   * Books every later request that arrives under `runId` to `as` instead (usage log, caps, scripts, counts),
   * until called with undefined. One host keeps one base URL, so this is how the phases of one run
   * (ingest, each answer) are told apart.
   */
  alias(runId: string, as: string | undefined): void
  /**
   * Shape of the first real request with tools booked to the run id (the first request of the agent turn; a
   * title request carries no tools): message count, tool count, body bytes.
   */
  firstRequest(runId: string): { messages: number; tools: number; bytes: number } | null
  /**
   * Shapes of the real requests booked to the run id, in order: message and tool counts, the positions of the
   * messages that carry the watched literal text (if one is watched), and the heads of the last messages.
   */
  watch(runId: string, needle: string | undefined): void
  shapes(runId: string): RequestShape[]
  statuses(runId: string): number[]
  stopped(): boolean
  spentUsd(): number
  close(): Promise<void>
}

export async function startBudgetProxy(opts: {
  upstream: string
  port: number
  /** Loopback port of the inner usage proxy. */
  innerPort: number
  /** Directory shared by every run of this item; this proxy appends `usage-<tag>.jsonl` there. */
  usageDir: string
  tag: string
  budgetUsd: number
  prices: Prices
  redact: string[]
  trace?: boolean
}): Promise<BudgetProxy> {
  mkdirSync(opts.usageDir, { recursive: true })
  const usageLog = join(opts.usageDir, `usage-${opts.tag}.jsonl`)
  const requestLog = join(opts.usageDir, `requests-${opts.tag}.jsonl`)
  const inner = await startUsageProxy({
    upstream: opts.upstream,
    port: opts.innerPort,
    logFile: usageLog,
    errorLogFile: join(opts.usageDir, `errors-${opts.tag}.jsonl`),
    redact: opts.redact,
  })
  const handlers = new Map<string, Handler>()
  const realMs = new Map<string, number[]>()
  const scriptedCount = new Map<string, number>()
  const aliases = new Map<string, string>()
  const first = new Map<string, { messages: number; tools: number; bytes: number }>()
  const needles = new Map<string, string>()
  const shapes = new Map<string, RequestShape[]>()
  let stopped = false
  const spentUsd = () => costOf(usageRows(opts.usageDir), opts.prices).costUsd

  const sse = (res: http.ServerResponse, model: string, reply: Scripted, promptTokens: number) => {
    const delta =
      'text' in reply
        ? { role: 'assistant', content: reply.text }
        : {
            role: 'assistant',
            tool_calls: reply.toolCalls.map((call, index) => ({
              index,
              id: `scripted-${Date.now().toString(36)}-${index}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          }
    const out = 'text' in reply ? estimateTokens(reply.text) : estimateTokens(JSON.stringify(reply.toolCalls))
    const event = { id: 'compact-ref-eval', object: 'chat.completion.chunk', created: 0, model }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`)
    res.write(
      `data: ${JSON.stringify({
        ...event,
        choices: [{ index: 0, delta: {}, finish_reason: 'text' in reply ? 'stop' : 'tool_calls' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: out, total_tokens: promptTokens + out },
      })}\n\n`,
    )
    res.end('data: [DONE]\n\n')
  }

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks)
      const match = /^\/run\/([^/?]+)(\/[^?]*)?/.exec(req.url ?? '')
      const sent = match ? decodeURIComponent(match[1] as string) : ''
      const runId = aliases.get(sent) ?? sent
      const path = runId === sent ? req.url : (req.url ?? '').replace(`/run/${match?.[1]}`, `/run/${encodeURIComponent(runId)}`)
      let body: ChatBody | undefined
      try {
        body = JSON.parse(raw.toString('utf8')) as ChatBody
      } catch {
        body = undefined
      }
      const messages = body?.messages ?? []
      const scripted = match && body && /\/chat\/completions$/.test(match[2] ?? '') ? handlers.get(runId)?.(body) : undefined
      const last = messages.at(-1)
      const row = {
        ts: new Date().toISOString(),
        runId,
        kind: scripted ? 'scripted' : 'real',
        messages: messages.length,
        tools: body?.tools?.length ?? 0,
        bytes: raw.length,
        lastRole: last?.role ?? null,
        ...(opts.trace
          ? {
              system: textOf(messages[0]?.content).slice(0, 200),
              last: textOf(last?.content).slice(0, 200),
            }
          : {}),
      }
      appendFileSync(requestLog, `${JSON.stringify(row)}\n`)
      if (scripted) {
        scriptedCount.set(runId, (scriptedCount.get(runId) ?? 0) + 1)
        const prompt = estimateTokens(messages.map((m) => textOf(m.content) + JSON.stringify(m.tool_calls ?? '')).join('\n')) +
          estimateTokens(JSON.stringify(body?.tools ?? []))
        sse(res, body?.model ?? 'scripted', scripted, prompt)
        return
      }
      if (stopped || spentUsd() >= opts.budgetUsd) {
        stopped = true
        res.writeHead(402, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { type: 'budget', message: `compact-ref-eval: the budget of $${opts.budgetUsd} is spent; the request was not sent` } }))
        return
      }
      if (!first.has(runId) && body?.tools?.length) first.set(runId, { messages: messages.length, tools: body.tools.length, bytes: raw.length })
      const needle = needles.get(runId)
      const texts = messages.map((m) => textOf(m.content))
      shapes.set(runId, [
        ...(shapes.get(runId) ?? []),
        {
          messages: messages.length,
          tools: body?.tools?.length ?? 0,
          bytes: raw.length,
          needleAt: needle ? texts.flatMap((t, i) => (t.includes(needle) ? [i] : [])) : [],
          ...(needle
            ? {
                needleIn: texts.flatMap((t, i) => {
                  const at = t.indexOf(needle)
                  return at < 0 ? [] : [{ index: i, role: String(messages[i]?.role), around: t.slice(Math.max(0, at - 120), at + needle.length + 60) }]
                }).slice(0, 4),
              }
            : {}),
          tail: messages.slice(-3).map((m, i) => ({ role: String(m.role), chars: (texts.at(i - 3) ?? '').length, head: (texts.at(i - 3) ?? '').slice(0, 240) })),
        },
      ])
      const started = Date.now()
      const headers = { ...req.headers, host: `127.0.0.1:${opts.innerPort}`, 'content-length': String(raw.length) }
      const forward = http.request(
        { hostname: '127.0.0.1', port: opts.innerPort, method: req.method, path, headers },
        (up) => {
          res.writeHead(up.statusCode ?? 502, up.headers)
          up.pipe(res)
          up.on('close', () => {
            const list = realMs.get(runId) ?? []
            list.push(Date.now() - started)
            realMs.set(runId, list)
          })
        },
      )
      forward.on('error', () => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
        res.end('inner proxy unreachable')
      })
      res.on('close', () => {
        if (!res.writableEnded) forward.destroy()
      })
      forward.end(raw)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, '127.0.0.1', () => resolve())
  })
  return {
    port: opts.port,
    usageLog,
    script: (runId, handler) => {
      if (handler) handlers.set(runId, handler)
      else handlers.delete(runId)
    },
    capReal: (runId, max, reached) => inner.limit(runId, max, reached),
    uncap: (runId) => inner.unlimit(runId),
    real: (runId) => [...(realMs.get(runId) ?? [])],
    scripted: (runId) => scriptedCount.get(runId) ?? 0,
    alias: (runId, as) => {
      if (as) aliases.set(runId, as)
      else aliases.delete(runId)
    },
    firstRequest: (runId) => first.get(runId) ?? null,
    watch: (runId, needle) => {
      if (needle) needles.set(runId, needle)
      else needles.delete(runId)
    },
    shapes: (runId) => [...(shapes.get(runId) ?? [])],
    statuses: (runId) => inner.statuses(runId),
    stopped: () => stopped,
    spentUsd,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await inner.close()
    },
  }
}
