import { lstatSync } from 'node:fs'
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
  createPrivateDirectorySync,
  hasPrivateDaclSync,
  openObserverContinuityStore,
  syncDirectory,
} from '@agnes/system-node'
import { createObserverPolicyCurrent } from '@agnes/system-node/observer-policy-current'
import type {
  ObserverPolicyCheckpoint,
  ObserverPolicyDocument,
  ObserverPolicyHead,
} from './observer-policy-contract.js'
import { createObserverPolicyStore, observerPolicyDigest } from './observer-policy-store.js'
import { resolveObserverRoot } from './observer-root.js'
import { usagePreparationLocation } from './observer-usage-witness.js'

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
type Registry = ReturnType<typeof createObserverPolicyCurrent>['registry']
type EnvelopeRead = ReturnType<typeof createObserverPolicyCurrent>['readEnvelope']
export function createObserverPolicyPhysicalStorage(options: PhysicalOptions) {
  const budget = createUsageStorageBudget(),
    charged = budget.account('observer-policy-control')
  const usageRoot = join(options.home, 'observability', 'usage'),
    directory = join(options.home, 'observability', 'policy')
  const physical = createObserverPolicyCurrent({ ...options, canonical: jcs })
  const { key, path, registry, readEnvelope } = physical
  const preparation = usagePreparationLocation({ ...options, root: options.privateRoot })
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
  ) => physical.current(selected, channel, expectedHead)
  return { budget, store, admit, metadata, openPrivate, directory, checkpoint, isCurrent }
}

const envelope = (head: ObserverPolicyHead, continuityId: string) =>
  JSON.parse(jcs({ version: 1, continuityId, head })) as {
    version: 1
    continuityId: string
    head: ObserverPolicyHead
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
        // The admitted home exists. Create each missing level private: on Windows a recursive
        // mkdir only inherits the home's entries, which the protected-DACL check refuses.
        for (const level of [dirname(directory), directory])
          try {
            createPrivateDirectorySync(level)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          }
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
  readEnvelope: EnvelopeRead,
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
