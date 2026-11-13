import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTelemetryNetwork } from '../src/telemetry-network.js'

const dns = vi.hoisted(() => ({ v4: ['93.184.216.34'], v6: [] as string[], pending: false, cancel: 0 }))
vi.mock('node:dns/promises', () => ({
  Resolver: class {
    reject: ((error: Error) => void)[] = []
    resolve4() {
      return this.resolve(dns.v4)
    }
    resolve6() {
      return this.resolve(dns.v6)
    }
    resolve(values: string[]) {
      if (!dns.pending) return Promise.resolve(values)
      return new Promise<string[]>((_resolve, reject) => this.reject.push(reject))
    }
    cancel() {
      dns.cancel++
      for (const reject of this.reject) reject(new Error('synthetic DNS secret'))
    }
  },
}))
// A broken refusal must still never dial a real service from this test suite.
vi.mock('node:tls', async (original) => ({
  ...(await original<typeof import('node:tls')>()),
  connect: () => {
    throw new Error('synthetic unexpected socket start')
  },
}))
const config = () => ({
  id: 'synthetic',
  origin: 'https://receiver.example',
  channels: ['usage'] as const,
  secretRef: 'synthetic-ref',
})
const request = () => ({
  destinationId: 'synthetic',
  channel: 'usage' as const,
  admissionId: 'synthetic-admission',
  body: new Uint8Array([123, 125, 10]),
  manifest: new Uint8Array([123, 125]),
})
const clients: ReturnType<typeof createTelemetryNetwork>[] = []
const create = (overrides: Partial<Parameters<typeof createTelemetryNetwork>[0]> = {}) => {
  const client = createTelemetryNetwork({
    destinations: [config()],
    resolveSecret: async () => 'synthetic-token',
    beforeSend: () => true,
    ...overrides,
  })
  clients.push(client)
  return client
}
beforeEach(() => {
  dns.v4 = ['93.184.216.34']
  dns.v6 = []
  dns.pending = false
  dns.cancel = 0
})
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  vi.useRealTimers()
})

it.each([
  'http://receiver.example',
  'https://u:p@receiver.example',
  'https://receiver.example/path',
  'https://receiver.example?secret=x',
  'https://receiver.example#x',
  'https://receiver.example/',
  'https://receiver.example:443',
])('refuses non-exact approved origins: %s', (origin) => {
  expect(() => create({ destinations: [{ ...config(), origin }] })).toThrow('E_TELEMETRY_CONFIG')
})
it('refuses unknown routes, channels and arbitrary request fields before resolving secrets', async () => {
  const client = create({
    resolveSecret: async () => {
      throw new Error('must not run')
    },
  })
  expect(await client.post({ ...request(), destinationId: 'unknown' })).toEqual({
    kind: 'failure',
    code: 'E_TELEMETRY_DESTINATION',
  })
  expect(await client.post({ ...request(), channel: 'trajectory' })).toEqual({
    kind: 'failure',
    code: 'E_TELEMETRY_DESTINATION',
  })
  expect(await client.post({ ...request(), headers: { authorization: 'synthetic' } } as never)).toEqual({
    kind: 'failure',
    code: 'E_TELEMETRY_REQUEST',
  })
})
it.each([undefined, '', 'secret\r\nheader', 's'.repeat(8193)])(
  'blocks unavailable or invalid secrets without leaking values',
  async (secret) => {
    expect(await create({ resolveSecret: async () => secret }).post(request())).toEqual({
      kind: 'failure',
      code: 'E_TELEMETRY_SECRET',
    })
  },
)
it.each([
  '0.0.0.0',
  '10.0.0.1',
  '100.64.0.1',
  '127.0.0.1',
  '169.254.169.254',
  '172.16.0.1',
  '192.0.0.9',
  '192.0.2.1',
  '192.31.196.1',
  '192.52.193.1',
  '192.88.99.1',
  '192.168.1.1',
  '192.175.48.1',
  '198.18.0.1',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '240.0.0.1',
  '255.255.255.255',
  '0127.0.0.1',
  'bad-address',
])('refuses mixed public and forbidden IPv4 DNS answer %s', async (address) => {
  dns.v4.push(address)
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADDRESS' })
})
it.each([
  '::',
  '::1',
  '::ffff:93.184.216.34',
  '::ffff:5db8:d822',
  '64:ff9b::5db8:d822',
  '100::1',
  '2001::1',
  '2001:20::1',
  '2001:30::1',
  '2001:db8::1',
  '2002::1',
  '2620:4f:8000::1',
  '3ffe::1',
  '3fff:fff::1',
  '5f00::1',
  'fc00::1',
  'fe80::1',
  'fe80::1%en0',
  'ff02::1',
])('refuses mixed public and forbidden IPv6 DNS answer %s', async (address) => {
  dns.v6 = [address]
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADDRESS' })
})
it('refuses empty DNS and family mismatches', async () => {
  dns.v4 = []
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_DNS' })
  dns.v4 = ['2606:4700:4700::1111']
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADDRESS' })
})
it.each(['body', 'manifest'] as const)('bounds %s before async work', async (field) => {
  expect(
    await create().post({ ...request(), [field]: new Uint8Array(field === 'body' ? 262145 : 16385) }),
  ).toEqual({ kind: 'failure', code: 'E_TELEMETRY_REQUEST' })
})
it.each(['abort', 'close', 'deadline'] as const)('cancels and drains pending DNS on %s', async (kind) => {
  vi.useFakeTimers()
  dns.pending = true
  const caller = new AbortController()
  const client = create()
  const pending = client.post({ ...request(), signal: caller.signal })
  await vi.advanceTimersByTimeAsync(0)
  if (kind === 'abort') caller.abort(new Error('synthetic sensitive abort reason'))
  if (kind === 'close') await client.close()
  if (kind === 'deadline') await vi.advanceTimersByTimeAsync(30_000)
  expect(await pending).toEqual({
    kind: 'failure',
    code:
      kind === 'deadline'
        ? 'E_TELEMETRY_TIMEOUT'
        : kind === 'close'
          ? 'E_TELEMETRY_CLOSED'
          : 'E_TELEMETRY_ABORTED',
  })
  expect(dns.cancel).toBeGreaterThan(0)
  expect(vi.getTimerCount()).toBe(0)
})
it('fences an uncooperative secret resolver after close and never starts DNS', async () => {
  let complete: (value: string) => void = () => undefined
  const client = create({
    resolveSecret: () =>
      new Promise((resolve) => {
        complete = resolve
      }),
  })
  const pending = client.post(request())
  await client.close()
  expect(await pending).toEqual({ kind: 'failure', code: 'E_TELEMETRY_CLOSED' })
  complete('late-synthetic-token')
  await Promise.resolve()
  expect(dns.cancel).toBe(0)
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_CLOSED' })
})
it('rejects malformed signal and shared-memory request bytes as fixed request failures', async () => {
  const client = create()
  expect(await client.post({ ...request(), signal: {} as AbortSignal })).toEqual({
    kind: 'failure',
    code: 'E_TELEMETRY_REQUEST',
  })
  expect(await client.post({ ...request(), body: new Uint8Array(new SharedArrayBuffer(1)) })).toEqual({
    kind: 'failure',
    code: 'E_TELEMETRY_REQUEST',
  })
})
it('releases the snapshotted lifetime listener even when caller mutates the options object', async () => {
  const { getEventListeners } = await import('node:events')
  const lifetime = new AbortController()
  const options = {
    destinations: [config()],
    resolveSecret: async () => 'synthetic-token',
    beforeSend: () => true,
    signal: lifetime.signal,
  }
  const client = createTelemetryNetwork(options)
  clients.push(client)
  options.signal = new AbortController().signal
  await client.close()
  expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
})
it('does not retain an already-aborted lifetime listener', async () => {
  const { getEventListeners } = await import('node:events')
  const lifetime = new AbortController()
  lifetime.abort('synthetic reason')
  const client = create({ signal: lifetime.signal })
  expect(await client.post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_CLOSED' })
  expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
})

it.each([
  '2000::1',
  '2001:1000::1',
  '2001:6000::1',
  '2003:4000::1',
  '2420::1',
  '2611::1',
  '2d00::1',
  '3000::1',
  '3fff:ffff::1',
])('refuses IANA-reserved unallocated IPv6 %s inside global-unicast space', async (address) => {
  dns.v6 = [address]
  expect(await create().post(request())).toEqual({ kind: 'failure', code: 'E_TELEMETRY_ADDRESS' })
})
it.each([
  { ...config(), secretRef: '' },
  { ...config(), channels: ['unknown'] },
  { ...config(), channels: [] },
  { ...config(), channels: ['usage', 'usage'] },
  { ...config(), headers: { authorization: 'synthetic-token' } },
])('refuses invalid trusted route configuration %#', (route) => {
  expect(() => create({ destinations: [route as never] })).toThrow('E_TELEMETRY_CONFIG')
})
it('refuses duplicate route IDs rather than replacing a configured origin', () => {
  expect(() =>
    create({ destinations: [config(), { ...config(), origin: 'https://changed.example' }] }),
  ).toThrow('E_TELEMETRY_CONFIG')
})
