import { describe, expect, it } from 'vitest'
import { MemoryPressure, memorySource } from '../src/memory-pressure.js'

describe('MemoryPressure', () => {
  it('detects cgroup v2 oom_kill increments and emits cumulative session notices', () => {
    let oomKills = 0
    const files: Record<string, string> = {
      '/proc/self/cgroup': '0::/docker/test\n',
      '/sys/fs/cgroup/docker/test/memory.max': String(2 * 1024 * 1024 * 1024),
    }
    const source = memorySource((file) => {
      if (file === '/sys/fs/cgroup/docker/test/memory.events') return `low 0\noom_kill ${oomKills}\n`
      return files[file]
    })
    expect(source?.limit).toBe(2 * 1024 * 1024 * 1024)
    const tracker = new MemoryPressure(source)
    expect(tracker.notice()).toBeUndefined()
    oomKills = 2
    const first = tracker.notice()
    expect(first).toContain('2 new OOM kill(s)')
    expect(first).toContain('2 observed this session')
    expect(first).toContain('2048 MiB memory limit')
    expect(tracker.notice()).toBeUndefined()
    oomKills = 3
    const second = tracker.notice()
    expect(second).toContain('1 new OOM kill(s)')
    expect(second).toContain('3 observed this session')
  })

  it('ignores malformed or unbounded cgroup specs', () => {
    expect(memorySource(() => undefined)).toBeUndefined()
    expect(
      memorySource((file) => (file === '/proc/self/cgroup' ? '0::/../escape' : String(1024 * 1024 * 1024))),
    ).toBeUndefined()
    expect(memorySource((file) => (file === '/proc/self/cgroup' ? '0::/' : 'max'))).toBeUndefined()
  })
})
