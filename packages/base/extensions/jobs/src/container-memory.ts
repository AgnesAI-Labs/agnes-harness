import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The cgroup limits of the container this process runs in. Inside a container `free`, `nproc` and
 * `/proc/meminfo` report the host, so a process killed at the limit looks unexplained from there;
 * these files hold the limit that applies and how many processes the kernel has killed at it.
 *
 * Both cgroup versions are read. Without a readable memory limit there is nothing to state and
 * nothing to watch, so the caller gets nothing and the three behaviours that need it stay off.
 */
export type ContainerMemory = Readonly<{
  /** The lowest memory limit of this process's cgroup and those above it, in bytes. */
  limitBytes: number
  /** CPUs allowed by the lowest quota (quota over period); absent when there is no quota. */
  cpus?: number
  /** Processes of this process's own cgroup the kernel has killed for memory, wherever the limit is set. */
  oomKills(): number
}>

/** cgroup v1 states "no limit" as the largest page-aligned number; no machine has this much memory. */
const V1_UNLIMITED = 2 ** 60

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * The directories that limit this process: its own cgroup first, then each one above it, up to the
 * mount point. A container often sees its own cgroup at the mount point while /proc names the path
 * the host knows it by; the longer paths then do not exist and are read as holding nothing.
 */
function upwards(mount: string, path: string): string[] {
  const names = path.split('/').filter(Boolean)
  if (names.includes('..')) return [mount]
  return [...names.map((_, i) => join(mount, ...names.slice(0, names.length - i))), mount]
}

const lowest = (values: readonly (number | undefined)[]): number | undefined => {
  const known = values.filter((value) => value !== undefined && value > 0) as number[]
  return known.length ? Math.min(...known) : undefined
}
const amount = (text: string | undefined): number | undefined =>
  /^[1-9]\d*$/.test(text?.trim() ?? '') ? Number(text) : undefined
const share = (quota: string | undefined, period: string | undefined): number | undefined => {
  const [part, whole] = [amount(quota), amount(period)]
  return part && whole ? part / whole : undefined
}

export function containerMemory(
  procCgroup = '/proc/self/cgroup',
  mount = '/sys/fs/cgroup',
): ContainerMemory | undefined {
  // Each line is `hierarchy:controllers:path`; cgroup v2 names no controllers.
  const own = (read(procCgroup) ?? '').split('\n').flatMap((line) => {
    const [, controllers, path] = /^\d+:([^:]*):(\/.*)$/.exec(line) ?? []
    return controllers === undefined || path === undefined ? [] : [{ controllers, path }]
  })
  const v2 = own.filter((entry) => entry.controllers === '').flatMap(({ path }) => upwards(mount, path))
  const v1 = (controller: string) =>
    own
      .filter((entry) => entry.controllers.split(',').includes(controller))
      .flatMap(({ controllers, path }) =>
        [...new Set([controllers, controller])].flatMap((name) => upwards(join(mount, name), path)),
      )
  const memoryV1 = v1('memory')
  const limitBytes = lowest([
    ...v2.map((dir) => amount(read(join(dir, 'memory.max')))),
    ...memoryV1.map((dir) => {
      const limit = amount(read(join(dir, 'memory.limit_in_bytes')))
      return limit !== undefined && limit < V1_UNLIMITED ? limit : undefined
    }),
  ])
  if (limitBytes === undefined) return undefined
  const cpus = lowest([
    ...v2.map((dir) => {
      const [quota, period] = (read(join(dir, 'cpu.max')) ?? '').trim().split(' ')
      return share(quota, period)
    }),
    ...v1('cpu').map((dir) =>
      share(read(join(dir, 'cpu.cfs_quota_us')), read(join(dir, 'cpu.cfs_period_us'))),
    ),
  ])
  const kills = (path: string): number | undefined => {
    const count = /^oom_kill (\d+)$/m.exec(read(path) ?? '')?.[1]
    return count === undefined ? undefined : Number(count)
  }
  // The nearest one: those above it also count the processes of other containers.
  const events = [
    ...v2.map((dir) => join(dir, 'memory.events')),
    ...memoryV1.map((dir) => join(dir, 'memory.oom_control')),
  ].find((path) => kills(path) !== undefined)
  return {
    limitBytes,
    ...(cpus ? { cpus } : {}),
    oomKills: () => (events ? (kills(events) ?? 0) : 0),
  }
}
