// Local budget proxy of the context evaluation kit.
//
// Requests arrive as `/run/<runId>/<upstream path>`; the prefix is stripped and the request is forwarded
// to the upstream with the real key (the product only ever holds a placeholder credential). For every
// request the proxy keeps
//   - the request body as sent by the product (system text, tool definitions, messages), gzip, under
//     <out>/requests/<runId>/<n>.json.gz: the per-item request snapshot the test plan asks for;
//   - one usage row in <budgetDir>/usage-<port>.jsonl: the provider's own `usage` object verbatim (prompt,
//     completion, cached tokens), time to first byte, time to first content delta, total time, status.
// Nothing with a key is ever written. A response that is not a 200 leaves a 500-character preview in
// errors-<port>.jsonl, with the key removed.
//
// Hard stop: before forwarding, the cost of every usage row in <budgetDir> (all proxies of the same
// test-plan item write there) is summed; at or over the budget the request is refused with 402 and a
// BUDGET_EXHAUSTED marker file is written. A per-run request cap is refused the same way with 429.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

export type Prices = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type UsageRow = {
  ts: string
  runId: string
  seq: number
  status: number
  model: string | null
  /** Provider prompt tokens (cached tokens included), completion tokens, cached prompt tokens. */
  promptTokens: number | null
  completionTokens: number | null
  cachedTokens: number | null
  /** The provider's usage object as received. */
  rawUsage: unknown
  firstByteMs: number | null
  firstDeltaMs: number | null
  totalMs: number
  requestBytes: number
  finishReason: string | null
  toolCalls: string[]
  /** How the response ended: fully, cut by the upstream, or closed by the product before the end. */
  end: 'end' | 'upstream-error' | 'client-closed' | 'not-sent'
  /** True when the provider's usage never arrived (stream cut): the cost is then an estimate from the request size. */
  estimated?: boolean
  costUsd: number
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'accept-encoding', 'authorization'])

export function costOf(row: Pick<UsageRow, 'promptTokens' | 'completionTokens' | 'cachedTokens' | 'requestBytes' | 'end'>, prices: Prices): number {
  // No usage from the provider (the stream was cut): charge the whole request as uncached input, at 3 bytes
  // per token, so the budget is never undercounted. A request that was never sent costs nothing.
  if (row.promptTokens === null) return row.end === 'not-sent' ? 0 : (Math.ceil(row.requestBytes / 3) * prices.input) / 1_000_000
  const prompt = row.promptTokens ?? 0
  const cached = Math.min(row.cachedTokens ?? 0, prompt)
  return ((prompt - cached) * prices.input + cached * prices.cacheRead + (row.completionTokens ?? 0) * prices.output) / 1_000_000
}

export function readUsage(dir: string): UsageRow[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((n) => /^usage-.*\.jsonl$/.test(n))
    .flatMap((n) => readFileSync(join(dir, n), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as UsageRow))
}

export const spentUsd = (dir: string): number => readUsage(dir).reduce((sum, r) => sum + (r.costUsd ?? 0), 0)

export async function startProxy(opts: {
  upstream: string
  key: string
  port: number
  out: string
  budgetDir: string
  budgetUsd: number
  prices: Prices
}) {
  const upstream = new URL(opts.upstream)
  const client = upstream.protocol === 'https:' ? https : http
  const basePath = upstream.pathname.replace(/\/+$/, '')
  const usageFile = join(opts.budgetDir, `usage-${opts.port}.jsonl`)
  const errorFile = join(opts.budgetDir, `errors-${opts.port}.jsonl`)
  mkdirSync(opts.budgetDir, { recursive: true })
  const seqs = new Map<string, number>()
  const caps = new Map<string, number>()
  const aliases = new Map<string, string>()
  const rows = new Map<string, UsageRow[]>()
  const statuses = new Map<string, number[]>()
  const inflight = new Set<Promise<void>>()
  const redact = (text: string) => text.split(opts.key).join('[key]').replace(/\b(sk|ak)-[A-Za-z0-9_-]{8,}/g, '[key]')

  const refuse = (res: http.ServerResponse, status: number, message: string) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { type: 'context_eval_refused', message } }))
  }

  const server = http.createServer((req, res) => {
    const match = /^\/run\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(req.url ?? '')
    if (!match) {
      req.resume()
      return refuse(res, 404, 'expected /run/<runId>/<path>')
    }
    const routeId = decodeURIComponent(match[1] as string)
    // A home's profile names one fixed route id; the runner points it at the run in progress.
    const runId = aliases.get(routeId) ?? routeId
    const path = `${basePath}${match[2] ?? '/'}${match[3] ?? ''}`
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const isInference = req.method === 'POST'
      if (isInference) {
        if (spentUsd(opts.budgetDir) >= opts.budgetUsd) {
          writeFileSync(join(opts.budgetDir, 'BUDGET_EXHAUSTED'), `${new Date().toISOString()} budget ${opts.budgetUsd}\n`)
          statuses.set(runId, [...(statuses.get(runId) ?? []), 402])
          return refuse(res, 402, `context-eval: the budget of USD ${opts.budgetUsd} is spent; the request was not sent`)
        }
        const cap = caps.get(runId)
        if (cap !== undefined && (seqs.get(runId) ?? 0) >= cap) {
          statuses.set(runId, [...(statuses.get(runId) ?? []), 429])
          return refuse(res, 429, `context-eval: this run reached its cap of ${cap} model requests; the request was not sent`)
        }
      }
      const seq = (seqs.get(runId) ?? 0) + (isInference ? 1 : 0)
      if (isInference) {
        seqs.set(runId, seq)
        const dir = join(opts.out, 'requests', runId)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${String(seq).padStart(3, '0')}.json.gz`), gzipSync(body))
      }
      const headers: http.OutgoingHttpHeaders = {}
      for (const [name, value] of Object.entries(req.headers)) if (!HOP.has(name) && value !== undefined) headers[name] = value
      headers.host = upstream.host
      headers.authorization = `Bearer ${opts.key}`
      headers['accept-encoding'] = 'identity'
      headers['content-length'] = String(body.length)
      const started = Date.now()
      let settle: () => void = () => {}
      const tracked = new Promise<void>((resolve) => {
        settle = resolve
      })
      inflight.add(tracked)
      let logged = false
      const finish = (row: Omit<UsageRow, 'ts' | 'runId' | 'seq' | 'totalMs' | 'requestBytes' | 'costUsd'>, errorPreview?: string) => {
        if (logged) return
        logged = true
        statuses.set(runId, [...(statuses.get(runId) ?? []), row.status])
        if (isInference) {
          const full: UsageRow = { ts: new Date().toISOString(), runId, seq, ...row, totalMs: Date.now() - started, requestBytes: body.length, costUsd: 0 }
          if (full.promptTokens === null && full.end !== 'not-sent') full.estimated = true
          full.costUsd = costOf(full, opts.prices)
          appendFileSync(usageFile, `${JSON.stringify(full)}\n`)
          rows.set(runId, [...(rows.get(runId) ?? []), full])
        }
        if (errorPreview !== undefined)
          appendFileSync(errorFile, `${JSON.stringify({ ts: new Date().toISOString(), runId, seq, status: row.status, body: redact(errorPreview).slice(0, 500) })}\n`)
        inflight.delete(tracked)
        settle()
      }
      const empty = { model: null, promptTokens: null, completionTokens: null, cachedTokens: null, rawUsage: null, firstByteMs: null, firstDeltaMs: null, finishReason: null, toolCalls: [] as string[], end: 'not-sent' as const }
      // Set when the product closes its connection before the answer is complete.
      let clientGone = false
      const up = client.request(
        { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port === '' ? undefined : Number(upstream.port), method: req.method, path, headers },
        (upRes) => {
          const status = upRes.statusCode ?? 502
          const outHeaders: http.OutgoingHttpHeaders = {}
          for (const [name, value] of Object.entries(upRes.headers)) if (!['connection', 'keep-alive', 'transfer-encoding'].includes(name) && value !== undefined) outHeaders[name] = value
          res.writeHead(status, outHeaders)
          const isSse = String(upRes.headers['content-type'] ?? '').includes('text/event-stream')
          let firstByteMs: number | null = null
          let firstDeltaMs: number | null = null
          let model: string | null = null
          let usage: Record<string, unknown> | null = null
          let finishReason: string | null = null
          const toolNames: string[] = []
          let pending = ''
          const raw: Buffer[] = []
          let rawBytes = 0
          const payload = (data: unknown) => {
            if (typeof data !== 'object' || data === null) return
            const d = data as { model?: unknown; usage?: unknown; choices?: { delta?: Record<string, unknown>; message?: Record<string, unknown>; finish_reason?: unknown }[] }
            if (typeof d.model === 'string') model = d.model
            if (typeof d.usage === 'object' && d.usage !== null) usage = d.usage as Record<string, unknown>
            for (const choice of d.choices ?? []) {
              if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason
              const delta = choice.delta ?? choice.message
              if (!delta) continue
              const calls = delta.tool_calls as { function?: { name?: string } }[] | undefined
              const text = [delta.content, delta.reasoning_content].some((v) => typeof v === 'string' && v.length > 0)
              if ((text || (calls?.length ?? 0) > 0) && firstDeltaMs === null) firstDeltaMs = Date.now() - started
              for (const call of calls ?? []) if (call.function?.name) toolNames.push(call.function.name)
            }
          }
          upRes.on('data', (chunk: Buffer) => {
            if (firstByteMs === null) firstByteMs = Date.now() - started
            res.write(chunk)
            if (!isSse) {
              rawBytes += chunk.length
              if (rawBytes <= 32 * 1024 * 1024) raw.push(chunk)
              return
            }
            pending += chunk.toString('utf8')
            let nl = pending.indexOf('\n')
            while (nl >= 0) {
              const line = pending.slice(0, nl).replace(/\r$/, '')
              pending = pending.slice(nl + 1)
              if (line.startsWith('data:')) {
                const data = line.slice(5).trim()
                if (data && data !== '[DONE]') {
                  try {
                    payload(JSON.parse(data))
                  } catch {
                    /* not JSON */
                  }
                }
              }
              nl = pending.indexOf('\n')
            }
          })
          let clientClosed = false
          res.on('close', () => {
            if (!res.writableEnded) clientClosed = true
          })
          // One row per request whatever way the stream ends. A stream the product closed early (it does
          // that for side requests when a session ends) or the upstream reset after the last chunk still
          // carries everything parsed so far; only a stream cut by the upstream before the model finished
          // is a failed request (status 599).
          const conclude = (end: 'end' | 'upstream-error' | 'client-closed') => {
            let preview: string | undefined
            if (!isSse) {
              const text = Buffer.concat(raw).toString('utf8')
              try {
                payload(JSON.parse(text))
              } catch {
                /* not JSON */
              }
              if (status !== 200) preview = text
            } else if (status !== 200) preview = pending
            const cut = end === 'upstream-error' && status === 200 && finishReason === null
            if (cut) preview = 'upstream closed the stream before the model finished'
            const u = usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; prompt_cache_hit_tokens?: number } | null
            finish(
              {
                status: cut ? 599 : status,
                model,
                promptTokens: typeof u?.prompt_tokens === 'number' ? u.prompt_tokens : null,
                completionTokens: typeof u?.completion_tokens === 'number' ? u.completion_tokens : null,
                cachedTokens: u ? (u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0) : null,
                rawUsage: usage,
                firstByteMs,
                firstDeltaMs,
                finishReason,
                toolCalls: toolNames,
                end,
              },
              preview,
            )
          }
          upRes.on('end', () => {
            res.end()
            conclude('end')
          })
          // `clientGone` covers a close that happened before this callback attached its own listener.
          upRes.on('error', () => {
            res.destroy()
            conclude(clientClosed || clientGone ? 'client-closed' : 'upstream-error')
          })
          upRes.on('close', () => conclude(clientClosed || clientGone ? 'client-closed' : 'upstream-error'))
        },
      )
      up.on('error', (error: NodeJS.ErrnoException) => {
        // Reached only when no response row was written: the request never got an answer.
        if (clientGone) {
          // The product closed its connection before the upstream answered (it cancels its session-title
          // side request when a session ends). That is no provider failure: status 499, cost estimated.
          res.destroy()
          finish({ ...empty, status: 499, end: 'client-closed' })
          return
        }
        if (!res.headersSent) refuse(res, 502, 'upstream unreachable')
        else res.destroy()
        finish({ ...empty, status: 502, end: 'upstream-error' }, `upstream unreachable: ${error.code ?? error.name}`)
      })
      res.on('close', () => {
        // The product went away: stop the upstream call; the response handlers write the row.
        if (!logged && !res.writableEnded) {
          clientGone = true
          setTimeout(() => up.destroy(), 50)
        }
      })
      up.end(body)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(opts.port, '127.0.0.1', () => resolve())
  })
  return {
    port: opts.port,
    /** Usage rows of one run, in request order. */
    usage: (runId: string): UsageRow[] => [...(rows.get(runId) ?? [])],
    statuses: (runId: string): number[] => [...(statuses.get(runId) ?? [])],
    cap: (runId: string, max: number) => caps.set(runId, max),
    /** Requests arriving under `/run/<routeId>/` are booked to `runId` from now on. */
    alias: (routeId: string, runId: string) => aliases.set(routeId, runId),
    exhausted: () => spentUsd(opts.budgetDir) >= opts.budgetUsd,
    async close() {
      await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => setTimeout(r, 5000))])
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

export type Proxy = Awaited<ReturnType<typeof startProxy>>
