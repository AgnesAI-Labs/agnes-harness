import { StringDecoder } from 'node:string_decoder'
import {
  type ProcessOutput,
  type SandboxProcess,
  type SandboxProcessRequest,
  SHELL_STDIN_SENTINEL,
  sandboxUnavailable,
} from '@agnes/extension-api'
import { mergeWindowsEnvironment, startWindowsJobProcess } from '@agnes/system-node/process-spawn'
import { type WindowsLaunch, windowsLaunch } from '../windows-acl/launch.js'
import type { WindowsAclLaunchPermit } from '../windows-acl/leases.js'
import { commandOutputDecoder } from './command-output.js'
import { type PowerShellDescriptor, powerShellStartError } from './powershell.js'
import { powerShellEncoding } from './powershell-command.js'
import { preparePowerShellFile } from './powershell-file.js'

export function windowsPtyUnavailable() {
  return Object.assign(sandboxUnavailable('Windows pseudoconsole support is unavailable'), {
    reason: 'windows-conpty-unavailable',
  })
}

/** Policy-authorized pipes or ConPTY. The invocation owns startup; the returned handle owns the Job. */
export async function openWindowsProcess(
  request: SandboxProcessRequest,
  options: {
    nodeExecutable: string
    baseEnv: Record<string, string>
    powerShell?: PowerShellDescriptor
    /** Host-issued launch permit; the process then starts write-restricted or not at all. */
    windowsAcl?: WindowsAclLaunchPermit
  },
): Promise<SandboxProcess> {
  const launch = options.windowsAcl ? windowsLaunch(options.windowsAcl) : undefined
  try {
    request.signal?.throwIfAborted()
    if (request.pty && request.enforcement?.boundary && !launch)
      throw sandboxUnavailable('Windows terminal requires its write-restricted launch permit')
    if (
      request.argv[0] === SHELL_STDIN_SENTINEL &&
      (request.pty || request.argv.length !== 1 || !options.powerShell)
    )
      throw sandboxUnavailable('configured PowerShell stdin shell is unavailable')
  } catch (error) {
    launch?.abandoned()
    throw error
  }
  return openStarted(request, options, launch)
}

async function openStarted(
  request: SandboxProcessRequest,
  options: Parameters<typeof openWindowsProcess>[1],
  launch: WindowsLaunch | undefined,
): Promise<SandboxProcess> {
  const stdinShell = request.argv[0] === SHELL_STDIN_SENTINEL
  const argv = stdinShell
    ? [
        options.powerShell!.path,
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-OutputFormat',
        'Text',
        '-Command',
        '-',
      ]
    : [...request.argv]
  let prepared: ReturnType<typeof preparePowerShellFile>
  try {
    // Only the standard interactive PowerShell request represents the Host's configured shell.
    if (
      request.pty &&
      argv.length === 3 &&
      argv[0] === 'pwsh' &&
      argv[1] === '-NoLogo' &&
      argv[2] === '-NoProfile'
    ) {
      if (!options.powerShell) throw sandboxUnavailable('configured PowerShell is unavailable')
      argv[0] = options.powerShell.path
    }
    prepared = preparePowerShellFile(options.powerShell, argv)
  } catch (error) {
    launch?.abandoned()
    throw error
  }
  const startup = new AbortController()
  const abort = () => startup.abort(request.signal?.reason)
  request.signal?.addEventListener('abort', abort, { once: true })
  if (request.signal?.aborted) abort()
  let child: Awaited<ReturnType<typeof startWindowsJobProcess>>
  try {
    child = await startWindowsJobProcess(prepared.argv, {
      cwd: request.cwd,
      env: mergeWindowsEnvironment(options.baseEnv, request.env, launch?.env),
      nodeExecutable: options.nodeExecutable,
      signal: startup.signal,
      ...(request.pty ? { pty: request.pty } : {}),
      ...(launch ? { confinement: launch.confinement } : {}),
    })
  } catch (cause) {
    launch?.abandoned()
    request.signal?.removeEventListener('abort', abort)
    try {
      prepared.dispose()
    } catch (cleanup) {
      throw new AggregateError([cause, cleanup], 'Windows process startup and cleanup failed')
    }
    const code = (cause as { code?: unknown })?.code
    if (request.pty && (code === 'E_CONPTY_UNAVAILABLE' || code === 'E_SYSTEM_NATIVE_UNAVAILABLE'))
      throw windowsPtyUnavailable()
    throw powerShellStartError(cause, options.powerShell, argv, launch !== undefined)
  }
  launch?.started(child.completion)
  const listeners = new Set<(chunk: ProcessOutput) => void>()
  const pending: ProcessOutput[] = []
  let bytes = 0,
    ended = false
  const emit = (chunk: ProcessOutput) => {
    if (!chunk.text) return
    if (listeners.size) {
      for (const listener of listeners) listener(chunk)
      return
    }
    pending.push(chunk)
    bytes += Buffer.byteLength(chunk.text)
    while (bytes > 65536 && pending.length > 1) bytes -= Buffer.byteLength(pending.shift()!.text)
  }
  const out = request.pty ? new StringDecoder('utf8') : commandOutputDecoder(options.powerShell?.codePage)
  const err = request.pty ? undefined : commandOutputDecoder(options.powerShell?.codePage)
  child.stdout.on('data', (data: Buffer) => emit({ stream: 'stdout', text: out.write(data) }))
  // ConPTY combines the program's output. The broker's own stderr is not terminal text.
  if (err) child.stderr.on('data', (data: Buffer) => emit({ stream: 'stderr', text: err.write(data) }))
  else child.stderr.resume()
  const ptyOutputEnded = request.pty
    ? new Promise<void>((resolve) => {
        child.stdout.once('end', () => {
          emit({ stream: 'stdout', text: out.end() })
          resolve()
        })
        child.stdout.once('close', resolve)
      })
    : undefined
  const exited = child.completion.then((result) => {
    ended = true
    if (err) {
      emit({ stream: 'stdout', text: out.end() })
      emit({ stream: 'stderr', text: err.end() })
    }
    let error = result.error
    try {
      prepared.dispose()
    } catch (cleanup) {
      error = new AggregateError([...(error ? [error] : []), cleanup], 'Windows process cleanup failed')
    }
    return {
      code: result.code,
      ...(result.signal ? { signal: result.signal } : {}),
      ...(error ? { error } : {}),
      ...(result.stoppedProcesses === undefined ? {} : { stoppedProcesses: result.stoppedProcesses }),
    }
  })
  const cleanup = exited.then((result) => {
    if (result.error) throw result.error
  })
  // A natural exit may precede a caller awaiting close. Keep the rejection observable without an unhandled promise.
  void cleanup.catch(() => undefined)
  const close = () => {
    child.terminate()
    return cleanup
  }
  const handle: SandboxProcess = {
    enforcement: request.enforcement ?? { level: 'none', scope: [] },
    exited,
    ...(ptyOutputEnded ? { pid: child.pid, ptyOutputEnded } : {}),
    onOutput(listener) {
      listeners.add(listener)
      for (const chunk of pending.splice(0)) listener(chunk)
      bytes = 0
      return () => listeners.delete(listener)
    },
    write(text) {
      if (ended) return Promise.reject(new Error('process has exited'))
      return new Promise<void>((resolve, reject) =>
        child.stdin.write(text, (error) => (error ? reject(error) : resolve())),
      )
    },
    async resize(columns, rows) {
      if (!child.resize) throw new Error('process is not a PTY')
      await child.resize(columns, rows)
    },
    signal: (signal) => (request.pty && signal === 'SIGINT' ? handle.write('\x03') : close()),
    close,
  }
  try {
    if (stdinShell) await handle.write(`${powerShellEncoding.replaceAll('\n', '; ')}\n`)
    else if (request.stdin !== undefined) child.stdin.end(request.stdin)
    request.signal?.throwIfAborted()
    // Core aborts its call signal even on successful background handoff. Do not carry it into Job lifetime.
    request.signal?.removeEventListener('abort', abort)
    return handle
  } catch (cause) {
    request.signal?.removeEventListener('abort', abort)
    try {
      await close()
    } catch (cleanupError) {
      throw new AggregateError([cause, cleanupError], 'Windows process handoff and cleanup failed')
    }
    throw cause
  }
}
