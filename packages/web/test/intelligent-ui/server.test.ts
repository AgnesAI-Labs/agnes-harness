import type { Client, Session } from '@agnes/sdk/browser'
import { expect, it, vi } from 'vitest'
import { intelligentUiServer } from '../../../web-conversation/src/intelligent-ui/server.js'

function setup(joinEventStream?: () => Promise<void>) {
  const listeners: Session['listeners'] = new Set()
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  const call = vi.fn(async () => ({}))
  const client = {
    call,
    on: (name: string, handler: (payload: unknown) => void) => {
      const group = handlers.get(name) ?? new Set()
      handlers.set(name, group)
      group.add(handler)
      return () => {
        group.delete(handler)
        if (!group.size) handlers.delete(name)
      }
    },
  } as unknown as Client
  const session = {
    id: 'session-finance',
    listeners,
    attached: true,
    closed: false,
    lastServerSeq: 10,
    filter: { preview: true, acpUpdates: false },
    attach: vi.fn(async () => {}),
    ...(joinEventStream ? { joinEventStream } : {}),
  }
  const server = intelligentUiServer(client, session as unknown as Session)
  const emit = (name: string, payload: unknown) => {
    for (const handler of handlers.get(name) ?? []) handler(payload)
  }
  const deliver = (seq: number) => {
    for (const listener of listeners)
      listener(
        '_agnes/v1/session.event',
        { event: { seq, type: 'x/agnes/intelligent-ui/action.received' } },
        undefined,
      )
  }
  return { call, session, handlers, server, emit, deliver }
}

function pendingJoin() {
  let finish!: () => void
  const pending = new Promise<void>((resolve) => {
    finish = resolve
  })
  return { join: vi.fn(() => pending), pending, finish }
}

it('uses authenticated UI methods and preserves an attached legacy conversation stream', async () => {
  const { call, session, server, emit, deliver, handlers } = setup()
  const event = vi.fn()
  const gap = vi.fn()
  const stop = server.listen(event, gap)
  await server.read({ sessionId: session.id })
  expect(call).toHaveBeenCalledWith('_agnes/v1/ui.read', { sessionId: session.id })
  await server.refresh({ sessionId: session.id, surfaceId: 'reconcile' })
  expect(call).toHaveBeenCalledWith('_agnes/v1/ui.refresh', { sessionId: session.id, surfaceId: 'reconcile' })
  await server.attach(10)
  expect(session.attach).not.toHaveBeenCalled()
  deliver(11)
  expect(event).toHaveBeenCalledWith({ seq: 11, type: 'x/agnes/intelligent-ui/action.received' })
  emit('gap', { sessionId: 'another' })
  expect(gap).not.toHaveBeenCalled()
  emit('reconnected', {})
  expect(gap).toHaveBeenCalledOnce()
  stop()
  expect(session.listeners.size).toBe(0)
  expect(handlers.size).toBe(0)
})

it('attaches an unattached legacy session with its original filter and recovers above the UI watermark', async () => {
  const { session, server } = setup()
  session.attached = false
  const gap = vi.fn()
  const stop = server.listen(vi.fn(), gap)
  await server.attach(9)
  expect(session.attach.mock.calls).toEqual([[{ filter: session.filter }]])
  expect(gap).toHaveBeenCalledOnce()
  stop()
})

it.each([false, true])(
  'joins the shared event stream without a watermark when attached is %s',
  async (attached) => {
    const { join, finish } = pendingJoin()
    const { session, server } = setup(join)
    session.attached = attached
    const gap = vi.fn()
    const stop = server.listen(vi.fn(), gap)
    const attaching = server.attach(10)
    finish()
    await attaching
    expect(join.mock.calls).toEqual([[]])
    expect(session.attach).not.toHaveBeenCalled()
    expect(gap).not.toHaveBeenCalled()
    stop()
  },
)

it.each(['refused', 'timeout', 'overloaded'])(
  'surfaces a %s join without a legacy attach or retry',
  async (reason) => {
    const error = new Error(reason)
    const join = vi.fn().mockRejectedValue(error)
    const { session, server } = setup(join)
    session.attached = false
    const gap = vi.fn()
    const stop = server.listen(vi.fn(), gap)
    await expect(server.attach(9)).rejects.toBe(error)
    expect(join).toHaveBeenCalledOnce()
    expect(session.attach).not.toHaveBeenCalled()
    expect(gap).not.toHaveBeenCalled()
    stop()
  },
)

it.each([false, true])(
  'keeps the new listener and discards the old watermark when the old stop is late: %s',
  async (lateStop) => {
    const { join, finish } = pendingJoin()
    const { session, server, emit, deliver } = setup(join)
    const body = vi.fn()
    const event = vi.fn()
    const gap = vi.fn()
    session.listeners.add(body)
    const oldStop = server.listen(event, gap)
    const oldAttach = server.attach(9)
    if (!lateStop) oldStop()
    const stop = server.listen(event, gap)
    const attaching = server.attach(10)
    if (lateStop) oldStop()
    finish()
    await Promise.all([oldAttach, attaching])
    expect(gap).not.toHaveBeenCalled()
    session.lastServerSeq = 11
    await server.attach(10)
    expect(gap).toHaveBeenCalledOnce()
    emit('generationChanged', { sessionId: session.id })
    expect(gap).toHaveBeenCalledTimes(2)
    deliver(11)
    expect(event).toHaveBeenCalledOnce()
    stop()
    deliver(12)
    expect(event).toHaveBeenCalledOnce()
    expect(body).toHaveBeenCalledTimes(2)
  },
)

it.each(['stopped', 'closed'])('ignores a late high watermark after the listener is %s', async (state) => {
  const { join, pending, finish } = pendingJoin()
  const { session, server, emit } = setup(join)
  session.attached = false
  session.attach.mockImplementation(() => pending)
  const gap = vi.fn()
  const stop = server.listen(vi.fn(), gap)
  const attaching = server.attach(10)
  if (state === 'stopped') stop()
  else {
    session.closed = true
    emit('closed', {})
    expect(gap).toHaveBeenCalledOnce()
    gap.mockClear()
  }
  session.lastServerSeq = 11
  finish()
  await attaching
  expect(gap).not.toHaveBeenCalled()
  stop()
})
