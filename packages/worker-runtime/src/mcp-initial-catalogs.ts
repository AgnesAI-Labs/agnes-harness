import { mcpStablePrefix } from '@agnes/base'

/** How long a cold catalog attempt remains joinable. Matches the live apply cap. */
export const FIRST_ATTEMPT_TIMEOUT_MS = 10_000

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

/**
 * First catalog attempts that a later turn can join without starting a new connection budget.
 * A background server (cold historical restore) is skipped when the turn names other tools.
 * Attempts with no background server are always joined, which is the live apply path.
 */
export function createMcpInitialCatalogs() {
  const attempts = new Map<Promise<unknown>, { deadline: number; backgroundPrefix: string | undefined }>()
  return {
    track(ready: Promise<unknown>, timeoutMs: number, backgroundServerId?: string) {
      const backgroundPrefix =
        backgroundServerId === undefined ? undefined : mcpStablePrefix(backgroundServerId)
      attempts.set(ready, { deadline: performance.now() + timeoutMs, backgroundPrefix })
      const remove = () => {
        attempts.delete(ready)
      }
      void ready.then(remove, remove)
    },
    async settle(signal?: AbortSignal, explicitTools?: () => Iterable<string>) {
      if (signal?.aborted) return
      const names =
        explicitTools && [...attempts.values()].some(({ backgroundPrefix }) => backgroundPrefix)
          ? [...explicitTools()]
          : undefined
      await Promise.all(
        [...attempts]
          .filter(
            ([, { backgroundPrefix }]) =>
              !backgroundPrefix || !names || names.some((name) => name.startsWith(backgroundPrefix)),
          )
          .map(([ready, { deadline }]) => settledWithin([ready], deadline - performance.now(), signal)),
      )
    },
  }
}

export type McpInitialCatalogs = ReturnType<typeof createMcpInitialCatalogs>
