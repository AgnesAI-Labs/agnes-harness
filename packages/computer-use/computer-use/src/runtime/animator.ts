import { type ChildProcessWithoutNullStreams, spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { VisualGesture } from '@agnes/cua-contract'

// The drawing process is private to this Host build. It receives one JSON instruction per line and
// answers with one JSON line. A failed or exited animator is never part of the execution session:
// the next instruction starts a fresh process.
export type AnimatorSpawner = (executable: string) => ChildProcessWithoutNullStreams

export type AnimatorRequest =
  | { method: 'light'; owner: string; window: string }
  | {
      method: 'point'
      owner: string
      window: string
      x: number
      y: number
      gesture: VisualGesture
      timeoutMs?: number
    }
  | { method: 'clear'; owner: string }
  | { method: 'clearAll' }

export interface AnimatorOptions {
  readonly executable?: string | undefined
  readonly spawn?: AnimatorSpawner
  readonly report?: (error: unknown) => void
}

export function animatorExecutable(
  platform: NodeJS.Platform = process.platform, // guards-allow-platform: select the bundled native animator.
  arch: string = process.arch, // guards-allow-platform: match the installed Helper architecture.
): string | undefined {
  if (platform !== 'darwin' && platform !== 'win32') return
  const name = platform === 'win32' ? 'agh-cua-animator.exe' : 'agh-cua-animator'
  const triple = `${platform}-${arch}`
  // In a source checkout this module is under src/runtime; in a bundled plugin it is at the
  // package root beside bundled-plugins. Both resolve to native/bin under the runtime root.
  const candidates = [
    join(import.meta.dirname, '..', '..', 'native', 'bin', triple, name),
    join(import.meta.dirname, 'native', 'bin', triple, name),
  ]
  return candidates.find((path) => existsSync(path))
}

interface PendingRequest {
  readonly resolve: () => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

interface Running {
  readonly process: ChildProcessWithoutNullStreams
  readonly pending: Map<number, PendingRequest>
  readonly stderrTail: string[]
  stopping: Promise<void> | undefined
}

const defaultSpawner: AnimatorSpawner = (executable) =>
  nodeSpawn(executable, [], {
    cwd: dirname(executable),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })

const defaultReport = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  try {
    process.emitWarning(`Computer Use animation: ${message}`)
  } catch {
    // Diagnostics must never affect execution.
  }
}

export class Animator {
  private current: Running | undefined
  private sequence = 0
  private readonly executable: string | undefined
  private readonly spawner: AnimatorSpawner
  private readonly report: (error: unknown) => void
  private readonly timeoutMs = 10_000

  constructor(options: AnimatorOptions = {}) {
    this.executable = options.executable ?? animatorExecutable()
    this.spawner = options.spawn ?? defaultSpawner
    this.report = options.report ?? defaultReport
  }

  get running() {
    return this.current !== undefined
  }

  /** Send one presentation instruction. Failures are reported and never affect the caller. */
  request(action: AnimatorRequest): Promise<void> {
    if (!this.executable) return Promise.resolve()
    if (!this.current && (action.method === 'clear' || action.method === 'clearAll')) {
      return Promise.resolve()
    }
    const running = this.current ?? this.start()
    if (!running) return Promise.resolve()
    const id = ++this.sequence
    const line = `${JSON.stringify({ id, ...action })}\n`
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = running.pending.get(id)
        if (!pending) return
        running.pending.delete(id)
        pending.reject(new Error('CUA_ANIMATOR_TIMEOUT'))
        void this.stop(running)
      }, this.timeoutMs)
      timer.unref()
      running.pending.set(id, { resolve, reject, timer })
      try {
        running.process.stdin.write(line)
      } catch {
        clearTimeout(timer)
        running.pending.delete(id)
        this.disconnected(running, 'CUA_ANIMATOR_EXITED')
        reject(new Error('CUA_ANIMATOR_EXITED'))
      }
    })
  }

  private start(): Running | undefined {
    const executable = this.executable
    if (!executable) return undefined
    let child: ChildProcessWithoutNullStreams
    try {
      child = this.spawner(executable)
    } catch (error) {
      this.report(error)
      return undefined
    }
    const pending = new Map<number, PendingRequest>()
    const stderrTail: string[] = []
    const running: Running = { process: child, pending, stderrTail, stopping: undefined }
    this.current = running
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      stderrTail.push(chunk)
      while (stderrTail.join('').length > 64 * 1024) stderrTail.shift()
    })
    child.stdout.setEncoding('utf8')
    let partial = ''
    child.stdout.on('data', (chunk: string) => {
      const text = partial + chunk
      const complete = text.lastIndexOf('\n') + 1
      partial = text.slice(complete)
      for (const line of text.slice(0, complete).split('\n').slice(0, -1)) {
        let reply: { id?: unknown; error?: unknown }
        try {
          reply = JSON.parse(line) as { id?: unknown; error?: unknown }
        } catch {
          void this.stop(running)
          return
        }
        if (typeof reply.id !== 'number') continue
        const request = pending.get(reply.id)
        if (!request) continue
        pending.delete(reply.id)
        clearTimeout(request.timer)
        if (typeof reply.error === 'string') request.reject(new Error(reply.error))
        else request.resolve()
      }
    })
    child.stdin.on('error', () => undefined)
    const gone = () => {
      this.disconnected(running, 'CUA_ANIMATOR_EXITED')
    }
    child.once('error', (error) => {
      this.report(error)
      gone()
    })
    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (running.stopping === undefined && (code !== 0 || signal !== null)) {
        const tail = stderrTail.join('').trim()
        this.report(
          new Error(
            `CUA_ANIMATOR_EXITED (${String(code)}, ${String(signal)})${tail ? `: ${tail.slice(-4096)}` : ''}`,
          ),
        )
      }
      gone()
    })
    return running
  }

  private disconnected(running: Running, reason: string) {
    if (this.current === running) this.current = undefined
    for (const [id, request] of running.pending) {
      running.pending.delete(id)
      clearTimeout(request.timer)
      request.reject(new Error(reason))
    }
  }

  private stop(running: Running): Promise<void> {
    if (running.stopping) return running.stopping
    const stopping = Promise.resolve()
      .then(() => {
        this.disconnected(running, 'CUA_ANIMATOR_EXITED')
        running.process.stdin.destroy()
        running.process.kill('SIGTERM')
      })
      .catch(() => undefined)
    running.stopping = stopping
    return stopping
  }

  async dispose() {
    const running = this.current
    if (running) await this.stop(running)
  }
}

let shared: Animator | undefined

export function sharedAnimator(): Animator {
  if (!shared) shared = new Animator()
  return shared
}
