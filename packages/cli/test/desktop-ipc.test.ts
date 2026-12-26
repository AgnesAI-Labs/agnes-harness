import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import {
  type DesktopActiveTasksResult,
  type DesktopIpcRuntime,
  openDesktopIpc,
} from '../src/boot/desktop-ipc.js'

function createFakeRuntime(
  overrides: { env?: NodeJS.ProcessEnv; connected?: boolean; withSend?: boolean } = {},
) {
  const emitter = new EventEmitter()
  const sent: unknown[] = []
  let connected = overrides.connected ?? true
  const runtime: DesktopIpcRuntime = {
    env: overrides.env ?? { AGH_DESKTOP_CHILD: '1', AGH_DESKTOP_RUNTIME_KEY: 'key-1' },
    get connected() {
      return connected
    },
    ...(overrides.withSend === false
      ? {}
      : {
          send: (message, callback) => {
            sent.push(message)
            callback?.(null)
            return true
          },
        }),
    on: (event, listener) => emitter.on(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    once: (event, listener) => emitter.once(event, listener),
  }
  return {
    runtime,
    sent,
    emitMessage: (message: unknown) => emitter.emit('message', message),
    disconnect: () => {
      connected = false
      emitter.emit('disconnect')
    },
    listenerCount: (event: string) => emitter.listenerCount(event),
  }
}

describe('openDesktopIpc', () => {
  it('activates only for desktop serve children with a parent IPC channel', () => {
    const nonServe = createFakeRuntime()
    expect(openDesktopIpc(['web'], nonServe.runtime)).toBeUndefined()

    const nonDesktop = createFakeRuntime({ env: {} })
    expect(openDesktopIpc(['serve'], nonDesktop.runtime)).toBeUndefined()

    const noSend = createFakeRuntime({ withSend: false })
    expect(openDesktopIpc(['serve'], noSend.runtime)).toBeUndefined()
  })

  it('replies fail-closed when no active-tasks checker is registered', async () => {
    const fake = createFakeRuntime()
    const session = openDesktopIpc(['serve'], fake.runtime)
    if (!session) throw new Error('expected IPC session')

    fake.emitMessage({ type: 'check-active-tasks', requestId: 'req-1' })
    await session.flush()

    expect(fake.sent).toEqual([
      {
        type: 'active-tasks-result',
        requestId: 'req-1',
        ok: false,
        reason: 'active-tasks-checker-unavailable',
      },
    ])
    session.dispose()
  })

  it('forwards check-active-tasks results and fails closed on checker errors', async () => {
    const fake = createFakeRuntime()
    const session = openDesktopIpc(['serve'], fake.runtime)
    if (!session) throw new Error('expected IPC session')

    const replies: Array<() => Promise<DesktopActiveTasksResult>> = [
      async () => ({ ok: true, activeCount: 2, runningCount: 1, waitingCount: 1 }),
      async () => ({ ok: true, activeCount: 0, runningCount: 0, waitingCount: 0 }),
      async () => {
        throw new Error('daemon unreachable')
      },
    ]
    let index = 0
    session.desktop.setActiveTasksChecker(() => {
      const reply = replies[index++]
      if (!reply) throw new Error('unexpected active-tasks check')
      return reply()
    })

    fake.emitMessage({ type: 'unrelated', requestId: 'ignored' })
    fake.emitMessage({ type: 'check-active-tasks', requestId: '' })
    fake.emitMessage({ type: 'check-active-tasks', requestId: 'req-busy' })
    fake.emitMessage({ type: 'check-active-tasks', requestId: 'req-idle' })
    fake.emitMessage({ type: 'check-active-tasks', requestId: 'req-err' })

    await new Promise((resolve) => setTimeout(resolve, 10))
    await session.flush()

    expect(fake.sent).toEqual([
      {
        type: 'active-tasks-result',
        requestId: 'req-busy',
        ok: true,
        activeCount: 2,
        runningCount: 1,
        waitingCount: 1,
      },
      {
        type: 'active-tasks-result',
        requestId: 'req-idle',
        ok: true,
        activeCount: 0,
        runningCount: 0,
        waitingCount: 0,
      },
      {
        type: 'active-tasks-result',
        requestId: 'req-err',
        ok: false,
        reason: 'daemon unreachable',
      },
    ])

    session.dispose()
    expect(fake.listenerCount('message')).toBe(0)
    expect(fake.listenerCount('disconnect')).toBe(0)
  })
})
