import childProcess, {
  type ChildProcess,
  execFileSync,
  ChildProcess as NativeChild,
  type StdioOptions,
} from 'node:child_process'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { createPlatform, createWin32Platform } from '@agnes/host-infrastructure/adapters/platform'

import { kernelOwners, tagLaunch } from './darwin-supervision.js'
import { handleOwners, inheritTurnHandle } from './turn-handle.js'

const ownerKey = 'AGH_EVAL_TURN_OWNER'
export const posixGroups = !createWin32Platform().matches()

// Installed before Host adapters spawn tools. The parent retains detached group IDs even
// when the JS worker is terminated before the Host's close handlers can run.
export function reportDetachedGroups() {
  if (!posixGroups) return
  const owner = process.env[ownerKey]
  if (!owner) throw new Error('Missing turn ownership marker')
  const withHandle = inheritTurnHandle(process.env.AGH_EVAL_TURN_HANDLE)
  const nativeExec = childProcess.execFileSync
  for (const name of ['spawnSync', 'execFileSync', 'execSync'] as const) {
    const original = childProcess[name]
    Object.defineProperty(childProcess, name, {
      configurable: true,
      writable: true,
      value: (file: string, ...args: unknown[]) => {
        // Node's synchronous APIs bypass ChildProcess.prototype.spawn.
        const index = Array.isArray(args[0]) || (args[0] == null && args.length > 1) ? 1 : 0
        const options = args[index] as
          | { env?: NodeJS.ProcessEnv; stdio?: StdioOptions; shell?: string | boolean }
          | undefined
        if (options?.env || withHandle)
          args[index] = {
            ...options,
            ...(options?.env ? { env: { ...options.env, [ownerKey]: owner } } : {}),
            ...(withHandle ? { stdio: withHandle(options?.stdio) } : {}),
          }
        if (withHandle) {
          const params = Array.isArray(args[0]) ? args[0] : []
          const shell = options?.shell
          const shellCommand = name === 'execSync' || shell
          const program = shellCommand ? (typeof shell === 'string' ? shell : '/bin/sh') : file
          const argv = shellCommand ? ['-c', [file, ...params].join(' ')] : params
          const [executable, ...tagged] = tagLaunch(owner, program, argv)
          const opts = { ...(args[index] as object), shell: false }
          return Reflect.apply(name === 'execSync' ? nativeExec : original, childProcess, [
            executable,
            tagged,
            opts,
          ])
        }
        return Reflect.apply(original, childProcess, [file, ...args])
      },
    })
  }
  syncBuiltinESMExports()
  const proto = NativeChild.prototype as unknown as {
    spawn(
      this: ChildProcess,
      options: { file: string; args: string[]; detached?: boolean; envPairs: string[]; stdio?: StdioOptions },
    ): unknown
  }
  const spawn = proto.spawn
  proto.spawn = function (options) {
    // Host tools build a filtered environment. Preserve ownership across native launches too.
    options.envPairs = [
      ...options.envPairs.filter((v) => !v.startsWith(ownerKey + '=')),
      ownerKey + '=' + owner,
    ]
    if (withHandle) {
      options.stdio = withHandle(options.stdio)
      options.args = tagLaunch(owner, options.file, options.args.slice(1))
      options.file = options.args[0]!
    }
    const result = spawn.call(this, options)
    if (options.detached && this.pid) {
      const group = this.pid
      process.send?.({ group })
      this.once('close', () => process.send?.({ closedGroup: group }))
    }
    return result
  }
}

function signal(pid: number, sig: NodeJS.Signals) {
  try {
    process.kill(pid, sig)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err
  }
}
function ownsLinuxProcess(pid: number, marker: string) {
  try {
    return readFileSync('/proc/' + pid + '/environ', 'utf8')
      .split('\0')
      .includes(marker)
  } catch (err) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((err as NodeJS.ErrnoException).code ?? ''))
      return false
    throw err
  }
}

function markedProcesses(owner: string, handle: string | undefined, roots: readonly string[]) {
  const marker = ownerKey + '=' + owner
  const linux = createPlatform().os === 'linux'
  const files = handle ? handleOwners(handle, roots) : undefined
  const ids = new Set<number>(handle ? [...kernelOwners(owner), ...files!.handles] : [])
  if (!linux) {
    // Read only this user's process listing. Never include command lines or environments in errors or logs.
    try {
      const listing = (flags: string) =>
        execFileSync('/bin/ps', [flags, '-U', String(process.getuid!()), '-o', 'pid=,command='], {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          timeout: 3000,
        })
          .trimEnd()
          .split('\n')
      const candidates = listing('-Eww').filter((line) => line.includes(marker))
      if (candidates.length) {
        const plain = new Map(
          listing('-ww').map((line) => [Number.parseInt(line.trimStart(), 10), line.trimStart()]),
        )
        for (const line of candidates) {
          const pid = Number.parseInt(line.trimStart(), 10)
          const argv = plain.get(pid)
          if (
            argv &&
            line.trimStart().startsWith(argv + ' ') &&
            line.trimStart().slice(argv.length).trim().split(/\s+/).includes(marker)
          )
            ids.add(pid)
        }
      }
    } catch {
      throw new Error('Cannot inspect turn ownership during teardown')
    }
  }
  return {
    owned: (pid: number) => (linux ? ownsLinuxProcess(pid, marker) : ids.has(pid)),
    privateFiles: files?.privateFiles,
  }
}
function processTable() {
  return execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,pgid=,stat='], {
    encoding: 'utf8',
    timeout: 3000,
    maxBuffer: 8 * 1024 * 1024,
  })
    .trim()
    .split('\n')
    .flatMap((line) => {
      const [pid, ppid, group, state] = line.trim().split(/\s+/)
      return state && !state.startsWith('Z') && !state.includes('E')
        ? [
            {
              pid: Number(pid),
              ppid: Number(ppid),
              group: Number(group),
              stopped: state.startsWith('T') || state.startsWith('t'),
            },
          ]
        : []
    })
}
export function superviseHost(
  child: ChildProcess,
  owner: string,
  handle?: string,
  roots: readonly string[] = [],
) {
  const groups = new Set<number>()
  const leader = child.pid
  if (leader && posixGroups) groups.add(leader)
  child.on('message', (m: { group?: number; closedGroup?: number }) => {
    if (m.group && Number.isSafeInteger(m.group) && m.group > 1) groups.add(m.group)
    if (m.closedGroup && !processTable().some((p) => p.group === m.closedGroup)) groups.delete(m.closedGroup)
  })
  function members() {
    const observed = markedProcesses(owner, handle, roots)
    const table = processTable().map((p) => ({ ...p, owned: observed.owned(p.pid) }))
    const selected = new Map<number, boolean>()
    // Follow both process-group membership and parentage (the native relay creates a PTY session).
    for (let size = -1; size !== selected.size; ) {
      size = selected.size
      for (const p of table)
        if (p.owned || groups.has(p.group) || selected.has(p.ppid)) {
          selected.set(p.pid, p.stopped)
          if (p.pid === p.group) groups.add(p.group)
        }
    }
    // An indexer or debugger may have opened a turn file. Never signal a PID on pathname alone.
    if (table.some((p) => observed.privateFiles?.has(p.pid) && !selected.has(p.pid)))
      throw new Error('Unverified process still has access to a private turn directory')
    return selected
  }
  function kill() {
    if (!posixGroups) {
      child.kill('SIGKILL')
      return
    }
    // Freeze the producers first so a relay cannot fork between discovery and termination.
    const until = Date.now() + 10000
    for (;;) {
      const current = members()
      const moving = [...current].filter(([, stopped]) => !stopped)
      if (!moving.length) {
        for (const pid of current.keys()) signal(pid, 'SIGKILL')
        return
      }
      for (const [pid] of moving) signal(pid, 'SIGSTOP')
      if (Date.now() >= until) {
        for (const pid of current.keys()) signal(pid, 'SIGKILL')
        throw new Error('Host subprocess freeze deadline exceeded')
      }
    }
  }
  return {
    kill,
    async confirm() {
      if (!posixGroups) return
      const until = Date.now() + 10000
      while (members().size) {
        if (Date.now() >= until) throw new Error('Host subprocess teardown incomplete')
        kill()
        await delay(20)
      }
    },
  }
}
