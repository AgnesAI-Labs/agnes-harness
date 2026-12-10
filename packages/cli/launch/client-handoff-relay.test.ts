import { once } from 'node:events'
import { createServer } from 'node:http'
import { type ClientModuleHandoffParams, type ClientModuleHandoffResult, rpcError } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { clientHandoffRelay } from './client-handoff-relay.js'

it('accepts only same-origin handoff selectors and preserves refusal versus uncertainty', async () => {
  const result = { state: 'queued', sessionId: 'ordinary-session', workspaceId: 'task-workspace' } as const
  const call = vi.fn(async (_params: ClientModuleHandoffParams): Promise<ClientModuleHandoffResult> => result)
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing test listener address')
    const origin = `http://127.0.0.1:${address.port}`
    const handle = clientHandoffRelay({
      call,
      origin,
      profile: 'local-dev',
      async body(request) {
        let text = ''
        for await (const chunk of request) text += String(chunk)
        const body: unknown = JSON.parse(text)
        return body && typeof body === 'object' && !Array.isArray(body) ? { ...body } : undefined
      },
      reply(response, status, value) {
        response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value))
      },
    })
    server.on('request', (request, response) => void handle(request, response))
    const send = (body: unknown, from = origin) =>
      fetch(`${origin}/api/client-modules/handoffs`, {
        method: 'POST',
        headers: { Origin: from, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
    const read = {
      rowId: 'web:acme/panel',
      bindingDigest: 'a'.repeat(64),
      actionId: 'assist',
      operationId: 'one',
    }
    expect((await send(read, 'http://other.test')).status).toBe(403)
    for (const extra of [{ profile: 'other' }, { sessionId: 'unrelated' }, { locale: 'en' }])
      expect((await send({ ...read, ...extra })).status).toBe(400)
    expect(call).not.toHaveBeenCalled()

    const start = { ...read, taskRef: 'accepted-task', locale: 'zh-CN' }
    expect(await (await send(start)).json()).toEqual(result)
    expect(call).toHaveBeenLastCalledWith({ ...start, profile: 'local-dev' })
    expect(await (await send(read)).json()).toEqual(result)
    expect(call).toHaveBeenLastCalledWith({ ...read, profile: 'local-dev' })

    call.mockRejectedValueOnce(rpcError('CAPABILITY_DENIED'))
    expect(await (await send(read)).json()).toEqual({ state: 'refused', code: 'CAPABILITY_DENIED' })
    call.mockRejectedValueOnce(rpcError('SEMANTIC_REJECTED', { code: 'HANDOFF_AUTHORITY_UNAVAILABLE' }))
    expect(await (await send(read)).json()).toEqual({
      state: 'unknown',
      code: 'HANDOFF_AUTHORITY_UNAVAILABLE',
    })
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  }
})
