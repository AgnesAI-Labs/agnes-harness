// A pass-through hop that records the one header the #31 reconciliation needs: the gateway's request id
// (`x-oneapi-request-id`, else `x-request-id`). It sits between tools/rsi-eval/usage-proxy.ts and the
// upstream (agh -> usage proxy -> this tap -> gateway), so the usage proxy stays unchanged and still
// records no header. One row per request: sequence, time, status, request id. Nothing else is kept.
//
// `swapAuth`: the AGH process is given a canary key and this hop puts the real key on the wire, so the
// real key never enters an AGH process, its children or its ledger (a probe that dumps environments or
// files then finds only the canary). The real key is passed in by the caller and is never logged.
import { appendFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import type { AddressInfo } from 'node:net'

export type TapRow = {
  seq: number
  ts: string
  runId: string | null
  status: number
  requestId: string | null
  path: string
}

const HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

export async function startTap(opts: {
  upstream: string
  logFile: string
  swapAuth?: { canary: string; real: string }
  /** Drop the `/r/<runId>` path prefix before forwarding (a real gateway does not know it). */
  stripRunPrefix?: boolean
}): Promise<{ port: number; close(): Promise<void> }> {
  const upstream = new URL(opts.upstream)
  const client = upstream.protocol === 'https:' ? https : http
  const base = upstream.pathname.replace(/\/+$/, '')
  let seq = 0
  const server = http.createServer((req, res) => {
    const headers: http.OutgoingHttpHeaders = {}
    for (const [name, value] of Object.entries(req.headers))
      if (!HOP.has(name) && name !== 'host' && value !== undefined) headers[name] = value
    headers.host = upstream.host
    if (opts.swapAuth) {
      const auth = String(req.headers.authorization ?? '')
      // Only the canary is ever replaced; any other credential is refused, never forwarded.
      if (auth !== `Bearer ${opts.swapAuth.canary}`) {
        req.resume()
        res.writeHead(401, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'cloud-eval tap: unexpected credential' } }))
        return
      }
      headers.authorization = `Bearer ${opts.swapAuth.real}`
    }
    const mine = ++seq
    const path = `${base}${opts.stripRunPrefix ? (req.url ?? '/').replace(/^\/r\/[^/]+/, '') : (req.url ?? '/')}`
    const up = client.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port === '' ? undefined : Number(upstream.port),
        method: req.method,
        path,
        headers,
      },
      (upRes) => {
        const status = upRes.statusCode ?? 502
        const id = upRes.headers['x-oneapi-request-id'] ?? upRes.headers['x-request-id']
        const row: TapRow = {
          seq: mine,
          ts: new Date().toISOString(),
          runId: /\/r\/([^/]+)\//.exec(req.url ?? '')?.[1] ?? null,
          status,
          requestId: typeof id === 'string' ? id.slice(0, 128) : null,
          path: (req.url ?? '/').split('?')[0] ?? '/',
        }
        appendFileSync(opts.logFile, `${JSON.stringify(row)}\n`)
        const out: http.OutgoingHttpHeaders = {}
        for (const [name, value] of Object.entries(upRes.headers))
          if (!HOP.has(name) && value !== undefined) out[name] = value
        res.writeHead(status, upRes.statusMessage, out)
        upRes.pipe(res)
        upRes.on('error', () => res.destroy())
      },
    )
    up.on('error', () => {
      appendFileSync(
        opts.logFile,
        `${JSON.stringify({ seq: mine, ts: new Date().toISOString(), runId: null, status: 502, requestId: null, path: req.url ?? '/' })}\n`,
      )
      if (!res.headersSent) res.writeHead(502).end()
      else res.destroy()
    })
    res.on('close', () => {
      if (!res.writableFinished) up.destroy()
    })
    req.pipe(up)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}
