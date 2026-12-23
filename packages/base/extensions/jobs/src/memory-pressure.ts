import { readFileSync } from 'node:fs'
import type { ShellJobs } from './registry.js'

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return undefined
  }
}

/** Observe cgroup v2 `oom_kill` events for the harness's own bounded container cgroup. */
export function memorySource(read: (file: string) => string | undefined = readText) {
  const group = /^0::(\/[^\r\n]*)$/m.exec(read('/proc/self/cgroup') ?? '')?.[1]
  if (!group || group.split('/').includes('..')) return
  const root = group === '/' ? '/sys/fs/cgroup' : `/sys/fs/cgroup${group}`
  const limit = Number(read(`${root}/memory.max`))
  if (!Number.isSafeInteger(limit) || limit <= 0) return
  return {
    limit,
    read() {
      const text = read(`${root}/memory.events`)
      const count = Number(/^oom_kill[ \t]+(\d+)$/m.exec(text ?? '')?.[1])
      return Number.isSafeInteger(count) ? count : undefined
    },
  }
}

export class MemoryPressure {
  private last: number | undefined
  private pending = 0
  private reported = 0

  constructor(private readonly source: ReturnType<typeof memorySource>) {
    this.last = source?.read()
  }

  sample(): boolean {
    const count = this.source?.read()
    if (count === undefined) return false
    const increase = count - (this.last ?? count)
    this.last = count
    if (increase <= 0) return false
    this.pending += increase
    return true
  }

  notice(): string | undefined {
    if (!this.source) return
    this.sample()
    if (!this.pending) return
    const count = this.pending
    this.pending = 0
    this.reported += count
    const mib = Math.round(this.source.limit / 2 ** 20)
    return `[Harness cgroup: ${count} new OOM kill(s), ${this.reported} observed this session, ${mib} MiB memory limit. Check progress and memory use before retrying.]`
  }

  watch(waitMs: number): { promise: Promise<'oom'>; stop(): void } | undefined {
    if (!this.source || waitMs <= 5000) return
    let interval: ReturnType<typeof setInterval> | undefined
    let grace: ReturnType<typeof setTimeout> | undefined
    let resolveWake: ((v: 'oom') => void) | undefined
    const promise = new Promise<'oom'>((resolve) => {
      resolveWake = resolve
    })
    interval = setInterval(() => {
      if (!this.sample()) return
      clearInterval(interval)
      interval = undefined
      grace = setTimeout(() => resolveWake?.('oom'), 5000)
      grace.unref?.()
    }, 1000)
    interval.unref?.()
    return {
      promise,
      stop() {
        if (interval) clearInterval(interval)
        if (grace) clearTimeout(grace)
      },
    }
  }
}

const byRegistry = new WeakMap<ShellJobs, Map<string, MemoryPressure>>()

export function memoryPressureFor(jobs: ShellJobs, ownerKey: string): MemoryPressure {
  let map = byRegistry.get(jobs)
  if (!map) {
    map = new Map()
    byRegistry.set(jobs, map)
  }
  let tracker = map.get(ownerKey)
  if (!tracker) {
    tracker = new MemoryPressure(memorySource())
    map.set(ownerKey, tracker)
  }
  return tracker
}

export function clearMemoryPressure(jobs: ShellJobs, ownerKey: string): void {
  byRegistry.get(jobs)?.delete(ownerKey)
}
