import { readFile } from 'node:fs/promises'

export async function loadJournal<T>(
  resolvePath: () => string,
  decode: (value: unknown) => T,
  recover: (error: unknown) => T,
): Promise<T> {
  // Scope checks belong outside the read error handling.
  const path = resolvePath()
  try {
    return decode(JSON.parse(await readFile(path, 'utf8')))
  } catch (error) {
    return recover(error)
  }
}

export async function serializeJournal<T>(
  tails: Map<string, Promise<unknown>>,
  profile: string,
  action: () => Promise<T>,
): Promise<T> {
  const prior = tails.get(profile) ?? Promise.resolve()
  const run = prior.catch(() => undefined).then(action)
  tails.set(profile, run)
  try {
    return await run
  } finally {
    if (tails.get(profile) === run) tails.delete(profile)
  }
}
