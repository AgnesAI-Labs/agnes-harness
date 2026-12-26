import { createServer } from 'node:net'
import { decisionSubjectDigest } from '@agnes/core'
import type { CompanionModels, OwnedStore, PreparedServiceEffect } from '@agnes/extension-api'
import { type JsonValue, type ManagedServiceDescriptor, rpcError } from '@agnes/protocol'
import { privateDirectory } from './bundled-app.js'
import { managedMarkerBinding } from './managed-marker.js'
import { pluginStateDirectory } from './plugin-state.js'

export type CompanionProvision = {
  stateRoot: string
  profile: string
  models(lifetime: AbortSignal, assertLive: (verifyRelease: boolean) => void): CompanionModels
  current(): boolean
}

/** Each new instance must verify both directories even when a previous instance created them. */
export function openCompanion(
  { companion, packageId }: { companion?: CompanionProvision; packageId: string },
  assertLive: (verifyRelease: boolean) => void,
  lifetime: AbortSignal,
) {
  if (!companion) return
  assertLive(true)
  const { stateRoot, profile } = companion
  const stateDirectory = pluginStateDirectory(stateRoot, profile, packageId)
  privateDirectory(stateRoot)
  privateDirectory(stateDirectory)
  return Object.freeze({
    stateDirectory,
    models: companion.models(lifetime, assertLive),
    assertActive: () => assertLive(false),
  })
}

export type ActiveManagedResource<T> = {
  owner: string
  packageId: string
  integrity: string
  revision: string
  legacyChannelServices: boolean
  channelMeta?: Readonly<{ providerId: string; platformName: string }>
  signal: AbortSignal
  assertCurrent(): void
  /** Synchronously returns the live resolved resource when ready, or undefined while starting/retired. */
  current(): T | undefined
  get(): Promise<T>
}

export type ActiveResourceRow = {
  owner: string
  packageId: string
  integrity: string
  revision: string
  companionCurrent?(verifyRelease?: boolean): boolean
  legacyChannelServices?: true
  channelMeta?: Readonly<{ providerId: string; platformName: string }>
  retired?: true
  lifetime: AbortController
  status: { state: 'starting' | 'ready' | 'stopping' | 'failed' | 'stopped' }
  value: Promise<unknown>
  resolvedValue?: unknown
}

export function createActiveResourceHandle<T>(
  resource: ActiveResourceRow | undefined,
  isLive: (row: ActiveResourceRow) => boolean,
): ActiveManagedResource<T> | undefined {
  if (!resource) return undefined
  const isUsable = () =>
    isLive(resource) && (resource.status.state === 'ready' || resource.status.state === 'starting')
  const isReady = () => isLive(resource) && resource.status.state === 'ready'
  if (!isUsable()) return undefined
  const assertCurrent = () => {
    if (!isUsable()) throw rpcError('CAPABILITY_DENIED')
  }
  return {
    owner: resource.owner,
    packageId: resource.packageId,
    integrity: resource.integrity,
    revision: resource.revision,
    legacyChannelServices: resource.legacyChannelServices === true,
    ...(resource.channelMeta ? { channelMeta: resource.channelMeta } : {}),
    signal: resource.lifetime.signal,
    assertCurrent,
    current(): T | undefined {
      return isReady() ? (resource.resolvedValue as T) : undefined
    },
    async get(): Promise<T> {
      if (!isUsable()) throw rpcError('CAPABILITY_DENIED')
      const value = await resource.value
      if (!isReady()) throw rpcError('CAPABILITY_DENIED')
      return value as T
    },
  }
}

const CHANNEL_STARTUP_CODES = new Set([
  'channel-state-directory',
  'channel-binding-store',
  'channel-workspace',
  'channel-credentials',
  'channel-adapter',
  'channel-backend',
  'channel-platform',
])

export async function allocateListeners(
  descriptor: ManagedServiceDescriptor,
  config: JsonValue,
): Promise<Record<string, { host: '127.0.0.1'; port: number }>> {
  const overrides =
    config &&
    typeof config === 'object' &&
    !Array.isArray(config) &&
    config.listenerPorts &&
    typeof config.listenerPorts === 'object' &&
    !Array.isArray(config.listenerPorts)
      ? config.listenerPorts
      : {}
  const listeners: Record<string, { host: '127.0.0.1'; port: number }> = {}
  for (const listener of descriptor.listeners) {
    const port = overrides[listener.name] ?? listener.port
    if (
      (port !== 'auto' &&
        (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)) ||
      (listener.port !== 'auto' && port !== listener.port)
    )
      throw new Error('invalid-listener-config')
    listeners[listener.name] = { host: listener.host, port: port === 'auto' ? await freePort() : port }
  }
  return listeners
}

export function startupErrorCode(
  error: { code?: string; message?: string } | null | undefined,
  started: boolean,
  store: OwnedStore,
  id: string,
): string {
  if (error?.code === 'EADDRINUSE') return 'port-in-use'
  if (error?.message === 'shutdown-unconfirmed' || (!started && store.get(`managed-shutdown:${id}`) === true))
    return 'shutdown-unconfirmed'
  return error?.code && CHANNEL_STARTUP_CODES.has(error.code) ? error.code : 'unavailable'
}

export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!address || typeof address === 'string') throw new Error('listener-unavailable')
  return address.port
}

export async function deadline<T>(work: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          onTimeout?.()
          reject(new Error('managed-timeout'))
        }, ms)
        timer.unref()
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function automaticReconciliation(prepared: PreparedServiceEffect) {
  const value = prepared.presentation
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (value.identityState === 'dead' || value.cleanupConfirmed === true)
  )
}

export function managedRevision(
  store: OwnedStore,
  resource: { id: string; incarnation: string },
  generation: string,
  integrity: string,
) {
  return decisionSubjectDigest({
    incarnation: resource.incarnation,
    generation,
    integrity,
    shutdown: store.get(`managed-shutdown:${resource.id}`) ?? null,
    marker: store.get(`managed-marker-revision:${resource.id}`) ?? null,
    identity: store.get(`managed-process:${resource.id}`) ?? null,
    instance: store.get(`managed-incarnation:${resource.id}`) ?? null,
    ...managedMarkerBinding(store, resource.id),
  })
}

/**
 * A bundled app's grant has its own fence. The resource's lifetime aborts before `onShutdown` runs, and
 * the shutdown needs the grant's client to stop what the app started: only while the shutdown handler
 * runs does the grant pass without being current. `close` ends the grant for good, once the shutdown
 * returned or its deadline passed.
 */
export function bundledAppFence(lifetime: AbortSignal, assertCurrent: () => void) {
  const fence = new AbortController()
  let shuttingDown = false
  return {
    signal: fence.signal,
    assertCurrent() {
      if (shuttingDown && !fence.signal.aborted) return
      lifetime.throwIfAborted()
      assertCurrent()
    },
    async shutdown<T>(handler: () => T | Promise<T>): Promise<T> {
      shuttingDown = true
      try {
        return await handler()
      } finally {
        shuttingDown = false
      }
    },
    close() {
      fence.abort()
    },
  }
}
