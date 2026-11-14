// Opt-in benchmark preload. Output lives outside Observer's private root and never uses product IPC.
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { attachControl } from './probe-control.js'
import { ProbeOutput } from './probe-output.js'
import { installWriteProbe } from './writes.js'

const directory = process.env.AGH_BENCH_PROBE_DIR
const token = process.env.AGH_BENCH_PROBE_TOKEN
if (directory && token && /^[a-zA-Z0-9-]{1,80}$/.test(token)) {
  try {
    runProbe(directory, token)
  } catch {
    /* Missing evidence invalidates the benchmark, never the product exit. */
  }
}
function runProbe(directory: string, token: string) {
  const file = join(directory, `${process.pid}-${token}.jsonl`)
  const generation = `${process.pid}:${token}:${process.hrtime.bigint()}`
  const output = new ProbeOutput(file, process.pid, generation)
  const writes = process.env.AGH_BENCH_WRITE_ROOT
    ? installWriteProbe(process.env.AGH_BENCH_WRITE_ROOT)
    : undefined
  const loop = monitorEventLoopDelay({ resolution: 1 })
  loop.enable()
  const started = performance.now()
  let tick = 0,
    ending = false
  let control: ReturnType<typeof attachControl> | undefined
  const snapshot = () => {
    const beforeMs = performance.now()
    const cpu = process.cpuUsage(),
      memory = process.memoryUsage()
    return {
      beforeMs,
      afterMs: performance.now(),
      cpuUs: cpu.user + cpu.system,
      rssBytes: memory.rss,
      heapBytes: memory.heapUsed,
    }
  }
  function record(kind: string) {
    const point = snapshot()
    return {
      kind,
      pid: process.pid,
      ppid: process.ppid,
      generation,
      tick: tick++,
      elapsedMs: performance.now() - started,
      ...point,
      controlState: control?.state(),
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
      lostRecords: 0,
      cadenceMs: 100,
      probeCost: 'included; matched uninstrumented control required',
    }
  }
  const controlPath = process.env.AGH_BENCH_CONTROL_FILE
  if (controlPath) {
    const nonce = process.env.AGH_BENCH_CONTROL_NONCE ?? ''
    const windowId = process.env.AGH_BENCH_WINDOW_ID ?? ''
    const dev = process.env.AGH_BENCH_CONTROL_DEV ?? '',
      ino = process.env.AGH_BENCH_CONTROL_INO ?? ''
    control = attachControl({
      path: controlPath,
      nonce,
      windowId,
      expected: { dev, ino },
      originalHistogram: loop,
      snapshot,
      emit(ack) {
        const row = { ...record('sample'), controlAck: ack }
        return output.write(row)
      },
    })
  }
  const sample = (kind: string) => {
    try {
      if (!output.write(record(kind))) output.invalidate()
    } catch {
      output.invalidate()
    }
  }
  const timer = setInterval(() => {
    control?.tick()
    sample('sample')
  }, 100)
  timer.unref()
  const finish = () => {
    if (ending) return
    ending = true
    clearInterval(timer)
    try {
      control?.dispose()
      loop.disable()
      if (!output.finish(record('final'))) output.invalidate()
    } catch {
      output.invalidate()
      // Still close the owned FD; failed evidence remains unpublished.
      output.finish({ pid: process.pid, generation, kind: 'final', tick, lostRecords: 1 })
    }
  }
  // beforeExit listeners may revive the loop; retain ownership until actual synchronous exit.
  process.once('exit', finish)
  sample('start')
}
