import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createProvider, NullContractStore } from '@agnes/ai'
import { FakeAdapter, fakeModel, fakeRequest } from '@agnes/ai/testkit'
import type { InferenceEvent } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { RequestTraceStore } from '../src/request-traces.js'

const io = vi.hoisted(() => ({
  readdir: 0,
  stat: 0,
  firstScanAt: 0,
  singleLock: false,
  pauseScan: undefined as (() => Promise<void>) | undefined,
  unreadableCalls: new Set<string>(),
}))
vi.mock('../src/request-trace-queue.js', async (original) => {
  const queue = await original<typeof import('../src/request-trace-queue.js')>()
  return {
    queueTraceOperation<T>(...args: Parameters<typeof queue.queueTraceOperation<T>>) {
      const [dir, reconcile, action, batch] = args
      return queue.queueTraceOperation(dir, reconcile, action, io.singleLock ? undefined : batch)
    },
  }
})
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    readdir(...args: Parameters<typeof fs.readdir>) {
      if (io.readdir++ === 0) io.firstScanAt = performance.now()
      const pause = io.pauseScan
      if (pause) {
        io.pauseScan = undefined
        return pause().then(() => fs.readdir(...args))
      }
      return fs.readdir(...args)
    },
    async readFile(...args: Parameters<typeof fs.readFile>) {
      if (io.unreadableCalls.has(String(args[0]))) {
        throw Object.assign(new Error('synthetic unavailable legacy body'), { code: 'EACCES' })
      }
      return fs.readFile(...args)
    },
    stat(...args: Parameters<typeof fs.stat>) {
      io.stat++
      return fs.stat(...args)
    },
  }
})

const request = {
  kind: 'inference' as const,
  sessionKey: 'seed',
  slot: 'primary' as const,
  route: 'demo',
  model: 'demo',
  contractId: null,
  derivedHash: 'a'.repeat(64),
  system: 'synthetic',
  tools: [],
  messages: [],
}
const wire = { system: 'synthetic', tools: [], messages: [] }
const directory = (root: string) =>
  join(root, 'model-requests', createHash('sha256').update('synthetic').digest('hex'))

it('keeps warm capture and history available without rereading unchanged legacy bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-trace-history-'))
  try {
    const store = new RequestTraceStore(root, 'synthetic')
    const seed = await store.begin(request)
    await seed.finish()
    const dir = directory(root)
    const row = JSON.parse(await readFile(join(dir, `${seed.id}.call.json`), 'utf8'))
    const messages = [{ role: 'user', content: [{ type: 'text', text: 'fixture '.repeat(24_000) }] }]
    const legacyFiles = new Set<string>()
    for (let i = 0; i < 255; i++) {
      const id = randomUUID()
      const file = join(dir, `${id}.call.json`)
      await writeFile(
        file,
        JSON.stringify({
          ...row,
          id,
          messages,
          sessionHash: createHash('sha256')
            .update(`session-${i % 8}`)
            .digest('hex'),
          attempts: row.attempts.map((attempt: object) => ({ ...attempt, parentCallId: id })),
        }),
      )
      legacyFiles.add(file)
    }
    const reader = new RequestTraceStore(root, 'synthetic', {
      callBytes: 2 * 1024 * 1024,
      totalBytes: 64 * 1024 * 1024,
      calls: 258,
      ttlMs: 7 * 24 * 60 * 60 * 1000,
    })
    const { calls } = await reader.get('session-0')
    expect(calls).toHaveLength(32)
    io.unreadableCalls = legacyFiles
    const handle = await reader.begin({ ...request, sessionKey: 'new-session' })
    await handle.wire(wire)
    await handle.finish()
    const full = await reader.begin({ ...request, sessionKey: 'full-session' })
    const attempt = {
      attemptId: randomUUID(),
      index: 0,
      adapter: { id: 'synthetic', version: null, api: 'synthetic', endpoint: null },
    }
    await full.attempt?.({ ...attempt, status: 'not-sent' })
    await full.wire(wire, attempt.attemptId)
    await full.attempt?.({ ...attempt, status: 'completed' })
    await full.finish()
    expect((await reader.get('new-session', handle.id)).snapshot?.wire).toEqual(wire)
    expect((await reader.get('session-0')).calls).toEqual(calls)
  } finally {
    io.unreadableCalls.clear()
    await rm(root, { recursive: true, force: true })
  }
}, 60_000)

it.each([
  {
    name: 'shares a lock for two waiting writes and defers the third',
    queued: ['first', 'second', 'third'],
    elapsed: 0,
    persisted: ['first', 'second'],
  },
  {
    name: 'counts reconciliation toward the 5 ms window',
    queued: ['first', 'second'],
    elapsed: 5,
    persisted: ['first'],
  },
  {
    name: 'reconciles a write queued after the current lock was acquired',
    queued: ['first'],
    elapsed: 0,
    persisted: ['first'],
  },
])('$name', async ({ queued, elapsed, persisted }) => {
  const root = await mkdtemp(join(tmpdir(), 'agh-trace-queue-cutoff-'))
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  const dir = directory(root)
  const modelsOnDisk = async () =>
    new Set(
      await Promise.all(
        (await readdir(dir))
          .filter((name) => name.endsWith('.call.json'))
          .map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')).params.model),
      ),
    )
  const releases: (() => void)[] = []
  const pauseNextScan = () => {
    const held = new Promise<void>((resolve) => releases.push(resolve))
    return new Promise<void>((resolve) => {
      io.pauseScan = () => {
        resolve()
        return held
      }
    })
  }
  const store = new RequestTraceStore(root, 'synthetic')
  const idleScan = pauseNextScan()
  const first = store.begin({ ...request, model: 'idle' })
  const waiting = queued.map((model) => store.begin({ ...request, model }))
  const outcomes = Promise.all([first, ...waiting])
  const drained = Promise.allSettled([outcomes])
  let late: ReturnType<typeof store.begin> | undefined
  try {
    await idleScan
    const batchScan = pauseNextScan()
    clock.mockReturnValue(10)
    releases[0]?.()
    await batchScan
    expect(await modelsOnDisk()).toEqual(new Set(['idle']))
    await first
    late = store.begin({ ...request, model: 'late' })
    clock.mockReturnValue(10 + elapsed)
    const nextScan = pauseNextScan()
    releases[1]?.()
    await nextScan
    expect(await modelsOnDisk()).toEqual(new Set(['idle', ...persisted]))
    releases[2]?.()
    const handles = [...(await outcomes), await late]
    expect((await store.get('seed')).calls?.map(({ id }) => id).sort()).toEqual(
      handles.map(({ id }) => id).sort(),
    )
  } finally {
    io.pauseScan = undefined
    for (const release of releases) release()
    await Promise.allSettled([drained, late])
    await store.get('seed').catch(() => undefined)
    clock.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('lets inference finish after the 250 ms observation deadline while a queued capture recovers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-trace-queue-timeout-'))
  const store = new RequestTraceStore(root, 'synthetic')
  let release = () => {}
  let blocker: ReturnType<typeof store.begin> | undefined
  let lateCapture: ReturnType<typeof store.begin> | undefined
  let inference: Promise<void> | undefined
  try {
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const scanning = new Promise<void>((resolve) => {
      entered = resolve
    })
    io.pauseScan = () => {
      entered()
      return held
    }
    blocker = store.begin(request)
    await scanning
    const adapter = new FakeAdapter({
      id: 'synthetic',
      routes: [{ route: 'demo', api: 'custom', baseUrl: 'https://invalid.test', credentialRef: 'fixture' }],
      models: { demo: [fakeModel({ id: 'demo', route: 'demo' })] },
    })
    let beginCapture!: () => void
    const captureStarted = new Promise<void>((resolve) => {
      beginCapture = resolve
    })
    let finishCapture!: () => void
    const captureFinished = new Promise<void>((resolve) => {
      finishCapture = resolve
    })
    const provider = createProvider({
      adapters: [adapter],
      routes: { primary: { route: 'demo', model: 'demo' } },
      contract: new NullContractStore(),
      secrets: () => 'synthetic',
      clock: Date.now,
      trace: {
        async begin(body, adapter) {
          lateCapture = store.begin(body, adapter)
          beginCapture()
          const handle = await lateCapture
          return {
            ...handle,
            async finish() {
              await handle.finish()
              finishCapture()
            },
          }
        },
      },
    })
    const input = fakeRequest({ route: 'demo', model: 'demo', sessionKey: 'observer' })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const stream = provider.infer(input, { signal: new AbortController().signal, toolNames: [] })
    const events: InferenceEvent[] = []
    const collect = async () => {
      for await (const event of stream) events.push(event)
    }
    inference = collect()
    await captureStarted
    await vi.advanceTimersByTimeAsync(249)
    expect(events).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    await inference
    release()
    await captureFinished
    const [call] = (await store.get('observer')).calls ?? []
    expect((await store.get('observer', call?.id)).snapshot).toMatchObject({
      capture: 'logical-request',
      response: {},
      wire: null,
    })
  } finally {
    io.pauseScan = undefined
    release()
    await Promise.allSettled([blocker, lateCapture, inference])
    vi.useRealTimers()
    await store.get('observer').catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
})

it.skipIf(process.env.AGH_TRACE_QUEUE_BENCH !== '1')(
  'reports retained-directory capture latency and I/O across serial and concurrent stages',
  async () => {
    type Metrics = {
      readdir: number[]
      stat: number[]
      scanWait: number[]
      first: number[]
      latency: number[]
    }
    const percentile = (values: number[], fraction: number) => {
      const value = [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1] ?? Number.NaN
      return Number(value.toFixed(3))
    }
    for (const retained of [0, 32, 256]) {
      const results = new Map<string, Metrics>()
      const cases = [
        { mode: 'serial', reuse: false },
        { mode: 'serial', reuse: true },
        { mode: 'concurrent', reuse: false },
        { mode: 'concurrent', reuse: true },
      ]
      for (let sample = 0; sample < 16; sample++) {
        // Rotate the cases to compare both paths under the same local scheduling load.
        const offset = sample % cases.length
        for (const { mode, reuse } of [...cases.slice(offset), ...cases.slice(0, offset)]) {
          const root = await mkdtemp(join(tmpdir(), 'agh-trace-bench-'))
          try {
            io.singleLock = !reuse
            const now = Date.now()
            const store = new RequestTraceStore(root, 'synthetic', undefined, () => now)
            if (retained) {
              const seed = await store.begin(request)
              const dir = directory(root)
              const row = JSON.parse(await readFile(join(dir, `${seed.id}.call.json`), 'utf8'))
              for (let index = 1; index < retained; index++) {
                const id = randomUUID()
                await writeFile(
                  join(dir, `${id}.call.json`),
                  JSON.stringify({
                    ...row,
                    id,
                    createdAt: new Date(now - index).toISOString(),
                    sessionHash: createHash('sha256')
                      .update(`seed-${index % 8}`)
                      .digest('hex'),
                    attempts: row.attempts.map((attempt: object) => ({ ...attempt, parentCallId: id })),
                  }),
                )
              }
            }
            await store.get('seed')
            const stage = async <T>(name: string, work: (() => Promise<T>)[]): Promise<T[]> => {
              const key = `${mode}/${name}/${reuse ? 'batched' : 'one-per-lock'}`
              const metrics = results.get(key) ?? {
                readdir: [],
                stat: [],
                scanWait: [],
                first: [],
                latency: [],
              }
              results.set(key, metrics)
              io.readdir = 0
              io.stat = 0
              const started = performance.now()
              const measure = async (action: () => Promise<T>, index: number) => {
                const start = performance.now()
                const value = await action()
                const latency = performance.now() - start
                metrics.latency.push(latency)
                if (index === 0) metrics.first.push(latency)
                return value
              }
              const values = []
              if (mode === 'concurrent') values.push(...(await Promise.all(work.map(measure))))
              else for (const [index, action] of work.entries()) values.push(await measure(action, index))
              metrics.readdir.push(io.readdir)
              metrics.stat.push(io.stat)
              metrics.scanWait.push(io.firstScanAt - started)
              return values
            }
            const handles = await stage(
              'begin',
              Array.from(
                { length: 12 },
                (_, index) => () => store.begin({ ...request, sessionKey: `new-${index}` }),
              ),
            )
            await stage(
              'wire',
              handles.map((handle) => () => handle.wire(wire)),
            )
            await stage(
              'finish',
              handles.map((handle) => () => handle.finish()),
            )
            expect((await store.get('new-0', handles[0]?.id)).snapshot?.wire).toEqual(wire)
          } finally {
            io.singleLock = false
            await rm(root, { recursive: true, force: true })
          }
        }
      }
      for (const [stage, metrics] of results) {
        console.info(
          JSON.stringify({
            retained,
            stage,
            readdir: percentile(metrics.readdir, 0.5),
            stat: percentile(metrics.stat, 0.5),
            scanWaitMs: percentile(metrics.scanWait, 0.5),
            firstMs: percentile(metrics.first, 0.5),
            p50Ms: percentile(metrics.latency, 0.5),
            p95Ms: percentile(metrics.latency, 0.95),
            p99Ms: percentile(metrics.latency, 0.99),
            maxMs: Math.max(...metrics.latency),
            crossed250ms: metrics.latency.filter((ms) => ms >= 250).length,
          }),
        )
      }
    }
  },
  60_000,
)
