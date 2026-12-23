import type { Host, HostSession } from '@agnes/host'
import { rpcError, type UiActionParams } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { handleCommand } from '../src/commands.js'
import type { SessionCommandFrame } from '../src/frames.js'
import { SessionReadCancellation } from '../src/session-read-cancellation.js'

const actor = {
  id: 'operator',
  org: 'synthetic',
  role: 'reviewer',
  deptPath: ['review'],
  attrs: { scope: 'read' },
}
const credential = { kind: 'local', principal: 'operator' }
const input: UiActionParams = {
  sessionId: 'owned',
  surfaceId: 'review',
  revision: 1,
  actionId: 'confirm',
  commandId: 'one',
  input: {},
  selection: {},
}

it('resolves UI action identity from credentials and refuses forged body actors before dispatch', async () => {
  const deliveries: unknown[] = []
  const receipt = { status: 'received' }
  const session = {
    key: 'owned',
    ac: new AbortController(),
    intelligentUi: {
      action: async (request: unknown, resolved: unknown) => {
        deliveries.push({ request, actor: resolved })
        return receipt
      },
    },
  } as unknown as HostSession
  const host = {
    resolveActor: async (provided: unknown, surface: string) => {
      if (JSON.stringify(provided) !== JSON.stringify(credential) || surface !== 'session')
        throw rpcError('CAPABILITY_DENIED')
      return actor
    },
  } as unknown as Host
  const call = (params: Record<string, unknown>) =>
    handleCommand(
      session,
      {
        kind: 'command',
        requestId: 'ui-test',
        method: 'ui.action',
        params,
      },
      { host, aborts: new Map() },
    )
  for (const params of [
    { input, credential, actor: { ...actor, id: 'someone-else' } },
    { input, credential, actor: { ...actor, role: 'admin' } },
    { input, actor },
    { input },
    { input, credential: { kind: 'forged' } },
  ])
    await expect(call(params)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
  expect(deliveries).toEqual([])
  await expect(call({ input, credential })).resolves.toEqual(receipt)
  expect(deliveries).toEqual([{ request: input, actor }])
})

const patchFrame = {
  kind: 'command',
  method: 'projectUIPatch',
  requestId: 'projection',
  sessionKey: 'owned',
  cancellableRead: true,
  params: { after: 12, upto: 13, surface: 'web' },
} satisfies SessionCommandFrame

const fallbackFrame = {
  ...patchFrame,
  method: 'projectUI',
  patchFallback: true,
  params: { upto: 13, surface: 'web' },
} as const

it.each([
  { frame: patchFrame, args: [12, 13, { surface: 'web' }] },
  { frame: fallbackFrame, args: [13, { surface: 'web' }] },
])('requires the exact live wire frame and signal for $frame.method', async ({ frame, args }) => {
  const project = vi.fn(function (this: HostSession) {
    return this.key
  })
  const sessionFor = (key: string) => ({ key, [frame.method]: project }) as unknown as HostSession
  const session = sessionFor('owned')
  const call = (command: SessionCommandFrame, readSignal?: AbortSignal, target = session) =>
    handleCommand(target, command, {
      host: {} as Host,
      aborts: new Map(),
      ...(readSignal ? { readSignal } : {}),
    })
  const registry = new SessionReadCancellation()
  const forged = new AbortController().signal
  const { cancellableRead, ...legacy } = patchFrame
  const publicFrame: SessionCommandFrame = {
    ...legacy,
    method: frame.method,
    params: { ...frame.params, cancellableRead, patchFallback: true, signal: forged },
  }
  expect(registry.register(publicFrame)).toBeUndefined()
  await expect(call(publicFrame, forged)).resolves.toBe('owned')
  expect(project).toHaveBeenLastCalledWith(...args)

  const read = registry.register(frame)
  if (!read) throw new Error('wire projection was not registered')
  try {
    registry.cancel(frame.requestId, 'other-session')
    registry.cancel('other-request', frame.sessionKey)
    expect(read.signal.aborted).toBe(false)
    expect(() => registry.register({ ...frame, sessionKey: 'other-session' })).toThrow(
      'invalid cancellable session read identity',
    )
    for (const [command, signal] of [
      [{ ...frame }, read.signal],
      [frame, forged],
    ] as const) {
      await call(command, signal)
      expect(project).toHaveBeenLastCalledWith(...args)
    }
    await call(frame, read.signal, sessionFor('other-session'))
    expect(project).toHaveBeenLastCalledWith(...args)
    await call(frame, read.signal)
    expect(project).toHaveBeenLastCalledWith(...args, read.signal)
    project.mockImplementationOnce(() => {
      throw rpcError('CAPABILITY_DENIED')
    })
    await expect(call(frame, read.signal)).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    registry.cancel(frame.requestId, frame.sessionKey)
    expect(read.signal.reason).toMatchObject({ data: { code: 'SESSION_READ_CANCELLED' } })
  } finally {
    read.release()
  }
  await call(frame, read.signal)
  expect(project).toHaveBeenLastCalledWith(...args)
  registry.cancel(frame.requestId, frame.sessionKey)
  const retry = registry.register(frame)
  if (!retry) throw new Error('settled projection still occupies its request ID')
  try {
    await call(frame, retry.signal)
    expect(project).toHaveBeenLastCalledWith(...args, retry.signal)
    expect(retry.signal.aborted).toBe(false)
  } finally {
    retry.release()
  }
})

it('restricts opted-in projection frames to the negotiated methods and parameter shapes', () => {
  const registry = new SessionReadCancellation()
  for (const frame of [
    { ...patchFrame, patchFallback: true },
    { ...patchFrame, historyCutReader: 'synthetic-reader' },
    { ...patchFrame, signal: {} },
    { ...patchFrame, params: null },
    { ...patchFrame, params: { upto: 13 } },
    { ...patchFrame, params: { after: '12' } },
    { ...patchFrame, params: { after: -1 } },
    { ...patchFrame, params: { after: 12, upto: 11 } },
    { ...patchFrame, params: { after: 12, surface: 1 } },
    { ...patchFrame, params: { ...patchFrame.params, signal: {} } },
    { ...fallbackFrame, cancellableRead: false },
    { ...fallbackFrame, patchFallback: 'true' },
    { ...fallbackFrame, params: { ...fallbackFrame.params, after: 12 } },
    { ...fallbackFrame, params: { upto: -1 } },
  ])
    expect(() => registry.register(frame as SessionCommandFrame)).toThrow('invalid UI patch read frame')
  const { patchFallback: _, ...plain } = fallbackFrame
  expect(registry.register({ ...plain, params: { ...plain.params, patchFallback: true } })).toBeUndefined()
  expect(registry.register({ ...fallbackFrame, method: 'append', params: { tx: {} } })).toBeUndefined()
})
