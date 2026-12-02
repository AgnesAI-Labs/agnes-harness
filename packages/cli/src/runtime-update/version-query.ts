import { randomUUID } from 'node:crypto'
import { createPlatform } from '@agnes/host'
import type { RuntimeVersionQueryPort } from '@agnes/protocol'
import type { RuntimeBuildInfo, RuntimeUpdateCheck } from '@agnes/protocol/gen/app-server'
import { GithubReadError, githubMainSha } from './github-read.js'

/** Per-daemon observations only. Neither a check nor its result grants installation authority. */
export function createVersionQuery(
  build: RuntimeBuildInfo,
  options: { fetcher?: typeof fetch; now?: () => number } = {},
): RuntimeVersionQueryPort {
  const identity = Object.freeze({ ...build })
  // Host owns platform detection; the snapshot is read once because neither value changes at runtime.
  const { os: platform, arch } = createPlatform().snapshot()
  let pending: Promise<RuntimeUpdateCheck> | undefined
  let lastCheck: RuntimeUpdateCheck | null = null
  let lastError: string | null = null
  const get = () => ({
    build: { ...identity },
    node: process.version,
    platform,
    arch,
    canCheck: true,
    canInstall: false as const,
    lastCheck: lastCheck && { ...lastCheck },
    lastError,
  })
  const check = (): Promise<RuntimeUpdateCheck> => {
    if (!pending) {
      pending = githubMainSha(options.fetcher)
        .then((targetSha) => {
          const value: RuntimeUpdateCheck = {
            checkId: randomUUID(),
            checkedAt: new Date((options.now ?? Date.now)()).toISOString(),
            runningSha: identity.commit,
            targetSha,
            status:
              identity.commit === null ? 'unknown' : identity.commit === targetSha ? 'same' : 'different',
          }
          lastCheck = { ...value }
          lastError = null
          return value
        })
        .catch((error) => {
          lastError = error instanceof GithubReadError ? error.code : 'github-unavailable'
          throw error
        })
        .finally(() => {
          pending = undefined
        })
    }
    return pending.then((value) => ({ ...value }))
  }
  return { get, check }
}
