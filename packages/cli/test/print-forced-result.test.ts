/// <reference lib="es2024.promise" />
// A forced exit (a second signal, or shutdown past its grace) still leaves the machine-mode result
// line a wrapper reads, through the real main() -> signal ladder -> runPrint path.
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { createTestHost } from '@agnes/host/testkit'
import { createClient, memoryJournal } from '@agnes/sdk'
import { afterEach, expect, it, vi } from 'vitest'
import { type MainIO, main } from '../src/bin.js'
import { slowProvider, TEST_LOCK } from './boot-host.js'
import { FAKE_SESSION_ID, scriptedEndpoint } from './fake-endpoint.js'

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
    await vi.waitFor(() => expect(exits).toEqual([143]))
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
    expect(await run).toBe(143)
    // The cancelled run finishing afterwards, its turn/end included, writes nothing after that line.
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(exits).toEqual([143])
    expect(results()).toHaveLength(1)
    expect(lines().at(-1)?.v).toBe('agnes-cli-result/v1')
  },
  30_000,
)

function connectedRun(
  ep: ReturnType<typeof scriptedEndpoint>,
  stdout: MainIO['stdout'],
  flags: string[] = [],
) {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-result-race-'))
  tmp.push(dir)
  const signals = new EventEmitter()
  const exits: number[] = []
  const stderr = new PassThrough()
  let diagnostics = ''
  stderr.on('data', (bytes: Buffer) => {
    diagnostics += bytes.toString()
  })
  const boot = {
    cwd: dir,
    createClientImpl: () =>
      createClient({ transport: { kind: 'inproc', endpoint: ep }, journal: memoryJournal() }),
  }
  const result = main(
    ['-p', 'q', '--mode=stream-json', '--connect', 'unix:///test', ...flags],
    {
      env: { AGH_HOME: dir },
      stdin: Object.assign(new PassThrough(), { isTTY: true }),
      stdout,
      stderr,
      cwd: dir,
      agnesVersion: '9.9.9',
      exit: (value) => exits.push(value),
      signals,
    },
    boot,
  )
  return { result, exits, signals, diagnostics: () => diagnostics }
}

it.each(['terminal frame', 'client close', 'detach', 'resumed prompt'] as const)(
  'keeps stdout, main and the single exit callback consistent when signalled during %s',
  async (stage) => {
    const resumed = stage === 'resumed prompt'
    const ep = scriptedEndpoint(resumed ? { history: 'previous answer' } : {})
    const held = Promise.withResolvers<void>()
    const signalAt = Promise.withResolvers<void>()
    if (stage === 'client close') {
      const close = ep.close.bind(ep)
      vi.spyOn(ep, 'close').mockImplementationOnce(async () => {
        signalAt.resolve()
        await held.promise
        await close()
      })
    } else if (stage !== 'terminal frame') {
      ep.on(resumed ? 'session/prompt' : '_agnes/v1/session.detach', async () => {
        signalAt.resolve()
        await held.promise
        return resumed ? { stopReason: 'cancelled' } : {}
      })
    }
    const stdout = new PassThrough()
    const rows: Array<{ v?: string; event?: { seq: number } }> = []
    stdout.on('data', (bytes: Buffer) => {
      for (const line of bytes.toString().trimEnd().split('\n')) {
        const row = JSON.parse(line)
        rows.push(row)
        if (stage === 'terminal frame' && row.v === 'agnes-cli-result/v1') signalAt.resolve()
      }
    })
    const flags = resumed
      ? ['--resume', FAKE_SESSION_ID]
      : stage === 'detach'
        ? ['--keep-background-jobs']
        : []
    const run = connectedRun(ep, stdout, flags)
    try {
      await signalAt.promise
      run.signals.emit('SIGTERM')
      run.signals.emit('SIGTERM')
      const code = stage === 'terminal frame' || stage === 'client close' ? 0 : 143
      expect(await run.result).toBe(code)
      expect(run.exits).toEqual([code])
      expect(rows.slice(0, -1).map((row) => row.event?.seq)).toEqual(resumed ? [] : [1, 2, 3])
      expect(rows.at(-1)).toMatchObject({
        v: 'agnes-cli-result/v1',
        sessionId: FAKE_SESSION_ID,
        reason: code === 0 ? 'completed' : 'aborted',
        exitCode: code,
        lastSeq: 3,
      })
    } finally {
      held.resolve()
    }
  },
)

it('bounds the entire forced drain when a reader accepts one byte every 100 ms', async () => {
  vi.useFakeTimers()
  const handle = { writeQueueSize: 1000 }
  const writing = Promise.withResolvers<void>()
  const frames: string[] = []
  const stdout = Object.assign(
    new Writable({
      write(bytes, _encoding, done) {
        frames.push(bytes.toString())
        if (frames.length === 1) {
          writing.resolve()
          setTimeout(done, 175)
        }
      },
    }),
    { _handle: handle },
  )
  const reader = setInterval(() => {
    handle.writeQueueSize--
  }, 100)
  try {
    const run = connectedRun(scriptedEndpoint(), stdout)
    await writing.promise
    run.signals.emit('SIGTERM')
    run.signals.emit('SIGTERM')
    await vi.advanceTimersByTimeAsync(249)
    expect(
      frames.map((line) => {
        const row = JSON.parse(line)
        return row.event?.type ?? row.v
      }),
    ).toEqual(['turn/start', 'agnes-cli-result/v1'])
    expect(handle.writeQueueSize).toBe(998)
    expect(run.exits).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(run.exits).toEqual([143])
    expect(await run.result).toBe(143)
    expect(run.diagnostics()).toContain('Output is incomplete')
  } finally {
    clearInterval(reader)
    vi.useRealTimers()
  }
})
