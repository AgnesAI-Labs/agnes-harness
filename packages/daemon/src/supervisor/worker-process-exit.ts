import type { ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

const isDirectory = (dir: string): boolean => {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

const needsCallerCwd = (workerEntry: string, execArgv: readonly string[] = []): boolean => {
  if (!isAbsolute(workerEntry)) return true
  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i]
    if (!arg) continue
    const value =
      arg === '--import' || arg === '--loader'
        ? execArgv[i + 1]
        : arg.startsWith('--import=')
          ? arg.slice(9)
          : arg.startsWith('--loader=')
            ? arg.slice(9)
            : undefined
    if (value && !isAbsolute(value) && !value.startsWith('file:')) return true
  }
  return false
}

export const workerSpawnOptions = (
  pool: { config: { dataDir: string }; workerEntry: string; execArgv?: readonly string[]; spawn?: unknown },
  env: NodeJS.ProcessEnv,
) => ({
  ...(!pool.spawn && !needsCallerCwd(pool.workerEntry, pool.execArgv)
    ? { cwd: isDirectory(pool.config.dataDir) ? pool.config.dataDir : resolve(tmpdir()) }
    : {}),
  env,
  windowsHide: true,
  stdio: ['ignore', 'inherit', 'pipe', 'pipe', 'ipc'] as ['ignore', 'inherit', 'pipe', 'pipe', 'ipc'],
})

/** True while `child` is still running (neither exited with a code nor terminated by a signal). */
export const isWorkerChildAlive = (child: ChildProcess | undefined): boolean =>
  child !== undefined && child.exitCode === null && child.signalCode === null

/** The owning process, rather than its IPC link, determines whether plugin execution has ended. */
export function waitForWorkerExit(child: ChildProcess | undefined, timeoutMs?: number): Promise<boolean> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const onExit = (): void => finish(true)
    const onError = (): void => {
      if (child.pid === undefined) finish(true)
    }
    const finish = (exited: boolean): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      child.off('exit', onExit)
      child.off('error', onError)
      resolve(exited)
    }
    child.on('exit', onExit)
    child.on('error', onError)
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => finish(false), timeoutMs)
      timer.unref()
    }
  })
}

/** Capture the actual process generation that owns this channel before a slot can be reused. */
export function fenceWorker(link: { close(reason: string): void }, child: ChildProcess | undefined) {
  return async () => {
    link.close('permission-scoped teardown failed')
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    if (!(await waitForWorkerExit(child, 5000))) throw new Error('permission-scoped worker has not exited')
  }
}

/** Nobody owns an entry yet. Keep admission reserved even if its initial kill cannot be confirmed. */
export async function closeUnpublishedSession(
  channel: { closeSession(reason: string): Promise<void> },
  child: ChildProcess | undefined,
) {
  try {
    await channel.closeSession('permission admission failed')
  } catch {
    while (!(await waitForWorkerExit(child, 1000))) {
      try {
        child?.kill('SIGKILL')
      } catch {
        /* Keep the writer isolated until its exit is observed. */
      }
    }
  }
}
