import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Bench build only (`tools.eval_tweaks` oom-notice, container-limits). The cgroup v2 limits of the
 * container this process runs in. Inside a container `free`, `nproc` and `/proc/meminfo` report the
 * host, so a process killed at the limit looks unexplained from there; these files hold the limit
 * that applies and how many processes the kernel has killed at it.
 *
 * Only cgroup v2 is read. Without a readable memory limit there is nothing to state and nothing to
 * watch, so the caller gets nothing and the switches that need it stay off.
 */
export type ContainerMemory = Readonly<{
  /** `memory.max`, in bytes. */
  limitBytes: number
  /** CPUs allowed by `cpu.max` (quota over period); absent when there is no quota. */
  cpus?: number
  /** `oom_kill` in `memory.events`: processes the kernel has killed here at the memory limit. */
  oomKills(): number
}>

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** The cgroup v2 directory of this process: its `0::` entry joined onto the mount point. */
export function ownCgroupDir(procCgroup = '/proc/self/cgroup', mount = '/sys/fs/cgroup'): string | undefined {
  const path = /^0::(\/.*)$/m.exec(read(procCgroup) ?? '')?.[1]
  return path === undefined ? undefined : path === '/' ? mount : join(mount, path)
}

export function containerMemory(dir: string | undefined = ownCgroupDir()): ContainerMemory | undefined {
  if (!dir) return undefined
  const limit = read(join(dir, 'memory.max'))?.trim() ?? ''
  if (!/^[1-9]\d*$/.test(limit)) return undefined
  const quota = /^(\d+) (\d+)$/.exec(read(join(dir, 'cpu.max'))?.trim() ?? '')
  const cpus = quota && Number(quota[2]) > 0 ? Number(quota[1]) / Number(quota[2]) : undefined
  const events = join(dir, 'memory.events')
  return {
    limitBytes: Number(limit),
    ...(cpus ? { cpus } : {}),
    oomKills: () => Number(/^oom_kill (\d+)$/m.exec(read(events) ?? '')?.[1] ?? 0),
  }
}
