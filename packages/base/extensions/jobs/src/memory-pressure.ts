import { readFileSync } from 'node:fs'

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    return undefined
  }
}

// Restrict observation to the harness's own bounded cgroup. An ancestor would also
// count sibling workloads, and an exit status alone says nothing about memory.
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

// Based on the foreground/bounded-cgroup observations in bench_1214-fh-w3 (7a317804f).
// Only wake the waiter. The caller still owns the process and its original deadline.
export class MemoryPressure {
  private last: number | undefined
  private pending = 0
  private reported = 0

  constructor(
    readonly turn: number | undefined,
    private readonly source: ReturnType<typeof memorySource>,
  ) {
    this.last = source?.read()
  }

  sample() {
    const count = this.source?.read()
    if (count === undefined) return false
    const increase = count - (this.last ?? count)
    this.last = count
    if (increase <= 0) return false
    this.pending += increase
    return true
  }

  notice() {
    if (!this.source) return
    this.sample()
    if (!this.pending) return
    const count = this.pending
    this.pending = 0
    this.reported += count
    const mib = Math.round(this.source.limit / 2 ** 20)
    return `[Harness cgroup: ${count} new OOM kill(s), ${this.reported} observed this turn, ${mib} MiB memory limit. Affected processes unknown. Check progress and memory use before retrying.]`
  }

  watch(waitMs: number) {
    if (!this.source || waitMs <= 5000) return
    const wake = new AbortController()
    let grace: ReturnType<typeof setTimeout> | undefined
    const interval = setInterval(() => {
      if (!this.sample()) return
      clearInterval(interval)
      grace = setTimeout(() => wake.abort(), 5000)
      grace.unref?.()
    }, 1000)
    interval.unref?.()
    return {
      signal: wake.signal,
      stop() {
        clearInterval(interval)
        clearTimeout(grace)
      },
    }
  }
}
