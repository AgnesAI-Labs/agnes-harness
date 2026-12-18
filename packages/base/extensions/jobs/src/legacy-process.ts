import { execFileSync, spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { SandboxProcess, ToolContext } from '@agnes/extension-api'

/** How long output may still arrive after the shell exits, before a pipe held elsewhere is let go. */
const OUTPUT_DRAIN_MS = 1_000

/**
 * Live (non-zombie, non-exiting) members of process group `pid` on Darwin.
 * Returns undefined on non-Darwin or when `ps` cannot be read so genuine EPERM refusals stay fail-closed.
 */
function darwinLiveGroupMembers(pid: number): number | undefined {
  if (process.platform !== 'darwin') return undefined // guards-allow-platform: macOS post-exit zombie process-group EPERM
  try {
    const table = execFileSync('/bin/ps', ['-axo', 'pid=,pgid=,stat='], {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
    })
    let count = 0
    let parsed = false
    for (const row of table.split('\n')) {
      const [rowPid, group, state] = row.trim().split(/\s+/)
      if (!rowPid || !group || !state) continue
      const pgid = Number(group)
      if (!Number.isFinite(pgid)) continue
      parsed = true
      if (pgid === pid && !state.startsWith('Z') && !state.includes('E')) count++
    }
    return parsed ? count : undefined
  } catch {
    return undefined
  }
}

/**
 * ESRCH: no such group. macOS also answers EPERM during post-exit cleanup when remaining members
 * are zombies or already exiting before launchd reaps them; retain EPERM on Linux and before exit.
 */
function groupAlreadyGone(pid: number, error: unknown, afterExit: boolean): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ESRCH' || (afterExit && code === 'EPERM' && darwinLiveGroupMembers(pid) === 0)
}

/** Compatibility for older Hosts: still goes through the public confine port. No PTY fallback. */
export async function legacyProcess(
  ctx: Pick<ToolContext, 'signal' | 'sandbox'> & Partial<Pick<ToolContext, 'cwd'>>,
  raw: string[],
  cwd: string,
): Promise<SandboxProcess> {
  const windows = process.platform === 'win32' // guards-allow-platform: process group backend
  if (windows) throw new Error('SANDBOX_UNAVAILABLE: Windows requires the Host process port')
  const argv = await ctx.sandbox.confine(raw)
  ctx.signal.throwIfAborted()
  const env: Record<string, string> = {
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    WORKSPACE: ctx.cwd ?? cwd,
    AGH_WORKSPACE: ctx.cwd ?? cwd,
  }
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP'])
    if (process.env[key] !== undefined) env[key] = process.env[key]!
  const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let ended = false,
    killed = false,
    cleanupError: Error | undefined
  const signalGroup = (signal: NodeJS.Signals, afterExit = false) => {
    if (!child.pid || killed) return
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      // Once absent, this identity must never be signalled again after a delayed exit event.
      if (groupAlreadyGone(child.pid, error, afterExit)) killed = true
      throw error
    }
    if (signal === 'SIGKILL') killed = true
  }
  let drain: ReturnType<typeof setTimeout> | undefined,
    detachedOutput = false
  let settle!: (exit: import('@agnes/extension-api').ProcessExit) => void
  const exited = new Promise<import('@agnes/extension-api').ProcessExit>((resolve) => {
    settle = resolve
  })
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    ended = true
    settle({
      code,
      ...(signal ? { signal } : {}),
      ...(cleanupError ? { error: cleanupError } : {}),
      ...(detachedOutput ? { detachedOutput: true as const } : {}),
    })
  }
  child.once('exit', (code, signal) => {
    try {
      signalGroup('SIGKILL', true)
    } catch (error) {
      if (!child.pid || !groupAlreadyGone(child.pid, error, true)) cleanupError = error as Error
    }
    // As the Host's process port does: a process that left the group (a daemon that called setsid)
    // can hold the pipes open for good, so a moment after the exit the process is reported ended and
    // its output is no longer forwarded. The pipes are still read and dropped, since a closed read
    // end would kill that process the next time it writes; they close when it lets go of them.
    if (child.stdout.readableEnded && child.stderr.readableEnded) return
    drain = setTimeout(
      () =>
        setImmediate(() => {
          if (ended) return
          detachedOutput = true
          for (const stream of [child.stdout, child.stderr]) {
            stream.resume()
            ;(stream as { unref?(): void }).unref?.()
          }
          finish(code, signal)
        }),
      OUTPUT_DRAIN_MS,
    )
  })
  child.once('close', (code, signal) => {
    clearTimeout(drain)
    if (!ended) finish(code, signal)
  })
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.stdin.on('error', () => undefined)
  const handle: SandboxProcess = {
    ...(child.pid ? { pid: child.pid } : {}),
    enforcement: ctx.sandbox.enforcement(),
    exited,
    onOutput(listener) {
      const out = new StringDecoder('utf8'),
        err = new StringDecoder('utf8')
      const stdout = (bytes: Buffer) => {
        if (!detachedOutput) listener({ stream: 'stdout', text: out.write(bytes) })
      }
      const stderr = (bytes: Buffer) => {
        if (!detachedOutput) listener({ stream: 'stderr', text: err.write(bytes) })
      }
      child.stdout.on('data', stdout)
      child.stderr.on('data', stderr)
      return () => {
        child.stdout.off('data', stdout)
        child.stderr.off('data', stderr)
      }
    },
    write: (text) =>
      new Promise((resolve, reject) =>
        child.stdin.write(text, (error) => (error ? reject(error) : resolve())),
      ),
    resize: async () => {
      throw new Error('legacy process is not a PTY')
    },
    signal: async (signal) => {
      if (ended) return
      signalGroup(signal)
    },
    close: async () => {
      const afterExit = child.exitCode !== null || child.signalCode !== null
      try {
        if (!ended) signalGroup('SIGKILL', afterExit)
      } catch (error) {
        if (!child.pid || !groupAlreadyGone(child.pid, error, afterExit)) throw error
      }
      const result = await exited
      if (result.error) throw result.error
    },
  }
  Object.defineProperty(handle, Symbol.for('agnes.jobs.liveLocalLeader.v1'), {
    enumerable: true,
    value: () =>
      !ended && !killed && child.exitCode === null && child.signalCode === null ? child.pid : undefined,
  })
  return handle
}
