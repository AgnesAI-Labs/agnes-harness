// The #26 model gateway proxy: the rsi-eval usage proxy (per-run usage log, `/run/<runId>/` prefix) behind a
// dollar cap. Every model call of a stage (WorkBuddy through its job proxy, EvalPlus directly) goes through it.
//
//   pnpm exec tsx tools/harness2-eval/budget-proxy.ts --config <run-config.json> --log <usage.jsonl> \
//     --port 4626 --cap-usd 5 [--host 0.0.0.0]
//
// The spend is the whole log priced with the run config's prices (all run ids, and the rows of earlier
// processes on the same log), so a restart keeps counting. Once it reaches the cap, every further request is
// refused before it is sent (status 400, a body that says so) and the refusal is written to `errors.jsonl`
// next to the log; nothing is forwarded until the cap is raised. A request already in flight when the cap is
// reached finishes, so the final spend can pass the cap by at most the requests in flight.
//
// Clients send their own Authorization header, which is forwarded unchanged. With `--key-env <NAME>` the proxy
// also reads that environment variable once at start, and a request whose Authorization is exactly
// `Bearer budget-proxy-injects-key` is forwarded with the real key instead: for clients whose launcher would
// otherwise write the key into a job file (the Codex executor's job YAML). The key is never logged.
//
// A 400 whose body names the encrypted reasoning content (a multi-region gateway routed the request to a region
// that cannot decrypt an earlier answer's reasoning items) is sent again without the reasoning items of its
// `input` (the model loses its earlier reasoning, the conversation goes on), up to 3 more times. Sending the same
// body again did not help on the #26 gateway: once a session's reasoning items failed, every resend failed too.
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'
import zlib from 'node:zlib'
import { type Prices, startUsageProxy, summarizeUsage } from '../rsi-eval/usage-proxy.js'
import type { UsageRow } from '../rsi-eval/types.js'

type RunConfig = { upstream: string; prices: Prices }

const INJECT_PLACEHOLDER = 'budget-proxy-injects-key'
const RETRIES = 3
const ENCRYPTED_MISMATCH = /encrypted content|encrypted_content/i

/** A response body as text, whatever its content-encoding; '' when it cannot be decoded. */
function decoded(body: Buffer, encoding: string | undefined): string {
  try {
    if (encoding === 'gzip') return zlib.gunzipSync(body).toString('utf8')
    if (encoding === 'br') return zlib.brotliDecompressSync(body).toString('utf8')
    if (encoding === 'deflate') return zlib.inflateSync(body).toString('utf8')
    return body.toString('utf8')
  } catch {
    return ''
  }
}

/**
 * A Responses API request body without the reasoning items of its `input`; undefined when the body is encoded,
 * is not JSON, or has no reasoning item to drop.
 */
export function withoutReasoning(body: Buffer, encoding: string | string[] | undefined): Buffer | undefined {
  if (encoding !== undefined && encoding !== 'identity') return undefined
  let request: { input?: unknown }
  try {
    request = JSON.parse(body.toString('utf8')) as { input?: unknown }
  } catch {
    return undefined
  }
  if (!Array.isArray(request.input)) return undefined
  const kept = request.input.filter((item) => (item as { type?: unknown } | null)?.type !== 'reasoning')
  if (kept.length === request.input.length) return undefined
  return Buffer.from(JSON.stringify({ ...request, input: kept }), 'utf8')
}

export function spentUsd(logFile: string, prices: Prices): number {
  if (!existsSync(logFile)) return 0
  const rows = readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as UsageRow)
  let total = 0
  for (const run of summarizeUsage(rows, prices).values()) total += run.costUsd
  return total
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      log: { type: 'string' },
      port: { type: 'string', default: '4626' },
      'cap-usd': { type: 'string' },
      host: { type: 'string', default: '127.0.0.1' },
      'key-env': { type: 'string' },
    },
  })
  if (!values.config || !values.log || !values['cap-usd'])
    throw new Error('usage: budget-proxy.ts --config <run-config.json> --log <usage.jsonl> --cap-usd <n>')
  const config = JSON.parse(readFileSync(values.config, 'utf8')) as RunConfig
  const cap = Number(values['cap-usd'])
  const logFile = values.log
  const errors = join(dirname(logFile), 'errors.jsonl')
  const keyEnv = values['key-env']
  const injected = keyEnv ? process.env[keyEnv] : undefined
  if (keyEnv && !injected) throw new Error(`--key-env ${keyEnv}: the variable is not set`)
  const inner = await startUsageProxy({ upstream: config.upstream, port: 0, logFile, host: '127.0.0.1' })

  let spent = spentUsd(logFile, config.prices)
  const refresh = () => {
    spent = spentUsd(logFile, config.prices)
  }
  const timer = setInterval(refresh, 1000)

  const server = http.createServer((req, res) => {
    refresh()
    if (spent >= cap) {
      req.resume()
      const message = `harness2-eval: the stage budget of $${cap} is spent ($${spent.toFixed(4)}); the request was not sent`
      appendFileSync(errors, `${JSON.stringify({ ts: new Date().toISOString(), status: 400, body: message })}\n`)
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { type: 'invalid_request_error', code: 'budget_exhausted', message } }))
      return
    }
    const headers = { ...req.headers }
    // The body is sent whole with its own length (it can change on a retry), never chunked.
    delete headers['transfer-encoding']
    if (injected && headers.authorization === `Bearer ${INJECT_PLACEHOLDER}`) headers.authorization = `Bearer ${injected}`
    // The body is kept so a request can be sent again: a multi-region gateway may route a follow-up request to a
    // region that cannot decrypt the reasoning items an earlier answer carried (a 400 that names the encrypted
    // content). Such a request is sent again without its reasoning items, up to RETRIES more times; every other
    // answer streams back.
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const send = (payload: Buffer, left: number) => {
        const forward = http.request(
          {
            host: '127.0.0.1',
            port: inner.port,
            method: req.method,
            path: req.url,
            headers: { ...headers, 'content-length': String(payload.length) },
          },
          (answer) => {
            if (answer.statusCode === 400 && left > 0) {
              const parts: Buffer[] = []
              answer.on('data', (c: Buffer) => parts.push(c))
              answer.on('end', () => {
                const text = Buffer.concat(parts)
                if (ENCRYPTED_MISMATCH.test(decoded(text, answer.headers['content-encoding']))) {
                  const stripped = withoutReasoning(payload, headers['content-encoding'])
                  process.stderr.write(
                    `${new Date().toISOString()} encrypted-content 400 on ${req.url}; resend ${stripped ? 'without reasoning items' : 'unchanged'}, ${left - 1} left\n`,
                  )
                  send(stripped ?? payload, left - 1)
                  return
                }
                res.writeHead(400, answer.statusMessage, answer.headers)
                res.end(text)
              })
              return
            }
            res.writeHead(answer.statusCode ?? 502, answer.statusMessage, answer.headers)
            answer.pipe(res)
          },
        )
        forward.on('error', () => {
          if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' })
          res.end('budget proxy: inner proxy unreachable')
        })
        res.on('close', () => {
          if (!res.writableFinished) forward.destroy()
        })
        forward.end(payload)
      }
      send(body, RETRIES)
    })
  })
  await new Promise<void>((resolve) => server.listen(Number(values.port), values.host, resolve))
  process.stdout.write(
    `budget proxy on ${values.host}:${values.port} -> ${config.upstream}; cap $${cap}, spent so far $${spent.toFixed(4)}; log ${logFile}\n`,
  )
  const stop = () => {
    clearInterval(timer)
    server.close()
    void inner.close().then(() => process.exit(0))
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
