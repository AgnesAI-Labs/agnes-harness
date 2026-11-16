import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import {
  isObserverOriginSeal,
  isObserverRecoveryAnchor,
  isObserverRecoveryRequest,
  type ObserverContinuityPort,
  type ObserverOriginSeal,
  type ObserverRecoveryAnchor,
  type ObserverRecoveryWitness,
} from '@agnes/observability/observer'
import { jcs, sha256Hex } from '@agnes/protocol'
import { openObserverContinuityStore } from '@agnes/system-node'
import { resolveObserverRoot } from './observer-root.js'

type Location = { home: string; profile: string; persistence: string }
type Head = {
  seq: number
  streamId: string
  policyRevision: number
  preparedIds: readonly string[]
  authoritySeq: number
}
export type ObserverRecoveryFrom = Readonly<{
  seq: number
  streamId: string
  integrityDigest: string
  policyRevision: number
  preparedIds: readonly string[]
  originSeal?: ObserverOriginSeal
}>
export type ObserverRecoveryTarget = Readonly<Head & { integrityDigest: string }>
type WitnessFields = {
  continuityId: string
  binding: Location & { homeIdentity: string; persistenceIdentity: string }
  sessionId: string
  streamId: string
  seq: number
  integrityDigest: string
  policyRevision: number
  preparedIds: readonly string[]
}
type Witness = WitnessFields & ({ version: 1 } | { version: 2; originSeal: ObserverOriginSeal })
const contains = (parent: string, child: string) => {
  const p = relative(parent, child)
  return p === '' || (!p.startsWith(`..${sep}`) && p !== '..' && !isAbsolute(p))
}

type OwnedWitness = Readonly<{ result: Promise<void>; drained: Promise<void> }>
type ContinuityOwner = ObserverContinuityPort & {
  executeWitness(
    id: string,
    input: Parameters<ObserverContinuityPort['witness']>[1],
    signal: AbortSignal,
  ): OwnedWitness
}
function owned<T>(original: Promise<T>, signal: AbortSignal) {
  const drained = original.then(
    () => undefined,
    () => undefined,
  )
  const result = new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    original.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
  return { result, drained }
}

type ContinuityDependencies = {
  root: string
  managedRoots: readonly string[]
  verifyRecovery?(
    id: string,
    proof: Readonly<{ from: ObserverRecoveryFrom; target: ObserverRecoveryTarget }>,
    signal: AbortSignal,
  ): Promise<undefined | (() => void)>
  admitRecovery?<T>(input: unknown, original: () => Promise<T>): Promise<T>
  openPrivate?(): Promise<Awaited<ReturnType<typeof openObserverContinuityStore>>>
  location(id: string, signal: AbortSignal): Promise<Location>
  head(id: string, signal: AbortSignal): Promise<Head>
  integrityAt(id: string, seq: number, signal: AbortSignal): Promise<string>
}

async function openContinuity(
  deps: ContinuityDependencies,
  id: string,
  signal: AbortSignal,
  recovery = false,
) {
  signal.throwIfAborted()
  // Reject overlap before creating any registry files.
  const location = await deps.location(id, signal)
  const home = await realpath(location.home),
    persistence = await realpath(location.persistence)
  const roots = await Promise.all([...deps.managedRoots, home, persistence].map((root) => realpath(root)))
  // root may not yet exist; resolve its nearest existing parent without creating private state there.
  const root = await resolveObserverRoot(deps.root)
  if (roots.some((managed) => contains(managed, root) || contains(root, managed)))
    throw new Error('observerContinuityRootOverlap')
  const store = deps.openPrivate
    ? await deps.openPrivate()
    : await openObserverContinuityStore(
        { root: deps.root, ...(recovery ? { drainOnAbort: true } : {}) },
        signal,
      )
  signal.throwIfAborted()
  const identity = async (path: string) => {
    const info = await stat(path, { bigint: true })
    if (info.ino <= 0n || info.dev < 0n) throw new Error('observerFileIdentityUnavailable')
    return `${info.dev}:${info.ino}`
  }
  const binding = {
    home,
    profile: location.profile,
    persistence,
    homeIdentity: await identity(home),
    persistenceIdentity: await identity(persistence),
  }
  const key = sha256Hex(jcs([home, location.profile, persistence, id]))
  return { store, binding, key }
}

const valid = (value: unknown): value is Witness => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Witness
  return (
    (row.version === 1 ||
      (row.version === 2 &&
        Object.keys(row).sort().join() ===
          'binding,continuityId,integrityDigest,originSeal,policyRevision,preparedIds,seq,sessionId,streamId,version' &&
        isObserverOriginSeal(row.originSeal))) &&
    typeof row.continuityId === 'string' &&
    typeof row.sessionId === 'string' &&
    typeof row.streamId === 'string' &&
    !!row.binding &&
    typeof row.binding.home === 'string' &&
    typeof row.binding.profile === 'string' &&
    typeof row.binding.persistence === 'string' &&
    typeof row.binding.homeIdentity === 'string' &&
    typeof row.binding.persistenceIdentity === 'string' &&
    Number.isSafeInteger(row.seq) &&
    row.seq >= 0 &&
    Number.isSafeInteger(row.policyRevision) &&
    row.policyRevision >= 0 &&
    typeof row.integrityDigest === 'string' &&
    /^[0-9a-f]{64}$/.test(row.integrityDigest) &&
    Array.isArray(row.preparedIds) &&
    row.preparedIds.every((id) => typeof id === 'string')
  )
}
const validateHead = (head: Head): Head => {
  if (
    !Number.isSafeInteger(head.seq) ||
    head.seq < 0 ||
    !Number.isSafeInteger(head.authoritySeq) ||
    head.authoritySeq < 0 ||
    head.authoritySeq > head.seq ||
    !Number.isSafeInteger(head.policyRevision) ||
    head.policyRevision < 0 ||
    typeof head.streamId !== 'string' ||
    !head.streamId ||
    !Array.isArray(head.preparedIds) ||
    head.preparedIds.some((id) => typeof id !== 'string')
  )
    throw new Error('observerContinuityHeadUnavailable')
  return head
}
const originalRead = async (
  store: Awaited<ReturnType<typeof openObserverContinuityStore>>,
  key: string,
  signal: AbortSignal,
) => {
  if (!store.readOwned) throw Error('observerRecoveryUnavailable')
  const execution = store.readOwned(key, signal)
  try {
    return await execution.result
  } finally {
    await execution.drained
  }
}
const originalWrite = async (
  store: Awaited<ReturnType<typeof openObserverContinuityStore>>,
  key: string,
  value: unknown,
  signal: AbortSignal,
  expected: unknown,
) => {
  if (!store.writeOwned) throw Error('observerRecoveryUnavailable')
  const execution = store.writeOwned(key, value, signal, expected)
  try {
    await execution.result
  } finally {
    await execution.drained
  }
}

async function readRecoveryAnchor(
  deps: ContinuityDependencies,
  id: string,
  signal: AbortSignal,
  v2 = false,
): Promise<ObserverRecoveryAnchor> {
  const { store, binding, key } = await openContinuity(deps, id, signal, true)
  const row = await originalRead(store, key, signal),
    head = validateHead(await deps.head(id, signal))
  if (
    !valid(row) ||
    row.continuityId !== store.continuityId ||
    row.sessionId !== id ||
    jcs(row.binding) !== jcs(binding) ||
    row.streamId !== head.streamId ||
    head.seq < row.seq ||
    head.policyRevision < row.policyRevision ||
    (await deps.integrityAt(id, row.seq, signal)) !== row.integrityDigest
  )
    throw Error('observerRecoveryUnavailable')
  if (
    row.version === 2 &&
    (row.originSeal.sessionId !== id ||
      row.originSeal.streamId !== row.streamId ||
      row.originSeal.continuityId !== row.continuityId ||
      row.originSeal.bindingDigest !== sha256Hex(jcs(binding)) ||
      row.originSeal.coveredSeq > row.seq ||
      row.originSeal.policyRevision > row.policyRevision ||
      (await deps.integrityAt(id, row.originSeal.coveredSeq, signal)) !== row.originSeal.integrityDigest)
  )
    throw Error('observerRecoveryUnavailable')
  const result: ObserverRecoveryAnchor = {
    ...(v2
      ? {
          version: 2 as const,
          bindingDigest: sha256Hex(jcs(binding)),
          originSeal: row.version === 2 ? row.originSeal : null,
        }
      : { version: 1 as const }),
    continuityId: row.continuityId,
    streamId: row.streamId,
    seq: row.seq,
    integrityDigest: row.integrityDigest,
    policyRevision: row.policyRevision,
    preparedDigest: sha256Hex(jcs([...row.preparedIds].sort())),
    anchorDigest: sha256Hex(jcs(row)),
  }
  if (!isObserverRecoveryAnchor(result)) throw Error('observerRecoveryUnavailable')
  return result
}

/** Trusted composition supplies locations from the selected backend, never from client parameters. */
export function createObserverContinuity(deps: ContinuityDependencies): ContinuityOwner {
  const open = (id: string, signal: AbortSignal, recovery = false) =>
    openContinuity(deps, id, signal, recovery)
  const anchor = (id: string, signal: AbortSignal, v2 = false) => readRecoveryAnchor(deps, id, signal, v2)
  const witness = async (
    id: string,
    input: Parameters<ObserverContinuityPort['witness']>[1],
    signal: AbortSignal,
    expectedAnchor?: string,
    originalOwned = false,
    candidate?: ObserverOriginSeal,
  ) => {
    const recovery = expectedAnchor !== undefined
    const { store, binding, key } = await open(id, signal, recovery || originalOwned),
      row =
        recovery || originalOwned ? await originalRead(store, key, signal) : await store.read(key, signal),
      head = validateHead(await deps.head(id, signal))
    if (
      !valid(row) ||
      jcs(row.binding) !== jcs(binding) ||
      row.sessionId !== id ||
      row.streamId !== head.streamId ||
      row.continuityId !== store.continuityId ||
      (recovery && sha256Hex(jcs(row)) !== expectedAnchor) ||
      !Number.isSafeInteger(input.seq) ||
      !/^[0-9a-f]{64}$/.test(input.integrityDigest) ||
      input.seq < head.authoritySeq ||
      input.seq < row.seq ||
      input.seq !== head.seq ||
      input.policyRevision < row.policyRevision ||
      input.policyRevision !== head.policyRevision ||
      (await deps.integrityAt(id, row.seq, signal)) !== row.integrityDigest ||
      (await deps.integrityAt(id, input.seq, signal)) !== input.integrityDigest
    )
      throw Error('observerContinuityWitnessMismatch')
    if (
      candidate &&
      (!isObserverOriginSeal(candidate) ||
        candidate.sessionId !== id ||
        candidate.streamId !== head.streamId ||
        candidate.continuityId !== store.continuityId ||
        candidate.bindingDigest !== sha256Hex(jcs(binding)) ||
        candidate.coveredSeq !== head.seq ||
        candidate.integrityDigest !== input.integrityDigest ||
        candidate.policyRevision !== head.policyRevision)
    )
      throw Error('observerOriginSealInvalid')
    let committed: (() => void) | undefined
    if (recovery) {
      if (!deps.verifyRecovery) throw Error('observerRecoveryUnavailable')
      const verified = await deps.verifyRecovery(
        id,
        {
          from: {
            seq: row.seq,
            streamId: row.streamId,
            integrityDigest: row.integrityDigest,
            policyRevision: row.policyRevision,
            preparedIds: row.preparedIds,
            ...(row.version === 2 ? { originSeal: row.originSeal } : {}),
          },
          target: { ...head, integrityDigest: input.integrityDigest },
        },
        signal,
      )
      committed = typeof verified === 'function' ? verified : undefined
      const fresh = validateHead(await deps.head(id, signal))
      const current = await open(id, signal, true)
      if (
        jcs(fresh) !== jcs(head) ||
        jcs(current.binding) !== jcs(binding) ||
        current.store.continuityId !== store.continuityId ||
        current.key !== key
      )
        throw Error('observerContinuityWitnessMismatch')
    }
    const next: Witness = {
      ...(candidate
        ? { version: 2 as const, originSeal: candidate }
        : row.version === 2
          ? { version: 2 as const, originSeal: row.originSeal }
          : { version: 1 as const }),
      binding: row.binding,
      continuityId: row.continuityId,
      sessionId: row.sessionId,
      streamId: row.streamId,
      seq: input.seq,
      integrityDigest: input.integrityDigest,
      policyRevision: input.policyRevision,
      preparedIds: head.preparedIds,
    }
    if (recovery || originalOwned) await originalWrite(store, key, next, signal, row)
    else await store.write(key, next, signal, row)
    committed?.()
  }
  const executeRecovery: NonNullable<ObserverContinuityPort['executeRecovery']> = (
    id,
    operation,
    input,
    signal,
  ) => {
    signal.throwIfAborted()
    if (!deps.admitRecovery || !isObserverRecoveryRequest(operation, input))
      throw Error('observerRecoveryUnavailable')
    const original = deps.admitRecovery({ id, operation, input }, async () => {
      if (operation === 'anchor') return anchor(id, signal, 'version' in input && input.version === 2)
      const value = input as ObserverRecoveryWitness
      await witness(
        id,
        { seq: value.seq, integrityDigest: value.integrityDigest, policyRevision: value.policyRevision },
        signal,
        value.anchorDigest,
        false,
        value.version === 2 ? value.originSeal : undefined,
      )
      return undefined
    })
    return owned(original, signal)
  }
  const executeWitness: ContinuityOwner['executeWitness'] = (id, input, signal) => {
    signal.throwIfAborted()
    if (!deps.admitRecovery) throw Error('observerRecoveryUnavailable')
    return owned(
      deps.admitRecovery({ id, operation: 'witness', input }, () =>
        witness(id, input, signal, undefined, true),
      ),
      signal,
    )
  }
  return {
    anchor: (id, signal) => executeRecovery(id, 'anchor', {}, signal).result,
    executeRecovery,
    executeWitness,
    async inspect(id, signal) {
      try {
        const { store, binding, key } = await open(id, signal)
        const row = await store.read(key, signal)
        if (row === undefined) return { state: 'continuationRequired' }
        if (!valid(row)) return { state: 'continuityUnavailable' }
        const head = validateHead(await deps.head(id, signal))
        if (
          row.continuityId !== store.continuityId ||
          row.sessionId !== id ||
          jcs(row.binding) !== jcs(binding) ||
          row.streamId !== head.streamId ||
          head.seq < row.seq ||
          head.policyRevision < row.policyRevision ||
          head.authoritySeq > row.seq ||
          jcs([...head.preparedIds].sort()) !== jcs([...row.preparedIds].sort()) ||
          (await deps.integrityAt(id, row.seq, signal)) !== row.integrityDigest
        )
          return { state: 'continuationRequired' }
        return { state: 'continuous', continuityId: store.continuityId }
      } catch {
        signal.throwIfAborted()
        return { state: 'continuityUnavailable' }
      }
    },
    async enroll(id, streamId, signal) {
      const { store, binding, key } = await open(id, signal),
        head = validateHead(await deps.head(id, signal))
      if (head.streamId !== streamId) throw new Error('observerContinuityStreamMismatch')
      const integrityDigest = await deps.integrityAt(id, head.seq, signal)
      if (!/^[0-9a-f]{64}$/.test(integrityDigest)) throw new Error('observerIntegrityUnavailable')
      const row: Witness = {
        version: 1,
        continuityId: store.continuityId,
        binding,
        sessionId: id,
        streamId,
        seq: head.seq,
        integrityDigest,
        policyRevision: head.policyRevision,
        preparedIds: head.preparedIds,
      }
      await store.write(key, row, signal)
    },
    witness: (id, input, signal) => witness(id, input, signal),
  }
}
