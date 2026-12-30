import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { containerMemory } from '../src/container-memory.js'

// The cgroup files of the container this process runs in, read from a directory the test fills in.

const dirs: string[] = []
function cgroup(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-cgroup-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), text)
  }
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** The limits of a process whose own cgroup is the mount point, as in a container with its own namespace. */
const limits = (dir: string, proc = '0::/\n') =>
  containerMemory(join(cgroup({ cgroup: proc }), 'cgroup'), dir)

const EVENTS = (kills: number) => `low 0\nhigh 0\nmax 12\noom 3\noom_kill ${kills}\noom_group_kill 0\n`

describe('containerMemory', () => {
  it('reads the memory limit, the CPU quota and the kill count', () => {
    const dir = cgroup({
      'memory.max': '2147483648\n',
      'cpu.max': '100000 100000\n',
      'memory.events': EVENTS(2),
    })
    const memory = limits(dir)
    expect(memory?.limitBytes).toBe(2147483648)
    expect(memory?.cpus).toBe(1)
    expect(memory?.oomKills()).toBe(2)
  })

  it('reads the kill count again on every call', () => {
    const dir = cgroup({ 'memory.max': '8589934592\n', 'memory.events': EVENTS(0) })
    const memory = limits(dir)
    expect(memory?.oomKills()).toBe(0)
    writeFileSync(join(dir, 'memory.events'), EVENTS(5))
    expect(memory?.oomKills()).toBe(5)
  })

  it('is absent when the container has no memory limit', () => {
    expect(limits(cgroup({ 'memory.max': 'max\n', 'memory.events': EVENTS(0) }))).toBeUndefined()
  })

  it('is absent when the files cannot be read', () => {
    expect(limits(cgroup({}))).toBeUndefined()
    expect(limits(join(tmpdir(), 'agh-cgroup-none', 'missing'))).toBeUndefined()
    expect(containerMemory(join(tmpdir(), 'agh-cgroup-none', 'cgroup'), cgroup({}))).toBeUndefined()
  })

  it('is absent when the limit is not a positive number', () => {
    expect(limits(cgroup({ 'memory.max': 'lots\n' }))).toBeUndefined()
    expect(limits(cgroup({ 'memory.max': '0\n' }))).toBeUndefined()
  })

  it('leaves the CPU quota out when there is none, and keeps fractions', () => {
    const limit = { 'memory.max': '4294967296\n' }
    expect(limits(cgroup({ ...limit, 'cpu.max': 'max 100000\n' }))?.cpus).toBeUndefined()
    expect(limits(cgroup(limit))?.cpus).toBeUndefined()
    expect(limits(cgroup({ ...limit, 'cpu.max': '400000 100000\n' }))?.cpus).toBe(4)
    expect(limits(cgroup({ ...limit, 'cpu.max': '50000 100000\n' }))?.cpus).toBe(0.5)
  })

  it('counts no kills when the events file is missing or has no such line', () => {
    expect(limits(cgroup({ 'memory.max': '4294967296\n' }))?.oomKills()).toBe(0)
    expect(limits(cgroup({ 'memory.max': '4294967296\n', 'memory.events': 'low 0\n' }))?.oomKills()).toBe(0)
  })
})

describe('where the limit is set', () => {
  it('takes the lowest limit of its own cgroup and those above it, and counts its own kills', () => {
    const dir = cgroup({
      'memory.max': '8589934592\n',
      'cpu.max': '200000 100000\n',
      'memory.events': EVENTS(9),
      'pod/memory.max': '2147483648\n',
      'pod/cpu.max': '400000 100000\n',
      'pod/memory.events': EVENTS(7),
      'pod/agh/memory.max': 'max\n',
      'pod/agh/cpu.max': 'max 100000\n',
      'pod/agh/memory.events': EVENTS(1),
    })
    const memory = limits(dir, '0::/pod/agh\n')
    expect(memory).toMatchObject({ limitBytes: 2147483648, cpus: 2 })
    expect(memory?.oomKills()).toBe(1)
  })

  it('reads the mount point when the path of this process is not visible below it', () => {
    const dir = cgroup({
      'mount/memory.max': '2147483648\n',
      'mount/memory.events': EVENTS(3),
      // Next to the mount point, so a path that leaves it must not be followed.
      'other/memory.max': '1073741824\n',
      'other/memory.events': EVENTS(8),
    })
    for (const path of ['/docker/abc', '/../other']) {
      const memory = limits(join(dir, 'mount'), `0::${path}\n`)
      expect(memory?.limitBytes).toBe(2147483648)
      expect(memory?.oomKills()).toBe(3)
    }
  })

  const V1 = '12:memory:/docker/abc\n11:cpu,cpuacct:/docker/abc\n1:name=systemd:/docker/abc\n'
  const UNLIMITED = '9223372036854771712\n'

  it('reads the limits and the kill count of cgroup v1', () => {
    const dir = cgroup({
      'memory/memory.limit_in_bytes': UNLIMITED,
      'memory/docker/abc/memory.limit_in_bytes': '4294967296\n',
      'memory/docker/abc/memory.oom_control': 'oom_kill_disable 0\nunder_oom 0\noom_kill 2\n',
      'cpu,cpuacct/docker/abc/cpu.cfs_quota_us': '150000\n',
      'cpu,cpuacct/docker/abc/cpu.cfs_period_us': '100000\n',
    })
    const memory = limits(dir, V1)
    expect(memory).toMatchObject({ limitBytes: 4294967296, cpus: 1.5 })
    expect(memory?.oomKills()).toBe(2)
  })

  it('reads cgroup v1 at the mount points a container sees', () => {
    const dir = cgroup({
      'memory/memory.limit_in_bytes': '4294967296\n',
      'memory/memory.oom_control': 'oom_kill_disable 0\nunder_oom 0\noom_kill 1\n',
      'cpu/cpu.cfs_quota_us': '-1\n',
      'cpu/cpu.cfs_period_us': '100000\n',
    })
    const memory = limits(dir, `0::/\n${V1}`)
    expect(memory?.limitBytes).toBe(4294967296)
    expect(memory?.cpus).toBeUndefined()
    expect(memory?.oomKills()).toBe(1)
  })

  it('is absent when cgroup v1 sets no limit', () => {
    expect(limits(cgroup({ 'memory/memory.limit_in_bytes': UNLIMITED }), V1)).toBeUndefined()
  })
})
