import { mcpServerExtensionId, mcpStablePrefix } from '@agnes/base'

export { FIRST_ATTEMPT_TIMEOUT_MS } from './mcp-attempt-budget.js'

/** Waits until every attempt settled, the deadline elapsed, or the caller aborted. Never rejects. */
export async function settledWithin(
  attempts: readonly Promise<unknown>[],
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!attempts.length || ms <= 0 || signal?.aborted) return
  let timer: ReturnType<typeof setTimeout> | undefined
  let aborted: (() => void) | undefined
  try {
    await Promise.race([
      Promise.allSettled(attempts),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
      ...(signal
        ? [
            new Promise<void>((resolve) => {
              aborted = resolve
              signal.addEventListener('abort', aborted, { once: true })
            }),
          ]
        : []),
    ])
  } finally {
    clearTimeout(timer)
    if (aborted) signal?.removeEventListener('abort', aborted)
  }
}

/** Attested owner of a known tool, plus notice when that attribution changes. */
export type McpCatalogEvidence = {
  owner(name: string): string | undefined
  subscribe(listener: () => void): () => void
}

/**
 * A background server stays selected when a named tool has no owner yet, or when this server is that
 * owner. A resolved tool does not keep a different server selected. No names means join every attempt.
 */
function selectsBackground(
  serverId: string,
  names: readonly string[],
  ownerOf: ((name: string) => string | undefined) | undefined,
): boolean {
  const ownerId = mcpServerExtensionId(serverId)
  const prefix = mcpStablePrefix(serverId)
  return names.some((name) => {
    const owner = ownerOf?.(name)
    return owner ? owner === ownerId : name.startsWith(prefix)
  })
}

/**
 * First catalog attempts that a later turn can join without starting a new connection budget.
 * A background server (cold historical restore) is skipped when the turn names other tools.
 * Attempts with no background server are always joined, which is the live apply path.
 * Owner evidence that arrives during the wait drops a server that no longer matches.
 */
export function createMcpInitialCatalogs() {
  const attempts = new Map<Promise<unknown>, { deadline: number; serverId: string | undefined }>()
  const trackUntil = (ready: Promise<unknown>, deadline: number, backgroundServerId?: string) => {
    attempts.set(ready, { deadline, serverId: backgroundServerId })
    const remove = () => {
      attempts.delete(ready)
    }
    void ready.then(remove, remove)
  }
  return {
    track(ready: Promise<unknown>, timeoutMs: number, backgroundServerId?: string) {
      trackUntil(ready, performance.now() + timeoutMs, backgroundServerId)
    },
    trackUntil,
    async settle(
      signal?: AbortSignal,
      explicitTools?: () => Iterable<string>,
      evidence?: McpCatalogEvidence,
    ) {
      if (signal?.aborted) return
      const named = Boolean(
        explicitTools && [...attempts.values()].some((attempt) => attempt.serverId !== undefined),
      )
      const names = () => (named && explicitTools ? [...explicitTools()] : undefined)
      const chosen = () =>
        [...attempts].filter(([, attempt]) => {
          const listed = names()
          return (
            attempt.serverId === undefined ||
            listed === undefined ||
            selectsBackground(attempt.serverId, listed, evidence?.owner)
          )
        })
      const join = (ready: Promise<unknown>, deadline: number, stopSignal: AbortSignal | undefined) =>
        settledWithin([ready], deadline - performance.now(), stopSignal)
      const wait = async (): Promise<void> => {
        if (signal?.aborted) return
        const current = chosen()
        if (!current.length) return
        const subscribe = evidence?.subscribe
        if (!subscribe || !named) {
          await Promise.all(current.map(([ready, attempt]) => join(ready, attempt.deadline, signal)))
          return
        }
        const child = new AbortController()
        const onAbort = () => child.abort()
        signal?.addEventListener('abort', onAbort, { once: true })
        let stop = () => {}
        let finishAgain = () => {}
        let changed = false
        try {
          const again = new Promise<void>((resolve) => {
            finishAgain = resolve
            stop = subscribe(() => {
              const still = new Set(chosen().map(([ready]) => ready))
              if (still.size === current.length && current.every(([ready]) => still.has(ready))) return
              changed = true
              resolve()
            })
          })
          await Promise.race([
            Promise.all(current.map(([ready, attempt]) => join(ready, attempt.deadline, child.signal))),
            again,
          ])
        } finally {
          stop()
          finishAgain()
          child.abort()
          signal?.removeEventListener('abort', onAbort)
        }
        if (changed && !signal?.aborted) await wait()
      }
      await wait()
    },
  }
}

export type McpInitialCatalogs = ReturnType<typeof createMcpInitialCatalogs>
