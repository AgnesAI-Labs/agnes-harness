import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fstatSync, fsyncSync, lstatSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { UsageStorageAccount } from '@agnes/observability/observer'
import { jcs } from '@agnes/protocol'
import {
  createPrivateFileSync,
  hasPrivateDaclSync,
  openCanonicalFileSync,
  renameWriteThroughSync,
} from '@agnes/system-node'
import type {
  ObserverPolicyDocument,
  ObserverPolicyHead,
  ObserverPolicyIO,
  ObserverPolicyMarker,
  ObserverPolicyStorage,
  ObserverPolicyStoreOptions,
} from './observer-policy-contract.js'
import { policyFailure, safeRevision } from './observer-policy-namespace.js'

const POLICY_LIMIT = 64 * 1024
const CONTROL_LIMIT = 16 * 1024
const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
const keys = (v: unknown, names: string): v is Record<string, unknown> =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).sort().join() === names.split(',').sort().join()
const channels = ['otlp', 'usage', 'trajectory'] as const
const encode = (v: unknown) => `${jcs(v)}\n`
export const observerPolicyDigest = (v: unknown) => createHash('sha256').update(encode(v)).digest('hex')
function policy(v: unknown): v is ObserverPolicyDocument {
  if (
    !keys(v, 'version,bindingId,policyNamespaceId,revision,minimumGrantRevisionByChannel,channels') ||
    v.version !== 1 ||
    !hex(v.bindingId) ||
    !hex(v.policyNamespaceId) ||
    !safeRevision(v.revision as number) ||
    !keys(v.channels, channels.join()) ||
    !keys(v.minimumGrantRevisionByChannel, channels.join())
  )
    return false
  return channels.every((name) => {
    const selected = (v.channels as ObserverPolicyDocument['channels'])[name]
    const floor = (
      v.minimumGrantRevisionByChannel as ObserverPolicyDocument['minimumGrantRevisionByChannel']
    )[name]
    return (
      (keys(selected, 'enabled,routeGeneration') ||
        keys(selected, 'enabled,routeGeneration,destinationId') ||
        keys(selected, 'enabled,routeGeneration,configurationDigest') ||
        keys(selected, 'enabled,routeGeneration,destinationId,configurationDigest')) &&
      (selected.configurationDigest === undefined ||
        ((name === 'otlp' || name === 'usage') && hex(selected.configurationDigest))) &&
      typeof selected.enabled === 'boolean' &&
      safeRevision(selected.routeGeneration) &&
      selected.routeGeneration <= (v.revision as number) &&
      (selected.destinationId === undefined ||
        (typeof selected.destinationId === 'string' &&
          selected.destinationId.length > 0 &&
          selected.destinationId.length <= 256)) &&
      safeRevision(floor) &&
      floor <= (v.revision as number)
    )
  })
}
function head(v: unknown): v is ObserverPolicyHead {
  if (
    !keys(
      v,
      'version,bindingId,policyNamespaceId,operationId,phase,baseDigest,baseRevision,targetDigest,revision,kind,target',
    ) ||
    v.version !== 1 ||
    !hex(v.bindingId) ||
    !hex(v.policyNamespaceId) ||
    !hex(v.operationId) ||
    !(v.baseDigest === null || hex(v.baseDigest)) ||
    !(v.baseRevision === null || safeRevision(v.baseRevision as number)) ||
    !['setup', 'configure'].includes(v.kind as string)
  )
    return false
  if (v.phase === 'intent')
    return v.kind === 'setup' && v.target === null && v.targetDigest === null && v.revision === null
  if (
    !['target', 'settled'].includes(v.phase as string) ||
    !policy(v.target) ||
    !safeRevision(v.revision as number) ||
    !hex(v.targetDigest)
  )
    return false
  if (
    v.target.bindingId !== v.bindingId ||
    v.target.policyNamespaceId !== v.policyNamespaceId ||
    v.target.revision !== v.revision ||
    observerPolicyDigest(v.target) !== v.targetDigest
  )
    return false
  const target = v.target as ObserverPolicyDocument
  return (
    v.kind !== 'setup' ||
    channels.every(
      (name) => !target.channels[name].enabled && target.minimumGrantRevisionByChannel[name] === v.revision,
    )
  )
}
function marker(v: unknown): v is ObserverPolicyMarker {
  return (
    keys(v, 'version,operationId,headDigest,phase') &&
    v.version === 1 &&
    hex(v.operationId) &&
    hex(v.headDigest) &&
    ['intent', 'settled'].includes(v.phase as string)
  )
}
function validate<T>(v: unknown, check: (v: unknown) => v is T, limit: number): T {
  if ((v as { version?: unknown })?.version !== 1) throw policyFailure('observerFormatUnsupported')
  if (!check(v) || Buffer.byteLength(encode(v)) > limit) throw policyFailure('observerPolicyUnknown')
  return v
}
function readPolicyFile(directory: string, name: 'policy' | 'marker'): unknown | undefined {
  try {
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw policyFailure('observerBindingUnsafe')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!hasPrivateDaclSync(directory)) throw policyFailure('observerBindingUnsafe')
  const path = join(directory, name === 'policy' ? 'observer-policy.json' : 'observer-policy-marker.json')
  let fd: number
  try {
    fd = openCanonicalFileSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const info = fstatSync(fd)
    const limit = name === 'policy' ? POLICY_LIMIT : CONTROL_LIMIT
    if (!info.isFile() || info.nlink !== 1 || !hasPrivateDaclSync(path) || info.size > limit)
      throw policyFailure('observerBindingUnsafe')
    const buffer = Buffer.alloc(limit + 1)
    let size = 0
    for (;;) {
      const count = readSync(fd, buffer, size, buffer.length - size, size)
      size += count
      if (!count || size === buffer.length) break
    }
    const bytes = buffer.subarray(0, size)
    if (bytes.length > limit) throw policyFailure('observerPolicyUnknown')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const value: unknown = JSON.parse(text)
    if ((value as { version?: unknown })?.version !== 1) throw policyFailure('observerFormatUnsupported')
    if (text !== encode(value)) throw policyFailure('observerPolicyUnknown')
    return value
  } finally {
    closeSync(fd)
  }
}

function writePolicyFile(
  directory: string,
  name: 'policy' | 'marker',
  value: ObserverPolicyDocument | ObserverPolicyMarker,
  charged: UsageStorageAccount,
) {
  const text = encode(value),
    bytes = Buffer.byteLength(text)
  if (bytes > (name === 'policy' ? POLICY_LIMIT : CONTROL_LIMIT)) throw policyFailure('storageBlocked')
  const old = readPolicyFile(directory, name),
    oldBytes = old === undefined ? 0 : Buffer.byteLength(encode(old))
  charged.reserve(bytes, true)
  const path = join(directory, name === 'policy' ? 'observer-policy.json' : 'observer-policy-marker.json')
  const temporary = `${path}.${randomBytes(16).toString('hex')}.tmp`
  let fd: number | undefined,
    published = false,
    created = false
  try {
    fd = createPrivateFileSync(temporary)
    created = true
    writeFileSync(fd, text, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameWriteThroughSync(temporary, path)
    published = true
    charged.release(oldBytes)
  } catch (error) {
    if (fd !== undefined) closeSync(fd)
    try {
      if (created && !published) rmSync(temporary)
    } catch {
      charged.quarantine()
    }
    // A failed durable rename may already have published; never infer rollback from rejection.
    charged.quarantine()
    throw error
  }
}

async function writePolicyCheckpoint(
  options: ObserverPolicyStoreOptions,
  next: ObserverPolicyHead,
  previous: ObserverPolicyHead | undefined,
  charged: UsageStorageAccount,
) {
  validate(next, head, CONTROL_LIMIT)
  const bytes = Buffer.byteLength(encode(next)),
    oldBytes = previous ? Buffer.byteLength(encode(previous)) : 0
  // Registry, old/new and temporary physical peaks belong to the same admitted account.
  const cost = options.checkpoint.replacementCost(next, previous)
  if (
    !cost ||
    !Number.isSafeInteger(cost.peakAdditionalBytes) ||
    cost.peakAdditionalBytes < bytes ||
    !Number.isSafeInteger(cost.settledDeltaBytes) ||
    cost.peakAdditionalBytes < Math.max(0, cost.settledDeltaBytes) ||
    !Number.isSafeInteger(charged.used + cost.settledDeltaBytes) ||
    charged.used + cost.settledDeltaBytes < 0 ||
    cost.settledDeltaBytes < bytes - oldBytes
  ) {
    charged.quarantine()
    throw policyFailure('storageBlocked')
  }
  charged.reserve(cost.peakAdditionalBytes, true)
  let operation: ObserverPolicyIO<void>
  try {
    operation = previous
      ? options.checkpoint.compareAndSwap(observerPolicyDigest(previous), next)
      : options.checkpoint.writeIfAbsent(next)
  } catch (error) {
    charged.quarantine()
    throw error
  }
  let failure: unknown
  try {
    await operation.result
  } catch (error) {
    failure = error
  }
  try {
    await operation.drained
  } catch (error) {
    charged.quarantine()
    throw error
  }
  let actual: unknown
  try {
    actual = await options.checkpoint.read()
  } catch (error) {
    charged.quarantine()
    throw error
  }
  if (!head(actual) || observerPolicyDigest(actual) !== observerPolicyDigest(next)) {
    charged.quarantine()
    throw failure ?? policyFailure('observerPolicyUnknown')
  }
  charged.release(cost.peakAdditionalBytes - cost.settledDeltaBytes)
}

async function settlePolicy(
  options: ObserverPolicyStoreOptions,
  current: ObserverPolicyHead,
  target: ObserverPolicyDocument,
  charged: UsageStorageAccount,
) {
  validate(target, policy, POLICY_LIMIT)
  if (
    current.bindingId !== target.bindingId ||
    current.policyNamespaceId !== target.policyNamespaceId ||
    (current.target && observerPolicyDigest(current.target) !== observerPolicyDigest(target))
  )
    throw policyFailure('observerPolicyUnknown')
  if (current.phase === 'intent') {
    const next: ObserverPolicyHead = {
      ...current,
      phase: 'target',
      revision: target.revision,
      targetDigest: observerPolicyDigest(target),
      target,
    }
    await writePolicyCheckpoint(options, next, current, charged)
    current = next
  }
  if (current.phase === 'target') {
    writePolicyFile(
      options.directory,
      'marker',
      {
        version: 1,
        operationId: current.operationId,
        headDigest: observerPolicyDigest(current),
        phase: 'intent',
      },
      charged,
    )
    writePolicyFile(options.directory, 'policy', target, charged)
    const next: ObserverPolicyHead = { ...current, phase: 'settled' }
    await writePolicyCheckpoint(options, next, current, charged)
    current = next
  }
  if (observerPolicyDigest(readPolicyFile(options.directory, 'policy')) !== current.targetDigest)
    throw policyFailure('observerPolicyUnknown')
  writePolicyFile(
    options.directory,
    'marker',
    {
      version: 1,
      operationId: current.operationId,
      headDigest: observerPolicyDigest(current),
      phase: 'settled',
    },
    charged,
  )
}

/** Bounded private files; trusted admission/checkpoint ports share the existing physical budget. */
export function createObserverPolicyStore(options: ObserverPolicyStoreOptions): ObserverPolicyStorage {
  let account: UsageStorageAccount | undefined
  let admitted = false
  let active = false
  const local = (name: 'policy' | 'marker') => readPolicyFile(options.directory, name)
  async function read() {
    const p = local('policy'),
      m = local('marker'),
      h = await options.checkpoint.read()
    const parsedPolicy = p === undefined ? undefined : validate(p, policy, POLICY_LIMIT)
    const parsedMarker = m === undefined ? undefined : validate(m, marker, CONTROL_LIMIT)
    const parsedHead = h === undefined ? undefined : validate(h, head, CONTROL_LIMIT)
    if (!parsedHead && (parsedPolicy || parsedMarker)) throw policyFailure('observerPolicyUnknown')
    if (
      parsedHead?.phase === 'settled' &&
      (!parsedPolicy ||
        !parsedMarker ||
        parsedMarker.operationId !== parsedHead.operationId ||
        observerPolicyDigest(parsedPolicy) !== parsedHead.targetDigest)
    )
      throw policyFailure('observerPolicyUnknown')
    const atBase =
      ((parsedHead?.phase === 'target' && parsedHead.kind === 'configure') ||
        (parsedHead?.phase === 'intent' &&
          parsedHead.kind === 'setup' &&
          parsedPolicy?.policyNamespaceId !== parsedHead.policyNamespaceId)) &&
      parsedMarker?.phase === 'settled' &&
      parsedMarker.headDigest === parsedHead.baseDigest &&
      parsedPolicy?.revision === parsedHead.baseRevision
    if (parsedHead && parsedMarker && parsedHead.operationId !== parsedMarker.operationId && !atBase)
      throw policyFailure('observerPolicyUnknown')
    const settled =
      parsedHead?.phase === 'settled' &&
      parsedMarker?.phase === 'settled' &&
      parsedMarker.headDigest === observerPolicyDigest(parsedHead)
    if (parsedMarker?.phase === 'settled' && !settled && !atBase) throw policyFailure('observerPolicyUnknown')
    return {
      ...(settled && parsedPolicy ? { policy: parsedPolicy } : {}),
      ...(parsedMarker ? { marker: parsedMarker } : {}),
      ...(parsedHead ? { head: parsedHead } : {}),
    }
  }
  async function admission() {
    if (!admitted) {
      account = options.budget.account('observer-policy-control')
      await options.admit(account)
      admitted = true
    }
    if (!account) throw policyFailure('observerPolicyUnavailable')
    return account
  }
  const writeLocal = (
    name: 'policy' | 'marker',
    value: ObserverPolicyDocument | ObserverPolicyMarker,
    charged: UsageStorageAccount,
  ) => writePolicyFile(options.directory, name, value, charged)
  const writeOutside = (
    next: ObserverPolicyHead,
    previous: ObserverPolicyHead | undefined,
    charged: UsageStorageAccount,
  ) => writePolicyCheckpoint(options, next, previous, charged)
  async function exclusive<T>(action: (charged: UsageStorageAccount) => Promise<T>) {
    if (active) throw policyFailure('observerMutationPending')
    active = true
    try {
      return await action(await admission())
    } finally {
      active = false
    }
  }
  const settle = (
    current: ObserverPolicyHead,
    target: ObserverPolicyDocument,
    charged: UsageStorageAccount,
  ) => settlePolicy(options, current, target, charged)
  return {
    read,
    beginSetup: (bindingId, namespace, operationId, expectedHead) =>
      exclusive(async (charged) => {
        const existing = await read()
        if (observerPolicyDigest(existing.head ?? null) !== observerPolicyDigest(expectedHead ?? null))
          throw policyFailure('observerRevisionChanged')
        let intent: ObserverPolicyHead
        if (existing.head?.kind === 'setup' && (existing.head.phase !== 'settled' || !existing.policy)) {
          intent = existing.head
          if (
            intent.kind !== 'setup' ||
            intent.bindingId !== bindingId ||
            intent.policyNamespaceId !== namespace ||
            intent.operationId !== operationId
          )
            throw policyFailure('observerPolicyUnknown')
        } else {
          intent = {
            version: 1,
            bindingId,
            policyNamespaceId: namespace,
            operationId,
            phase: 'intent',
            kind: 'setup',
            baseDigest: existing.head ? observerPolicyDigest(existing.head) : null,
            baseRevision: existing.head?.revision ?? null,
            targetDigest: null,
            revision: null,
            target: null,
          }
          await writeOutside(intent, existing.head, charged)
        }
        writeLocal(
          'marker',
          { version: 1, operationId, headDigest: observerPolicyDigest(intent), phase: 'intent' },
          charged,
        )
        return intent
      }),
    finishSetup: (intent, target) =>
      exclusive(async (charged) => {
        const actual = await options.checkpoint.read()
        if (!head(actual) || actual.operationId !== intent.operationId || actual.kind !== 'setup')
          throw policyFailure('observerPolicyUnknown')
        await settle(actual, target, charged)
      }),
    commit: (target, operationId, kind, expectedHead) =>
      exclusive(async (charged) => {
        validate(target, policy, POLICY_LIMIT)
        if (
          kind !== 'configure' ||
          !expectedHead ||
          expectedHead.revision === null ||
          expectedHead.bindingId !== target.bindingId ||
          expectedHead.policyNamespaceId !== target.policyNamespaceId
        )
          throw policyFailure('observerRevisionChanged')
        const actual = await read()
        if (!actual.head) throw policyFailure('observerRevisionChanged')
        const baseMatches =
          expectedHead.phase === 'settled' && actual.head.baseDigest === observerPolicyDigest(expectedHead)
        const samePending =
          actual.head.kind === 'configure' &&
          actual.head.operationId === operationId &&
          actual.head.targetDigest === observerPolicyDigest(target) &&
          (baseMatches || observerPolicyDigest(actual.head) === observerPolicyDigest(expectedHead))
        if (!actual.policy && samePending) {
          await settle(actual.head, target, charged)
          return
        }
        if (
          !actual.policy ||
          expectedHead.phase !== 'settled' ||
          observerPolicyDigest(actual.head) !== observerPolicyDigest(expectedHead) ||
          target.revision !== expectedHead.revision + 1
        )
          throw policyFailure('observerRevisionChanged')
        const before = actual.policy
        let changed = 0
        for (const channel of channels) {
          const same = jcs(before.channels[channel]) === jcs(target.channels[channel])
          if (same) {
            if (
              target.minimumGrantRevisionByChannel[channel] !== before.minimumGrantRevisionByChannel[channel]
            )
              throw policyFailure('observerRevisionChanged')
          } else {
            changed++
            if (
              target.minimumGrantRevisionByChannel[channel] !== target.revision ||
              target.channels[channel].routeGeneration !== target.revision
            )
              throw policyFailure('observerRevisionChanged')
          }
        }
        if (changed !== 1 && !(changed === 2 && negativeTelemetryPair(before, target)))
          throw policyFailure('observerRevisionChanged')
        const next: ObserverPolicyHead = {
          version: 1,
          bindingId: target.bindingId,
          policyNamespaceId: target.policyNamespaceId,
          operationId,
          phase: 'target',
          kind,
          baseDigest: observerPolicyDigest(expectedHead),
          baseRevision: expectedHead.revision,
          targetDigest: observerPolicyDigest(target),
          revision: target.revision,
          target,
        }
        await writeOutside(next, expectedHead, charged)
        await settle(next, target, charged)
      }),
  }
}

export { head as isObserverPolicyHead, marker as isObserverPolicyMarker, policy as isObserverPolicyDocument }

/** The only multi-channel transition is a fixed loss of usage/trajectory eligibility. */
function negativeTelemetryPair(before: ObserverPolicyDocument, target: ObserverPolicyDocument) {
  return (
    jcs(before.channels.otlp) === jcs(target.channels.otlp) &&
    before.minimumGrantRevisionByChannel.otlp === target.minimumGrantRevisionByChannel.otlp &&
    (['usage', 'trajectory'] as const).every(
      (channel) =>
        jcs(target.channels[channel]) ===
          jcs({ ...before.channels[channel], routeGeneration: target.revision }) &&
        target.minimumGrantRevisionByChannel[channel] === target.revision,
    )
  )
}
