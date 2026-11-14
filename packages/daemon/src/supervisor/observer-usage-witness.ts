import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import type { UsagePreparationCheckpoint, UsageStorageBudget } from '@agnes/observability/observer'
import { jcs, sha256Hex } from '@agnes/protocol'
import { openObserverContinuityStore } from '@agnes/system-node'
import { resolveObserverRoot } from './observer-root.js'

type Control = {
  get<T>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
}
/** Side-effect-free path identity for quota admission before any witness/store bootstrap. */
export function usagePreparationLocation(input: {
  home: string
  profile: string
  persistence?: string
  root: string
}) {
  const namespace = sha256Hex(jcs([input.home, input.profile, input.persistence ?? 'unsupported']))
  const key = sha256Hex(jcs(['usage-preparation-v1', namespace]))
  return { namespace, key, path: join(input.root, `${key}.json`) }
}
/** Journal evidence is distinct from session prepared IDs. Missing enrollment never means empty. */
export function usagePreparationWitness(input: {
  home: string
  profile: string
  persistence?: string
  root: string
  control: Control
  budget: UsageStorageBudget
  openPrivate?(): Promise<Awaited<ReturnType<typeof openObserverContinuityStore>>>
}) {
  const { namespace, key } = usagePreparationLocation(input)
  const account = input.budget.account('outside-preparation-checkpoint')
  const write = async (
    store: Awaited<ReturnType<typeof openObserverContinuityStore>>,
    key: string,
    row: unknown,
    signal: AbortSignal,
    previous?: unknown,
  ) => {
    const size = Buffer.byteLength(JSON.stringify(row) + '\n')
    account.reserve(size, true)
    try {
      await store.write(key, row, signal, previous)
      account.replace(size)
    } catch (error) {
      account.quarantine()
      throw error
    }
  }
  const open = async (signal: AbortSignal) => {
    if (!input.persistence) throw Error('observerContinuityUnavailable')
    const home = await realpath(input.home),
      persistence = await realpath(input.persistence),
      root = await resolveObserverRoot(input.root)
    const contains = (a: string, b: string) => {
      const p = relative(a, b)
      return p === '' || (!isAbsolute(p) && p !== '..' && !p.startsWith(`..${sep}`))
    }
    if ([home, dirname(persistence)].some((path) => contains(path, root) || contains(root, path)))
      throw Error('observerContinuityRootOverlap')
    const identity = async (path: string) => {
      const value = await stat(path, { bigint: true })
      if (value.ino <= 0n) throw Error('observerFileIdentityUnavailable')
      return `${value.dev}:${value.ino}`
    }
    const binding = {
      home,
      persistence,
      profile: input.profile,
      homeIdentity: await identity(home),
      persistenceIdentity: await identity(persistence),
    }
    const store = input.openPrivate
      ? await input.openPrivate()
      : await openObserverContinuityStore({ root, drainOnAbort: true }, signal)
    signal.throwIfAborted()
    const local = await input.control.get<{ continuityId: string; binding: typeof binding }>(
      `preparation/${namespace}`,
    )
    const outside = (await store.read(key, signal)) as
      | {
          version: 1
          continuityId: string
          namespace: string
          binding: typeof binding
          checkpoint: UsagePreparationCheckpoint | null
        }
      | undefined
    if (outside) account.replace(Buffer.byteLength(JSON.stringify(outside) + '\n'))
    if (!local && !outside) {
      const row = {
        version: 1 as const,
        continuityId: store.continuityId,
        namespace,
        binding,
        checkpoint: null,
      }
      await input.control.set(`preparation/${namespace}`, { continuityId: store.continuityId, binding })
      await write(store, key, row, signal)
      return { store, key, row }
    }
    if (
      !local ||
      !outside ||
      outside.version !== 1 ||
      outside.namespace !== namespace ||
      outside.continuityId !== store.continuityId ||
      local.continuityId !== store.continuityId ||
      jcs(local.binding) !== jcs(binding) ||
      jcs(outside.binding) !== jcs(binding)
    )
      throw Error('replayWindowUnknown')
    return { store, key, row: outside }
  }
  return {
    namespace,
    async read(signal: AbortSignal): Promise<UsagePreparationCheckpoint | null> {
      return (await open(signal)).row.checkpoint
    },
    async commit(checkpoint: UsagePreparationCheckpoint, signal: AbortSignal) {
      const { store, key, row } = await open(signal)
      if (
        checkpoint.namespace !== namespace ||
        (row.checkpoint &&
          (checkpoint.journalId !== row.checkpoint.journalId ||
            checkpoint.sequence < row.checkpoint.sequence))
      )
        throw Error('replayWindowUnknown')
      await write(store, key, { ...row, checkpoint }, signal, row)
    },
  }
}
