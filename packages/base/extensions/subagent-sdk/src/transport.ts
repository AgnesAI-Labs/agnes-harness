import { type ChildProcess, type ChildProcessByStdio, spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { isSea } from 'node:sea'
import type { Readable, Writable } from 'node:stream'
import { redactSecrets } from '@agnes/extension-api'
import {
  mergeWindowsEnvironment,
  startWindowsJobProcess,
  type WindowsJobProcess,
} from '@agnes/system-node/process-spawn'

export type EngineExit = { code: number | null; signal: string | null; error?: Error; stderr?: string }

const STDERR_TAIL_CHARS = 1024
const STDERR_BUFFER_CHARS = STDERR_TAIL_CHARS * 4
const ANSI_ESCAPE = new RegExp(
  `${String.fromCharCode(27)}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${String.fromCharCode(7, 27)}]*(?:${String.fromCharCode(7)}|${String.fromCharCode(27)}\\\\))`,
  'g',
)
const PROXY_ENV_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy'])
const CASE_PAIRED_NETWORK_KEYS = new Set(['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'])
const SAFE_NETWORK_ENV = [
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const
const SAFE_WINDOWS_ENV = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'SystemRoot',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
  'APPDATA',
  'LOCALAPPDATA',
  ...SAFE_NETWORK_ENV,
] as const
const SAFE_POSIX_ENV = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  ...SAFE_NETWORK_ENV,
] as const

const SAFE_PROXY_PROTOCOLS = new Set([
  'http:',
  'https:',
  'socks:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
])

function isSafeProxyValue(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `http://${trimmed}`)
    return (
      SAFE_PROXY_PROTOCOLS.has(parsed.protocol) &&
      !parsed.username &&
      !parsed.password &&
      !parsed.search &&
      !parsed.hash
    )
  } catch {
    return false
  }
}

function buildSafeBaseEnv(windows: boolean): Record<string, string> {
  const env: Record<string, string> = {}
  for (const name of windows ? SAFE_WINDOWS_ENV : SAFE_POSIX_ENV) {
    const key = windows
      ? Object.keys(process.env).find((candidate) => candidate.toUpperCase() === name.toUpperCase())
      : name
    const value = key ? process.env[key] : undefined
    if (!key || value === undefined) continue
    if (PROXY_ENV_KEYS.has(name.toLowerCase()) && !isSafeProxyValue(value)) continue
    env[key] = value
  }
  return env
}

function mergePosixEnv(
  base: Record<string, string>,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  const merged = { ...base }
  if (!overrides) return merged
  for (const key of Object.keys(overrides)) {
    const lower = key.toLowerCase()
    if (CASE_PAIRED_NETWORK_KEYS.has(lower)) {
      for (const inherited of Object.keys(merged)) {
        if (inherited.toLowerCase() === lower && inherited !== key) delete merged[inherited]
      }
    }
  }
  return Object.assign(merged, overrides)
}

function sliceSafeTail(text: string, limit: number): string {
  const sliced = text.length > limit ? text.slice(-limit) : text
  const first = sliced.length > 0 ? sliced.charCodeAt(0) : 0
  return first >= 0xdc00 && first <= 0xdfff ? sliced.slice(1) : sliced
}

function captureStderr(stream: NodeJS.ReadableStream): () => string {
  let tail = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    tail = sliceSafeTail(tail + chunk, STDERR_BUFFER_CHARS)
  })
  return () =>
    sliceSafeTail(
      redactSecrets(tail.replace(ANSI_ESCAPE, ''))
        .replace(/[\p{C}\s]+/gu, ' ')
        .trim(),
      STDERR_TAIL_CHARS,
    ).trim()
}

function posixGroupExists(pid: number): boolean {
  try {
    process.kill(-pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function signalPosixGroup(
  child: Pick<ChildProcess, 'pid' | 'kill'>,
  signal: NodeJS.Signals,
  directChildExited: boolean,
): boolean {
  if (child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false
    }
  }
  if (!directChildExited) {
    child.kill(signal)
    return true
  }
  return false
}

function isFailedExit(code: number | null, signal: string | null, error?: Error): boolean {
  return error !== undefined || (code !== null && code !== 0) || signal !== null
}
export type ExternalCommand = {
  command: string
  args?: readonly string[]
  cwd: string
  env?: Readonly<Record<string, string>>
  /** Set `ignore` for argv-only one-shot CLIs that wait for stdin EOF when given a pipe. */
  stdin?: 'pipe' | 'ignore'
  /** Trusted Host launch resources, never model input. */
  launch?: Readonly<{ windowsNodeExecutable?: string }>
  /** Only a deployment that verified the wrapper may choose argv-proxy. */
  windowsBatch?: 'script' | 'argv-proxy'
}

/** Shared pipes only. SDK and ACP retain their own authorization and wire protocols. */
export class ExternalProcess {
  readonly ready: Promise<void>
  readonly exited: Promise<EngineExit>
  readonly closed: Promise<void>
  private child: ChildProcessByStdio<Writable | null, Readable, Readable> | WindowsJobProcess | undefined
  private readonly controller = new AbortController()
  private readonly stdinIgnored: boolean
  private closing: Promise<void> | undefined
  private ended = false
  private posixKillRequested = false
  private posixAbortedLaunch = false
  private posixDirectExited = false
  private posixGroupAlive = true
  private posixCancelDrain: (() => void) | undefined
  private posixForceClose: (() => void) | undefined
  private resolveExit!: (result: EngineExit) => void
  private resolveClose!: () => void

  constructor(command: ExternalCommand, output: (text: string) => void, fail: (error: Error) => void) {
    this.stdinIgnored = command.stdin === 'ignore'
    this.exited = new Promise((resolve) => {
      this.resolveExit = resolve
    })
    this.closed = new Promise((resolve) => {
      this.resolveClose = resolve
    })
    this.ready = this.start(command, output).catch((cause: unknown) => {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      this.ended = true
      if (this.posixAbortedLaunch) {
        this.resolveExit({ code: null, signal: 'SIGKILL' })
        this.resolveClose()
        throw error
      }
      this.resolveExit({ code: null, signal: null, error })
      if (!this.child) this.resolveClose()
      fail(error)
      throw error
    })
    void this.ready.catch(() => undefined)
  }
  private async start(command: ExternalCommand, output: (text: string) => void) {
    const windows = process.platform === 'win32' // guards-allow-platform: external child launch leaf.
    const env = buildSafeBaseEnv(windows)
    if (windows) {
      const nodeExecutable = command.launch?.windowsNodeExecutable ?? (isSea() ? undefined : process.execPath)
      if (
        !nodeExecutable ||
        !isAbsolute(nodeExecutable) ||
        (isSea() && nodeExecutable.toLowerCase() === process.execPath.toLowerCase())
      )
        throw new Error(
          'Windows child engines require a trusted Node runtime separate from the SEA executable',
        )
      const child = await startWindowsJobProcess([command.command, ...(command.args ?? [])], {
        cwd: command.cwd,
        env: mergeWindowsEnvironment(env, command.env),
        nodeExecutable,
        signal: this.controller.signal,
        // Arbitrary configured scripts retain script semantics; never guess that a .cmd is an argv proxy.
        windowsBatch: command.windowsBatch ?? 'script',
      })
      this.child = child
      child.stdin.on('error', () => undefined)
      if (this.stdinIgnored) child.stdin.end()
      const stderrTail = captureStderr(child.stderr)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', output)
      void child.completion.then((result) => {
        this.ended = true
        const stderr = isFailedExit(result.code, result.signal, result.error) ? stderrTail() : ''
        this.resolveExit({
          code: result.code,
          signal: result.signal,
          ...(result.error ? { error: result.error } : {}),
          ...(stderr ? { stderr } : {}),
        })
        this.resolveClose()
      })
      return
    }
    if (this.controller.signal.aborted) {
      this.posixAbortedLaunch = true
      throw new Error('child engine launch aborted')
    }
    const child = spawn(command.command, [...(command.args ?? [])], {
      cwd: command.cwd,
      env: mergePosixEnv(env, command.env),
      stdio: this.stdinIgnored ? ['ignore', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      detached: true,
    }) as ChildProcessByStdio<Writable | null, Readable, Readable>
    child.stdin?.on('error', () => undefined)
    child.stdout.on('error', () => undefined)
    child.stderr.on('error', () => undefined)
    const stderrTail = captureStderr(child.stderr)
    let lastOutputAt = 0
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      lastOutputAt = Date.now()
      output(chunk)
    })
    let exitResult: { code: number | null; signal: string | null } | undefined
    let drain: NodeJS.Timeout | undefined
    let orphanKill: NodeJS.Timeout | undefined
    let settled = false
    const clearDrain = () => {
      clearTimeout(drain)
      clearTimeout(orphanKill)
    }
    this.posixCancelDrain = clearDrain
    const destroyStreams = () => {
      child.stdin?.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const finish = (code: number | null, signal: string | null, error?: Error) => {
      if (settled) return
      settled = true
      clearDrain()
      this.ended = true
      const resolved = exitResult ?? { code, signal }
      const stderr = isFailedExit(resolved.code, resolved.signal, error) ? stderrTail() : ''
      this.resolveExit({
        ...resolved,
        ...(error ? { error } : {}),
        ...(stderr ? { stderr } : {}),
      })
      this.resolveClose()
    }
    this.posixForceClose = () => {
      destroyStreams()
      finish(exitResult?.code ?? null, exitResult?.signal ?? 'SIGKILL')
    }
    // Wait for `close` so buffered stdout chunks drain before exit settles; bound idle orphan grandchildren.
    child.once('exit', (code, signal) => {
      this.posixDirectExited = true
      exitResult = { code, signal }
      if (child.pid !== undefined) this.posixGroupAlive = posixGroupExists(child.pid)
      if (this.posixKillRequested) {
        if (!this.posixGroupAlive) {
          destroyStreams()
          finish(code, signal)
        }
        return
      }
      const exitedAt = Date.now()
      const checkDrain = () => {
        if (settled || this.posixKillRequested) return
        const activeOutput = child.stdout.readableLength > 0 || Date.now() - lastOutputAt < 100
        if (activeOutput && Date.now() - exitedAt < 2000) {
          drain = setTimeout(checkDrain, 100)
          drain.unref()
          return
        }
        if (child.pid !== undefined && this.posixGroupAlive && signalPosixGroup(child, 'SIGTERM', true)) {
          orphanKill = setTimeout(() => {
            if (settled || this.posixKillRequested) return
            if (this.posixGroupAlive) signalPosixGroup(child, 'SIGKILL', true)
            destroyStreams()
            finish(code, signal)
          }, 500)
          orphanKill.unref()
          return
        }
        this.posixGroupAlive = false
        destroyStreams()
        finish(code, signal)
      }
      drain = setTimeout(checkDrain, 500)
      drain.unref()
    })
    child.once('close', (code, signal) => finish(code, signal))
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        child.off('spawn', onSpawn)
        child.off('error', onError)
        this.controller.signal.removeEventListener('abort', onAbort)
      }
      const onSpawn = () => {
        cleanup()
        this.child = child
        child.once('error', (error) => finish(null, null, error))
        resolve()
      }
      const onError = (error: Error) => {
        cleanup()
        clearDrain()
        settled = true
        reject(error)
      }
      const onAbort = () => {
        cleanup()
        clearDrain()
        this.posixAbortedLaunch = true
        settled = true
        let finalized = false
        let fallback: NodeJS.Timeout | undefined
        const done = () => {
          if (finalized) return
          finalized = true
          clearTimeout(fallback)
          child.off('spawn', terminate)
          child.off('exit', done)
          child.off('close', done)
          child.off('error', done)
          destroyStreams()
          reject(new Error('child engine launch aborted'))
        }
        const terminate = () => {
          clearTimeout(fallback)
          signalPosixGroup(child, 'SIGKILL', false)
          destroyStreams()
          if (child.exitCode !== null || child.signalCode !== null) {
            done()
            return
          }
          child.once('exit', done)
          child.once('close', done)
          fallback = setTimeout(done, 500)
          fallback.unref()
        }
        child.on('error', () => undefined)
        child.once('error', done)
        if (child.pid !== undefined) {
          terminate()
        } else {
          child.once('spawn', terminate)
          fallback = setTimeout(done, 500)
          fallback.unref()
        }
      }
      child.once('spawn', onSpawn)
      child.once('error', onError)
      this.controller.signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  async write(text: string): Promise<void> {
    await this.ready
    if (this.stdinIgnored || this.ended || this.closing || !this.child?.stdin)
      throw new Error('child engine is closed')
    const stdin = this.child.stdin
    return new Promise<void>((resolve, reject) =>
      stdin.write(text, (error) => (error ? reject(error) : resolve())),
    )
  }
  kill(): Promise<void> {
    this.closing ??= (async () => {
      this.posixKillRequested = true
      this.posixCancelDrain?.()
      this.controller.abort()
      await this.ready.catch(() => undefined)
      const child = this.child
      let escalation: NodeJS.Timeout | undefined
      let forceClose: NodeJS.Timeout | undefined
      if (child && !('terminate' in child) && !this.ended) {
        child.stdin?.destroy()
        if (this.posixDirectExited && !this.posixGroupAlive) {
          this.posixForceClose?.()
        } else {
          const signaled = signalPosixGroup(child, 'SIGTERM', this.posixDirectExited)
          if (!signaled && this.posixDirectExited) {
            this.posixGroupAlive = false
            this.posixForceClose?.()
          } else {
            escalation = setTimeout(() => {
              if (this.ended) return
              if (!this.posixDirectExited || this.posixGroupAlive)
                signalPosixGroup(child, 'SIGKILL', this.posixDirectExited)
              forceClose = setTimeout(() => this.posixForceClose?.(), 200)
              forceClose.unref()
            }, 1000)
            escalation.unref()
          }
        }
      }
      try {
        const result = await this.exited
        if (result.error) throw result.error
      } finally {
        clearTimeout(escalation)
        clearTimeout(forceClose)
      }
    })()
    return this.closing
  }
}
