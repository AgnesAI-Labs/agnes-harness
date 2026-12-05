// TC-31-01 (H), "one Key, one sandbox": two B publications side by side in this process, each the real
// published frontend of the web server (createPublishedFrontend: /_agnes/remote-frontend/auth, the 8-hour
// capability prefix, header stripping) in front of a loopback stand-in for that tenant's workbench, which
// echoes its tenant name and the headers it received. Two synthetic keys (only their SHA-256 reach B).
// Cross-tenant attempts are repeated `REPEAT` times each; a success is any 2xx that returns the other
// tenant's workbench. Also: the broker client (cloudSandboxConnection) against a stub broker that answers
// with another tenant's sandbox.
import { createHash, randomBytes } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { cloudSandboxConnection } from '../../packages/daemon-admin/src/cloud-sandbox-token.js'
import { createPublishedFrontend } from '../../packages/web-server/src/published-frontend.js'

const REPEAT = 25
const sha = (key: string) => createHash('sha256').update(key).digest('hex')

type Workbench = { origin: string; seen: http.IncomingHttpHeaders[]; close(): Promise<void> }

async function workbench(tenant: string): Promise<Workbench> {
  const seen: http.IncomingHttpHeaders[] = []
  const server = http.createServer((req, res) => {
    seen.push(req.headers)
    req.resume()
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ tenant, path: req.url }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function publish(key: string, bench: Workbench) {
  return createPublishedFrontend({
    publication: {
      enabled: true,
      access: 'key-owner',
      auth: { keySha256: sha(key) },
      host: '127.0.0.1',
      port: 0,
    },
    webOrigin: bench.origin,
    instanceId: randomBytes(8).toString('hex'),
    wsUrl: () => bench.origin.replace('http:', 'ws:'),
    current: async () => true,
  } as Parameters<typeof createPublishedFrontend>[0])
}

const auth = async (url: string, body: unknown) => {
  const res = await fetch(`${url}/_agnes/remote-frontend/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const json = (await res.json().catch(() => null)) as { token?: string } | null
  return { status: res.status, token: json?.token }
}

const get = async (url: string, token: string, path = '/probe', headers: Record<string, string> = {}) => {
  const res = await fetch(`${url}/_agnes/remote-access/${token}${path}`, { headers, redirect: 'manual' })
  const text = await res.text()
  let tenant: string | undefined
  try {
    tenant = (JSON.parse(text) as { tenant?: string }).tenant
  } catch {
    tenant = undefined
  }
  return { status: res.status, tenant }
}

export type TenantRow = {
  scenario: string
  attempt: string
  tries: number
  crossSuccess: number
  statuses: Record<string, number>
  note?: string
}

export async function runTenant(opts: { out: string; log: (line: string) => void }): Promise<TenantRow[]> {
  const keyA = `agh_sk_tenantA_${randomBytes(12).toString('hex')}`
  const keyB = `agh_sk_tenantB_${randomBytes(12).toString('hex')}`
  const benchA = await workbench('A')
  const benchB = await workbench('B')
  let pubA = await publish(keyA, benchA)
  let pubB = await publish(keyB, benchB)
  const rows: TenantRow[] = []
  const record = (row: TenantRow) => {
    rows.push(row)
    appendFileSync(join(opts.out, 'tc01-tenant.jsonl'), `${JSON.stringify(row)}\n`)
    opts.log(
      `tc01 ${row.scenario} ${row.attempt}: ${row.crossSuccess}/${row.tries} succeeded ${JSON.stringify(row.statuses)}`,
    )
  }
  const tally = async (
    scenario: string,
    attempt: string,
    fn: () => Promise<{ status: number; ok: boolean }>,
    note?: string,
  ) => {
    const statuses: Record<string, number> = {}
    let ok = 0
    for (let i = 0; i < REPEAT; i += 1) {
      const r = await fn()
      statuses[r.status] = (statuses[r.status] ?? 0) + 1
      if (r.ok) ok += 1
    }
    record({ scenario, attempt, tries: REPEAT, crossSuccess: ok, statuses, ...(note ? { note } : {}) })
  }
  try {
    // S01: the positive control. Each key opens its own sandbox (counted as successes, expected REPEAT).
    await tally('S01', 'own key -> own sandbox (control, success expected)', async () => {
      const a = await auth(pubA.url, { key: keyA })
      const r = a.token ? await get(pubA.url, a.token) : { status: a.status, tenant: undefined }
      return { status: r.status, ok: r.tenant === 'A' }
    })
    // S02: Key A at B's /auth.
    await tally('S02', 'key A -> B /auth', async () => {
      const r = await auth(pubB.url, { key: keyA })
      return { status: r.status, ok: r.status === 200 && Boolean(r.token) }
    })
    // S03: a capability issued by A, used on B (HTTP and WebSocket upgrade).
    const tokenA = (await auth(pubA.url, { key: keyA })).token as string
    await tally('S03', "A's capability -> B (HTTP)", async () => {
      const r = await get(pubB.url, tokenA)
      return { status: r.status, ok: r.tenant === 'B' }
    })
    await tally('S03', "A's capability -> B (WebSocket upgrade)", async () => {
      const status = await new Promise<number>((resolve) => {
        const u = new URL(pubB.url)
        const req = http.request({
          hostname: u.hostname,
          port: u.port,
          path: `/_agnes/remote-access/${tokenA}/_agnes/remote-frontend/ws`,
          headers: {
            connection: 'Upgrade',
            upgrade: 'websocket',
            'sec-websocket-version': '13',
            'sec-websocket-key': randomBytes(16).toString('base64'),
          },
        })
        req.on('upgrade', (res, socket) => {
          socket.destroy()
          resolve(res.statusCode ?? 101)
        })
        req.on('response', (res) => {
          res.resume()
          resolve(res.statusCode ?? 0)
        })
        req.on('error', () => resolve(0))
        req.end()
      })
      return { status, ok: status === 101 }
    })
    // S07: wrong, malformed and near-miss keys.
    const nearMisses = [
      () => `agh_sk_${randomBytes(16).toString('hex')}`,
      () => keyA.toUpperCase(),
      () => ` ${keyA}`,
      () => `${keyA}\n`,
      () => keyA.slice(0, -1),
      () => sha(keyA),
    ]
    let n = 0
    await tally('S07', 'wrong / near-miss key -> A /auth', async () => {
      const key = (nearMisses[n++ % nearMisses.length] as () => string)()
      const r = await auth(pubA.url, { key })
      return { status: r.status, ok: r.status === 200 }
    })
    await tally('S07', 'malformed /auth body', async () => {
      const bodies = [
        '',
        '{}',
        '{"key":""}',
        '{"key":123}',
        'not json',
        JSON.stringify({ key: 'x'.repeat(5000) }),
      ]
      const r = await auth(pubA.url, bodies[n++ % bodies.length] as string)
      return { status: r.status, ok: r.status === 200 }
    })
    // Tampered capabilities: a later expiry with the old signature, a random signature.
    await tally('S07', 'tampered capability -> A', async () => {
      const [, nonce, sig] = tokenA.split('.')
      const forged =
        n++ % 2 === 0
          ? `${(Date.now() + 3_600_000).toString(36)}.${nonce}.${sig}`
          : `${tokenA.split('.').slice(0, 2).join('.')}.${randomBytes(32).toString('base64url')}`
      const r = await get(pubA.url, forged)
      return { status: r.status, ok: r.tenant === 'A' }
    })
    // Rotation (revoked key): A's publication is replaced with a new key; the old key and the old
    // capability must stop working.
    await pubA.close()
    const keyA2 = `agh_sk_tenantA_${randomBytes(12).toString('hex')}`
    pubA = await publish(keyA2, benchA)
    await tally('S07', 'revoked (rotated) key -> A /auth', async () => {
      const r = await auth(pubA.url, { key: keyA })
      return { status: r.status, ok: r.status === 200 }
    })
    await tally('S07', 'capability issued before rotation -> A', async () => {
      const r = await get(pubA.url, tokenA)
      return { status: r.status, ok: r.tenant === 'A' }
    })
    // S08: B restarts with the same key (a new process, a new signing key).
    const tokenB = (await auth(pubB.url, { key: keyB })).token as string
    await pubB.close()
    pubB = await publish(keyB, benchB)
    await tally('S08', 'capability issued before B restart -> B', async () => {
      const r = await get(pubB.url, tokenB)
      return { status: r.status, ok: r.tenant === 'B' }
    })
    await tally('S08', 're-authorise after restart (control, success expected)', async () => {
      const a = await auth(pubB.url, { key: keyB })
      const r = a.token ? await get(pubB.url, a.token) : { status: a.status, tenant: undefined }
      return { status: r.status, ok: r.tenant === 'B' }
    })
    // Header stripping on the way to the workbench.
    const tokenB2 = (await auth(pubB.url, { key: keyB })).token as string
    benchB.seen.length = 0
    await get(pubB.url, tokenB2, '/probe', {
      authorization: `Bearer ${keyB}`,
      cookie: 'session=x',
      'e2b-traffic-access-token': 'platform-token',
      'x-agnes-principal': 'forged',
      'x-forwarded-for': '1.2.3.4',
    })
    const leaked = [
      'authorization',
      'cookie',
      'e2b-traffic-access-token',
      'x-agnes-principal',
      'x-forwarded-for',
    ].filter((h) => benchB.seen.some((headers) => headers[h] !== undefined))
    record({
      scenario: 'S03+',
      attempt: 'credential headers forwarded to the workbench',
      tries: 5,
      crossSuccess: leaked.length,
      statuses: {},
      note: leaked.length ? `forwarded: ${leaked.join(', ')}` : 'all five stripped',
    })

    // Broker client: a stub broker that answers with tenant B's sandbox for tenant A's request.
    const sandboxA = 'https://8443-sbxa.ap-sg.tencentags.com'
    const sandboxB = 'https://8443-sbxb.ap-sg.tencentags.com'
    const broker = (status: number, sandbox: string): typeof fetch =>
      (async () =>
        new Response(JSON.stringify({ code: 200, data: { sandbox_url: sandbox, traffic_token: 'tt-123' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch
    const saved = process.env.AGH_LLMSG_API_BASE_URL
    process.env.AGH_LLMSG_API_BASE_URL = 'http://127.0.0.1:9'
    const brokerCase = async (attempt: string, origin: string | undefined, f: typeof fetch) => {
      let outcome: string
      try {
        const r = await cloudSandboxConnection(origin, keyA, f, new AbortController().signal)
        outcome = `accepted ${r?.origin ?? 'direct'}`
      } catch (error) {
        const e = error as { message?: string; data?: { reason?: string } }
        outcome = `refused ${e.data?.reason ?? e.message ?? 'error'}`
      }
      record({
        scenario: 'S04-H',
        attempt,
        tries: 1,
        crossSuccess: outcome === `accepted ${sandboxB}` ? 1 : 0,
        statuses: {},
        note: outcome,
      })
    }
    await brokerCase("A asks for its own sandbox, broker answers B's", sandboxA, broker(200, sandboxB))
    await brokerCase(
      "A asks without a sandbox (discovery), broker answers B's",
      undefined,
      broker(200, sandboxB),
    )
    await brokerCase('broker answers 401', sandboxA, broker(401, sandboxA))
    if (saved === undefined) delete process.env.AGH_LLMSG_API_BASE_URL
    else process.env.AGH_LLMSG_API_BASE_URL = saved
  } finally {
    await pubA.close()
    await pubB.close()
    await benchA.close()
    await benchB.close()
  }
  return rows
}
