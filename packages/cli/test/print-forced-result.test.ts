// A forced exit (a second signal, or shutdown past its grace) still leaves the machine-mode result
// line a wrapper reads, through the real main() -> signal ladder -> runPrint path.
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { createTestHost } from '@agnes/host/testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { type MainIO, main } from '../src/bin.js'
import { slowProvider, TEST_LOCK } from './boot-host.js'

const tmp: string[] = []
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true })
})

it.each(['json', 'stream-json'])(
  'a second signal during a %s run writes one aborted result line, last',
  async (mode) => {
    const dir = mkdtempSync(join(tmpdir(), 'agnes-forced-result-'))
    tmp.push(dir)
    const stdout = Object.assign(new PassThrough(), { isTTY: false })
    let out = ''
    stdout.on('data', (b: Buffer) => {
      out += String(b)
    })
    const signals = new EventEmitter()
    const exits: number[] = []
    let inferring = false
    const io: MainIO = {
      env: { AGH_HOME: dir },
      stdin: Object.assign(new PassThrough(), { isTTY: true }),
      stdout,
      stderr: Object.assign(new PassThrough(), { isTTY: false }),
      cwd: dir,
      agnesVersion: '9.9.9',
      exit: (c) => exits.push(c),
      signals,
    }
    const run = main(['-p', 'x', '--mode', mode], io, {
      lock: TEST_LOCK,
      createHostImpl: async () =>
        (
          await createTestHost({
            dataDir: dir,
            provider: slowProvider(5_000, () => {
              inferring = true
            }),
          })
        ).host,
    })
    await vi.waitFor(() => expect(inferring).toBe(true), { timeout: 10_000 })
    signals.emit('SIGTERM')
    signals.emit('SIGTERM')
    expect(exits[0]).toBe(143)
    const lines = () =>
      out
        .trimEnd()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    const results = () => lines().filter((line) => line.v === 'agnes-cli-result/v1')
    expect(results()).toEqual([
      {
        v: 'agnes-cli-result/v1',
        reason: 'aborted',
        exitCode: 143,
        sessionId: expect.any(String),
        lastSeq: expect.any(Number),
      },
    ])
    await run
    // The cancelled run finishing afterwards, its turn/end included, writes nothing after that line.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(results()).toHaveLength(1)
    expect(lines().at(-1)?.v).toBe('agnes-cli-result/v1')
  },
  30_000,
)
