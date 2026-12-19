import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { containerMemory, ownCgroupDir } from '../src/container-memory.js'

// Bench build only (`tools.eval_tweaks` oom-notice, container-limits): the cgroup v2 files of the
// container this process runs in, read from a directory the test fills in.

const dirs: string[] = []
function cgroup(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'agh-cgroup-'))
  dirs.push(dir)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const EVENTS = (kills: number) => `low 0\nhigh 0\nmax 12\noom 3\noom_kill ${kills}\noom_group_kill 0\n`

describe('containerMemory', () => {
  it('reads the memory limit, the CPU quota and the kill count', () => {
    const dir = cgroup({
      'memory.max': '2147483648\n',
      'cpu.max': '100000 100000\n',
      'memory.events': EVENTS(2),
    })
    const memory = containerMemory(dir)
    expect(memory?.limitBytes).toBe(2147483648)
    expect(memory?.cpus).toBe(1)
    expect(memory?.oomKills()).toBe(2)
  })

  it('reads the kill count again on every call', () => {
    const dir = cgroup({ 'memory.max': '8589934592\n', 'memory.events': EVENTS(0) })
    const memory = containerMemory(dir)
    expect(memory?.oomKills()).toBe(0)
    writeFileSync(join(dir, 'memory.events'), EVENTS(5))
    expect(memory?.oomKills()).toBe(5)
  })

  it('is absent when the container has no memory limit', () => {
    expect(containerMemory(cgroup({ 'memory.max': 'max\n', 'memory.events': EVENTS(0) }))).toBeUndefined()
  })

  it('is absent when the files cannot be read', () => {
    expect(containerMemory(cgroup({}))).toBeUndefined()
    expect(containerMemory(join(tmpdir(), 'agh-cgroup-none', 'missing'))).toBeUndefined()
    expect(containerMemory(undefined)).toBeUndefined()
  })

  it('is absent when the limit is not a positive number', () => {
    expect(containerMemory(cgroup({ 'memory.max': 'lots\n' }))).toBeUndefined()
    expect(containerMemory(cgroup({ 'memory.max': '0\n' }))).toBeUndefined()
  })

  it('leaves the CPU quota out when there is none, and keeps fractions', () => {
    const limit = { 'memory.max': '4294967296\n' }
    expect(containerMemory(cgroup({ ...limit, 'cpu.max': 'max 100000\n' }))?.cpus).toBeUndefined()
    expect(containerMemory(cgroup(limit))?.cpus).toBeUndefined()
    expect(containerMemory(cgroup({ ...limit, 'cpu.max': '400000 100000\n' }))?.cpus).toBe(4)
    expect(containerMemory(cgroup({ ...limit, 'cpu.max': '50000 100000\n' }))?.cpus).toBe(0.5)
  })

  it('counts no kills when the events file is missing or has no such line', () => {
    expect(containerMemory(cgroup({ 'memory.max': '4294967296\n' }))?.oomKills()).toBe(0)
    expect(
      containerMemory(cgroup({ 'memory.max': '4294967296\n', 'memory.events': 'low 0\n' }))?.oomKills(),
    ).toBe(0)
  })
})

describe('ownCgroupDir', () => {
  function proc(text: string): string {
    const dir = cgroup({ cgroup: text })
    return join(dir, 'cgroup')
  }

  it('joins the cgroup v2 path of this process onto the mount point', () => {
    expect(ownCgroupDir(proc('0::/docker/abc\n'), '/sys/fs/cgroup')).toBe('/sys/fs/cgroup/docker/abc')
  })

  it('is the mount point itself inside a container with its own cgroup namespace', () => {
    expect(ownCgroupDir(proc('0::/\n'), '/sys/fs/cgroup')).toBe('/sys/fs/cgroup')
  })

  it('is absent on cgroup v1 and when the file cannot be read', () => {
    expect(
      ownCgroupDir(proc('12:memory:/docker/abc\n11:cpu,cpuacct:/docker/abc\n'), '/sys/fs/cgroup'),
    ).toBeUndefined()
    const dir = cgroup({})
    mkdirSync(join(dir, 'sub'))
    expect(ownCgroupDir(join(dir, 'sub', 'cgroup'), '/sys/fs/cgroup')).toBeUndefined()
  })
})
