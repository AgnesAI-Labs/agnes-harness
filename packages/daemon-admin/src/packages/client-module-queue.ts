import type { ClientModuleRegistry } from './client-modules.js'

type Input = Parameters<ClientModuleRegistry['list']>[0]
type Result = ReturnType<ClientModuleRegistry['list']>

// Editable failures and pending reloads are projected after the inventory is hashed.
const hasLocalState = (inventory: Input['inventory']) =>
  inventory.packages.some((row) => row.localFailure !== undefined || row.localReloadRequired)

export function createClientModuleQueue(closed: () => boolean) {
  const tails = new Map<string, Promise<void>>()
  const pending = new Map<string, { input: Input; result: Result }>()
  const serialize = async <T>(profile: string, task: () => Promise<T>): Promise<T> => {
    pending.delete(profile)
    const previous = tails.get(profile) ?? Promise.resolve()
    let release!: () => void
    const next = new Promise<void>((resolvePromise) => {
      release = resolvePromise
    })
    const queued = previous.then(() => next)
    tails.set(profile, queued)
    await previous
    try {
      if (closed()) throw new Error('Client module registry is closed')
      return await task()
    } finally {
      release()
      if (tails.get(profile) === queued) tails.delete(profile)
    }
  }

  // Only the last queued operation can accept another reader. A refresh or asset read
  // is an ordering boundary, even if it leaves the inventory hash unchanged.
  function list(input: Input, read: () => Result): Result {
    const { profile } = input
    const prior = pending.get(profile)
    if (
      prior &&
      !input.archive &&
      input.profileDirectory === prior.input.profileDirectory &&
      input.sessionId === prior.input.sessionId &&
      input.inventory.profile === prior.input.inventory.profile &&
      input.inventory.hash === prior.input.inventory.hash &&
      (input.inventory === prior.input.inventory ||
        (!hasLocalState(input.inventory) && !hasLocalState(prior.input.inventory))) &&
      Boolean(input.additive) === Boolean(prior.input.additive) &&
      Boolean(input.presentation) === Boolean(prior.input.presentation)
    )
      return prior.result

    // serialize always awaits its predecessor before running the task.
    const result = serialize(profile, () => {
      if (pending.get(profile)?.result === result) pending.delete(profile)
      return read()
    })
    if (!input.archive && !closed()) pending.set(profile, { input, result })
    return result
  }
  return { tails, serialize, list, clearLists: () => pending.clear() }
}
