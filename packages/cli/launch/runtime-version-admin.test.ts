import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { runtimeVersionAdmin } from './runtime-version-admin.js'

const origin = 'http://127.0.0.1:4198'
function request(path: string, input: unknown, headers = {}, method = 'POST') {
  return Object.assign(Readable.from([JSON.stringify(input)]), {
    url: path,
    method,
    headers: { host: '127.0.0.1:4198', origin, 'content-type': 'application/json', ...headers },
  }) as IncomingMessage
}
function response() {
  return { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse
}
it('forwards only fixed same-origin metadata requests and refuses execution, foreign origins and arbitrary refs', async () => {
  const client = {
    get: vi.fn(async () => ({ canInstall: false })),
    check: vi.fn(async () => ({})),
  }
  const handle = runtimeVersionAdmin(origin, client as unknown as Parameters<typeof runtimeVersionAdmin>[1])
  const result = response()
  expect(await handle(request('/admin/api/runtime/check', {}), result)).toBe(true)
  expect(client.check).toHaveBeenCalledOnce()
  expect(client.check).toHaveBeenLastCalledWith({})
  expect(result.writeHead).toHaveBeenCalledWith(200, expect.objectContaining({ 'Cache-Control': 'no-store' }))
  for (const req of [
    request('/admin/api/runtime/check', {}, { origin: 'https://evil.example' }),
    request('/admin/api/runtime/check', { ref: 'develop' }),
    request('/admin/api/runtime/check', { token: 'raw-token' }),
    request('/admin/api/runtime/check', { credentialRef: 'env:GITHUB_TOKEN' }),
    request('/admin/api/runtime/check', {
      credentialRef: 'secret://generic/11111111-1111-1111-1111-111111111111',
    }),
    request('/admin/api/runtime/check?repository=evil', {}),
    request('/admin/api/runtime/check', {}, {}, 'GET'),
  ]) {
    const denied = response()
    await handle(req, denied)
    expect(denied.writeHead).toHaveBeenCalledWith(expect.any(Number), expect.any(Object))
    expect(denied.end).not.toHaveBeenCalledWith('{}')
  }
  expect(client.check).toHaveBeenCalledOnce()
  expect(await handle(request('/admin/api/runtime/notes', { checkId: 'fixed' }), response())).toBe(false)
  expect(await handle(request('/admin/api/runtime/start', {}), response())).toBe(false)
})
