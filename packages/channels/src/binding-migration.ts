import { createHash, randomUUID } from 'node:crypto'
import type { ChannelInstance, OwnedStore } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import { chatTargetId } from './binding-discovery.js'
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
export const bindingFirstMessageKey = (bindingKey: string): string => `bindings:first:${bindingKey}`
export const bindingCredentialKey = (instanceKey: string): string => `bindings:cred:${instanceKey}`
export const legacyBindingKey = (instanceKey: string, legacyInstanceFp: string): string =>
  `bindings:${instanceKey}:${legacyInstanceFp}`

const rotationKey = (key: string) => `channel-credential-rotation:${key}`

type CredentialRotation = {
  previous: string
  next: string
  version: number
  sessionId: string
  workspace: string
  accountId: string
  targetId: string
}

/** The caller has already authenticated the same provider credential identity and session owner. */
export function prepareChannelCredentialRotation(
  store: OwnedStore,
  owner: string,
  previous: ChannelInstance,
  next: ChannelInstance,
  scope: { sessionId: string; workspace: string; accountId: string },
): boolean {
  const key = instanceStorageKey(owner, previous.id)
  const current = bindingScopeFingerprint(previous)
  const desired = bindingScopeFingerprint(next)
  if (previous.id !== next.id || current === desired) return false
  return store.transaction(() => {
    const row = store.get(stableBindingKey(key)) as
      | {
          version?: number
          bindings?: Array<{
            sessionId: string
            workspace?: string
            targetId: string
            state: string
            mode?: string
          }>
          targets?: Array<{
            id: string
            key: string
            accountId?: string
            chatType?: string
            provisionalAccount?: boolean
          }>
        }
      | undefined
    if (
      store.get(bindingCredentialKey(key)) !== current ||
      typeof row?.version !== 'number' ||
      !Array.isArray(row.bindings) ||
      row.bindings.length !== 1 ||
      !Array.isArray(row.targets)
    )
      return false
    const [binding] = row.bindings
    const target = row.targets.find((item) => item.id === binding?.targetId)
    if (
      binding?.state !== 'active' ||
      (binding.mode ?? 'sync') !== 'sync' ||
      binding.sessionId !== scope.sessionId ||
      binding.workspace !== scope.workspace ||
      !target ||
      target.chatType !== 'dm' ||
      target.provisionalAccount ||
      target.accountId !== scope.accountId ||
      chatTargetId(scope.accountId, target.key) !== target.id
    )
      return false
    store.set(rotationKey(key), {
      previous: current,
      next: desired,
      version: row.version,
      targetId: target.id,
      ...scope,
    } satisfies CredentialRotation)
    return true
  })
}

export function pendingChannelCredentialRotation(
  store: OwnedStore,
  key: string,
  instance: ChannelInstance,
): CredentialRotation | undefined {
  const pending = store.get(rotationKey(key)) as CredentialRotation | undefined
  return pending?.next === bindingScopeFingerprint(instance) ? pending : undefined
}

export function finishChannelCredentialRotation(store: OwnedStore, key: string, pending: CredentialRotation) {
  const current = store.get(rotationKey(key)) as CredentialRotation | undefined
  if (current?.next !== pending.next || current.version !== pending.version)
    throw new Error('Channel rotation changed')
  store.delete(rotationKey(key))
}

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
 * - A different credential fingerprint invalidates the bindings unless a verified rotation was staged.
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
        const rotation = store.get(rotationKey(instanceKey)) as CredentialRotation | undefined
        const state = existing as { version?: number; bindings?: Array<Record<string, JsonValue>> } | null
        if (
          rotation &&
          rotation.previous === storedCred &&
          rotation.next === credentialFp &&
          state?.version === rotation.version &&
          state.bindings?.length === 1 &&
          state.bindings[0]?.sessionId === rotation.sessionId &&
          state.bindings[0]?.targetId === rotation.targetId &&
          state.bindings[0]?.state === 'active'
        ) {
          store.set(stableKey, {
            ...state,
            version: rotation.version + 1,
            bindings: [{ ...state.bindings[0], deliveryEpoch: randomUUID() }],
          })
        } else {
          store.delete(stableKey)
          store.delete(bindingFirstMessageKey(stableKey))
          store.delete(rotationKey(instanceKey))
          invalidated = true
        }
        store.delete(checkpointStorageKey(instanceKey))
        store.set(credKey, credentialFp)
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
    store.delete(bindingFirstMessageKey(stableBindingKey(instanceKey)))
    store.delete(bindingCredentialKey(instanceKey))
    store.delete(rotationKey(instanceKey))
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
  const keepRotations = new Set<string>()
  for (const key of activeInstanceKeys) {
    keepBindings.add(stableBindingKey(key))
    keepBindings.add(bindingFirstMessageKey(stableBindingKey(key)))
    keepBindings.add(bindingCredentialKey(key))
    keepCheckpoints.add(checkpointStorageKey(key))
    keepRotations.add(rotationKey(key))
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
    prunePrefix('channel-credential-rotation:', keepRotations)
  })
}
