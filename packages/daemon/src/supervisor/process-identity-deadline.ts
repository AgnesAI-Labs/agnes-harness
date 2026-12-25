import type { ProcessIdentity } from '@agnes/host'

export async function queryProcessIdentityWithDeadline(
  pid: number,
  query: (pid: number) => Promise<ProcessIdentity>,
  timeoutMs: number,
): Promise<ProcessIdentity> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(() => query(pid)),
      new Promise<ProcessIdentity>((resolve) => {
        timer = setTimeout(() => resolve({ state: 'unknown', reason: 'identity deadline' }), timeoutMs)
        timer.unref()
      }),
    ])
  } catch {
    return { state: 'unknown', reason: 'identity query failed' }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
