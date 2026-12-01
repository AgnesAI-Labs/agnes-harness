import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { RuntimeVersionQueryPort } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { registerRuntimeVersion } from '../src/local/methods/runtime-version.js'

it.each([
  ['ws', 'local', 'local'],
  ['unix', 'remote', 'remote'],
  ['unix', 'local', 'remote'],
  ['unix', 'local', 'local'],
])(
  'gates version and check by authenticated local Unix management (%s/%s/%s)',
  async (transport, authKind, credentialKind) => {
    const handlers = new Map<string, Parameters<LocalEndpoint['register']>[1]>()
    const endpoint = {
      register: (name: string, handler: Parameters<LocalEndpoint['register']>[1]) =>
        handlers.set(name, handler),
    } as unknown as LocalEndpoint
    const get = vi.fn(() => ({ canInstall: false }))
    const port = { get, check: get } as unknown as RuntimeVersionQueryPort
    registerRuntimeVersion(endpoint, port, transport === 'unix')
    const context = { conn: { authKind, credentialKind } } as unknown as CallContext
    for (const method of ['_agnes/v1/runtime.version.get', '_agnes/v1/runtime.update.check']) {
      const result = handlers.get(method)!({}, context)
      if (transport === 'unix' && authKind === 'local' && credentialKind === 'local')
        await expect(result).resolves.toEqual({ canInstall: false })
      else {
        await expect(result).rejects.toMatchObject({ code: -32006 })
        expect(get).not.toHaveBeenCalled()
      }
    }
    expect(handlers.has('_agnes/v1/runtime.update.start')).toBe(false)
    expect(handlers.has('_agnes/v1/runtime.update.notes')).toBe(false)
  },
)

it('reports unavailable queries and sanitizes upstream errors', async () => {
  const handlers = new Map<string, Parameters<LocalEndpoint['register']>[1]>()
  const endpoint = {
    register: (name: string, handler: Parameters<LocalEndpoint['register']>[1]) =>
      handlers.set(name, handler),
  } as unknown as LocalEndpoint
  const context = { conn: { authKind: 'local', credentialKind: 'local' } } as unknown as CallContext
  registerRuntimeVersion(endpoint, undefined, true)
  await expect(handlers.get('_agnes/v1/runtime.version.get')!({}, context)).rejects.toMatchObject({
    data: { reason: 'runtime-version-unavailable' },
  })
  const port = { get: () => ({}), check: vi.fn() } as unknown as RuntimeVersionQueryPort
  registerRuntimeVersion(endpoint, port, true)
  for (const [code, reason] of [
    ['github-timeout', 'github-timeout'],
    ['private response', 'github-unavailable'],
  ]) {
    vi.mocked(port.check).mockRejectedValueOnce(
      Object.assign(new Error('sensitive transport detail'), { code }),
    )
    await expect(handlers.get('_agnes/v1/runtime.update.check')!({}, context)).rejects.toMatchObject({
      data: { reason },
    })
  }
})
