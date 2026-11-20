import { createHash } from 'node:crypto'
import { closeSync, fstatSync, lstatSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { hasPrivateDaclSync, openCanonicalFileSync } from './index.js'
import {
  createObserverPolicyValidation,
  type ObserverPolicyChannel,
  type ObserverPolicyDocument,
  type ObserverPolicyHead,
  observerPolicyObserving,
} from './observer-policy-validation.js'

export type {
  ObserverPolicyChannel,
  ObserverPolicyDocument,
  ObserverPolicyHead,
  ObserverPolicyMarker,
  ObserverPolicySelection,
} from './observer-policy-validation.js'
export { createObserverPolicyValidation, observerPolicyObserving } from './observer-policy-validation.js'
export type ObserverPolicyCurrentRead = {
  current: boolean
  registryIdentity?: string
  settled?: { policy: ObserverPolicyDocument; head: ObserverPolicyHead }
}
export type ObserverPolicyPhysicalReadOptions = {
  home: string
  profile: string
  persistence?: string
  privateRoot: string
  canonical(value: unknown): string
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
/** Existing canonical private metadata only. Opening the continuity owner is a separate write path. */
function privateJson(path: string, limit: number) {
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.isSymbolicLink()) throw Error('observerBindingUnsafe')
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
  let fd: number
  try {
    fd = openCanonicalFileSync(path)
  } catch (error) {
    if (missing(error)) return undefined
    throw error
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > limit || !hasPrivateDaclSync(path))
      throw Error('observerBindingUnsafe')
    const bytes = Buffer.alloc(limit + 1)
    let count = 0
    while (count < bytes.length) {
      const read = readSync(fd, bytes, count, bytes.length - count, count)
      if (!read) break
      count += read
    }
    if (count > limit) throw Error('observerPolicyUnknown')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count))
    const value: unknown = JSON.parse(text)
    if (text !== `${JSON.stringify(value)}\n`) throw Error('observerPolicyUnknown')
    return { value, text, bytes: count, identity: `${info.dev}:${info.ino}` }
  } finally {
    closeSync(fd)
  }
}

/** SAME private read-only implementation for Daemon ownership and locally fitted final send guards. */
export function createObserverPolicyCurrent(options: ObserverPolicyPhysicalReadOptions) {
  const validation = createObserverPolicyValidation(options.canonical)
  const hash = (value: unknown) => createHash('sha256').update(options.canonical(value)).digest('hex')
  const key = hash([
    'observer-policy-v1',
    options.home,
    options.profile,
    options.persistence ?? 'unsupported',
  ])
  const path = join(options.privateRoot, `${key}.json`),
    directory = join(options.home, 'observability', 'policy')
  const registry = () => readRegistry(join(options.privateRoot, 'registry.json'))
  type Registry = typeof registry
  function readRegistry(registryPath: string) {
    const row = privateJson(registryPath, 16 * 1024)
    if (row) {
      const value = row.value as { version: number; continuityId: string }
      if (
        Object.keys(value).sort().join() !== 'continuityId,version' ||
        value.version !== 1 ||
        !/^[0-9a-f-]{36}$/.test(value.continuityId)
      )
        throw Error('observerFormatUnsupported')
    }
    return row
  }

  function readPolicyEnvelope(path: string, registry: Registry) {
    const row = privateJson(path, 16 * 1024)
    if (!row) return undefined
    const reg = registry(),
      value = row.value as { version: number; continuityId: string; head: ObserverPolicyHead }
    if (
      !reg ||
      !value ||
      !validation.head(value.head) ||
      Object.keys(value).sort().join() !== 'continuityId,head,version' ||
      value.version !== 1 ||
      value.continuityId !== (reg.value as { continuityId: string }).continuityId ||
      row.text !== `${options.canonical(value)}\n`
    )
      throw Error('observerPolicyUnknown')
    return { ...row, value, registryIdentity: reg.identity }
  }

  const readEnvelope = () => readPolicyEnvelope(path, registry)
  const inspect = () => {
    if (!options.persistence) throw Error('observerBindingUnsafe')
    const home = lstatSync(options.home),
      fd = openCanonicalFileSync(options.persistence)
    let persistence: ReturnType<typeof fstatSync>
    try {
      persistence = fstatSync(fd)
    } finally {
      closeSync(fd)
    }
    if (!home.isDirectory() || home.isSymbolicLink() || !persistence.isFile())
      throw Error('observerBindingUnsafe')
    const bindingId = hash({
      home: options.home,
      profile: options.profile,
      persistence: options.persistence,
      homeIdentity: `${home.dev}:${home.ino}`,
      persistenceIdentity: `${persistence.dev}:${persistence.ino}`,
    })
    const local = privateJson(join(directory, 'observer-policy.json'), 64 * 1024)
    const marker = privateJson(join(directory, 'observer-policy-marker.json'), 16 * 1024)?.value
    const envelope = readEnvelope(),
      outside = envelope?.value.head
    if (
      !local ||
      !outside ||
      !validation.policy(local.value) ||
      !validation.marker(marker) ||
      outside.bindingId !== bindingId
    )
      throw Error('observerPolicyUnknown')
    const settled =
      outside.phase === 'settled' &&
      marker.phase === 'settled' &&
      marker.operationId === outside.operationId &&
      marker.headDigest === validation.digest(outside) &&
      validation.digest(local.value) === outside.targetDigest
    return { local: local.value, marker, outside, settled, registryIdentity: envelope.registryIdentity }
  }
  type Snapshot = ReturnType<typeof inspect>
  function evaluate(
    snapshot: Snapshot,
    selected: ObserverPolicyDocument,
    channel?: ObserverPolicyChannel,
    expectedHead?: ObserverPolicyHead,
  ) {
    const { local, marker, outside, settled } = snapshot
    if (outside.bindingId !== selected.bindingId || outside.policyNamespaceId !== selected.policyNamespaceId)
      return false
    if (settled && outside.targetDigest === validation.digest(selected)) return true
    const target = outside.target
    if (
      !channel ||
      !expectedHead ||
      outside.kind !== 'configure' ||
      !target ||
      outside.baseDigest !== validation.digest(expectedHead) ||
      outside.baseRevision !== selected.revision ||
      outside.revision !== selected.revision + 1 ||
      target.minimumGrantRevisionByChannel[channel] !== selected.minimumGrantRevisionByChannel[channel] ||
      options.canonical(target.channels[channel]) !== options.canonical(selected.channels[channel])
    )
      return false
    if (settled) return true
    if (outside.phase !== 'target' && outside.phase !== 'settled') return false
    const localDigest = validation.digest(local)
    const markerKnown =
      (marker.phase === 'settled' && marker.headDigest === validation.digest(expectedHead)) ||
      (marker.phase === 'intent' &&
        marker.operationId === outside.operationId &&
        marker.headDigest === validation.digest({ ...outside, phase: 'target' }))
    return (
      markerKnown && (localDigest === validation.digest(selected) || localDigest === outside.targetDigest)
    )
  }
  const check = (
    selected?: ObserverPolicyDocument,
    channel?: ObserverPolicyChannel,
    expectedHead?: ObserverPolicyHead,
  ): ObserverPolicyCurrentRead => {
    try {
      const snapshot = inspect()
      return {
        current: selected ? evaluate(snapshot, selected, channel, expectedHead) : snapshot.settled,
        ...(snapshot.settled ? { settled: { policy: snapshot.local, head: snapshot.outside } } : {}),
        registryIdentity: snapshot.registryIdentity,
      }
    } catch {
      return { current: false }
    }
  }
  /**
   * Whether a new session is admitted now. A settled policy decides alone; during a configure
   * commit both the policy on disk and its target must be observing, so a disable stops admission
   * as soon as it starts writing and an enable admits once its target is written. Unknown,
   * missing or unsafe metadata admits nothing.
   */
  const observing = (): boolean => {
    try {
      const { local, outside, settled } = inspect()
      if (settled) return observerPolicyObserving(local)
      return (
        outside.kind === 'configure' &&
        outside.phase === 'target' &&
        !!outside.target &&
        local.bindingId === outside.bindingId &&
        local.policyNamespaceId === outside.policyNamespaceId &&
        observerPolicyObserving(outside.target) &&
        observerPolicyObserving(local)
      )
    } catch {
      return false
    }
  }
  return {
    key,
    path,
    registry,
    readEnvelope,
    check,
    observing,
    current: (
      selected: ObserverPolicyDocument,
      channel?: ObserverPolicyChannel,
      expectedHead?: ObserverPolicyHead,
    ) => check(selected, channel, expectedHead).current,
  }
}
