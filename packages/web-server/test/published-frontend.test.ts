import { createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { Duplex } from 'node:stream'
import {
  PLUGIN_STREAM_OPEN_PATH,
  REMOTE_FRONTEND_AUTH,
  REMOTE_FRONTEND_INFO,
  REMOTE_FRONTEND_WS,
  remoteFrontendSessionPath,
} from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createPublishedFrontend } from '../src/published-frontend.js'

it('verifies the deployment Key and gates HTTP, relative assets and WebSocket upgrades without forwarding credentials', async () => {
  const key = 'fixture-platform-authorization-key'
  const digest = createHash('sha256').update(key).digest('hex')
  const seen: { path: string | undefined; authorization: string | undefined; cookie: string | undefined }[] =
    []
  const peers = new Set<Duplex>()
  let upgrades = 0
  const upstream = createServer((req, res) => {
    if (req.url === '/api/redirect') {
      res.writeHead(307, { location: `${origin}?view=home#top` }).end()
      return
    }
    if (req.url === '/api/partial') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '100' })
      res.write('partial')
      setTimeout(() => res.destroy(), 20)
      return
    }
    if (req.url === '/api/before-headers') {
      res.destroy()
      return
    }
    if (req.url === PLUGIN_STREAM_OPEN_PATH) {
      res.writeHead(req.headers['x-agnes-stream-open'] === '1' ? 200 : 403).end(
        JSON.stringify({
          proof: req.headers['x-agnes-stream-proof'] ?? null,
          row: req.headers['x-agnes-stream-row'] ?? null,
        }),
      )
      return
    }
    seen.push({ path: req.url, authorization: req.headers.authorization, cookie: req.headers.cookie })
    res.writeHead(200).end('from B')
  })
  upstream.on('upgrade', (req, peer) => {
    upgrades++
    peers.add(peer)
    peer.on('error', () => {})
    peer.once('close', () => peers.delete(peer))
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    peer.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: agnes-v1\r\n\r\n`,
    )
    peer.write(Buffer.concat([Buffer.from([0x81, 7]), Buffer.from('from B!')]))
  })
  const origin = await listen(upstream)
  const gateway = await createPublishedFrontend({
    publication: {
      enabled: true,
      access: 'key-owner',
      auth: { keySha256: digest },
      host: '127.0.0.1',
      port: 0,
    },
    webOrigin: origin,
    instanceId: 'key-B',
    wsUrl: () => origin.replace('http:', 'ws:'),
    current: async () => true,
  })
  let socket: WebSocket | undefined
  try {
    for (const path of [
      REMOTE_FRONTEND_INFO,
      '/api/accounts',
      '/plugins/p/client.js',
      '/admin/packages/api/remove',
    ])
      expect((await fetch(`${gateway.url}${path}`)).status).toBe(401)
    for (const supplied of [undefined, '', 'wrong', key.toUpperCase()]) {
      const response = await fetch(`${gateway.url}${REMOTE_FRONTEND_AUTH}`, {
        method: 'POST',
        body: JSON.stringify({ key: supplied }),
      })
      expect(response.status).toBe(401)
      expect(await response.text()).not.toContain(key)
    }
    const denied = new WebSocket(`${gateway.url.replace('http:', 'ws:')}${REMOTE_FRONTEND_WS}`, ['agnes-v1'])
    await new Promise<void>((resolve) => denied.addEventListener('error', () => resolve(), { once: true }))
    expect(upgrades).toBe(0)
    expect(seen).toEqual([])
    const exchange = await fetch(`${gateway.url}${REMOTE_FRONTEND_AUTH}`, {
      method: 'POST',
      body: JSON.stringify({ key }),
    })
    expect(exchange.status).toBe(200)
    const session = (await exchange.json()) as { token: string; expiresAt: number }
    expect(JSON.stringify(session)).not.toContain(key)
    const prefix = remoteFrontendSessionPath(session.token)
    const info = await fetch(`${gateway.url}${prefix}${REMOTE_FRONTEND_INFO}`)
    expect(await info.json()).toMatchObject({ access: 'key-owner', instanceId: 'key-B' })
    const api = await fetch(`${gateway.url}${prefix}/api/accounts`, {
      headers: { authorization: `Bearer ${key}`, cookie: 'A-private-cookie' },
    })
    expect(await api.text()).toBe('from B')
    expect(api.headers.get('referrer-policy')).toBe('no-referrer')
    const sibling = new URL('./chunk.js', `${gateway.url}${prefix}/plugins/p/client.js`)
    expect((await fetch(sibling)).status).toBe(200)
    expect(seen).toEqual([
      { path: '/api/accounts', authorization: undefined, cookie: undefined },
      { path: '/plugins/p/chunk.js', authorization: undefined, cookie: undefined },
    ])
    socket = new WebSocket(`${gateway.url.replace('http:', 'ws:')}${prefix}${REMOTE_FRONTEND_WS}`, [
      'agnes-v1',
    ])
    expect(
      await new Promise((resolve) =>
        socket?.addEventListener('message', (event) => resolve(event.data), { once: true }),
      ),
    ).toBe('from B!')
    expect(upgrades).toBe(1)
    const admitted = await fetch(`${gateway.url}${prefix}${PLUGIN_STREAM_OPEN_PATH}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-agnes-stream-open': '1',
        'x-agnes-stream-proof': 'forged-private-proof',
        'x-agnes-stream-row': 'forged-private-row',
      },
      body: '{}',
    })
    expect(admitted.status).toBe(200)
    expect(await admitted.json()).toEqual({ proof: null, row: null })
    expect(socket.readyState).toBe(WebSocket.OPEN)
    for (const marker of [undefined, 'spoofed']) {
      const refused = await fetch(`${gateway.url}${prefix}${PLUGIN_STREAM_OPEN_PATH}`, {
        method: 'POST',
        headers: marker ? { 'x-agnes-stream-open': marker } : {},
        body: '{}',
      })
      expect(refused.status).toBe(403)
    }
    const redirect = await fetch(`${gateway.url}${prefix}/api/redirect`, { redirect: 'manual' })
    expect(redirect.headers.get('location')).toBe(`${prefix}/?view=home#top`)
    const partial = await fetch(`${gateway.url}${prefix}/api/partial`, {
      signal: AbortSignal.timeout(1000),
    })
    expect(partial.status).toBe(200)
    await expect(partial.text()).rejects.toMatchObject({ name: 'TypeError' })
    expect((await fetch(`${gateway.url}${prefix}/api/before-headers`)).status).toBe(502)
    expect(await (await fetch(`${gateway.url}${prefix}/api/accounts`)).text()).toBe('from B')
    expect(socket.readyState).toBe(WebSocket.OPEN)
    const now = vi.spyOn(Date, 'now').mockReturnValue(session.expiresAt + 1)
    try {
      expect((await fetch(`${gateway.url}${prefix}/api/accounts`)).status).toBe(401)
    } finally {
      now.mockRestore()
    }
    const forged = prefix.slice(0, -1) + (prefix.endsWith('A') ? 'B' : 'A')
    expect((await fetch(`${gateway.url}${forged}/api/accounts`)).status).toBe(401)
  } finally {
    socket?.close()
    await gateway.close()
    for (const peer of peers) peer.destroy()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})

async function listen(server: Server) {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('listener missing')
  return `http://127.0.0.1:${addr.port}`
}

it('refuses legacy public-owner mode and relays key-owner CORS, canonical redirects, revocation, and WebSocket shutdown', async () => {
  const key = 'fixture-key-owner-service-key'
  const digest = createHash('sha256').update(key).digest('hex')
  let current = true
  const seen: {
    method: string | undefined
    host: string | undefined
    origin: string | undefined
    site: string | string[] | undefined
    companion: string | string[] | undefined
    path: string | undefined
    body: string
  }[] = []
  const upstream = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({
      method: req.method,
      host: req.headers.host,
      origin: req.headers.origin,
      site: req.headers['sec-fetch-site'],
      companion: req.headers['x-agnes-companion-local'],
      path: req.url,
      body,
    })
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"from":"B"}')
  })
  const origin = await listen(upstream)
  await expect(
    createPublishedFrontend({
      publication: {
        enabled: true,
        access: 'public-owner' as never,
        auth: { keySha256: digest },
        host: '127.0.0.1',
        port: 0,
      },
      webOrigin: origin,
      instanceId: 'fixture-B',
      wsUrl: () => origin.replace('http:', 'ws:'),
      current: async () => current,
    }),
  ).rejects.toThrow('publication disabled')
  const gateway = await createPublishedFrontend({
    publication: {
      enabled: true,
      access: 'key-owner',
      auth: { keySha256: digest },
      host: '127.0.0.1',
      port: 0,
    },
    webOrigin: origin,
    instanceId: 'fixture-B',
    wsUrl: () => origin.replace('http:', 'ws:'),
    current: async () => current,
  })
  try {
    const exchange = await fetch(`${gateway.url}${REMOTE_FRONTEND_AUTH}`, {
      method: 'POST',
      body: JSON.stringify({ key }),
    })
    const session = (await exchange.json()) as { token: string }
    const prefix = remoteFrontendSessionPath(session.token)
    const info = await fetch(`${gateway.url}${prefix}${REMOTE_FRONTEND_INFO}`)
    expect(await info.json()).toMatchObject({ access: 'key-owner', wsPath: REMOTE_FRONTEND_WS })
    const preflight = await fetch(`${gateway.url}${prefix}/admin/packages/api/remove`, {
      method: 'OPTIONS',
      headers: {
        origin: 'http://computer-a:4177',
        'access-control-request-headers': 'content-type,x-example',
      },
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    const reply = await fetch(`${gateway.url}${prefix}/admin/packages/api/remove`, {
      method: 'POST',
      headers: {
        origin: 'http://computer-a:4177',
        'content-type': 'application/json',
        'x-forwarded-host': 'evil.example',
        'x-agnes-companion-local': '1',
      },
      body: '{"packageId":"fixture"}',
    })
    expect(await reply.json()).toEqual({ from: 'B' })
    expect(seen).toEqual([
      {
        method: 'POST',
        host: new URL(origin).host,
        origin,
        site: 'same-origin',
        companion: undefined,
        path: '/admin/packages/api/remove',
        body: '{"packageId":"fixture"}',
      },
    ])
    const redirect = await fetch(`${gateway.url}${prefix}/`, { redirect: 'manual' })
    expect(redirect.status).toBe(307)
    expect(
      new URL(redirect.headers.get('location') ?? '/missing', gateway.url).searchParams.get('remote'),
    ).toBe(gateway.url)
    current = false
    expect((await fetch(`${gateway.url}${prefix}${REMOTE_FRONTEND_INFO}`)).status).toBe(503)
    expect((await fetch(`${gateway.url}${prefix}/api/config`)).status).toBe(503)
    expect(seen).toHaveLength(1)
  } finally {
    await gateway.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})

it('relays authenticated browser WebSockets to the fixed daemon and closes them on shutdown', async () => {
  const key = 'fixture-key-owner-ws-shutdown'
  const digest = createHash('sha256').update(key).digest('hex')
  const peers = new Set<Duplex>()
  let observed: { origin: string | undefined; path: string | undefined } | undefined
  const upstream = createServer()
  upstream.on('upgrade', (req, peer) => {
    peers.add(peer)
    peer.on('error', () => {})
    peer.once('close', () => peers.delete(peer))
    observed = { origin: req.headers.origin, path: req.url }
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    peer.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: agnes-v1\r\n\r\n`,
    )
    peer.write(Buffer.concat([Buffer.from([0x81, 7]), Buffer.from('from B!')]))
  })
  const origin = await listen(upstream)
  const gateway = await createPublishedFrontend({
    publication: {
      enabled: true,
      access: 'key-owner',
      auth: { keySha256: digest },
      host: '127.0.0.1',
      port: 0,
    },
    webOrigin: origin,
    instanceId: 'fixture-B',
    wsUrl: () => origin.replace('http:', 'ws:'),
    current: async () => true,
  })
  const exchange = await fetch(`${gateway.url}${REMOTE_FRONTEND_AUTH}`, {
    method: 'POST',
    body: JSON.stringify({ key }),
  })
  const session = (await exchange.json()) as { token: string }
  const prefix = remoteFrontendSessionPath(session.token)
  const socket = new WebSocket(`${gateway.url.replace('http:', 'ws:')}${prefix}${REMOTE_FRONTEND_WS}`, [
    'agnes-v1',
  ])
  try {
    const text = await new Promise((resolve) =>
      socket.addEventListener('message', (event) => resolve(event.data), { once: true }),
    )
    expect(text).toBe('from B!')
    expect(observed).toEqual({ origin, path: '/' })
    const disconnected = new Promise((resolve) => socket.addEventListener('close', resolve, { once: true }))
    await gateway.close()
    await disconnected
  } finally {
    socket.close()
    await gateway.close()
    for (const peer of peers) peer.destroy()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})

it('isolates capability signing keys per publication and terminates ongoing HTTP streams and pending WebSocket upgrades at capability expiry', async () => {
  const key = 'fixture-publication-signing-isolation-key'
  const digest = createHash('sha256').update(key).digest('hex')
  const timers = new Set<ReturnType<typeof setInterval>>()
  const pendingPeers: Duplex[] = []
  const upstream = createServer((req, res) => {
    if (req.url === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write('data: tick\n\n')
      const timer = setInterval(() => {
        if (!res.destroyed) res.write('data: tick\n\n')
      }, 15)
      timers.add(timer)
      res.once('close', () => {
        clearInterval(timer)
        timers.delete(timer)
      })
      return
    }
    res.writeHead(200).end(req.headers['e2b-traffic-access-token'] ?? 'clean')
  })
  upstream.on('upgrade', (req, peer) => {
    peer.on('error', () => {})
    if (req.url === '/pending-ws') {
      peer.resume()
      peer.once('end', () => peer.destroy())
      pendingPeers.push(peer)
      return
    }
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64')
    peer.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    peer.write(Buffer.concat([Buffer.from([0x81, 2]), Buffer.from('ok')]))
  })
  const origin = await listen(upstream)
  const openPublication = (instanceId: string) =>
    createPublishedFrontend({
      publication: {
        enabled: true,
        access: 'key-owner',
        auth: { keySha256: digest },
        host: '127.0.0.1',
        port: 0,
      },
      webOrigin: origin,
      instanceId,
      wsUrl: () => origin.replace('http:', 'ws:'),
      current: async () => true,
    })
  let first = await openPublication('instance-1')
  const second = await openPublication('instance-2')
  try {
    const forgedPayload = `${(Date.now() + 60_000).toString(36)}.${randomBytes(16).toString('base64url')}`
    const forgedSig = createHmac('sha256', Buffer.from(digest, 'hex'))
      .update(`agh-frontend-session/v1:${forgedPayload}`)
      .digest('base64url')
    const forgedPrefix = remoteFrontendSessionPath(`${forgedPayload}.${forgedSig}`)
    expect((await fetch(`${first.url}${forgedPrefix}/api/check`)).status).toBe(401)

    const auth1 = (await (
      await fetch(`${first.url}${REMOTE_FRONTEND_AUTH}`, { method: 'POST', body: JSON.stringify({ key }) })
    ).json()) as { token: string; expiresAt: number }
    const prefix1 = remoteFrontendSessionPath(auth1.token)
    expect(
      await (
        await fetch(`${first.url}${prefix1}/api/check`, {
          headers: { 'e2b-traffic-access-token': 'platform-secret' },
        })
      ).text(),
    ).toBe('clean')
    expect((await fetch(`${second.url}${prefix1}/api/check`)).status).toBe(401)

    await first.close()
    first = await openPublication('instance-1-restarted')
    expect((await fetch(`${first.url}${prefix1}/api/check`)).status).toBe(401)

    const baseNow = Date.now()
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(baseNow - 8 * 60 * 60 * 1000 + 80)
    let shortAuth: { token: string; expiresAt: number }
    try {
      shortAuth = (await (
        await fetch(`${first.url}${REMOTE_FRONTEND_AUTH}`, { method: 'POST', body: JSON.stringify({ key }) })
      ).json()) as { token: string; expiresAt: number }
    } finally {
      nowSpy.mockRestore()
    }
    const wsNowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 8 * 60 * 60 * 1000 + 90)
    let shortWsAuth: { token: string; expiresAt: number }
    try {
      shortWsAuth = (await (
        await fetch(`${first.url}${REMOTE_FRONTEND_AUTH}`, { method: 'POST', body: JSON.stringify({ key }) })
      ).json()) as { token: string; expiresAt: number }
    } finally {
      wsNowSpy.mockRestore()
    }
    const longAuth = (await (
      await fetch(`${first.url}${REMOTE_FRONTEND_AUTH}`, { method: 'POST', body: JSON.stringify({ key }) })
    ).json()) as { token: string; expiresAt: number }
    const pendingWs = new WebSocket(
      `${first.url.replace('http:', 'ws:')}${remoteFrontendSessionPath(shortWsAuth.token)}/pending-ws`,
    )
    const pendingWsClosed = new Promise<void>((resolve) => {
      pendingWs.addEventListener('close', () => resolve(), { once: true })
      pendingWs.addEventListener('error', () => resolve(), { once: true })
    })
    const shortStream = await fetch(`${first.url}${remoteFrontendSessionPath(shortAuth.token)}/api/stream`)
    const longStream = await fetch(`${first.url}${remoteFrontendSessionPath(longAuth.token)}/api/stream`)
    expect(shortStream.status).toBe(200)
    expect(longStream.status).toBe(200)
    const shortReader = shortStream.body!.getReader()
    const longReader = longStream.body!.getReader()
    expect((await shortReader.read()).done).toBe(false)
    expect((await longReader.read()).done).toBe(false)

    const drained = await (async () => {
      try {
        for (let i = 0; i < 40; i++) {
          const chunk = await shortReader.read()
          if (chunk.done) return true
        }
        return false
      } catch {
        return true
      }
    })()
    expect(drained).toBe(true)
    await pendingWsClosed
    expect(pendingWs.readyState).not.toBe(WebSocket.OPEN)
    for (let i = 0; i < 20 && !pendingPeers[0]?.destroyed; i++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    expect(pendingPeers[0]?.destroyed).toBe(true)
    expect((await fetch(`${first.url}${remoteFrontendSessionPath(shortAuth.token)}/api/check`)).status).toBe(
      401,
    )
    expect((await longReader.read()).done).toBe(false)
    await longReader.cancel()
  } finally {
    for (const timer of timers) clearInterval(timer)
    for (const peer of pendingPeers) peer.destroy()
    await first.close()
    await second.close()
    await new Promise<void>((resolve) => upstream.close(() => resolve()))
  }
})
