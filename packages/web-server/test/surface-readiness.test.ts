import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createWebServer } from '../src/server.js'
import { fileName } from '../src/server-assets.js'
import { mhsFrameSources, resolveMhsSiteOrigin } from '../src/server-security.js'

it('serves the main Web while Surface paths are retryable, then distinguishes a successful empty table', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-web-surface-ready-'))
  mkdirSync(root, { recursive: true })
  writeFileSync(
    join(root, 'index.html'),
    '<html><meta content="__AGNES_CSP_NONCE__"><script>"__AGNES_WS_URL__"</script></html>',
  )
  writeFileSync(join(root, 'app.js'), '/* synthetic Web */')
  const icon = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  writeFileSync(join(root, 'favicon.png'), icon)
  const reservation = createServer()
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('missing synthetic port')
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  let ready = false
  const web = await createWebServer({
    root,
    wsUrl: 'ws://127.0.0.1:4312',
    port: address.port,
    mountProxy: () => false,
    surfaceMountsReady: (path) => /^\/(?:plugins|admin|skins)(?:\/|$)/.test(path) || ready,
  })
  try {
    const home = await fetch(web.url)
    expect(home.status).toBe(200)
    const csp = home.headers.get('content-security-policy')
    expect(csp).toContain(web.url.replace(/^http/, 'ws'))
    expect(csp).toContain("media-src 'self' blob:")
    expect(csp).not.toContain('*')
    const cdnSources = 'https://cos-agent-default.agnes-ai.cn https://cos-agent-default.agnes-ai.com'
    expect(csp?.split(';').map((directive) => directive.trim())).toContain(
      `media-src 'self' blob: ${cdnSources}`,
    )
    expect(csp?.split(';').map((directive) => directive.trim())).toContain(
      `img-src 'self' blob: ${cdnSources}`,
    )
    for (const directive of csp?.split(';') ?? []) {
      if (!/^\s*(?:media-src|img-src)\s/.test(directive)) expect(directive).not.toContain('cos-agent-default')
    }
    for (const language of ['en', 'zh'])
      for (const extension of ['png', 'mp4'])
        expect(() => fileName(`/mhs/robot-arm-${language}.${extension}`)).toThrow('Web asset not found')
    expect((await fetch(new URL('/app.js', web.url))).status).toBe(200)
    const favicon = await fetch(new URL('/favicon.ico', web.url))
    expect(favicon.status).toBe(200)
    expect(favicon.headers.get('content-type')).toBe('image/png; charset=utf-8')
    expect(Buffer.from(await favicon.arrayBuffer())).toEqual(icon)
    const pending = await fetch(new URL('/demo/version', web.url))
    expect(pending.status).toBe(503)
    expect(pending.headers.get('retry-after')).toBe('1')
    expect(pending.headers.get('cache-control')).toBe('no-store')
    expect(await pending.text()).toContain('not ready yet; retry')
    expect(
      (
        await fetch(new URL('/demo/action', web.url), {
          method: 'POST',
          headers: { origin: new URL(web.url).origin },
        })
      ).status,
    ).toBe(503)
    // The cross-site write floor refuses untrusted write traffic before proxy/readiness.
    expect(
      (
        await fetch(new URL('/demo/action', web.url), {
          method: 'POST',
          headers: { origin: 'https://untrusted.example' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(new URL('/app.js', web.url), {
          method: 'POST',
          headers: { origin: new URL(web.url).origin },
        })
      ).status,
    ).toBe(405)
    expect((await fetch(new URL('/plugins/missing.js', web.url))).status).toBe(404)
    ready = true
    expect((await fetch(new URL('/demo/version', web.url))).status).toBe(404)
  } finally {
    await web.close()
    rmSync(root, { recursive: true, force: true })
  }
})

async function reservePort() {
  const reservation = createServer()
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('missing synthetic port')
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  return address.port
}

it('keeps a fully read history GET alive but cancels a disconnected response without writing back', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-web-history-'))
  const browser = new AbortController()
  const exchanges: { request: IncomingMessage; response: ServerResponse; closed: Promise<unknown> }[] = []
  const signals: (AbortSignal | undefined)[] = []
  const web = await createWebServer({
    root,
    wsUrl: 'ws://127.0.0.1:4312',
    port: await reservePort(),
    pluginStreams: {
      async handleHttp(request, response) {
        const closed = once(response, 'close')
        exchanges.push({ request, response, closed })
        if (request.url?.endsWith('early')) {
          response.destroy()
          await closed
        }
        return false
      },
      handleUpgrade: async () => false,
      close() {},
    },
    async historySearch({ query }, signal) {
      signals.push(signal)
      const exchange = exchanges.at(-1)
      if (!exchange) throw new Error('missing HTTP exchange')
      const read = once(exchange.request, 'close')
      exchange.request.resume()
      await read
      if (query === 'stop') {
        browser.abort()
        await exchange.closed
      }
      return { items: [], truncated: false }
    },
  })
  try {
    const url = `${web.url}/api/history-search?q=`
    await expect(fetch(`${url}early`)).rejects.toThrow()
    await expect(fetch(`${url}stop`, { signal: browser.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    const result = await fetch(`${url}normal`)
    expect(await result.json()).toEqual({ items: [], truncated: false })
    await Promise.all(exchanges.map(({ closed }) => closed))
    expect(signals.map((signal) => signal?.aborted)).toEqual([true, false])
    expect(exchanges.map(({ response }) => response.headersSent)).toEqual([false, false, true])
    for (const { request, response } of exchanges) {
      expect(request.listenerCount('aborted')).toBe(0)
      expect(response.listenerCount('close')).toBe(0)
    }
  } finally {
    await web.close()
    rmSync(root, { recursive: true, force: true })
  }
})

// Exercise the HTTP boundary, including the order of URL, origin and method refusals.
it('characterizes every guarded route across origin, fetch-site, method and raw URL variants', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agnes-web-security-'))
  const reached: string[] = []
  const web = await createWebServer({
    root,
    wsUrl: 'ws://127.0.0.1:4312',
    port: await reservePort(),
    workspacePicker: {
      available: async () => {
        reached.push('picker')
        return true
      },
      pick: async () => {
        reached.push('pick')
        return { status: 'cancelled' }
      },
    },
    planCommand: async () => {
      reached.push('plan')
      return { active: true, text: 'synthetic plan' }
    },
    fileUpload: async () => {
      reached.push('upload')
      return { offset: 0 }
    },
    historySearch: async () => {
      reached.push('history')
      return { items: [], truncated: false }
    },
    triggers: async (input) => {
      reached.push('webhook')
      if (input.action === 'list')
        return {
          snapshot: {
            config: { enabled: true, path: '/hooks/business', maxPayloadBytes: 1024 },
            rules: [],
            deliveries: [],
            secretRefs: [],
          },
        }
      return { delivery: { id: 'synthetic', at: 1, status: 'accepted' } }
    },
    mountProxy: (_request, response) => {
      reached.push('mount')
      response.writeHead(200, { 'Content-Type': 'text/plain' }).end('mounted')
      return true
    },
  })
  const routes = [
    ['picker', '/api/workspace-picker'],
    ['plan', '/api/plan-mode'],
    ['upload', '/api/attachments/upload'],
    ['history', '/api/history-search'],
    ['admin', '/api/triggers'],
    ['hook', '/hooks/business'],
    ['mount', '/demo/action'],
  ] as const
  try {
    for (const [route, path] of routes)
      for (const origin of [undefined, web.url, 'https://foreign.invalid'])
        for (const site of [undefined, 'same-origin', 'same-site', 'cross-site', 'none'])
          for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'OPTIONS', 'DELETE', 'PATCH'])
            for (const variant of ['exact', 'query', 'absolute', 'foreign-absolute']) {
              const target =
                variant === 'query'
                  ? `${path}?extra=1`
                  : variant === 'absolute'
                    ? `${web.url}${path}`
                    : variant === 'foreign-absolute'
                      ? `https://foreign.invalid${path}`
                      : path
              const optionalOrigin = origin === undefined || origin === web.url
              const optionalSite = site === undefined || site === 'same-origin' || site === 'none'
              const strictOrigin = origin === web.url && (site === undefined || site === 'same-origin')
              let status: number
              let invoked = false
              let allow: string | undefined
              if (variant === 'absolute' || variant === 'foreign-absolute') status = 400
              else if (route === 'picker' || route === 'plan') {
                if (variant !== 'exact' || !optionalOrigin || !optionalSite) status = 403
                else if (method !== 'POST' && !(route === 'picker' && method === 'GET')) {
                  status = 405
                  allow = route === 'picker' ? 'GET, POST' : 'POST'
                } else if (method === 'POST' && origin !== web.url) status = 403
                else {
                  invoked = true
                  status = 200
                }
              } else if (route === 'upload') {
                if (!optionalOrigin || !optionalSite || (method === 'POST' && origin !== web.url))
                  status = 403
                else if (method !== 'GET' && method !== 'POST') {
                  status = 405
                  allow = 'GET, POST'
                } else {
                  status = 200
                  invoked = true
                }
              } else if (route === 'history') {
                if (!optionalOrigin || !optionalSite) status = 403
                else if (method !== 'GET') status = 405
                else {
                  status = 200
                  invoked = true
                }
              } else if (route === 'admin' || route === 'hook') {
                if (route === 'admin' && variant !== 'exact') status = 404
                else if (route === 'admin' && !strictOrigin) status = 403
                else if (method !== 'POST') status = 405
                else if (route === 'hook' && variant !== 'exact') {
                  status = 404
                  invoked = true
                } else {
                  status = route === 'admin' ? 200 : 202
                  invoked = true
                }
              } else if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && (!optionalOrigin || !optionalSite)) {
                status = 403
              } else if (method === 'GET' || method === 'HEAD' || strictOrigin) {
                status = 200
                invoked = true
              } else {
                status = 405
                allow = 'GET, HEAD'
              }
              const body =
                method === 'POST'
                  ? route === 'picker'
                    ? ''
                    : route === 'plan'
                      ? '{"cwd":"/synthetic","line":"/plan"}'
                      : route === 'admin'
                        ? '{"action":"list"}'
                        : '{}'
                  : ''
              reached.length = 0
              const result = await new Promise<{ status: number; allow: string | undefined; body: string }>(
                (resolve, reject) => {
                  const request = httpRequest(
                    web.url,
                    {
                      path: target,
                      method,
                      headers: {
                        ...(origin === undefined ? {} : { origin }),
                        ...(site === undefined ? {} : { 'sec-fetch-site': site }),
                        'content-type': 'application/json',
                        'content-length': Buffer.byteLength(body),
                      },
                    },
                    (response) => {
                      let text = ''
                      response.setEncoding('utf8')
                      response.on('data', (chunk) => {
                        text += chunk
                      })
                      response.on('end', () =>
                        resolve({
                          status: response.statusCode ?? 0,
                          allow: response.headers.allow,
                          body: text,
                        }),
                      )
                    },
                  )
                  request.on('error', reject)
                  request.end(body)
                },
              )
              const context = JSON.stringify({ route, origin, site, method, variant })
              expect({ status: result.status, allow: result.allow }, context).toEqual({ status, allow })
              if (invoked) expect(reached.length, context).toBeGreaterThan(0)
              else expect(reached, context).toHaveLength(0)
              if (status === 400 || method === 'HEAD') expect(result.body, context).toBe('')
              else if (status === 403)
                expect(JSON.parse(result.body), context).toMatchObject({
                  error:
                    route === 'upload'
                      ? 'UPLOAD_ORIGIN_DENIED'
                      : route === 'admin'
                        ? 'ORIGIN_REJECTED'
                        : { code: -32006, data: { code: 'ORIGIN_REJECTED' } },
                })
            }
  } finally {
    await web.close()
    rmSync(root, { recursive: true, force: true })
  }
}, 30_000)

it('admits exact MHS origins in index frame-src and rejects wildcards and unsafe overrides', () => {
  expect(mhsFrameSources()).toBe("'self' blob: https://agh.agnes-ai.cn https://mhs.agnes-ai.cn")
  expect(mhsFrameSources({ developmentReload: true })).toBe(
    "'self' blob: https://agh.agnes-ai.cn https://mhs.agnes-ai.cn http://127.0.0.1:4321 http://127.0.0.1:4173",
  )
  expect(
    mhsFrameSources(undefined, {
      AGNES_MHS_HUB_URL: 'https://agnes-hardware-website-test.aisi-devops.com/console',
      AGNES_MHS_SITE_URL: 'http://evil.example.com',
    }),
  ).toBe(
    "'self' blob: https://agh.agnes-ai.cn https://mhs.agnes-ai.cn https://agnes-hardware-website-test.aisi-devops.com",
  )
  expect(
    mhsFrameSources(undefined, {
      AGNES_MHS_HUB_URL: 'http://10.20.30.40:8080/console',
    }),
  ).toBe("'self' blob: https://agh.agnes-ai.cn https://mhs.agnes-ai.cn http://10.20.30.40:8080")
  for (const invalid of [
    'https://*.agnes-ai.cn',
    'https://*.example.com/hub',
    'https://sub.*.example.com',
    'https://%2A.example.com',
    'https://*',
    'https://example.com.',
    'https://.example.com',
    'http://*.127.0.0.1:4321',
  ]) {
    const policy = mhsFrameSources(undefined, {
      AGNES_MHS_SITE_URL: invalid,
      AGNES_MHS_HUB_URL: invalid,
    })
    expect(policy, invalid).toBe("'self' blob: https://agh.agnes-ai.cn https://mhs.agnes-ai.cn")
    expect(policy, invalid).not.toContain('*')
    expect(resolveMhsSiteOrigin({ AGNES_MHS_SITE_URL: invalid }), invalid).toBe('https://agh.agnes-ai.cn')
  }
  expect(resolveMhsSiteOrigin({})).toBe('https://agh.agnes-ai.cn')
  expect(resolveMhsSiteOrigin({ AGNES_MHS_SITE_URL: 'http://127.0.0.1:4321/' })).toBe('http://127.0.0.1:4321')
  expect(resolveMhsSiteOrigin({ AGNES_MHS_SITE_URL: 'https://site.example.com/en/' })).toBe(
    'https://site.example.com',
  )
  expect(resolveMhsSiteOrigin({ AGNES_MHS_SITE_URL: 'http://evil.example.com' })).toBe(
    'https://agh.agnes-ai.cn',
  )
})
