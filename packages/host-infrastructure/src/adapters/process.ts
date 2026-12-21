import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { dirname, join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'
import type { ProcessOutput, SandboxProcess, SandboxProcessRequest } from '@agnes/extension-api'
import { baseEnvironment } from './exec.js'
import { createWin32Platform } from './platform.js'
import { stopProcessGroup } from './process-group.js'
import { windowsPtyUnavailable } from './process-win32.js'

declare const AGNES_PACKAGED_BUILTINS: boolean | undefined
export function ptyRelayBinary(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  return typeof AGNES_PACKAGED_BUILTINS !== 'undefined' && AGNES_PACKAGED_BUILTINS
    ? join(here, 'native', 'pty-relay')
    : join(here, '../../dist/native/pty-relay')
}
/** How long output may still arrive after the process exits, before a pipe held elsewhere is let go. */
const OUTPUT_DRAIN_MS = 1_000
const dimensions = (columns: number, rows: number) => {
  if (![columns, rows].every((n) => Number.isInteger(n) && n >= 1 && n <= 1000))
    throw new Error('terminal dimensions must be integers between 1 and 1000')
}
/** Raw Host spawner. Only the policy-bound sandbox provider may call it. */
export async function openLocalProcess(
  request: SandboxProcessRequest & { loopbackFd?: number; onExit?: () => void },
): Promise<SandboxProcess> {
  request.signal?.throwIfAborted()
  if (!request.argv.length) throw new Error('process argv is empty')
  const windows = createWin32Platform().matches()
  if (request.pty && windows) throw windowsPtyUnavailable()
  if (request.pty) dimensions(request.pty.columns, request.pty.rows)
  const argv = request.pty
    ? [ptyRelayBinary(), String(request.pty.columns), String(request.pty.rows), ...request.argv]
    : [...request.argv]
  const child = spawn(argv[0]!, argv.slice(1), {
    cwd: request.cwd,
    env: { ...baseEnvironment(), TERM: 'xterm-256color', ...request.env },
    detached: !windows,
    windowsHide: true,
    stdio:
      request.loopbackFd !== undefined
        ? ['pipe', 'pipe', 'pipe', request.pty ? 'pipe' : 'ignore', request.loopbackFd]
        : request.pty
          ? ['pipe', 'pipe', 'pipe', 'pipe']
          : ['pipe', 'pipe', 'pipe'],
  })
  const listeners = new Set<(chunk: ProcessOutput) => void>()
  const pending: ProcessOutput[] = []
  let pendingBytes = 0
  const emit = (chunk: ProcessOutput) => {
    if (!listeners.size) {
      pendingBytes += Buffer.byteLength(chunk.text)
      pending.push(chunk)
      while (pendingBytes > 65536 && pending.length > 1)
        pendingBytes -= Buffer.byteLength(pending.shift()!.text)
    } else for (const listener of listeners) listener(chunk)
  }
  const stdout = new StringDecoder('utf8'),
    stderr = new StringDecoder('utf8')
  let ended = false
  let exitNotified = false
  let groupReleased = false
  let released = false
  const notifyExit = () => {
    if (exitNotified) return
    exitNotified = true
    request.onExit?.()
  }
  let stoppedProcesses: number | undefined, cleanupError: Error | undefined
  let drain: ReturnType<typeof setTimeout> | undefined,
    detachedOutput = false
  // Once let go, output is still read but dropped: see the exit handler.
  child.stdout!.on('data', (bytes: Buffer) => {
    if (!detachedOutput) emit({ stream: 'stdout', text: stdout.write(bytes) })
  })
  child.stderr!.on('data', (bytes: Buffer) => {
    if (!detachedOutput) emit({ stream: 'stderr', text: stderr.write(bytes) })
  })
  const ptyOutputEnded = request.pty
    ? new Promise<void>((resolve) => {
        child.stdout!.once('end', () => {
          const tail = stdout.end()
          if (tail) emit({ stream: 'stdout', text: tail })
          resolve()
        })
      })
    : undefined
  let settle!: (exit: import('@agnes/extension-api').ProcessExit) => void
  const exited = new Promise<import('@agnes/extension-api').ProcessExit>((resolve) => {
    settle = resolve
  })
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (released) return
    ended = true
    emit({ stream: 'stdout', text: stdout.end() })
    emit({ stream: 'stderr', text: stderr.end() })
    settle({
      code: request.pty && signal ? 128 + constants.signals[signal] : code,
      ...(signal ? { signal } : {}),
      ...(cleanupError ? { error: cleanupError } : {}),
      ...(stoppedProcesses === undefined ? {} : { stoppedProcesses }),
      ...(detachedOutput ? { detachedOutput: true as const } : {}),
    })
  }
  child.once('exit', (code, signal) => {
    notifyExit()
    // A released tree is no longer the Host's to clean up.
    if (released) return
    if (!windows && !request.pty && child.pid)
      try {
        stoppedProcesses = stopProcessGroup(child.pid)
        groupReleased = true
      } catch (error) {
        cleanupError = error as Error
      }
    // Node reports 'close' only once every holder of the pipes has let go. Stopping the process
    // group does not reach a process that moved to its own session (a daemon such as nginx), which
    // can keep the output open for good: after a moment for the rest of it, the process is reported
    // ended and its output is no longer forwarded. The pipes are still read, and dropped: a closed
    // read end would kill that process (SIGPIPE, EPIPE) the next time it writes a log line. They
    // close when it lets go of them, and no longer keep the Host's event loop alive meanwhile. The
    // drain is armed after the group cleanup above, which can itself take a while.
    if (request.pty || (child.stdout!.readableEnded && child.stderr!.readableEnded)) return
    drain = setTimeout(
      // After any I/O already pending, so a stalled event loop does not take a closed pipe for a held one.
      () =>
        setImmediate(() => {
          if (ended) return
          detachedOutput = true
          for (const stream of [child.stdout, child.stderr]) (stream as { unref?(): void } | null)?.unref?.()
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
    child.once('error', (error) => {
      notifyExit()
      reject(error)
    })
  })
  const write = (stream: NodeJS.WritableStream, text: string) =>
    new Promise<void>((resolve, reject) => {
      if (ended) {
        reject(new Error('process has exited'))
        return
      }
      stream.write(text, (error?: Error | null) => (error ? reject(error) : resolve()))
    })
  // Consume late stream errors after exit; writes still reject through their callbacks.
  child.stdin!.on('error', () => undefined)
  const control = child.stdio[3] as NodeJS.WritableStream | undefined
  control?.on('error', () => undefined)
  const signal = async (name: 'SIGINT' | 'SIGTERM' | 'SIGHUP' | 'SIGKILL') => {
    // The exit handler has reaped this group. Pipes held by a detached process may still be draining.
    if (ended || groupReleased) return
    if (request.pty) return write(control!, `${name === 'SIGKILL' ? 'close' : name}\n`)
    if (windows && name === 'SIGKILL') {
      await new Promise<void>((resolve, reject) => {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
        killer.once('error', reject)
        killer.once('close', () => resolve())
      })
    } else {
      try {
        windows ? child.kill(name) : process.kill(-child.pid!, name)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
  }
  let closing: Promise<void> | undefined
  // The tree keeps running. Closing the Host's read ends would make its next write fail (SIGPIPE,
  // EPIPE), so a detached drain takes over any still-open pipes before the Host lets go of them.
  const release = async () => {
    if (ended || released || closing) return
    released = true
    clearTimeout(drain)
    const open = (stream: typeof child.stdout) =>
      Boolean(stream && !stream.destroyed && !stream.readableEnded)
    const keepOut = open(child.stdout)
    const keepErr = open(child.stderr)
    if (keepOut || keepErr) {
      try {
        const script =
          keepOut && keepErr
            ? 'cat <&3 >/dev/null & cat >/dev/null; wait'
            : keepOut
              ? 'cat >/dev/null'
              : 'cat <&3 >/dev/null'
        spawn('/bin/sh', ['-c', script], {
          cwd: '/',
          env: baseEnvironment(),
          stdio: [keepOut ? child.stdout! : 'ignore', 'ignore', 'ignore', keepErr ? child.stderr! : 'ignore'],
          detached: true,
        })
          .on('error', () => undefined)
          .unref()
      } catch {
        // Without a drain the tree still runs; a write after the Host exits fails as it did before.
      }
    }
    for (const stream of [child.stdout, child.stderr, child.stdin, control])
      (stream as { destroy?(): void } | null | undefined)?.destroy?.()
    child.unref()
    ended = true
    notifyExit()
    settle({ code: null, released: true })
  }
  const handle: SandboxProcess = {
    ...(request.stdin === undefined ? {} : { stdinSealed: true }),
    ...(child.pid ? { pid: child.pid } : {}),
    enforcement: request.enforcement ?? { level: 'none', scope: [] },
    ...(ptyOutputEnded ? { ptyOutputEnded } : {}),
    exited,
    onOutput(listener) {
      listeners.add(listener)
      for (const chunk of pending.splice(0)) listener(chunk)
      pendingBytes = 0
      return () => listeners.delete(listener)
    },
    write: (text) =>
      request.stdin === undefined
        ? write(child.stdin!, text)
        : Promise.reject(new Error('process stdin is sealed')),
    resize: async (columns, rows) => {
      dimensions(columns, rows)
      if (!request.pty) throw new Error('process is not a PTY')
      await write(control!, `resize ${columns} ${rows}\n`)
    },
    signal,
    ...(windows || request.pty ? {} : { release }),
    close() {
      closing ??= (async () => {
        await signal('SIGKILL')
        const result = await exited
        if (result.error) throw result.error
      })()
      return closing
    },
  }
  if (!windows && !request.pty)
    Object.defineProperty(handle, Symbol.for('agnes.jobs.liveLocalLeader.v1'), {
      enumerable: true,
      value: () =>
        !ended && !groupReleased && child.exitCode === null && child.signalCode === null
          ? child.pid
          : undefined,
    })
  if (request.stdin !== undefined)
    child.stdin!.end(request.stdin, (error?: Error | null) => {
      if (error) cleanupError ??= error
    })
  if (request.signal?.aborted) {
    await handle.close()
    request.signal.throwIfAborted()
  }
  return handle
}

/** Keep the session lease until clean exit or successful explicit close. */
export function workspaceProcessHandle(process: SandboxProcess, release: () => void): SandboxProcess {
  void process.exited.then(
    (exit) => {
      if (!exit.error) release()
    },
    () => undefined,
  )
  const handle: SandboxProcess = {
    enforcement: process.enforcement,
    ...(process.stdinSealed ? { stdinSealed: true } : {}),
    ...(process.pid ? { pid: process.pid } : {}),
    ...(process.ptyOutputEnded ? { ptyOutputEnded: process.ptyOutputEnded } : {}),
    exited: process.exited,
    onOutput: (listener) => process.onOutput(listener),
    write: (text) => process.write(text),
    resize: (columns, rows) => process.resize(columns, rows),
    signal: (signal) => process.signal(signal),
    close: async () => {
      await process.close()
      release()
    },
    // A kept job is let go through this: without it the session close stops it.
    ...(process.release
      ? {
          release: async () => {
            await process.release!()
            release()
          },
        }
      : {}),
  }
  // Preserve the private liveness check without forwarding unrelated adapter properties.
  const key = Symbol.for('agnes.jobs.liveLocalLeader.v1')
  const live = Reflect.get(process, key)
  if (typeof live === 'function') Object.defineProperty(handle, key, { value: live, enumerable: true })
  return handle
}
