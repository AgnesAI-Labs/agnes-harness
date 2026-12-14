import type { HostSession } from '@agnes/host'
import { expect, it, vi } from 'vitest'
import { openTestHost } from './host.js'

it.each(['parked', 'blocked'] as const)(
  'answers channel follow-ups after stopping a %s turn only when it was parked',
  async (reason) => {
    const h = await openTestHost()
    const created = vi.spyOn(h.host, 'createSession')
    const ep = h.endpoint()
    try {
      await ep.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
      const opened = (await ep.handle({
        jsonrpc: '2.0',
        id: 2,
        method: 'session/new',
        params: { cwd: h.dataDir, mcpServers: [] },
      })) as { result: { sessionId: string } }
      const { sessionId } = opened.result
      const core = (await created.mock.results[0]?.value) as HostSession
      await core.enqueue('next-turn', { actor: core.d.actor, content: [{ type: 'text', text: 'first' }] })
      expect(await core.acceptInput()).toBe(true)
      await core.endTurn(reason)
      await ep.handle({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
      const submitted = await ep.handle({
        jsonrpc: '2.0',
        id: 3,
        method: '_agnes/v1/submit',
        params: {
          clientId: 'channel',
          commandId: 'channel:next',
          kind: 'followUp',
          payload: { sessionId, content: [{ type: 'text', text: 'next' }] },
        },
      })
      expect(submitted).toMatchObject({ result: { seq: expect.any(Number) } })
      if (reason === 'parked') {
        await vi.waitFor(async () => {
          expect((await core.projectUI()).nodes).toContainEqual(
            expect.objectContaining({ kind: 'assistant', text: 'hello' }),
          )
        })
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect((await core.projectUI()).pendingInputs?.map((item) => item.preview)).toEqual(['next'])
      }
    } finally {
      await ep.close()
      await h.close()
      created.mockRestore()
    }
  },
)
