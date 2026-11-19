import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { rpcError } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { contextAdmin } from './context-admin.js'
import { DaemonUnavailableError } from './daemon-link.js'

it('requires same-origin administration, validates parameters and delegates workspace authority to daemon', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agh-context-admin-'))
  const cwd = join(home, 'project')
  mkdirSync(cwd)
  writeFileSync(join(cwd, 'AGENTS.md'), 'Project rules')
  const forwarded: unknown[] = []
  const handle = contextAdmin('http://127.0.0.1:4177', async (input) => {
    forwarded.push(input)
    if (input.cwd === home) throw { rpc: rpcError('CAPABILITY_DENIED') }
    return {
      config: {
        rulesEnabled: true,
        instructionFiles: [],
        localInstructionFiles: [],
        maxBytes: 0,
        maxSourceBytes: 0,
        timeEnabled: true,
        timeZone: input.config?.timeZone ?? 'UTC',
        refreshIntervalMs: 0,
        customSkillRoots: input.config?.customSkillRoots ?? [],
      },
      workspaces: [{ path: cwd, available: true }],
      ...(input.cwd
        ? {
            rules: {
              root: cwd,
              files: [
                {
                  path: join(cwd, 'AGENTS.md'),
                  scope: cwd,
                  content: 'Project rules',
                  trust: 'repository' as const,
                },
              ],
              skipped: [],
              content: 'Project rules',
            },
          }
        : {}),
    }
  })
  const request = async (body: unknown, origin = 'http://127.0.0.1:4177') => {
    const bytes = Buffer.from(JSON.stringify(body))
    const input = Readable.from([...bytes].map((byte) => Buffer.from([byte]))) as IncomingMessage
    Object.assign(input, {
      url: '/api/context',
      method: 'POST',
      headers: { host: '127.0.0.1:4177', origin, 'content-type': 'application/json' },
    })
    let status = 0
    let text = ''
    const output = {
      writeHead: (code: number) => {
        status = code
      },
      end: (value: string) => {
        text = value
      },
    } as unknown as ServerResponse
    await handle(input, output)
    return { status, body: JSON.parse(text) }
  }
  try {
    expect((await request({ cwd })).body.rules.files[0]?.content).toBe('Project rules')
    expect((await request({ cwd: home, config: { timeZone: 'UTC' } })).status).toBe(403)
    expect((await request({ config: { timeZone: 'UTC' } }, 'https://external.invalid')).status).toBe(403)
    expect((await request({ config: { timeZone: 'Asia/Shanghai' } })).status).toBe(200)
    expect((await request({ config: { customSkillRoots: [join(home, '技能')] } })).status).toBe(200)
    expect(forwarded).toEqual([
      { cwd },
      { cwd: home, config: { timeZone: 'UTC' } },
      { config: { timeZone: 'Asia/Shanghai' } },
      { config: { customSkillRoots: [join(home, '技能')] } },
    ])
    expect((await request({ config: { maxBytes: 60001 } })).status).toBe(400)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

it('validates diagnostic probes behind the same-origin boundary and keeps upstream bodies private', async () => {
  const { doctorAdmin } = await import('./doctor-admin.js')
  const forwarded: unknown[] = []
  const handler = doctorAdmin('http://127.0.0.1:4177', async (params) => {
    forwarded.push(params)
    if (params.probeAccounts) throw { rpc: rpcError('SEMANTIC_REJECTED') }
    if (params.probeAccounts === false) throw new DaemonUnavailableError()
    return { checks: [], status: 'ok' }
  })
  const send = async (body: unknown, origin = 'http://127.0.0.1:4177') => {
    const input = Readable.from([JSON.stringify(body)]) as IncomingMessage
    Object.assign(input, {
      method: 'POST',
      url: '/admin/api/doctor',
      headers: { host: '127.0.0.1:4177', origin, 'content-type': 'application/json' },
    })
    let status = 0,
      result = ''
    const response = {
      writeHead(code: number) {
        status = code
      },
      end(value: string) {
        result = value
      },
    } as unknown as ServerResponse
    expect(await handler(input, response)).toBe(true)
    return { status, body: JSON.parse(result) }
  }
  expect(await send({}, 'http://untrusted.invalid')).toMatchObject({ status: 403 })
  expect(await send({ home: '/caller-selected' })).toMatchObject({ status: 400 })
  expect(forwarded).toEqual([])
  expect(await send({})).toEqual({ status: 200, body: { checks: [], status: 'ok' } })
  expect(await send({ probeAccounts: true })).toMatchObject({
    status: 400,
    body: { error: { data: { messageKey: 'appServer.errors.rejected' } } },
  })
  // A backend that is down is reported as unavailable (503), not as a malformed request.
  expect(await send({ probeAccounts: false })).toMatchObject({
    status: 503,
    body: { error: { data: { code: 'E_HOST_CLOSED', messageKey: 'appServer.errors.unavailable' } } },
  })
})

it('allowlists Observer owner and whole local usage operations behind exact origin, UTF-8 and body bounds', async () => {
  const { observerAdmin } = await import('./observer-admin.js')
  const forwarded: unknown[] = []
  const handle = observerAdmin('http://127.0.0.1:4177', async (operation, input) => {
    forwarded.push([operation, input])
    if (operation === 'configure')
      throw { rpc: rpcError('SEMANTIC_REJECTED', { reason: 'observerRevisionChanged' }) }
    return { state: 'unknown' }
  })
  const send = async (body: unknown, headers: Record<string, string> = {}, url = '/api/observer') => {
    const request = Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]) as IncomingMessage
    Object.assign(request, {
      url,
      method: 'POST',
      headers: {
        host: '127.0.0.1:4177',
        origin: 'http://127.0.0.1:4177',
        'content-type': 'application/json',
        ...headers,
      },
    })
    let status = 0,
      text = ''
    const response = {
      writeHead: (code: number) => {
        status = code
      },
      end: (value: string) => {
        text = value
      },
    } as unknown as ServerResponse
    const handled = await handle(request, response)
    return { handled, status, body: text ? JSON.parse(text) : undefined }
  }
  expect((await send({ operation: 'get', params: {} })).status).toBe(200)
  expect((await send({ operation: 'usagePage', params: { sessionId: 'owned', limit: 64 } })).status).toBe(200)
  const cas = { expectedPolicyNamespaceId: 'a'.repeat(64), expectedPolicyRevision: 2 }
  expect(
    (await send({ operation: 'configure', params: { ...cas, channel: 'usage', enabled: false } })).body.error
      .data.reason,
  ).toBe('observerRevisionChanged')
  for (const body of [
    { operation: 'rawAppend', params: {} },
    { operation: 'get', params: { secret: true } },
    { operation: 'get', params: {}, capability: true },
    ' '.repeat(65537),
  ])
    expect((await send(body)).status).toBe(400)
  expect((await send({ operation: 'get', params: {} }, { origin: 'https://foreign.invalid' })).status).toBe(
    403,
  )
  expect((await send({ operation: 'get', params: {} }, { 'content-type': 'text/plain' })).status).toBe(400)
  expect((await send({ operation: 'get', params: {} }, {}, '/api/observer?probe=1')).status).toBe(403)
  expect(forwarded).toHaveLength(3)
})

it('forwards only same-origin telemetry reads and valid partial updates', async () => {
  const origin = 'http://127.0.0.1:7049'
  const forwarded: unknown[] = []
  const handler = contextAdmin(
    origin,
    async () => {
      throw new Error('unexpected context request')
    },
    undefined,
    undefined,
    undefined,
    async (input) => {
      forwarded.push(input)
      return {
        settings: { analyticsEnabled: false, traceUploadEnabled: input.settings?.traceUploadEnabled ?? true },
        status: { disabledByEnv: false, endpointConfigured: true },
      }
    },
  )
  async function request(body: unknown, requestOrigin = origin) {
    const input = Readable.from([JSON.stringify(body)]) as IncomingMessage
    Object.assign(input, {
      method: 'POST',
      url: '/api/telemetry',
      headers: { host: '127.0.0.1:7049', origin: requestOrigin, 'content-type': 'application/json' },
    })
    let status = 0
    let json: unknown
    await handler(input, {
      writeHead(code: number) {
        status = code
      },
      end(body: string) {
        json = JSON.parse(body) as unknown
      },
    } as unknown as ServerResponse)
    return { status, json }
  }
  expect((await request({}, 'https://outside.invalid')).status).toBe(403)
  expect((await request({ settings: { endpoint: 'https://outside.invalid' } })).status).toBe(400)
  expect(await request({})).toMatchObject({ status: 200, json: { settings: { traceUploadEnabled: true } } })
  expect(await request({ settings: { traceUploadEnabled: false } })).toMatchObject({
    status: 200,
    json: { settings: { analyticsEnabled: false, traceUploadEnabled: false } },
  })
  expect(forwarded).toEqual([{}, { settings: { traceUploadEnabled: false } }])
})
