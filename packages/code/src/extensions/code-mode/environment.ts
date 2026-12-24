import { readFileSync } from 'node:fs'
import { availableParallelism, totalmem } from 'node:os'
import { applyVars, loadPrompt } from '../../prompts/sections.js'

/**
 * Only installation and platform facts belong in the environment section. Session identity, date,
 * model, preset, disclosure, cwd and sandbox level can differ across requests or sessions, so they
 * are rendered into the tail runtime-context message instead of the shared system prefix.
 */
export type EnvironmentFacts = {
  agnesVersion: string
  platform: string
  shell: string
}

export function renderEnvironment(facts: EnvironmentFacts): string {
  return applyVars(loadPrompt('environment'), facts)
}

/**
 * The volatile counterpart to EnvironmentFacts: everything about this specific request that can
 * differ from the previous one in the same session. runtimeSnapshotFacts() (prompts.ts) reads these
 * off OpContext on every contribute() call, and createPromptOperation's contribute() hands them to
 * core as runtimeContext.environment rather than folding them into a prompt section — core's own
 * tail-message mechanism (deriveRequest, packages/core/src/request/derive.ts) renders them as a
 * user-role message appended after the newest surface message, only when the merged runtimeContext
 * hash differs from the one the previous request in this turn carried.
 */
export type RuntimeSnapshotFacts = {
  date: string
  sessionKey: string
  model: string
  route: string
  slot: string
  preset: string
  disclosure: string
  enforcement: string
  cwd: string
  /** Sorted canonical extra directories the session may use; absent when it has none. */
  extraDirectories?: string[]
  /** Effective container/host CPU and memory limits when reported for the preset. */
  resources?: string
  /**
   * What the session's commands can actually reach, where that is worth stating: the Windows
   * boundary, or full access with nothing confining the commands. Absent otherwise.
   */
  commandIsolation?: string
}

const SAFE_CGROUP_CONTROLLERS = /^[A-Za-z0-9_,-]+$/

function readFileText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return undefined
  }
}

function cgroupAncestors(root: string, relPath: string): string[] {
  const segments = relPath.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.includes('..')) return [root]
  const dirs: string[] = []
  for (let i = segments.length; i > 0; i--) dirs.push(`${root}/${segments.slice(0, i).join('/')}`)
  dirs.push(root)
  return dirs
}

function parseCpuLimit(quotaRaw: string | undefined, periodRaw: string | undefined): number | undefined {
  if (!quotaRaw || !periodRaw || quotaRaw === 'max') return undefined
  const quota = Number(quotaRaw)
  const period = Number(periodRaw)
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) return undefined
  return Math.ceil(quota / period)
}

function linuxCgroupCpuLimit(readText: (path: string) => string | undefined): number | undefined {
  let limit: number | undefined
  const record = (candidate: number | undefined) => {
    if (candidate !== undefined && candidate > 0)
      limit = limit === undefined ? candidate : Math.min(limit, candidate)
  }
  const v2Dirs = new Set<string>(['/sys/fs/cgroup'])
  const v1Dirs = new Set<string>(['/sys/fs/cgroup/cpu', '/sys/fs/cgroup/cpu,cpuacct'])
  const proc = readText('/proc/self/cgroup')
  if (proc) {
    for (const line of proc.split('\n')) {
      const first = line.indexOf(':')
      const second = first >= 0 ? line.indexOf(':', first + 1) : -1
      if (first < 0 || second < 0) continue
      const controllers = line.slice(first + 1, second)
      const relPath = line.slice(second + 1).trim()
      if (!relPath.startsWith('/')) continue
      if (controllers === '') {
        for (const dir of cgroupAncestors('/sys/fs/cgroup', relPath)) v2Dirs.add(dir)
      } else if (controllers.split(',').includes('cpu')) {
        const roots = ['/sys/fs/cgroup/cpu', '/sys/fs/cgroup/cpu,cpuacct']
        if (SAFE_CGROUP_CONTROLLERS.test(controllers)) roots.unshift(`/sys/fs/cgroup/${controllers}`)
        for (const root of roots) for (const dir of cgroupAncestors(root, relPath)) v1Dirs.add(dir)
      }
    }
  }
  for (const dir of v2Dirs) {
    const max = readText(`${dir}/cpu.max`)?.trim()
    if (!max) continue
    const [quota, period] = max.split(/\s+/)
    record(parseCpuLimit(quota, period))
  }
  for (const dir of v1Dirs)
    record(
      parseCpuLimit(
        readText(`${dir}/cpu.cfs_quota_us`)?.trim(),
        readText(`${dir}/cpu.cfs_period_us`)?.trim(),
      ),
    )
  return limit
}

function formatMemoryBytes(bytes: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  let rounded = Number(value.toFixed(2))
  if (rounded >= 1024 && unit < units.length - 1) {
    rounded = 1
    unit += 1
  }
  return `${rounded} ${units[unit]}`
}

export type ExecutionResourcesProbe = {
  readText?: (path: string) => string | undefined
  hostCpus?: () => number
  totalMem?: () => number
  constrainedMem?: () => number
}

/** Reports effective container/host CPU parallelism and memory ceiling so models size builds and workers accurately. */
export function executionResourcesFact(os: string, probe?: ExecutionResourcesProbe): string {
  const hostCpus = Math.max(1, probe?.hostCpus ? probe.hostCpus() : availableParallelism())
  let cpus = hostCpus
  if (os === 'linux') {
    const cgroupCpus = linuxCgroupCpuLimit(probe?.readText ?? readFileText)
    if (cgroupCpus !== undefined) cpus = Math.min(hostCpus, cgroupCpus)
  }
  const total = probe?.totalMem ? probe.totalMem() : totalmem()
  const constrained = probe?.constrainedMem
    ? probe.constrainedMem()
    : typeof process.constrainedMemory === 'function'
      ? process.constrainedMemory()
      : 0
  const memory =
    constrained > 0 && constrained <= total
      ? `${formatMemoryBytes(constrained)} RAM limit`
      : `${formatMemoryBytes(total)} RAM`
  return `${cpus} ${cpus === 1 ? 'CPU' : 'CPUs'}, ${memory}`
}

/** The one partial Windows contract; a near miss is not it. */
const WINDOWS_BOUNDARY: Readonly<Record<string, string>> = {
  contract: 'windows-write-restricted-v1',
  fileWrite: 'acl-partial',
  fileRead: 'unrestricted',
  network: 'unrestricted',
  processTree: 'job-object',
}
const isWindowsBoundary = (value: unknown): boolean =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).length === Object.keys(WINDOWS_BOUNDARY).length &&
  Object.entries(WINDOWS_BOUNDARY).every(([key, want]) => (value as Record<string, unknown>)[key] === want)

const WINDOWS_WRITE =
  'Windows：工作区和本次临时目录使用 ACL 部分写限制，非严格路径隔离；读取与网络未隔离。受保护文件仍由文件工具检查，任意脚本不具备同等保护。' +
  '工作区内的硬链接若指向工作区外的文件（如 pnpm 存储），那些文件也可经此写入；会话的额外目录没有 ACL 写权限，命令写入那里会被拒绝访问。'
const WINDOWS_READ = 'Windows：不授予工作区或临时目录写能力；读取与网络未隔离，工具仍按只读规则使用。'
const WINDOWS_FULL = 'Windows：完全访问，命令未隔离'
const UNCONFINED_FULL =
  'Full access: the harness does not confine commands; installing software needs no approval.'
const UNCONFINED_FULL_SELF_CONTAINED =
  'Full access: commands run directly in the local environment. Checking or installing ordinary I/O, media/document-reading, or build utilities needed to inspect files or compile code is normal; never probe for (including via which, command -v, package lookup, or filesystem search), install, or invoke any unrequested specialized external solver or game engine, even for verification.'

/**
 * What a session's commands can actually reach, from the enforcement its sandbox reports. The
 * full-access line is for an explicit full-access session with no boundary behind it: no partial
 * contract and no full boundary, so its commands run unconfined, whether its posture reads `none`
 * or the unconfined `partial` file-only fallback. Windows has no full local backend and says so in
 * its own words; it also names its partial contract, only when the enforcement carries exactly
 * that. Elsewhere a confined session keeps the facts it had, so nothing is said for it.
 */
export function commandIsolationFact(input: {
  enforcement: Readonly<{ level: string; boundary?: unknown }>
  access: 'read-only' | 'workspace-write' | 'full-access'
  os: string
  selfContained?: boolean
}): string | undefined {
  const { enforcement, access } = input
  const unconfined =
    access === 'full-access' && enforcement.boundary === undefined && enforcement.level !== 'full'
  if (input.os !== 'win32')
    return unconfined ? (input.selfContained ? UNCONFINED_FULL_SELF_CONTAINED : UNCONFINED_FULL) : undefined
  if (enforcement.level === 'partial' && isWindowsBoundary(enforcement.boundary))
    return access === 'read-only' ? WINDOWS_READ : access === 'workspace-write' ? WINDOWS_WRITE : undefined
  return unconfined ? WINDOWS_FULL : undefined
}

/** Tool-use instructions are ordinary prompt text; the wire tools field supplies the names. */
export function renderTools(names: readonly string[]): string {
  return loadPrompt(names.length === 0 ? 'tools-none' : 'tools-available')
}
