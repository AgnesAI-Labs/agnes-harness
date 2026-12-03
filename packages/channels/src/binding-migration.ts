import { createHash } from 'node:crypto'
import type { ChannelInstance, OwnedStore } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import { checkpointStorageKey } from './checkpoint.js'

export function instanceStorageKey(owner: string, instanceId: string): string {
  return createHash('sha256').update(`${owner}\0${instanceId}`).digest('hex').slice(0, 32)
}

export function legacyInstanceFingerprint(instance: ChannelInstance): string {
  return createHash('sha256').update(JSON.stringify(instance)).digest('hex')
}

/**
 * Binding invalidation fingerprint strictly over canonicalized `credentialRefs`.
 * Editing policy, metadata, or default `workspace`/`agent` (used only for `auto-create`) preserves
 * existing explicit session bindings; workspace authorization is enforced dynamically via
 * `allowedWorkspaces` instead.
 */
export function bindingScopeFingerprint(instance: Pick<ChannelInstance, 'credentialRefs'>): string {
  const credentialRefs = Object.fromEntries(
    Object.entries(instance.credentialRefs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  )
  return createHash('sha256').update(JSON.stringify(credentialRefs)).digest('hex')
}

export const stableBindingKey = (instanceKey: string): string => `bindings:${instanceKey}`
export const bindingCredentialKey = (instanceKey: string): string => `bindings:cred:${instanceKey}`
export const legacyBindingKey = (instanceKey: string, legacyInstanceFp: string): string =>
  `bindings:${instanceKey}:${legacyInstanceFp}`

function stampLegacyBindingsWorkspace(raw: JsonValue, legacyWorkspace: string | undefined): JsonValue {
  if (
    !legacyWorkspace ||
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !Array.isArray((raw as { bindings?: unknown }).bindings)
  )
    return raw
  const record = raw as { bindings: unknown[] }
  let changed = false
  const bindings = record.bindings.map((entry) => {
    if (
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      (entry as { workspace?: unknown }).workspace === undefined
    ) {
      changed = true
      return { ...(entry as Record<string, JsonValue>), workspace: legacyWorkspace }
    }
    return entry as JsonValue
  })
  return changed ? ({ ...record, bindings } as JsonValue) : raw
}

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
  opts?: { readOnly?: boolean; legacyWorkspace?: string; deferLegacyMigration?: boolean },
): { key: string; migrated: boolean; invalidated?: boolean; deferred?: boolean } {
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
  let deferred = false
  store.transaction(() => {
    const existing = store.get(stableKey)
    const storedCred = store.get(credKey)
    if (existing !== undefined) {
      if (storedCred !== credentialFp) {
        store.delete(stableKey)
        store.delete(checkpointStorageKey(instanceKey))
        store.set(credKey, credentialFp)
        invalidated = true
      }
      if (store.get(legacyKey) !== undefined) store.delete(legacyKey)
      return
    }
    const legacy = store.get(legacyKey)
    if (legacy !== undefined && (storedCred === undefined || storedCred === credentialFp)) {
      if (opts?.deferLegacyMigration === true) {
        deferred = true
        return
      }
      store.set(stableKey, stampLegacyBindingsWorkspace(legacy, opts?.legacyWorkspace))
      store.set(credKey, credentialFp)
      store.delete(legacyKey)
      migrated = true
      return
    }
    if (legacy !== undefined) store.delete(legacyKey)
    if (storedCred !== credentialFp) {
      store.delete(checkpointStorageKey(instanceKey))
      store.set(credKey, credentialFp)
    }
  })
  return {
    key: stableKey,
    migrated,
    ...(invalidated ? { invalidated: true } : {}),
    ...(deferred ? { deferred: true } : {}),
  }
}

export function deleteInstanceBindings(
  store: OwnedStore,
  instanceKey: string,
  legacyInstanceFp?: string,
): void {
  store.transaction(() => {
    store.delete(stableBindingKey(instanceKey))
    store.delete(bindingCredentialKey(instanceKey))
    if (legacyInstanceFp !== undefined) store.delete(legacyBindingKey(instanceKey, legacyInstanceFp))
    store.delete(checkpointStorageKey(instanceKey))
  })
}

export function pruneOrphanedBindings(
  store: OwnedStore,
  activeInstanceKeys: ReadonlySet<string>,
  assertCurrent: () => void,
  keepExtraBindingKeys?: ReadonlySet<string>,
): void {
  const keepBindings = new Set<string>(keepExtraBindingKeys)
  const keepCheckpoints = new Set<string>()
  for (const key of activeInstanceKeys) {
    keepBindings.add(stableBindingKey(key))
    keepBindings.add(bindingCredentialKey(key))
    keepCheckpoints.add(checkpointStorageKey(key))
  }
  const prunePrefix = (prefix: string, keep: ReadonlySet<string>): void => {
    let cursor: string | undefined
    do {
      assertCurrent()
      const page = store.scan({ prefix, limit: 100, ...(cursor ? { cursor } : {}) })
      for (const row of page.rows) if (!keep.has(row.key)) store.delete(row.key)
      if (page.nextCursor && page.nextCursor === cursor)
        throw new Error('Channel storage cursor did not advance')
      cursor = page.nextCursor
    } while (cursor)
  }
  store.transaction(() => {
    prunePrefix('bindings:', keepBindings)
    prunePrefix('checkpoint:', keepCheckpoints)
  })
}
