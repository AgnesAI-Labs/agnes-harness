import { describe, expect, it, vi } from 'vitest'
import { createRunnerSupervisor } from '../src/runner/supervisor.js'
import { createFakeClient } from '../testkit/index.js'

function instance(name: string, order: string[]) {
  const client = createFakeClient()
  const runner = {
    start: vi.fn(async () => {
      order.push(`${name}:start`)
    }),
    stopIntake: vi.fn(() => {
      order.push(`${name}:stopIntake`)
    }),
    stop: vi.fn(async () => {
      order.push(`${name}:stop`)
    }),
  }
  return { client, runner }
}

describe('Channel SDK terminal recovery', () => {
  it('stops the old runner before constructing a fresh client and never duplicates the active runner', async () => {
    const order: string[] = []
    const first = instance('first', order)
    const second = instance('second', order)
    const create = vi.fn(async () => {
      order.push('create')
      return create.mock.calls.length === 1 ? first : second
    })
    const supervisor = createRunnerSupervisor(create, { warn: vi.fn() }, { wait: async () => undefined })
    await supervisor.start()

    first.client.emit('closed', { reason: 'eof' })
    first.client.emit('closed', { reason: 'eof' })
    await vi.waitFor(() => expect(second.runner.start).toHaveBeenCalledOnce())
    expect(order).toEqual([
      'create',
      'first:start',
      'first:stopIntake',
      'first:stop',
      'create',
      'second:start',
    ])
    expect(first.runner.stop).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledTimes(2)

    await supervisor.stop({ drainMs: 50 })
    second.client.emit('closed', { reason: 'closed' })
    expect(create).toHaveBeenCalledTimes(2)
    expect(second.runner.stop).toHaveBeenCalledOnce()
  })

  it('retries a failed fresh construction and cancels recovery when shutdown starts', async () => {
    const order: string[] = []
    const first = instance('first', order)
    const second = instance('second', order)
    const warn = vi.fn()
    let attempt = 0
    const create = vi.fn(async () => {
      attempt++
      if (attempt === 2) throw new Error('temporary daemon failure')
      return attempt === 1 ? first : second
    })
    const supervisor = createRunnerSupervisor(create, { warn }, { wait: async () => undefined })
    await supervisor.start()
    first.client.emit('closed', { reason: 'eof' })
    await vi.waitFor(() => expect(second.runner.start).toHaveBeenCalledOnce())
    expect(create).toHaveBeenCalledTimes(3)
    expect(warn).toHaveBeenCalledOnce()
    await supervisor.stop()
  })

  it.each([false, true])(
    'waits for in-flight construction and confirms its cleanup (failure=%s)',
    async (failure) => {
      const order: string[] = []
      const late = instance('late', order)
      if (failure) late.runner.stop.mockRejectedValue(new Error('uncertain late cleanup'))
      let finishConstruction: ((value: typeof late) => void) | undefined
      const create = vi.fn(() => new Promise<typeof late>((resolve) => (finishConstruction = resolve)))
      const supervisor = createRunnerSupervisor(create, { warn: vi.fn() })
      const start = supervisor.start()
      const stop = supervisor.stop()
      let stopped = false
      void stop.then(
        () => (stopped = true),
        () => {},
      )
      await Promise.resolve()
      expect(stopped).toBe(false)

      finishConstruction?.(late)
      if (failure) {
        await Promise.all([
          expect(start).rejects.toThrow('shutdown could not be confirmed'),
          expect(stop).rejects.toThrow('shutdown could not be confirmed'),
        ])
        expect(stopped).toBe(false)
      } else {
        await Promise.all([start, stop])
        expect(stopped).toBe(true)
      }
      expect(late.runner.start).not.toHaveBeenCalled()
      expect(late.runner.stop).toHaveBeenCalledOnce()
    },
  )

  it('does not rebuild while a terminal runner is still starting', async () => {
    const order: string[] = []
    const first = instance('first', order)
    const second = instance('second', order)
    let finishStart: (() => void) | undefined
    first.runner.start.mockImplementationOnce(() => new Promise<void>((resolve) => (finishStart = resolve)))
    const create = vi.fn(async () => (create.mock.calls.length === 1 ? first : second))
    const supervisor = createRunnerSupervisor(create, { warn: vi.fn() }, { wait: async () => undefined })
    const start = supervisor.start()
    await vi.waitFor(() => expect(first.runner.start).toHaveBeenCalledOnce())
    first.client.emit('closed', { reason: 'eof' })
    await Promise.resolve()
    expect(create).toHaveBeenCalledTimes(1)

    finishStart?.()
    await expect(start).rejects.toThrow('closed during startup')
    await vi.waitFor(() => expect(second.runner.start).toHaveBeenCalledOnce())
    expect(order.indexOf('first:stop')).toBeLessThan(order.indexOf('second:start'))
    await supervisor.stop()
  })

  it('preserves auth-expired without retiring or rebuilding when SDK closes during startup', async () => {
    const order: string[] = []
    let channelState: 'reconnecting' | 'auth-expired' | 'stopped' = 'reconnecting'
    let finishStart: (() => void) | undefined
    const firstClient = createFakeClient()
    const first = {
      client: firstClient,
      runner: {
        start: vi.fn(() => new Promise<void>((resolve) => (finishStart = resolve))),
        stopIntake: vi.fn(() => {
          order.push('first:stopIntake')
        }),
        stop: vi.fn(async () => {
          channelState = 'stopped'
          order.push('first:stop')
        }),
        status: () => ({
          channel: channelState,
          daemon: 'closed' as const,
          sessions: 0,
          degraded: [],
        }),
      },
    }
    const second = instance('second', order)
    const create = vi.fn(async () => (create.mock.calls.length === 1 ? first : second))
    const supervisor = createRunnerSupervisor(create, { warn: vi.fn() }, { wait: async () => undefined })

    const start = supervisor.start()
    await vi.waitFor(() => expect(first.runner.start).toHaveBeenCalledOnce())

    // SDK closes BEFORE adapter transitions runner to auth-expired.
    firstClient.emit('closed', { reason: 'eof' })
    await Promise.resolve()

    // Adapter now reports auth-expired and start() settles without retrying.
    channelState = 'auth-expired'
    finishStart?.()
    await expect(start).resolves.toBeUndefined()

    // Let any scheduled recovery microtasks run.
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(channelState).toBe('auth-expired')
    expect(first.runner.stop).not.toHaveBeenCalled()
    expect(create).toHaveBeenCalledTimes(1)
    expect(second.runner.start).not.toHaveBeenCalled()

    // Explicit shutdown still retires the auth-expired runner cleanly.
    await supervisor.stop()
    expect(first.runner.stop).toHaveBeenCalledOnce()
  })
})

it.each(['recovery', 'shutdown'] as const)(
  'refuses replacement and shutdown confirmation after uncertain cleanup (%s)',
  async (trigger) => {
    const order: string[] = []
    const first = instance('first', order),
      second = instance('second', order)
    first.runner.stop.mockImplementation(async () => {
      order.push('first:stop')
      throw new Error('uncertain platform cleanup')
    })
    const create = vi.fn(async () => (create.mock.calls.length === 1 ? first : second))
    const supervisor = createRunnerSupervisor(create, { warn: vi.fn() }, { wait: async () => undefined })
    await supervisor.start()
    if (trigger === 'recovery') {
      first.client.emit('closed', { reason: 'eof' })
      await vi.waitFor(() => expect(order).toContain('first:stop'))
      await expect(supervisor.start()).rejects.toThrow('shutdown could not be confirmed')
    }
    await expect(supervisor.stop()).rejects.toThrow('shutdown could not be confirmed')
    expect(order).not.toContain('second:start')
  },
)
