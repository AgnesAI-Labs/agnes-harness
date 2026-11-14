import { closeSync, fstatSync, lstatSync, mkdirSync, readSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import {
  createUsageStorageBudget,
  inventoryUsageStorage,
  type UsageStorageAccount,
  type UsageStorageBudget,
} from '@agnes/observability/observer'
import { jcs, sha256Hex } from '@agnes/protocol'
import {
  hasPrivateDaclSync,
  openCanonicalFileSync,
  openObserverContinuityStore,
  syncDirectory,
} from '@agnes/system-node'
import type {
  ObserverPolicyCheckpoint,
  ObserverPolicyDocument,
  ObserverPolicyHead,
} from './observer-policy-contract.js'
import {
  createObserverPolicyStore,
  isObserverPolicyDocument,
  isObserverPolicyHead,
  isObserverPolicyMarker,
  observerPolicyDigest,
} from './observer-policy-store.js'
import { resolveObserverRoot } from './observer-root.js'
import { usagePreparationLocation } from './observer-usage-witness.js'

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
const registryBytes = Buffer.byteLength(
  `${JSON.stringify({ version: 1, continuityId: '00000000-0000-0000-0000-000000000000' })}\n`,
)
const encodedBytes = (value: unknown) => Buffer.byteLength(`${JSON.stringify(value)}\n`)

/** One physical budget and one admitted inventory for the entire exclusive home lifetime. */
type PhysicalOptions = {
  home: string
  profile: string
  persistence?: string
  privateRoot: string
  signal: AbortSignal
}
type Registry = () => ReturnType<typeof privateJson>
export function createObserverPolicyPhysicalStorage(options: PhysicalOptions) {
  const budget = createUsageStorageBudget(),
    charged = budget.account('observer-policy-control')
  const usageRoot = join(options.home, 'observability', 'usage'),
    directory = join(options.home, 'observability', 'policy')
  const key = sha256Hex(
    jcs(['observer-policy-v1', options.home, options.profile, options.persistence ?? 'unsupported']),
  )
  const path = join(options.privateRoot, `${key}.json`),
    registryPath = join(options.privateRoot, 'registry.json')
  const preparation = usagePreparationLocation({ ...options, root: options.privateRoot })
  const registry = () => readRegistry(registryPath)
  const readEnvelope = () => readPolicyEnvelope(path, registry)
  const metadata = () => readPolicyMetadata(options, registry)
  const admit = createPhysicalAdmission(
    options,
    budget,
    charged,
    usageRoot,
    directory,
    path,
    preparation.path,
    metadata,
  )
  const { open, openPrivate } = createPrivatePolicyOwner(options, charged, admit, registry)
  const checkpoint = createPhysicalCheckpoint(options, key, registry, readEnvelope, open)
  const store = createObserverPolicyStore({
    directory,
    budget,
    checkpoint,
    admit: async () => {
      await admit()
    },
  })
  const isCurrent = (
    selected: ObserverPolicyDocument,
    channel?: 'otlp' | 'usage' | 'trajectory',
    expectedHead?: ObserverPolicyHead,
  ) => physicalPolicyCurrent(options, directory, readEnvelope, selected, channel, expectedHead)
  return { budget, store, admit, metadata, openPrivate, directory, checkpoint, isCurrent }
}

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

const envelope = (head: ObserverPolicyHead, continuityId: string) =>
  JSON.parse(jcs({ version: 1, continuityId, head })) as {
    version: 1
    continuityId: string
    head: ObserverPolicyHead
  }
function readPolicyEnvelope(path: string, registry: Registry) {
  const row = privateJson(path, 16 * 1024)
  if (!row) return undefined
  const reg = registry(),
    value = row.value as { version: number; continuityId: string; head: ObserverPolicyHead }
  if (
    !reg ||
    !value ||
    !isObserverPolicyHead(value.head) ||
    Object.keys(value).sort().join() !== 'continuityId,head,version' ||
    value.version !== 1 ||
    value.continuityId !== (reg.value as { continuityId: string }).continuityId ||
    row.text !== `${jcs(value)}\n`
  )
    throw Error('observerPolicyUnknown')
  return { ...row, value }
}

async function readPolicyMetadata(options: PhysicalOptions, registry: Registry) {
  if (!options.persistence) throw Error('observerBindingUnsafe')
  const [home, persistence, root] = await Promise.all([
    realpath(options.home),
    realpath(options.persistence),
    resolveObserverRoot(options.privateRoot),
  ])
  const contains = (parent: string, child: string) => {
    const p = relative(parent, child)
    return !p || (!isAbsolute(p) && p !== '..' && !p.startsWith(`..${sep}`))
  }
  if (
    home !== options.home ||
    persistence !== options.persistence ||
    root !== options.privateRoot ||
    [home, dirname(persistence)].some((managed) => contains(managed, root) || contains(root, managed))
  )
    throw Error('observerBindingUnsafe')
  const [h, p] = await Promise.all([stat(home), stat(persistence)])
  if (!h.isDirectory() || !p.isFile() || h.ino <= 0 || p.ino <= 0) throw Error('observerBindingUnsafe')
  const binding = {
    home,
    profile: options.profile,
    persistence,
    homeIdentity: `${h.dev}:${h.ino}`,
    persistenceIdentity: `${p.dev}:${p.ino}`,
  }
  const outside = registry()
  const bindingId = sha256Hex(jcs(binding))
  return {
    bindingId,
    fingerprint: sha256Hex(jcs([binding, outside ?? null])),
    evidence: 'unknown' as const,
  }
}

function createPhysicalAdmission(
  options: PhysicalOptions,
  budget: UsageStorageBudget,
  charged: UsageStorageAccount,
  usageRoot: string,
  directory: string,
  path: string,
  preparation: string,
  metadata: () => Promise<unknown>,
) {
  let admission: Promise<void> | undefined
  const admit = () => {
    if (!admission)
      admission = (async () => {
        await metadata()
        await inventoryUsageStorage({
          budget,
          signal: options.signal,
          directories: ['control', 'projection', 'records']
            .map((name) => join(usageRoot, name))
            .concat(directory),
          files: [
            { account: 'outside-preparation-checkpoint', path: preparation },
            { account: 'outside-policy-checkpoint', path },
            {
              account: 'outside-registry',
              path: join(options.privateRoot, 'registry.json'),
              pendingDirectory: options.privateRoot,
            },
          ],
        })
        // Transfer admitted policy ownership without changing the total charge. No live I/O exists yet.
        const names = [directory, 'outside-policy-checkpoint', 'outside-registry']
        charged.replace(names.reduce((bytes, name) => bytes + budget.account(name).used, 0))
        for (const name of names) budget.account(name).replace(0)
        mkdirSync(directory, { recursive: true, mode: 0o700 })
        if (!hasPrivateDaclSync(directory) || lstatSync(directory).isSymbolicLink())
          throw Error('observerBindingUnsafe')
      })()
    return admission.then(() => {
      charged.reserve(0, true)
    })
  }
  return admit
}

function createPrivatePolicyOwner(
  options: PhysicalOptions,
  charged: UsageStorageAccount,
  admit: () => Promise<void>,
  registry: Registry,
) {
  let opened: Promise<Awaited<ReturnType<typeof openObserverContinuityStore>>> | undefined
  const open = async () => {
    const original = registry()
    if (!opened)
      opened = openObserverContinuityStore({ root: options.privateRoot, drainOnAbort: true }, options.signal)
    const store = await opened
    const actual = registry()
    if (
      !actual ||
      (actual.value as { continuityId: string }).continuityId !== store.continuityId ||
      (original && (original.identity !== actual.identity || jcs(original.value) !== jcs(actual.value)))
    )
      throw Error('observerPolicyUnknown')
    return store
  }
  let registryOpening: Promise<Awaited<ReturnType<typeof openObserverContinuityStore>>> | undefined
  const openPrivate = () => {
    if (!registryOpening)
      registryOpening = (async () => {
        await admit()
        const original = registry(),
          peak = original ? 0 : 2 * registryBytes
        charged.reserve(peak, true)
        try {
          const store = await open()
          await syncDirectory(options.privateRoot)
          const actual = registry()
          if (!actual || (!original && actual.bytes !== registryBytes)) throw Error('observerPolicyUnknown')
          charged.release(peak - (original ? 0 : actual.bytes))
          return store
        } catch (error) {
          charged.quarantine()
          throw error
        }
      })()
    return registryOpening.then((store) => {
      const actual = registry()
      if (!actual || (actual.value as { continuityId: string }).continuityId !== store.continuityId)
        throw Error('observerPolicyUnknown')
      return store
    })
  }
  return { open, openPrivate }
}

function createPhysicalCheckpoint(
  options: PhysicalOptions,
  key: string,
  registry: Registry,
  readEnvelope: () => ReturnType<typeof readPolicyEnvelope>,
  open: () => Promise<Awaited<ReturnType<typeof openObserverContinuityStore>>>,
) {
  let plan: { digest: string; registryIdentity?: string } | undefined
  const checkpoint: ObserverPolicyCheckpoint = {
    read: async () => readEnvelope()?.value.head,
    replacementCost(next, previous) {
      const actual = readEnvelope(),
        reg = registry()
      if (observerPolicyDigest(actual?.value.head ?? null) !== observerPolicyDigest(previous ?? null))
        throw Error('observerPolicyUnknown')
      const bytes = encodedBytes(
          envelope(
            next,
            reg
              ? (reg.value as { continuityId: string }).continuityId
              : '00000000-0000-0000-0000-000000000000',
          ),
        ),
        old = actual?.bytes ?? 0
      if (bytes > 16 * 1024) throw Error('storageBlocked')
      plan = { digest: observerPolicyDigest(next), ...(reg ? { registryIdentity: reg.identity } : {}) }
      return {
        peakAdditionalBytes: (previous ? bytes : 2 * bytes) + (reg ? 0 : 2 * registryBytes),
        settledDeltaBytes: bytes - old + (reg ? 0 : registryBytes),
      }
    },
    compareAndSwap: (digest, next) => write(next, digest),
    writeIfAbsent: (next) => write(next),
  }
  function write(next: ObserverPolicyHead, expected?: string) {
    const admitted = plan
    plan = undefined
    const result = (async () => {
      if (
        !admitted ||
        admitted.digest !== observerPolicyDigest(next) ||
        admitted.registryIdentity !== registry()?.identity
      )
        throw Error('observerPolicyUnknown')
      const store = await open()
      const previous = readEnvelope()?.value
      const value = envelope(next, store.continuityId)
      if (encodedBytes(value) > 16 * 1024) throw Error('storageBlocked')
      if (expected === undefined) await store.writeIfAbsent(key, value, options.signal)
      else {
        if (observerPolicyDigest(previous?.head ?? null) !== expected) throw Error('observerPolicyUnknown')
        await store.write(key, value, options.signal, previous)
      }
      // The original operation, temporary unlink and directory barrier all precede readback/credit.
      await syncDirectory(options.privateRoot)
      const actual = readEnvelope()
      if (!actual || observerPolicyDigest(actual.value.head) !== observerPolicyDigest(next))
        throw Error('observerPolicyUnknown')
    })()
    return { result, drained: result.then(() => undefined) }
  }
  return checkpoint
}

function physicalPolicyCurrent(
  options: PhysicalOptions,
  directory: string,
  readEnvelope: () => ReturnType<typeof readPolicyEnvelope>,
  selected: ObserverPolicyDocument,
  channel?: 'otlp' | 'usage' | 'trajectory',
  expectedHead?: ObserverPolicyHead,
) {
  try {
    if (!options.persistence) return false
    const home = lstatSync(options.home)
    const fd = openCanonicalFileSync(options.persistence)
    let persistence: ReturnType<typeof fstatSync>
    try {
      persistence = fstatSync(fd)
    } finally {
      closeSync(fd)
    }
    const binding = {
      home: options.home,
      profile: options.profile,
      persistence: options.persistence,
      homeIdentity: `${home.dev}:${home.ino}`,
      persistenceIdentity: `${persistence.dev}:${persistence.ino}`,
    }
    if (
      !home.isDirectory() ||
      home.isSymbolicLink() ||
      !persistence.isFile() ||
      sha256Hex(jcs(binding)) !== selected.bindingId
    )
      return false
    const local = privateJson(join(directory, 'observer-policy.json'), 64 * 1024)
    const marker = privateJson(join(directory, 'observer-policy-marker.json'), 16 * 1024)?.value as
      | { version: number; phase: string; operationId: string; headDigest: string }
      | undefined
    const outside = readEnvelope()?.value.head
    if (
      !local ||
      !outside ||
      !marker ||
      !isObserverPolicyDocument(local.value) ||
      !isObserverPolicyMarker(marker) ||
      outside.bindingId !== selected.bindingId ||
      outside.policyNamespaceId !== selected.policyNamespaceId
    )
      return false
    const target = outside.target
    const settled =
      outside.phase === 'settled' &&
      marker.phase === 'settled' &&
      marker.operationId === outside.operationId &&
      marker.headDigest === observerPolicyDigest(outside) &&
      observerPolicyDigest(local.value) === outside.targetDigest
    if (settled && outside.targetDigest === observerPolicyDigest(selected)) return true
    // An exact known one-channel transition cannot revoke an unchanged channel's whole grant.
    if (
      !channel ||
      !expectedHead ||
      outside.kind !== 'configure' ||
      !target ||
      outside.baseDigest !== observerPolicyDigest(expectedHead) ||
      outside.baseRevision !== selected.revision ||
      outside.revision !== selected.revision + 1 ||
      target.minimumGrantRevisionByChannel[channel] !== selected.minimumGrantRevisionByChannel[channel] ||
      jcs(target.channels[channel]) !== jcs(selected.channels[channel])
    )
      return false
    if (settled) return true
    if (outside.phase !== 'target' && outside.phase !== 'settled') return false
    const localDigest = observerPolicyDigest(local.value)
    const markerKnown =
      (marker.phase === 'settled' && marker.headDigest === observerPolicyDigest(expectedHead)) ||
      (marker.phase === 'intent' &&
        marker.operationId === outside.operationId &&
        marker.headDigest === observerPolicyDigest({ ...outside, phase: 'target' }))
    return (
      markerKnown && (localDigest === observerPolicyDigest(selected) || localDigest === outside.targetDigest)
    )
  } catch {
    return false
  }
}
