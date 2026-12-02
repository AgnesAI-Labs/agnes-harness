import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { expect, it, vi } from 'vitest'
import { registerPermissionResume } from '../src/local/permission-resume.js'

it('expires a reservation during workspace restore and admits a later request while the first restore is still blocked', async () => {
  vi.useFakeTimers()
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'owner' })
  Object.assign(ep.conn, { initialized: true, authKind: 'local', credentialKind: 'local' })
  let finish!: () => void
  const restore = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        }),
    )
    .mockRejectedValue(new Error('fixture'))
  const open = vi.fn()
  registerPermissionResume(
    ep,
    {
      clock: Date.now,
      registry: { get: () => undefined, open },
      workspaces: { restoreBinding: restore },
    } as never,
    () => {},
    () => {},
    async () => ({}),
  )
  const request = () =>
    ep.handle({
      jsonrpc: '2.0',
      id: 1,
      method: '_agnes/v1/session.resumePermission',
      params: { sessionId: 'test', cwd: '', permission: 'read-only' },
    })
  try {
    const first = request()
    await vi.advanceTimersByTimeAsync(60001)
    await expect(first).resolves.toMatchObject({ error: { code: -32006 } })
    await expect(request()).resolves.toMatchObject({ error: { code: -32006 } })
    expect(restore).toHaveBeenCalledTimes(2)
    finish()
    expect(open).not.toHaveBeenCalled()
  } finally {
    await ep.close()
    vi.useRealTimers()
  }
})
