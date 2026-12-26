import { EventEmitter } from 'node:events'
import { request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { PLUGIN_STREAM_OPEN_PATH } from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { pluginStreamProxy } from './plugin-stream-proxy.js'

vi.mock('node:http', () => ({ request: vi.fn() }))
afterEach(() => vi.clearAllMocks())

function fixture(cancel?: 'initialize' | 'roster' | 'endpoint', additive?: 'current' | 'stale' | 'missing') {
  const origin = 'http://127.0.0.1:4180'
  const digest = `sha256-${'0'.repeat(64)}`
  const bindingDigest = 'a'.repeat(64)
  const body = {
    owner: 'sample/plugin',
    name: 'browser.frames',
    client: {
      rowId: 'web:sample/plugin',
      revision: 'one',
      contentDigest: digest,
      ...(additive === 'current'
        ? { bindingDigest }
        : additive === 'stale'
          ? { bindingDigest: 'b'.repeat(64) }
          : {}),
    },
    scope: { kind: 'session', profileId: 'local-dev', sessionId: 'synthetic-session', laneId: 'main' },
    input: { pageId: 'synthetic-page' },
  }
  const row = {
    rowId: body.client.rowId,
    revision: body.client.revision,
    contentDigest: body.client.contentDigest,
    moduleName: body.owner,
    enabled: true,
    phase: 'ready',
    streams: ['browser.frames'],
    binding: { availability: 'active', profileId: 'local-dev' },
    ...(additive ? { documentAdmission: { kind: 'approved-additive', bindingDigest } } : {}),
  }
  const request = {
    url: PLUGIN_STREAM_OPEN_PATH,
    method: 'POST',
    headers: {
      host: '127.0.0.1:4180',
      origin,
      'content-type': 'application/json',
      'x-agnes-stream-open': '1',
    },
    resume: vi.fn(),
  } as unknown as IncomingMessage
  const response = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writeHead: vi.fn(),
    end: vi.fn(),
  })
  response.writeHead.mockReturnValue(response)
  const close = (phase: typeof cancel) => {
    if (cancel === phase) response.destroyed = true
  }
  const client = {
    clientModules: {
      list: vi.fn(async () => {
        close('roster')
        return { rows: [row] }
      }),
    },
    call: vi.fn(async (_method: string, params: { additive?: { bindingDigest?: string } }) => {
      close('endpoint')
      if (params.additive && params.additive.bindingDigest !== bindingDigest)
        throw new Error('stream-refused')
      return { host: '127.0.0.1', port: 60000, proof: 'synthetic-worker-proof' }
    }),
  }
  const proxy = pluginStreamProxy({
    client: client as unknown as Client,
    origin,
    profile: 'local-dev',
    initialize: async () => {
      close('initialize')
    },
    body: async () => body,
  })
  const upstream = { setTimeout: vi.fn(), on: vi.fn(), end: vi.fn((_body?: string) => {}), destroy: vi.fn() }
  vi.mocked(httpRequest).mockReturnValue(upstream as unknown as ReturnType<typeof httpRequest>)
  return {
    proxy,
    call: client.call,
    request,
    response,
    row,
    upstream,
    handle: () => proxy.handleHttp(request, response as unknown as ServerResponse),
  }
}

it.each(['initialize', 'roster', 'endpoint'] as const)(
  'does not admit an abandoned display request after %s',
  async (phase) => {
    const f = fixture(phase)
    try {
      expect(await f.handle()).toBe(true)
      expect(httpRequest).not.toHaveBeenCalled()
      expect(f.response.writeHead).not.toHaveBeenCalled()
      expect(f.response.end).not.toHaveBeenCalled()
    } finally {
      f.proxy.close()
    }
  },
)

it('forwards a current admitted row while retaining private proof on the backend hop', async () => {
  const f = fixture()
  try {
    expect(await f.handle()).toBe(true)
    expect(httpRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        host: '127.0.0.1',
        port: 60000,
        headers: expect.objectContaining({ 'x-agnes-stream-proof': 'synthetic-worker-proof' }),
      }),
      expect.any(Function),
    )
    expect(JSON.parse(String(f.upstream.end.mock.calls[0]?.[0]))).toMatchObject({
      owner: 'sample/plugin',
      scope: { sessionId: 'synthetic-session' },
    })
    expect(f.response.end).not.toHaveBeenCalled()
  } finally {
    f.proxy.close()
  }
})

it.each(['current', 'stale', 'missing'] as const)(
  'requires the exact current additive approval on the stream bridge: %s',
  async (proof) => {
    const f = fixture(undefined, proof)
    try {
      expect(await f.handle()).toBe(true)
      if (proof === 'current') {
        expect(JSON.parse(String(f.upstream.end.mock.calls[0]?.[0]))).toMatchObject({
          client: { rowId: 'web:sample/plugin', bindingDigest: 'a'.repeat(64) },
        })
        expect(f.call).toHaveBeenCalledWith('_agnes/v1/pluginStreams.endpoint', {
          origin: 'http://127.0.0.1:4180',
          additive: {
            rowId: 'web:sample/plugin',
            revision: 'one',
            contentDigest: `sha256-${'0'.repeat(64)}`,
            bindingDigest: 'a'.repeat(64),
            owner: 'sample/plugin',
            name: 'browser.frames',
          },
        })
        expect(httpRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            headers: expect.not.objectContaining({ 'x-agnes-stream-row': expect.anything() }),
          }),
          expect.any(Function),
        )
      } else {
        expect(httpRequest).not.toHaveBeenCalled()
        expect(f.response.writeHead).toHaveBeenCalledWith(403, expect.any(Object))
      }
    } finally {
      f.proxy.close()
    }
  },
)

it.each(['revision', 'digest', 'disabled', 'activation'] as const)(
  'refuses a stale or unavailable row: %s',
  async (kind) => {
    const f = fixture()
    if (kind === 'revision') f.row.revision = 'changed'
    if (kind === 'digest') f.row.contentDigest = `sha256-${'1'.repeat(64)}`
    if (kind === 'disabled') f.row.enabled = false
    if (kind === 'activation') f.row.binding.availability = 'inactive'
    try {
      expect(await f.handle()).toBe(true)
      expect(httpRequest).not.toHaveBeenCalled()
      expect(f.response.writeHead).toHaveBeenCalledWith(403, expect.any(Object))
    } finally {
      f.proxy.close()
    }
  },
)
