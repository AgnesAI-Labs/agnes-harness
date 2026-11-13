import { createSocket, type Socket as DatagramSocket } from 'node:dgram'
import { readFileSync } from 'node:fs'
import { createServer, type Server } from 'node:https'
import { createServer as createTcpServer } from 'node:net'
import type { ConnectionOptions, TLSSocket } from 'node:tls'
import { afterEach, expect, it, vi } from 'vitest'
import { createTelemetryNetwork } from '../src/telemetry-network.js'

const fixture = vi.hoisted(() => ({
  port: 0,
  ca: '',
  peer: '93.184.216.34',
  trusted: true,
  dns: ['93.184.216.34'],
  v6: [] as string[],
  dial: [] as ConnectionOptions[],
  sockets: [] as TLSSocket[],
  dnsPort: 0,
  dnsWait: undefined as Promise<void> | undefined,
}))
vi.mock('node:dns/promises', async (original) => {
  const dns = await original<typeof import('node:dns/promises')>()
  return {
    Resolver: class {
      inner = new dns.Resolver()
      constructor() {
        if (fixture.dnsPort) this.inner.setServers([`127.0.0.1:${fixture.dnsPort}`])
      }
      async resolve4(hostname: string): Promise<string[]> {
        if (fixture.dnsPort) return this.inner.resolve4(hostname)
        await fixture.dnsWait
        return fixture.dns
      }
      async resolve6(hostname: string): Promise<string[]> {
        if (fixture.dnsPort) return this.inner.resolve6(hostname)
        await fixture.dnsWait
        return fixture.v6
      }
      cancel() {
        this.inner.cancel()
      }
    },
  }
})
vi.mock('node:tls', async (original) => {
  const tls = await original<typeof import('node:tls')>()
  return {
    ...tls,
    connect: (options: ConnectionOptions) => {
      fixture.dial.push(options)
      // Test-only routing to an owned loopback server. Production still selects a numeric public
      // pin, real TLS verifies the original hostname/SAN, and no default CA is changed.
      const socket = tls.connect({
        ...options,
        host: '127.0.0.1',
        port: fixture.port,
        ...(fixture.trusted ? { ca: fixture.ca } : {}),
      })
      Object.defineProperty(socket, 'remoteAddress', { get: () => fixture.peer })
      fixture.sockets.push(socket)
      return socket
    },
  }
})
const cert = readFileSync(
  new URL('../../../tools/test-fixtures/tls/telemetry-receiver-cert.pem', import.meta.url),
  'utf8',
)
const key = readFileSync(
  new URL('../../../tools/test-fixtures/tls/telemetry-receiver-key.pem', import.meta.url),
  'utf8',
)
const datagrams: DatagramSocket[] = []
const servers: (Server | ReturnType<typeof createTcpServer>)[] = []
const clients: ReturnType<typeof createTelemetryNetwork>[] = []
const request = () => ({
  destinationId: 'synthetic',
  channel: 'usage' as const,
  admissionId: 'synthetic-admission',
  body: Buffer.from([0, 10, 255]),
  manifest: Buffer.from('{}'),
})
const create = (
  beforeSend: Parameters<typeof createTelemetryNetwork>[0]['beforeSend'] = () => true,
  origin = 'https://receiver.example',
) => {
  const client = createTelemetryNetwork({
    destinations: [
      { id: 'synthetic', origin, channels: ['usage', 'trajectory'], secretRef: 'synthetic-reference' },
    ],
    resolveSecret: async () => 'synthetic-token',
    beforeSend,
  })
  clients.push(client)
  return client
}
async function listen(server: (typeof servers)[number]) {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture missing port')
  fixture.port = address.port
  fixture.ca = cert
}
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  for (const socket of fixture.sockets.splice(0)) socket.destroy()
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if ('closeAllConnections' in server) server.closeAllConnections()
          server.close(() => resolve())
        }),
    ),
  )
  await Promise.all(
    datagrams.splice(0).map((socket) => new Promise<void>((resolve) => socket.close(resolve))),
  )
  fixture.dnsPort = 0
  fixture.dnsWait = undefined
  vi.useRealTimers()
  fixture.peer = '93.184.216.34'
  fixture.trusted = true
  fixture.dns = ['93.184.216.34']
  fixture.v6 = []
  fixture.dial = []
})

it('sends exact owned bytes and only fixed headers over verified Node TLS, with no second DNS or pooling', async () => {
  const received: {
    url?: string
    method?: string
    headers: import('node:http').IncomingHttpHeaders
    body: Buffer
  }[] = []
  const server = createServer({ key, cert }, async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    received.push({
      ...(req.url ? { url: req.url } : {}),
      ...(req.method ? { method: req.method } : {}),
      headers: req.headers,
      body: Buffer.concat(chunks),
    })
    res.end(Buffer.from([0, 255]))
  })
  let gates = 0
  await listen(server)
  const client = create((admission) => {
    expect(admission).toEqual({
      destinationId: 'synthetic',
      channel: gates === 0 ? 'usage' : 'trajectory',
      admissionId: 'synthetic-admission',
    })
    gates++
    return true
  })
  const first = request()
  const work = client.post(first)
  first.body.fill(99)
  first.manifest.fill(99)
  expect(await work).toEqual({ kind: 'response', status: 200, ack: new Uint8Array([0, 255]) })
  expect(await client.post({ ...request(), channel: 'trajectory' })).toMatchObject({
    kind: 'response',
    status: 200,
  })
  expect(received[0]).toMatchObject({
    url: '/v1/observer/usage',
    method: 'POST',
    body: Buffer.from([0, 10, 255]),
    headers: {
      host: 'receiver.example',
      authorization: 'Bearer synthetic-token',
      'x-agh-observer-manifest': 'e30',
      'content-type': 'application/x-ndjson',
      'content-length': '3',
      connection: 'close',
    },
  })
  expect(received[1]).toMatchObject({
    url: '/v1/observer/trajectory',
    headers: { 'content-type': 'application/octet-stream' },
  })
  expect(Object.keys(received[0]?.headers ?? {}).sort()).toEqual([
    'authorization',
    'connection',
    'content-length',
    'content-type',
    'host',
    'x-agh-observer-manifest',
  ])
  expect(fixture.dial).toHaveLength(2)
  expect(fixture.dial[0]).toMatchObject({
    host: '93.184.216.34',
    servername: 'receiver.example',
    rejectUnauthorized: true,
  })
  expect(fixture.sockets.every((socket) => socket.destroyed)).toBe(true)
})
it.each(['peer', 'hostname', 'trust', 'admission', 'missing-hook'] as const)(
  'sends zero HTTP bytes on refused %s',
  async (kind) => {
    let bytes = 0
    const server = createServer({ key, cert }, (_req, res) => res.end())
    server.on('secureConnection', (socket) =>
      socket.on('data', (chunk) => {
        bytes += chunk.length
      }),
    )
    await listen(server)
    if (kind === 'peer') fixture.peer = '127.0.0.1'
    if (kind === 'trust') fixture.trusted = false
    const client =
      kind === 'missing-hook'
        ? create(null as never)
        : create(() => kind !== 'admission', kind === 'hostname' ? 'https://wrong.example' : undefined)
    const result = await client.post(request())
    expect(result).toEqual({
      kind: 'failure',
      code:
        kind === 'peer'
          ? 'E_TELEMETRY_PEER'
          : kind === 'admission' || kind === 'missing-hook'
            ? 'E_TELEMETRY_ADMISSION'
            : 'E_TELEMETRY_TLS',
    })
    expect(bytes).toBe(0)
  },
)
it('checks fresh authorization after asynchronous TLS and blocks reentrant close before HTTP', async () => {
  let bytes = 0
  const server = createServer({ key, cert }, (_req, res) => res.end())
  server.on('secureConnection', (socket) =>
    socket.on('data', (chunk) => {
      bytes += chunk.length
    }),
  )
  await listen(server)
  const client = create(() => {
    void client.close()
    return true
  })
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_CLOSED' })
  expect(bytes).toBe(0)
})
it.each([301, 302, 307, 308])('refuses redirect %s without following or returning body', async (status) => {
  await listen(
    createServer({ key, cert }, (_req, res) => {
      res.writeHead(status, { location: 'https://other.example/?synthetic-secret' })
      res.end('synthetic body secret')
    }),
  )
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_REDIRECT' })
  expect(fixture.dial).toHaveLength(1)
})
it.each([65536, 65537])('bounds streamed response bytes at %s', async (length) => {
  await listen(
    createServer({ key, cert }, (_req, res) => {
      res.write(Buffer.alloc(length))
      res.end()
    }),
  )
  const result = await create().post(request())
  if (length > 65536) expect(result).toEqual({ kind: 'failure', code: 'E_TELEMETRY_RESPONSE' })
  else {
    expect(result.kind).toBe('response')
    if (result.kind === 'response') expect(result.ack).toHaveLength(65536)
  }
})
it('refuses oversized declared response before waiting for body', async () => {
  await listen(
    createServer({ key, cert }, (_req, res) => {
      res.writeHead(200, { 'content-length': '65537' })
      res.flushHeaders()
    }),
  )
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_RESPONSE' })
})
it.each(['0', '1', '999999999', 'invalid synthetic secret', '-1', '1.5'])(
  'returns only bounded numeric Retry-After for %s',
  async (hint) => {
    await listen(
      createServer({ key, cert }, (_req, res) => {
        res.writeHead(503, { 'retry-after': hint })
        res.end()
      }),
    )
    const result = await create().post(request())
    expect(result).toEqual({
      kind: 'response',
      status: 503,
      ack: new Uint8Array(),
      ...(/^\d+$/.test(hint) ? { retryAfterMs: Math.min(Number(hint) * 1000, 300000) } : {}),
    })
  },
)
it.each([
  { phase: 'connect', kind: 'abort' },
  { phase: 'body', kind: 'abort' },
  { phase: 'connect', kind: 'deadline' },
  { phase: 'body', kind: 'deadline' },
  { phase: 'connect', kind: 'close' },
  { phase: 'body', kind: 'close' },
] as const)('cancels and drains owned $phase sockets on $kind', async ({ phase, kind }) => {
  let started: () => void = () => undefined
  const ready = new Promise<void>((resolve) => {
    started = resolve
  })
  const accepted = new Set<import('node:net').Socket>()
  if (phase === 'connect') {
    const server = createTcpServer((socket) => {
      accepted.add(socket)
      socket.once('close', () => accepted.delete(socket))
      started()
    })
    await listen(server)
  } else
    await listen(
      createServer({ key, cert }, (_req, res) => {
        res.writeHead(200)
        res.write('synthetic')
        started()
      }),
    )
  const caller = new AbortController()
  if (kind === 'deadline') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const client = create()
  const work = client.post({ ...request(), signal: caller.signal })
  await ready
  if (kind === 'abort') caller.abort(new Error('synthetic private reason'))
  if (kind === 'deadline') await vi.advanceTimersByTimeAsync(30_000)
  if (kind === 'close') await client.close()
  expect(await work).toEqual({
    kind: 'failure',
    code:
      kind === 'deadline'
        ? 'E_TELEMETRY_TIMEOUT'
        : kind === 'close'
          ? 'E_TELEMETRY_CLOSED'
          : 'E_TELEMETRY_ABORTED',
  })
  expect(fixture.sockets.every((socket) => socket.destroyed)).toBe(true)
  for (const socket of accepted) socket.destroy()
})
it.each(['reject', 'thenable', 'throw', 'object'] as const)(
  'refuses and drains nonsynchronous or invalid owner gate %s',
  async (kind) => {
    let bytes = 0
    const server = createServer({ key, cert }, (_req, res) => res.end())
    server.on('secureConnection', (socket) =>
      socket.on('data', (chunk) => {
        bytes += chunk.length
      }),
    )
    await listen(server)
    const gate = () => {
      if (kind === 'reject') return Promise.reject(new Error('synthetic private gate cause'))
      if (kind === 'thenable')
        return {
          // biome-ignore lint/suspicious/noThenProperty: the refusal contract includes non-Promise thenables.
          then(resolve: (value: boolean) => void) {
            resolve(true)
          },
        }
      if (kind === 'throw') throw new Error('synthetic private gate cause')
      return {}
    }
    expect(await create(gate as never).post(request())).toEqual({
      kind: 'failure',
      code: 'E_TELEMETRY_ADMISSION',
    })
    expect(bytes).toBe(0)
  },
)
it.each(['secret', 'tls'] as const)('checks late revocation while %s is pending', async (phase) => {
  let allowed = true
  let bytes = 0
  const server = createServer({ key, cert }, (_req, res) => res.end())
  server.on('secureConnection', (socket) =>
    socket.on('data', (chunk) => {
      bytes += chunk.length
    }),
  )
  if (phase === 'tls')
    server.on('connection', () => {
      allowed = false
    })
  await listen(server)
  let release: (value: string) => void = () => undefined
  const client = createTelemetryNetwork({
    destinations: [
      {
        id: 'synthetic',
        origin: 'https://receiver.example',
        channels: ['usage'],
        secretRef: 'synthetic-ref',
      },
    ],
    resolveSecret:
      phase === 'secret'
        ? () =>
            new Promise((resolve) => {
              release = resolve
            })
        : async () => 'synthetic-token',
    beforeSend: () => allowed,
  })
  clients.push(client)
  const work = client.post(request())
  if (phase === 'secret') {
    await Promise.resolve()
    allowed = false
    release('synthetic-token')
  }
  expect(await work).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADMISSION' })
  expect(bytes).toBe(0)
})
it('uses actual owned Node A/AAAA DNS and rejects a mixed private answer before a second dial', async () => {
  const udp = createSocket('udp4')
  datagrams.push(udp)
  let privateV6 = false
  const queries = new Set<number>()
  udp.on('message', (query, peer) => {
    const type = query.readUInt16BE(query.length - 4)
    queries.add(type)
    const address =
      type === 1
        ? Buffer.from([93, 184, 216, 34])
        : Buffer.from(
            privateV6 ? 'fc000000000000000000000000000001' : '26064700470000000000000000001111',
            'hex',
          )
    const header = Buffer.from(query.subarray(0, 12))
    header.writeUInt16BE(0x8180, 2)
    header.writeUInt16BE(1, 6)
    const rr = Buffer.alloc(12)
    rr.writeUInt16BE(0xc00c, 0)
    rr.writeUInt16BE(type, 2)
    rr.writeUInt16BE(1, 4)
    rr.writeUInt32BE(0, 6)
    rr.writeUInt16BE(address.length, 10)
    udp.send(Buffer.concat([header, query.subarray(12), rr, address]), peer.port, peer.address)
  })
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve))
  fixture.dnsPort = udp.address().port
  await listen(createServer({ key, cert }, (_req, res) => res.end('ack')))
  const client = create()
  expect(await client.post(request())).toMatchObject({ kind: 'response', status: 200 })
  expect(queries).toEqual(new Set([1, 28]))
  privateV6 = true
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADDRESS' })
  expect(fixture.dial).toHaveLength(1)
})
it('checks late revocation while DNS is pending and snapshots destination, admission and byte inputs', async () => {
  let release: () => void = () => undefined
  fixture.dnsWait = new Promise<void>((resolve) => {
    release = resolve
  })
  let allowed = true
  let bytes = 0
  const server = createServer({ key, cert }, (_req, res) => res.end())
  server.on('secureConnection', (socket) =>
    socket.on('data', (chunk) => {
      bytes += chunk.length
    }),
  )
  await listen(server)
  const route = {
    id: 'synthetic',
    origin: 'https://receiver.example',
    channels: ['usage'] as ('usage' | 'trajectory')[],
    secretRef: 'synthetic-ref',
  }
  let seen: unknown
  const options = {
    destinations: [route],
    resolveSecret: async (ref: string) => {
      expect(ref).toBe('synthetic-ref')
      return 'synthetic-token'
    },
    beforeSend: (admission: unknown) => {
      seen = admission
      return allowed
    },
  }
  const client = createTelemetryNetwork(options)
  clients.push(client)
  const input = request()
  const work = client.post(input)
  route.origin = 'https://changed.example'
  route.channels.splice(0)
  route.secretRef = 'changed'
  options.beforeSend = () => true
  input.admissionId = 'changed'
  input.destinationId = 'changed'
  allowed = false
  release()
  expect(await work).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADMISSION' })
  expect(seen).toEqual({ destinationId: 'synthetic', channel: 'usage', admissionId: 'synthetic-admission' })
  expect(bytes).toBe(0)
})
it.each(['93.184.216.34', '[2606:4700:4700::1111]'])(
  'preserves certificate IP SAN verification for literal %s',
  async (host) => {
    await listen(createServer({ key, cert }, (_req, res) => res.end()))
    fixture.peer = host.replace(/^\[|\]$/g, '')
    expect(await create(() => true, `https://${host}`).post(request())).toMatchObject({
      kind: 'response',
      status: 200,
    })
    expect(fixture.dial[0]?.host).toBe(fixture.peer)
    expect(fixture.dial[0]).not.toHaveProperty('servername')
  },
)
it('accepts the exact body and decoded manifest limits without altering bytes', async () => {
  let bodyLength = 0
  let manifestLength = 0
  await listen(
    createServer({ key, cert, maxHeaderSize: 32 * 1024 }, async (req, res) => {
      for await (const chunk of req) bodyLength += chunk.length
      manifestLength = Buffer.from(String(req.headers['x-agh-observer-manifest']), 'base64url').length
      res.end()
    }),
  )
  expect(
    await create().post({ ...request(), body: Buffer.alloc(262144), manifest: Buffer.alloc(16384) }),
  ).toMatchObject({ kind: 'response', status: 200 })
  expect(bodyLength).toBe(262144)
  expect(manifestLength).toBe(16384)
})
it('redacts partial response failures and oversized response headers', async () => {
  let hugeHeader = false
  await listen(
    createServer({ key, cert }, (_req, res) => {
      if (hugeHeader) {
        res.writeHead(200, { 'x-synthetic-private': 's'.repeat(16385) })
        res.end()
        return
      }
      res.writeHead(200, { 'content-length': '1000' })
      res.write('synthetic secret response')
      res.socket?.destroy()
    }),
  )
  const client = create()
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_NETWORK' })
  hugeHeader = true
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_NETWORK' })
})
it.each([400, 429, 500, 503])('returns status %s without exposing an HTTP error body', async (status) => {
  await listen(
    createServer({ key, cert }, (_req, res) => {
      res.writeHead(status, { 'retry-after': '1' })
      res.end('synthetic private error body')
    }),
  )
  expect(await create().post(request())).toEqual({
    kind: 'response',
    status,
    ack: new Uint8Array(),
    ...([429, 503].includes(status) ? { retryAfterMs: 1000 } : {}),
  })
})
it('cancels actual owned Node DNS queries without starting a TLS connection', async () => {
  const udp = createSocket('udp4')
  datagrams.push(udp)
  let received: () => void = () => undefined
  const ready = new Promise<void>((resolve) => {
    received = resolve
  })
  udp.on('message', () => received())
  await new Promise<void>((resolve) => udp.bind(0, '127.0.0.1', resolve))
  fixture.dnsPort = udp.address().port
  const caller = new AbortController()
  const work = create().post({ ...request(), signal: caller.signal })
  await ready
  caller.abort()
  expect(await work).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ABORTED' })
  expect(fixture.dial).toHaveLength(0)
})
it.each([
  '2001:200::1',
  '2001:7ff:ffff::1',
  '2001:800::1',
  '2001:fff::1',
  '2001:1200::1',
  '2001:1fff::1',
  '2001:3fff:ffff::1',
  '2001:4dff::1',
  '2001:5fff::1',
  '2001:bfff::1',
  '2003:3fff::1',
  '2400::1',
  '241f::1',
  '260f::1',
  '2610:1ff::1',
  '2620:1ff::1',
  '263f::1',
  '280f::1',
  '2a1f::1',
  '2c0f::1',
])('accepts an ordinary allocated IPv6 boundary %s through the pinned TLS path', async (address) => {
  fixture.dns = []
  fixture.v6 = [address]
  fixture.peer = address
  await listen(createServer({ key, cert }, (_req, res) => res.end()))
  expect(await create().post(request())).toMatchObject({ kind: 'response', status: 200 })
  expect(fixture.dial[0]?.host).toBe(address)
})
it.each(['::ffff:93.184.216.34', '::ffff:5db8:d822'])(
  'accepts only exact OS mapped notation %s of an approved IPv4 pin',
  async (peer) => {
    fixture.peer = peer
    await listen(createServer({ key, cert }, (_req, res) => res.end()))
    expect(await create().post(request())).toMatchObject({ kind: 'response', status: 200 })
  },
)
it('preserves normalized IPv6 peer identity without allowing a different public pin', async () => {
  fixture.dns = []
  fixture.v6 = ['2606:4700:4700::1111']
  fixture.peer = '2606:4700:4700:0:0:0:0:1111'
  await listen(createServer({ key, cert }, (_req, res) => res.end()))
  const client = create()
  expect(await client.post(request())).toMatchObject({ kind: 'response', status: 200 })
  fixture.peer = '2606:4700:4700::1001'
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_PEER' })
})
