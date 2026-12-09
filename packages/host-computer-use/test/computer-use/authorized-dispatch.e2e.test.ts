import { channel } from 'node:diagnostics_channel'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { createFakeComputerUseSessionRuntime } from '../../src/computer-use/fake/session-runtime.js'
import {
  authorizedComputerUseDispatch,
  createComputerUseHostDispatchPort,
} from '../../src/computer-use/host-dispatch.js'
import { createComputerUseBackendProvider } from '../../src/computer-use/windows-driver-backend.js'

it.each(['startup', 'first capture', 'second capture'])(
  'checks workspace authority before the driver write during %s',
  async (stage) => {
    const dir = await mkdtemp(join(tmpdir(), 'agnes-driver-wire-'))
    const log = join(dir, 'driver.jsonl')
    const runtime = createFakeComputerUseSessionRuntime({
      command: process.execPath,
      args: [
        fileURLToPath(
          new URL('../../../host/test/computer-use/fixtures/fake-driver-child.mjs', import.meta.url),
        ),
      ],
      env: { AGNES_CUA_FAKE_LOG: log },
    })
    const launches = vi.fn()
    const spawned = channel('child_process')
    spawned.subscribe(launches)
    let current = true
    const signal = new AbortController().signal
    try {
      const dispatch = authorizedComputerUseDispatch(createComputerUseHostDispatchPort())
      const outcome = await dispatch(
        {
          name: 'computer_use',
          args: { action: 'capture' },
          context: {} as never,
          attempt: 1,
          async invoke() {
            if (stage === 'startup') current = false
            const driver = await runtime.open({ key: 'fixture', lane: 'main' }, signal)
            const call = () =>
              driver.call(
                'capture',
                { target: 'front', generation: driver.generation },
                { timeoutMs: 1000, signal },
              )
            if (stage === 'second capture') await call()
            current = false
            await call()
            return { content: [] }
          },
        },
        async () => () => {
          if (!current) throw Error('workspace revoked')
        },
      )
      expect(outcome).toMatchObject({ phase: stage === 'second capture' ? 'may_have_sent' : 'not_sent' })
      const lines = await readFile(log, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return ''
        throw error
      })
      const events = lines
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
      if (stage === 'startup') expect(launches).not.toHaveBeenCalled()
      else expect(launches).toHaveBeenCalled()
      expect(events.filter((e) => e.event === 'tools/call')).toHaveLength(stage === 'second capture' ? 1 : 0)
    } finally {
      spawned.unsubscribe(launches)
      await runtime.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  },
)

it('cancels initialization before subsequent startup RPCs and closes the incomplete backend', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'agnes-driver-abort-'))
  const log = join(dir, 'driver.jsonl')
  const runtime = createFakeComputerUseSessionRuntime({
    command: process.execPath,
    args: [
      fileURLToPath(
        new URL('../../../host/test/computer-use/fixtures/fake-driver-child.mjs', import.meta.url),
      ),
    ],
    env: { AGNES_CUA_FAKE_LOG: log, AGNES_CUA_FAKE_MODE: 'cursor-startup' },
  })
  const provider = createComputerUseBackendProvider({
    platform: 'win32',
    driver: { executablePath: process.execPath, version: 'fixture' },
    profile: { enabled: true, appAccess: 'all' } as never,
    profileHash: 'fixture',
    artifacts: { put: vi.fn() },
    dependencies: { runtime, processIdentity: vi.fn() },
  })
  const caller = new AbortController()
  try {
    const dispatch = authorizedComputerUseDispatch(createComputerUseHostDispatchPort())
    const outcome = dispatch(
      {
        name: 'computer_use',
        args: { action: 'capture' },
        attempt: 1,
        context: { signal: caller.signal } as never,
        async invoke() {
          await provider.acquire({ key: 'fixture', lane: 'main' }, caller.signal)
          return { content: [] }
        },
      },
      async () => () => {},
    )
    await vi.waitFor(async () => expect(await readFile(log, 'utf8')).toContain('"initialize"'), {
      interval: 5,
      timeout: 5000,
    })
    caller.abort()
    expect(await outcome).toMatchObject({ phase: 'not_sent' })
    const events = (await readFile(log, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(events.map((e) => e.event)).not.toEqual(expect.arrayContaining(['notifications/initialized']))
    expect(events.filter((e) => e.event === 'tools/list' || e.event === 'tools/call')).toEqual([])
    expect(provider.status().activeSessions).toBe(0)
  } finally {
    await provider.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
