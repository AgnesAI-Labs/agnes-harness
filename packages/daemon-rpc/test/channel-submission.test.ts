import { MemoryJournal } from '@agnes/daemon-foundation/local/ports'
import { expect, it, vi } from 'vitest'
import { commandBinding } from '../src/local/command-binding.js'
import { openTestHost } from './host.js'

it('recovers a channel submission interrupted before its inbox write', async () => {
  const h = await openTestHost()
  const journal = new MemoryJournal()
  const ep = h.endpoint({ journal })
  try {
    await ep.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } })
    const opened = (await ep.handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: h.dataDir, mcpServers: [] },
    })) as { result: { sessionId: string } }
    const { sessionId } = opened.result
    const clientId = 'channel'
    const commandId = `channel:${'a'.repeat(64)}`
    const kind = 'followUp'
    const payload = { sessionId, content: [{ type: 'text', text: 'after restart' }] }
    const identity = { principalId: ep.conn.principalId, clientId, sessionId, commandId }
    await journal.begin(identity, commandBinding(kind, sessionId, undefined, payload))
    const submit = (kind: 'followUp' | 'steer' = 'followUp') =>
      ep.handle({
        jsonrpc: '2.0',
        id: 3,
        method: '_agnes/v1/submit',
        params: { clientId, commandId, kind, payload },
      })
    expect(await submit()).toMatchObject({ result: { seq: expect.any(Number) } })
    expect(await submit('steer')).toMatchObject({ result: { replayed: true } })
    await vi.waitFor(async () => {
      const core = h.host.kernel.get(sessionId)!
      expect(await core.scan({ type: 'user/message', limit: 10 })).toMatchObject([{ data: { commandId } }])
    })
  } finally {
    await ep.close()
    await h.close()
  }
})
