import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { createFakeComputerUseSessionRuntime } from '../../src/computer-use/fake/session-runtime.js'
import {
  authorizedComputerUseDispatch,
  createComputerUseHostDispatchPort,
} from '../../src/computer-use/host-dispatch.js'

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
      if (stage === 'startup') expect(events.filter((e) => e.event === 'initialize')).toHaveLength(0)
      expect(events.filter((e) => e.event === 'tools/call')).toHaveLength(stage === 'second capture' ? 1 : 0)
    } finally {
      await runtime.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  },
)
