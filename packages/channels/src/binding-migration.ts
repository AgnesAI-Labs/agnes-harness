import { createHash } from 'node:crypto'
import type { ChannelInstance, OwnedStore } from '@agnes/extension-api'

export function instanceStorageKey(owner: string, instanceId: string): string {
  return createHash('sha256').update(`${owner}\0${instanceId}`).digest('hex').slice(0, 32)
}

export function legacyInstanceFingerprint(instance: ChannelInstance): string {
  return createHash('sha256').update(JSON.stringify(instance)).digest('hex')
}

/**
 * Binding invalidation fingerprint over `credentialRefs`, `workspace`, and `agent`.
 * Editing `allowFrom`, `requireMention`, or non-sensitive `config` preserves bindings, while
 * changing credentials, workspace, or agent invalidates prior bindings.
 */
export function bindingScopeFingerprint(
  instance: Pick<ChannelInstance, 'credentialRefs' | 'workspace' | 'agent'>,
): string {
  const credentialRefs = Object.fromEntries(
    Object.entries(instance.credentialRefs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  return createHash('sha256')
    .update(
      JSON.stringify({
        credentialRefs,
        workspace: instance.workspace,
        agent: instance.agent,
      }),
    )
    .digest('hex')
}

export const stableBindingKey = (instanceKey: string): string => `bindings:${instanceKey}`
export const bindingCredentialKey = (instanceKey: string): string => `bindings:cred:${instanceKey}`
export const legacyBindingKey = (instanceKey: string, legacyInstanceFp: string): string =>
  `bindings:${instanceKey}:${legacyInstanceFp}`

/**
 * Resolves the stable binding key `bindings:${instanceKey}` paired with its credential fingerprint
 * marker `bindings:cred:${instanceKey}`.
 * - Migrates a matching legacy `bindings:${instanceKey}:${legacyInstanceFp}` entry when present.
 * - Invalidates (clears) bindings when the stored credential fingerprint differs from `credentialFp`.
 * - In `readOnly` mode (recovery snapshots), inspects without mutating the store.
 */
export function loadStableBindings(
  store: OwnedStore,
  instanceKey: string,
  credentialFp: string,
  legacyInstanceFp: string,
  opts?: { readOnly?: boolean },
): { key: string; migrated: boolean; invalidated?: boolean } {
  const stableKey = stableBindingKey(instanceKey)
  const credKey = bindingCredentialKey(instanceKey)
  const legacyKey = legacyBindingKey(instanceKey, legacyInstanceFp)

  if (opts?.readOnly === true) {
    const existing = store.get(stableKey)
    const storedCred = store.get(credKey)
    if (existing !== undefined) {
      if (storedCred !== credentialFp) return { key: stableKey, migrated: false, invalidated: true }
      return { key: stableKey, migrated: false }
    }
    const legacy = store.get(legacyKey)
    if (legacy !== undefined && (storedCred === undefined || storedCred === credentialFp))
      return { key: legacyKey, migrated: false }
    return { key: stableKey, migrated: false }
  }

  let migrated = false
  let invalidated = false
  store.transaction(() => {
    const existing = store.get(stableKey)
    const storedCred = store.get(credKey)
    if (existing !== undefined) {
      if (storedCred !== credentialFp) {
        store.delete(stableKey)
        store.set(credKey, credentialFp)
        invalidated = true
      }
      if (store.get(legacyKey) !== undefined) store.delete(legacyKey)
      return
    }
    const legacy = store.get(legacyKey)
    if (legacy !== undefined && (storedCred === undefined || storedCred === credentialFp)) {
      store.set(stableKey, legacy)
      store.set(credKey, credentialFp)
      store.delete(legacyKey)
      migrated = true
      return
    }
    if (legacy !== undefined) store.delete(legacyKey)
    if (storedCred !== credentialFp) store.set(credKey, credentialFp)
  })
  return { key: stableKey, migrated, ...(invalidated ? { invalidated: true } : {}) }
}

export function deleteInstanceBindings(store: OwnedStore, instanceKey: string): void {
  store.transaction(() => {
    store.delete(stableBindingKey(instanceKey))
    store.delete(bindingCredentialKey(instanceKey))
  })
}

export function pruneOrphanedBindings(
  store: OwnedStore,
  activeInstanceKeys: ReadonlySet<string>,
  assertCurrent: () => void,
): void {
  const keep = new Set<string>()
  for (const key of activeInstanceKeys) {
    keep.add(stableBindingKey(key))
    keep.add(bindingCredentialKey(key))
  }
  store.transaction(() => {
    let cursor: string | undefined
    do {
      assertCurrent()
      const page = store.scan({ prefix: 'bindings:', limit: 100, ...(cursor ? { cursor } : {}) })
      for (const row of page.rows) if (!keep.has(row.key)) store.delete(row.key)
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error('Channel storage cursor did not advance')
      cursor = page.nextCursor
    } while (cursor)
  })
}
