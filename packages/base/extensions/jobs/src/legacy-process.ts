import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { SandboxProcess, ToolContext } from '@agnes/extension-api'

/** How long output may still arrive after the shell exits, before a pipe held elsewhere is let go. */
const OUTPUT_DRAIN_MS = 1_000

/** Compatibility for older Hosts: still goes through the public confine port. No PTY fallback. */
export async function legacyProcess(
  ctx: Pick<ToolContext, 'signal' | 'sandbox'>,
  raw: string[],
  cwd: string,
): Promise<SandboxProcess> {
  const windows = process.platform === 'win32' // guards-allow-platform: process group backend
  if (windows) throw new Error('SANDBOX_UNAVAILABLE: Windows requires the Host process port')
  const argv = await ctx.sandbox.confine(raw)
  ctx.signal.throwIfAborted()
  const env: Record<string, string> = { PYTHONUNBUFFERED: '1', PYTHONUTF8: '1' }
  for (const key of ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP'])
    if (process.env[key] !== undefined) env[key] = process.env[key]!
  const child = spawn(argv[0]!, argv.slice(1), { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let ended = false,
    killed = false,
    cleanupError: Error | undefined
  const signalGroup = (signal: NodeJS.Signals) => {
    if (!child.pid || killed) return
    try {
      process.kill(-child.pid, signal)
    } catch (error) {
      // Once absent, this identity must never be signalled again after a delayed exit event.
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') killed = true
      throw error
    }
    if (signal === 'SIGKILL') killed = true
  }
  let drain: ReturnType<typeof setTimeout> | undefined,
    detachedOutput = false
  child.once('exit', () => {
    // As the Host's process port does: a process that left the group (a daemon that called setsid)
    // can hold the pipes open for good, so the output is let go a moment after the exit.
    drain = setTimeout(() => {
      detachedOutput = true
      child.stdout.destroy()
      child.stderr.destroy()
    }, OUTPUT_DRAIN_MS)
    try {
      signalGroup('SIGKILL')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') cleanupError = error as Error
    }
  })
  const exited = new Promise<import('@agnes/extension-api').ProcessExit>((resolve) =>
    child.once('close', (code, signal) => {
      ended = true
      clearTimeout(drain)
      resolve({
        code,
        ...(signal ? { signal } : {}),
        ...(cleanupError ? { error: cleanupError } : {}),
        ...(detachedOutput ? { detachedOutput: true as const } : {}),
      })
    }),
  )
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve)
    child.once('error', reject)
  })
  child.stdin.on('error', () => undefined)
  return {
    enforcement: ctx.sandbox.enforcement(),
    exited,
    onOutput(listener) {
      const out = new StringDecoder('utf8'),
        err = new StringDecoder('utf8')
      const stdout = (bytes: Buffer) => listener({ stream: 'stdout', text: out.write(bytes) })
      const stderr = (bytes: Buffer) => listener({ stream: 'stderr', text: err.write(bytes) })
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
      try {
        if (!ended) signalGroup('SIGKILL')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      const result = await exited
      if (result.error) throw result.error
    },
  }
}
