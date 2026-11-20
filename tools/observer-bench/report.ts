import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { arch, cpus, platform, release, totalmem, version } from 'node:os' // guards-allow-platform: benchmark evidence identifies the actual tested host.
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { metric } from './methodology.js'

export const protocol = Object.freeze({
  baseline: '780821a5e9f8f2ad9fbd11d1d24f6453e62fc30b',
  seed: 20261112,
  warmupTurns: 50,
  measuredTurns: 500,
  pairs: 5,
  order: 'alternating baseline/candidate pairs',
  sessions: 100,
  pairsPerSession: 500,
  sourceEvents: 100000,
  sourceEventBytes: 1024,
  sampleCadenceMs: 100,
  eventLoopResolutionMs: 1,
  acceptanceMs: 10,
  offlineTailSeconds: 60,
  catchupSeconds: 180,
  boundaryEventBytes: 4194304,
})
export const budgets = Object.freeze({
  default: {
    ttftMs: [5, 0.05],
    turnMs: [10, 0.05],
    cpuMsPerTurn: [2, 0.05],
    rssBytes: 32 * 1048576,
    heapBytes: 16 * 1048576,
    eventLoopP99IncreaseMs: 5,
    eventLoopP99AbsoluteMs: 20,
  },
  enabled: {
    ttftMs: [10, 0.1],
    turnMs: [20, 0.1],
    cpuMsPerTurn: [5, 0.1],
    rssBytes: 96 * 1048576,
    heapBytes: 64 * 1048576,
    eventLoopP99IncreaseMs: 10,
    eventLoopP99AbsoluteMs: 30,
    backgroundCpu: 0.2,
  },
  writes: {
    usagePerRevisionBytes: 16384,
    usageFixedBytes: 1048576,
    trajectorySourceMultiple: 3,
    trajectoryFixedBytes: 2097152,
    retainedRetryPayloadRewrites: 0,
    offlineTailBytesPerChannel: 1048576,
  },
})
/**
 * The Observer is off by default (§16.8). `default` enables no channel and must match the baseline
 * within noise under the `default` budgets: no Observer files, timers, events or extra processes.
 * Any enabled channel, including local-only usage recording (channel 2), uses the `enabled` column.
 */
export const scenarios = Object.freeze({
  baseline: { channels: [], budget: null, description: 'baseline revision' },
  default: { channels: [], budget: 'default', description: 'no channel enabled' },
  channel1: { channels: ['otlp'], budget: 'enabled', description: 'operator OTLP export' },
  channel2: { channels: ['usage'], budget: 'enabled', description: 'local usage recording' },
  channel3: { channels: ['trajectory'], budget: 'enabled', description: 'trajectory sharing' },
  'all-channels': {
    channels: ['otlp', 'usage', 'trajectory'],
    budget: 'enabled',
    description: 'every channel enabled',
  },
} as const)
export type ObserverBenchScenario = keyof typeof scenarios
export const gaps = [
  'actual installed Observer delivery owner, trajectory sender/spool and private continuity witness integration unavailable',
  'actual owner grant cut before first physical backlog turn and enabled workload admission unavailable',
  'durable 10ms ingestion, offline/retry/quiet-tail and 180s catch-up integration unavailable',
  'complete product descendant census, exited-generation final drain and simultaneous tree coverage not validated',
  'raw merged event-loop histogram coverage and complete native SQLite/VFS/mmap/copy write coverage unavailable',
  'same-host paired baseline release build provenance, reference machine/storage/power and full matrix not verified',
]
export function unverifiedMetrics() {
  return (
    [
      ['ttftP95', 'ms'],
      ['turnP95', 'ms'],
      ['cpuPerTurn', 'ms/turn'],
      ['backgroundCpu', 'logical CPU'],
      ['peakTreeRss', 'bytes'],
      ['peakTreeUsedHeap', 'bytes'],
      ['eventLoopP99', 'ms'],
      ['observerWrites', 'bytes'],
      ['offlineTailWrites', 'bytes'],
      ['catchup', 'seconds'],
    ] as const
  ).map(([name, unit]) => metric(name, unit, null, ['full performance evidence unavailable']))
}
export function metadata(checkout: string) {
  const directory = dirname(fileURLToPath(import.meta.url))
  const overlays = [
    join(directory, '..', 'bench-observer.ts'),
    ...readdirSync(directory)
      .filter((name) => name.endsWith('.ts') && !name.includes('.test.'))
      .sort()
      .map((name) => join(directory, name)),
  ]
  const hash = createHash('sha256')
  const files = overlays.map((file) => {
    const name = relative(join(directory, '..'), file)
    const bytes = readFileSync(file)
    hash.update(name).update('\0').update(bytes).update('\0')
    return { name, sha256: createHash('sha256').update(bytes).digest('hex') }
  })
  return {
    revision: execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 4096,
    }).trim(),
    dirty:
      execFileSync('git', ['-C', checkout, 'status', '--porcelain'], { encoding: 'utf8', maxBuffer: 1048576 })
        .length > 0,
    runtime: { version: process.version, execPath: process.execPath },
    machine: {
      platform: platform(),
      arch: arch(),
      release: release(),
      version: version(),
      cpu: cpus()[0]?.model ?? 'unknown',
      logicalCpus: cpus().length,
      totalMemoryBytes: totalmem(),
      storage: 'unverified',
      power: 'unverified',
    },
    overlay: { sha256: hash.digest('hex'), files },
  }
}
