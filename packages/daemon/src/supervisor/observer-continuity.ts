import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import type { ObserverContinuityPort } from '@agnes/observability/observer'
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
type Witness = {
  version: 1
  continuityId: string
  binding: Location & { homeIdentity: string; persistenceIdentity: string }
  sessionId: string
  streamId: string
  seq: number
  integrityDigest: string
  policyRevision: number
  preparedIds: readonly string[]
}
const contains = (parent: string, child: string) => {
  const p = relative(parent, child)
  return p === '' || (!p.startsWith(`..${sep}`) && p !== '..' && !isAbsolute(p))
}

/** Trusted composition supplies locations from the selected backend, never from client parameters. */
export function createObserverContinuity(deps: {
  root: string
  managedRoots: readonly string[]
  openPrivate?(): Promise<Awaited<ReturnType<typeof openObserverContinuityStore>>>
  location(id: string, signal: AbortSignal): Promise<Location>
  head(id: string, signal: AbortSignal): Promise<Head>
  integrityAt(id: string, seq: number, signal: AbortSignal): Promise<string>
}): ObserverContinuityPort {
  const open = async (id: string, signal: AbortSignal) => {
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
      : await openObserverContinuityStore({ root: deps.root }, signal)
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
      row.version === 1 &&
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
  return {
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
    async witness(id, input, signal) {
      const { store, binding, key } = await open(id, signal),
        row = await store.read(key, signal),
        head = validateHead(await deps.head(id, signal))
      if (
        !valid(row) ||
        jcs(row.binding) !== jcs(binding) ||
        row.streamId !== head.streamId ||
        row.continuityId !== store.continuityId ||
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
        throw new Error('observerContinuityWitnessMismatch')
      await store.write(key, { ...row, ...input, preparedIds: head.preparedIds }, signal, row)
    },
  }
}
