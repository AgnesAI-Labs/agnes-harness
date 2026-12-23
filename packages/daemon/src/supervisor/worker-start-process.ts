import { type ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import type { Writable } from 'node:stream'
import type { WorkerGeneration } from '@agnes/protocol'
import {
  type ResourceWorkerAcquireOptions,
  type ResourceWorkerBootstrapConfiguration,
  resourceWorkerEnvironment,
} from '@agnes/resource-control-daemon'
import { windowsProcessStartTimeSync, withNodeMemoryFlags } from '@agnes/system-node'
import type { DaemonConfig } from './config.js'
import type { CompositeRuntimeDelivery } from './publication/composite-runtime-delivery.js'
import { workerSpawnOptions } from './worker-process-exit.js'
import { type McpWorkerSlot, mcpWorkerArgs } from './worker-resource-status.js'

export function spawnWorkerProcess(
  o: {
    config: DaemonConfig
    workerEntry: string
    spawn?: typeof nodeSpawn
    execPath?: string
    execArgv?: readonly string[]
    resourceBootstrap?: ResourceWorkerBootstrapConfiguration
    runtimeDelivery?: CompositeRuntimeDelivery
  },
  {
    slot,
    opts,
    profileFile,
  }: {
    slot: McpWorkerSlot & { token: string; sessionKey: string; generation: WorkerGeneration }
    opts: ResourceWorkerAcquireOptions & { kind?: 'session' | 'service'; cwd?: string }
    profileFile: string
  },
): ChildProcess {
  const { sessionKey: workerKey, token, generation } = slot
  const supervisorStartId = o.config.workersSocketPath.startsWith('\\\\.\\pipe\\')
    ? windowsProcessStartTimeSync(process.pid)
    : undefined
  if (supervisorStartId === null) throw new Error('Supervisor process identity unavailable')
  return (o.spawn ?? nodeSpawn)(
    o.execPath ?? process.execPath,
    [...withNodeMemoryFlags(o.execArgv), ...mcpWorkerArgs(o.workerEntry, slot)],
    workerSpawnOptions(o, {
      ...process.env,
      ...(o.config.home !== undefined ? { AGH_HOME: o.config.home } : {}),
      AGNES_WORKER_TOKEN: token,
      AGNES_SUPERVISOR_SOCKET: o.config.workersSocketPath,
      AGNES_SUPERVISOR_PID: supervisorStartId ? String(process.pid) : undefined,
      AGNES_SUPERVISOR_START_ID: supervisorStartId,
      AGNES_WORKER_KEY: workerKey,
      AGNES_WORKER_KIND: opts.kind ?? 'session',
      ...(workerKey === '@shared' && (opts.kind ?? 'session') === 'session'
        ? (() => {
            const boot = o.runtimeDelivery?.bootFor(generation)
            return boot ? { AGNES_RUNTIME_BOOT_SOURCE: boot.source } : {}
          })()
        : {}),
      ...resourceWorkerEnvironment(opts, o.resourceBootstrap),
      AGNES_WORKER_GENERATION: String(generation),
      AGNES_GATE_FD: '3',
      AGNES_PROFILE_FILE: profileFile,
      // The shared business worker multiplexes unrelated workspaces. Explicitly clear an
      // inherited value so its process-wide Host cannot be pinned to the first session cwd.
      AGNES_WORKER_ROOT: opts.kind === 'service' && opts.cwd ? opts.cwd : undefined,
    }),
  )
}

export function releaseWorkerStartGate(child: ChildProcess): void {
  // `.end()` right after the write, not left open: worker/main.ts's gate is an
  // `fs.createReadStream` on this pipe's other end, and a raw-fd read stream keeps a read
  // pending until it sees EOF - as long as this side stays open, that pending read outlives
  // `.once('data', ...)`'s listener removal and blocks the worker's own `process.exit()` from
  // ever completing (reverse-verified with a standalone probe: an unclosed gate pipe hangs a
  // real child process's exit indefinitely; closing this end after the write lets it exit
  // immediately). One write is this gate's whole contract, so there is nothing else to send.
  const gate = child.stdio[3] as Writable | null | undefined
  // A worker that exits before reading the gate resets the pipe on Linux (ECONNRESET). Its
  // exit is handled on its own; unheard, the stream error would crash the daemon.
  gate?.on('error', () => undefined).end('start\n')
}
