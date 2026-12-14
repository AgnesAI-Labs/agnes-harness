import { rpcError, validateAgainst } from '@agnes/protocol'
import { SessionSteerParams } from '@agnes/protocol/gen/agnes-v1'
import { afterEach, expect, it, vi } from 'vitest'
import { createClient } from '../src/client.js'
import { ProtocolViolation, RequestTimeout } from '../src/errors.js'
import { memoryJournal, type PendingCommand } from '../src/journal.js'
import { fakeEndpoint, type Handler } from './helpers/fake-endpoint.js'

const clients: ReturnType<typeof createClient>[] = []
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close()
})
async function setup(handler: Handler, journal = memoryJournal('cid')) {
  const f = fakeEndpoint({
    initialize: fakeEndpoint({}).initialize,
    '_agnes/v1/workspace.add': (params) => ({
      workspace: {
        path: (params as { path: string }).path,
        name: 'w',
        lastUsedAt: null,
        sessionCount: 0,
        available: true,
      },
    }),
    'session/new': () => ({ sessionId: 's' }),
    '_agnes/v1/submit': handler,
    '_agnes/v1/submit.ack': () => ({}),
    '_agnes/v1/session.attach': () => ({ generation: 1, lastSeq: 0, resolvedProfileHash: null }),
  })
  const client = createClient({ transport: { kind: 'inproc', endpoint: f.endpoint }, journal })
  clients.push(client)
  return { client, f, journal, session: await client.session.new({ cwd: '/w' }) }
}
it('owns input before yielding and persists the exact pending command before wire dispatch', async () => {
  const journal = memoryJournal('cid')
  const s = await setup(async (params) => {
    const pending = await journal.pending('s')
    expect(pending).toEqual([{ commandId: 'cid:s:1', method: '_agnes/v1/submit', params }])
    expect(params).toMatchObject({
      clientId: 'cid',
      kind: 'steer',
      payload: { content: [{ type: 'text', text: 'original' }] },
    })
    return { seq: 9, replayed: false }
  }, journal)
  const input = [{ type: 'text' as const, text: 'original' }]
  const call = s.session.steer(input)
  const first = input[0]
  if (!first) throw new Error('missing test input')
  first.text = 'changed'
  expect(await call).toBe(9)
  expect(await journal.pending('s')).toEqual([])
  expect(s.f.calls.find((entry) => entry.method === '_agnes/v1/submit.ack')?.params).toEqual({
    clientId: 'cid',
    sessionId: 's',
    commandId: 'cid:s:1',
  })
})
it.each(['steer', 'followUp'] as const)(
  '%s says nobody attends the input only when asked, in a payload the steer schema accepts',
  async (kind) => {
    const s = await setup(() => ({ seq: 9, replayed: false }))
    await s.session[kind]('unattended', { unattended: true })
    await s.session[kind]('attended')
    await s.session[kind]('attended', { unattended: false })
    const sent = s.f.calls
      .filter((call) => call.method === '_agnes/v1/submit')
      .map((call) => call.params as { kind: string; commandId: string; payload: Record<string, unknown> })
    expect(sent.map((params) => [params.kind, params.payload])).toEqual([
      [kind, { sessionId: 's', content: [{ type: 'text', text: 'unattended' }], unattended: true }],
      [kind, { sessionId: 's', content: [{ type: 'text', text: 'attended' }] }],
      [kind, { sessionId: 's', content: [{ type: 'text', text: 'attended' }] }],
    ])
    for (const params of sent)
      expect(validateAgainst(SessionSteerParams, { ...params.payload, commandId: params.commandId }).ok).toBe(
        true,
      )
  },
)
it.each(['followUp', 'removeQueued'] as const)(
  'retains pending %s on overload and replays the same command then clears it',
  async (kind) => {
    let fail = true
    const s = await setup(() => {
      if (fail) throw Object.assign(new Error('OVERLOADED'), { code: -32001, data: { code: 'OVERLOADED' } })
      return { seq: 9, replayed: true }
    })
    await expect(s.session[kind]('later')).rejects.toMatchObject({ code: -32001 })
    expect(await s.journal.pending('s')).toHaveLength(1)
    fail = false
    await s.client.resendPending('s')
    const calls = s.f.calls.filter((c) => c.method === '_agnes/v1/submit')
    expect(calls).toHaveLength(2)
    expect(calls[1]?.params).toEqual(calls[0]?.params)
    expect(await s.journal.pending('s')).toEqual([])
  },
)
it.each(['sendNow', 'removeQueued'] as const)(
  'clears a stale %s on replay and still delivers the following pending command',
  async (kind) => {
    let replay = false
    const s = await setup((params) => {
      if (!replay)
        throw Object.assign(new Error('OVERLOADED'), { code: -32001, data: { code: 'OVERLOADED' } })
      if ((params as { kind: string }).kind === kind)
        throw rpcError('SEMANTIC_REJECTED', { code: 'QUEUED_INPUT_GONE' })
      return { seq: 9, replayed: false }
    })
    await expect(s.session[kind]('already-started')).rejects.toMatchObject({ code: -32001 })
    await expect(s.session.followUp('after reconnect')).rejects.toMatchObject({ code: -32001 })
    expect(await s.journal.pending('s')).toHaveLength(2)
    replay = true
    await expect(s.client.resendPending('s')).resolves.toBeUndefined()
    expect(await s.journal.pending('s')).toEqual([])
    expect(s.f.calls.filter((entry) => entry.method === '_agnes/v1/submit').at(-1)?.params).toMatchObject({
      kind: 'followUp',
      payload: { content: [{ type: 'text', text: 'after reconnect' }] },
    })
  },
)
it('journals fork with one stable child key and accepts a result without a synthetic sequence', async () => {
  const journal = memoryJournal('cid')
  const s = await setup(async (params) => {
    const command = params as {
      kind: string
      payload: { sessionId: string; at: number; childKey: string }
    }
    expect(command).toMatchObject({
      kind: 'fork',
      payload: { sessionId: 's', at: 7, childKey: expect.stringMatching(/^agnes:fork:/) },
    })
    expect(await journal.pending('s')).toHaveLength(1)
    return { replayed: false, result: { sessionId: command.payload.childKey } }
  }, journal)

  const child = await s.client.session.fork('s', 7)
  expect(child.id).toMatch(/^agnes:fork:/)
  expect(await journal.pending('s')).toEqual([])
  expect(s.f.calls.some((call) => call.method === '_agnes/v1/submit.ack')).toBe(true)
})
it.each([{ replayed: false }, { seq: 0, replayed: false }, { seq: 9, replayed: 'no' }])(
  'retains pending on an invalid or incomplete acknowledgement %j',
  async (ack) => {
    const s = await setup(() => ack)
    await expect(s.session.steer('go')).rejects.toBeInstanceOf(ProtocolViolation)
    expect(await s.journal.pending('s')).toHaveLength(1)
  },
)
it('settles an uncertain acknowledgement explicitly without reporting a sequence', async () => {
  const s = await setup(() => ({ replayed: false, status: 'uncertain' }))
  await expect(s.session.steer('go', { commandId: 'stable-id' })).rejects.toMatchObject({
    code: -32603,
    data: { code: 'UNCERTAIN', commandId: 'stable-id' },
  })
  expect(await s.journal.pending('s')).toMatchObject([
    { commandId: 'stable-id', state: 'needs-confirmation' },
  ])
  await s.session.recover()
  expect(s.f.calls.filter((entry) => entry.method === '_agnes/v1/submit')).toHaveLength(1)
  expect(s.f.calls.some((entry) => entry.method === '_agnes/v1/submit.ack')).toBe(false)
})
it.each(['method', 'identity', 'session', 'commandId', 'actor'])(
  'rejects journal %s substitution before sending any replay',
  async (kind) => {
    const s = await setup(() => ({ seq: 9, replayed: false }))
    const command: PendingCommand = {
      commandId: 'c',
      method: '_agnes/v1/submit',
      params: {
        clientId: 'cid',
        commandId: 'c',
        kind: 'steer',
        payload: { sessionId: 's', content: [{ type: 'text', text: 'safe' }] },
      },
    }
    const params = command.params as Record<string, unknown>
    if (kind === 'method') command.method = '_agnes/v1/auth.claim'
    if (kind === 'identity') params.clientId = 'other'
    if (kind === 'session') (params.payload as Record<string, unknown>).sessionId = 'other'
    if (kind === 'commandId') params.commandId = 'other'
    if (kind === 'actor') (params.payload as Record<string, unknown>).actor = { kind: 'system' }
    await s.journal.markPending('s', command)
    const before = s.f.calls.length
    await expect(s.client.resendPending('s')).rejects.toBeInstanceOf(ProtocolViolation)
    expect(s.f.calls).toHaveLength(before)
    expect(await s.journal.pending('s')).toHaveLength(1)
  },
)
it('does not send when persistence fails', async () => {
  const s = await setup(() => ({ seq: 9, replayed: false }))
  vi.spyOn(s.journal, 'markPending').mockRejectedValueOnce(new Error('storage unavailable'))
  const before = s.f.calls.length
  await expect(s.session.steer('go')).rejects.toThrow('storage unavailable')
  expect(s.f.calls).toHaveLength(before)
})

// Architecture audit regression: a legal unknown receipt must not strand recovery before attach.
it.each(['ack', 'error', 'overload', 'timeout'] as const)(
  'quarantines %s replay, continues later commands and subscribes without auto-retrying uncertainty',
  async (outcome) => {
    let replay = false
    const s = await setup((params) => {
      const id = (params as { commandId: string }).commandId
      if (!replay) throw rpcError('OVERLOADED')
      if (id === 'unknown') {
        if (outcome === 'error') throw rpcError('INTERNAL_ERROR', { code: 'UNCERTAIN' })
        if (outcome === 'overload') throw rpcError('OVERLOADED')
        return { replayed: false, status: 'uncertain' }
      }
      return { seq: 9, replayed: false }
    })
    await expect(s.session.steer('unknown instruction', { commandId: 'unknown' })).rejects.toMatchObject({
      submission: { commandId: 'unknown', state: 'pending' },
    })
    await expect(s.session.followUp('later')).rejects.toMatchObject({ code: -32001 })
    replay = true
    if (outcome === 'timeout') {
      const call = s.client.call.bind(s.client)
      vi.spyOn(s.client, 'call').mockImplementation((method, params, opts) => {
        if (method === '_agnes/v1/submit' && (params as { commandId: string }).commandId === 'unknown')
          return Promise.reject(new RequestTimeout(method, 1))
        return call(method, params, opts)
      })
    }
    const notices: unknown[] = []
    s.client.on('notice', (value) => notices.push(value))
    await s.session.recover()
    expect(await s.session.pendingCommands()).toMatchObject([
      { commandId: 'unknown', state: 'needs-confirmation' },
    ])
    expect(notices).toContainEqual({
      kind: 'command-needs-confirmation',
      sessionId: 's',
      commandId: 'unknown',
    })
    const submits = s.f.calls.filter((call) => call.method === '_agnes/v1/submit').length
    await s.session.recover()
    expect(s.f.calls.filter((call) => call.method === '_agnes/v1/submit')).toHaveLength(submits)
    expect(s.f.calls.filter((call) => call.method === '_agnes/v1/session.attach')).toHaveLength(2)
    expect(s.f.calls.filter((call) => call.method === '_agnes/v1/submit').at(-1)?.params).toMatchObject({
      kind: 'followUp',
    })
  },
)
it('checks needs-confirmation with the exact original identity and payload', async () => {
  let known = false
  const s = await setup(() => (known ? { seq: 9, replayed: true } : { replayed: false, status: 'uncertain' }))
  await expect(s.session.followUp('one action', { commandId: 'one' })).rejects.toMatchObject({
    data: { code: 'UNCERTAIN' },
  })
  await expect(s.session.followUp('one action', { commandId: 'one' })).rejects.toMatchObject({
    data: { code: 'UNCERTAIN' },
  })
  expect(s.f.calls.filter((call) => call.method === '_agnes/v1/submit')).toHaveLength(1)
  known = true
  await s.session.checkCommand('one')
  expect(await s.session.pendingCommands()).toEqual([])
  const submits = s.f.calls.filter((call) => call.method === '_agnes/v1/submit')
  expect(submits).toHaveLength(2)
  expect(submits[1]?.params).toEqual(submits[0]?.params)
})
it('forwards explicit commandId on control and followUp retries after a lost receipt', async () => {
  const committed = new Map<string, number>()
  let seq = 10
  let dropFirstAck = true
  const s = await setup((params) => {
    const command = params as { commandId: string }
    const existing = committed.get(command.commandId)
    const assigned = existing ?? ++seq
    committed.set(command.commandId, assigned)
    if (dropFirstAck) {
      dropFirstAck = false
      throw Object.assign(new Error('transport dropped'), { code: -32001, data: { code: 'OVERLOADED' } })
    }
    return { seq: assigned, replayed: existing !== undefined }
  })
  await expect(
    s.session.control('child-continue', { childId: 'c1', text: 'proceed', commandId: 'child-cmd-1' }),
  ).rejects.toMatchObject({ submission: { commandId: 'child-cmd-1', state: 'pending' } })
  expect(
    await s.session.control('child-continue', { childId: 'c1', text: 'proceed', commandId: 'child-cmd-1' }),
  ).toBe(11)
  expect(await s.session.followUp('recap child', { commandId: 'recap-cmd-1' })).toBe(12)
  const submits = s.f.calls.filter((call) => call.method === '_agnes/v1/submit')
  expect(submits.map((call) => (call.params as { commandId: string }).commandId)).toEqual([
    'child-cmd-1',
    'child-cmd-1',
    'recap-cmd-1',
  ])
  expect(committed.size).toBe(2)
})
