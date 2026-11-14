// Opt-in benchmark preload. Output lives outside Observer's private root and never uses product IPC.
import { appendFileSync, createWriteStream } from 'node:fs'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { RawRecords } from './methodology.js'
import { installWriteProbe } from './writes.js'

const directory = process.env.AGH_BENCH_PROBE_DIR
const token = process.env.AGH_BENCH_PROBE_TOKEN
if (directory && token && /^[a-zA-Z0-9-]{1,80}$/.test(token)) {
  const file = join(directory, `${process.pid}-${token}.jsonl`)
  const output = createWriteStream(file, { flags: 'wx', mode: 0o600, highWaterMark: 64 * 1024 })
  const raw = new RawRecords(output)
  const writes = process.env.AGH_BENCH_WRITE_ROOT
    ? installWriteProbe(process.env.AGH_BENCH_WRITE_ROOT)
    : undefined
  const loop = monitorEventLoopDelay({ resolution: 1 })
  loop.enable()
  const started = performance.now()
  const generation = `${process.pid}:${token}:${process.hrtime.bigint()}`
  let tick = 0,
    ending = false,
    pending = false,
    lostRecords = 0,
    finalWritten = false
  function record(kind: string) {
    const cpu = process.cpuUsage(),
      memory = process.memoryUsage()
    return {
      kind,
      pid: process.pid,
      ppid: process.ppid,
      generation,
      tick: tick++,
      elapsedMs: performance.now() - started,
      cpuUs: cpu.user + cpu.system,
      rssBytes: memory.rss,
      heapBytes: memory.heapUsed,
      eventLoop: {
        resolutionMs: 1,
        count: String(loop.count),
        p99Ns: loop.count ? loop.percentile(99) : null,
        minNs: loop.count ? loop.min : null,
        maxNs: loop.count ? loop.max : null,
        percentilesNs: Object.fromEntries(loop.percentiles),
        rawHistogramCoverage: 'unverified',
      },
      writes: writes?.snapshot() ?? null,
      lostRecords,
      cadenceMs: 100,
      probeCost: 'included; matched uninstrumented control required',
    }
  }
  async function sample(kind: string) {
    if (pending) {
      lostRecords++
      return
    }
    pending = true
    try {
      await raw.write(record(kind))
      if (kind === 'final') finalWritten = true
    } catch {
      lostRecords++
    } finally {
      pending = false
    }
  }
  const timer = setInterval(() => {
    void sample('sample')
  }, 100)
  timer.unref()
  void sample('start')
  process.once('beforeExit', async () => {
    ending = true
    clearInterval(timer)
    loop.disable()
    if (pending) {
      lostRecords++
      return
    }
    await sample('final')
    output.end()
  })
  process.once('exit', () => {
    if (finalWritten) return
    // Signals/forced exits can bypass async drain. Preserve the observation and invalidate coverage.
    lostRecords++
    try {
      appendFileSync(
        file,
        `${JSON.stringify({ ...record('exit-undrained'), ending, lostRecords, coverage: 'unverified' })}\n`,
        { mode: 0o600 },
      )
    } catch {
      /* Missing output is an unverified generation. */
    }
  })
}
