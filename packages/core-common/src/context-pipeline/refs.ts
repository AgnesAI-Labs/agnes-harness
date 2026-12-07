import { sha256Hex } from '#sha256'
import { jcs } from '../jcs.js'
import type {
  AuthDep,
  AuthEpoch,
  Bytes,
  CallerCtx,
  Coord,
  Digest,
  RefEntry,
  SeqRangeInclusive,
  ShortRef,
} from './contracts.js'

const MAX_BATCH = 36 ** 6 - 1
const refSyntax = /^r1\.([1-9a-z][0-9a-z]{0,5})\.([1-9][0-9]{0,2})$/

export function formatShortRef(batch: number, slot: number): ShortRef {
  if (batch > MAX_BATCH) throw new RangeError('short ref batch exhausted')
  if (!Number.isSafeInteger(batch) || batch < 1) throw new RangeError('invalid short ref batch')
  if (!Number.isSafeInteger(slot) || slot < 1 || slot > 256) throw new RangeError('invalid short ref slot')
  return `r1.${batch.toString(36)}.${slot}`
}

export function parseShortRef(value: unknown): { batch: number; slot: number } | null {
  if (typeof value !== 'string') return null
  const match = refSyntax.exec(value)
  if (!match) return null
  const batch = Number.parseInt(match[1]!, 36)
  const slot = Number(match[2])
  return slot <= 256 ? { batch, slot } : null
}
export const isShortRef = (value: unknown): value is ShortRef => parseShortRef(value) !== null

const safeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value)
export function isBytes(value: unknown): value is Bytes {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    safeInteger(value[0]) &&
    safeInteger(value[1]) &&
    value[0] >= 0 &&
    value[0] <= value[1]
  )
}
export function isSeqRangeInclusive(value: unknown): value is SeqRangeInclusive {
  return (
    value !== null &&
    typeof value === 'object' &&
    'startSeq' in value &&
    'endSeq' in value &&
    safeInteger(value.startSeq) &&
    safeInteger(value.endSeq) &&
    value.startSeq >= 1 &&
    value.startSeq <= value.endSeq
  )
}

type VersionFields = Pick<RefEntry, 'origin' | 'objectDigest' | 'codec' | 'block' | 'byteBounds' | 'spanSha'>
export function refEntryVersion(entry: VersionFields): Digest {
  const { session, incarnation, lane, seq, eventId } = entry.origin
  return sha256Hex(
    jcs([
      'agh.ref-version/1',
      session,
      incarnation,
      lane,
      seq,
      eventId,
      entry.objectDigest,
      entry.codec,
      entry.block,
      entry.byteBounds,
      entry.spanSha,
    ]),
  )
}

type SourceBinding = Readonly<{
  origin: AuthDep['origin']
  delegationKind: string
  /** Verified order from the consuming view to this origin. */
  parentAnchors: readonly ParentAnchor[]
  ownerBindingHash: Digest
  workspaceBindingHash: Digest
}>
type ParentAnchor = Readonly<{
  child: AuthDep['origin']
  delegationKind: string
  parentCut: Coord
  ownerBindingHash: Digest
  workspaceBindingHash: Digest
}>
export interface AuthEpochInput {
  readonly caller: CallerCtx
  readonly viewOwnerBindingHash: Digest
  readonly sources: readonly SourceBinding[]
}

const domain = ({ session, incarnation, lane }: AuthDep['origin']) => [session, incarnation, lane]

/** Dependency order has no authority semantics. Each path's edge order does. */
export function authEpoch(input: AuthEpochInput): AuthEpoch {
  const { caller } = input
  const sources = input.sources.map((source) => {
    const anchors = source.parentAnchors.map(
      ({ child, delegationKind, parentCut, ownerBindingHash, workspaceBindingHash }) => [
        domain(child),
        delegationKind,
        domain(parentCut),
        parentCut.seq,
        parentCut.eventId,
        ownerBindingHash,
        workspaceBindingHash,
      ],
    )
    return jcs([
      domain(source.origin),
      source.ownerBindingHash,
      source.workspaceBindingHash,
      source.delegationKind,
      anchors,
    ])
  })
  return sha256Hex(
    jcs([
      'agh.auth-epoch/1',
      caller.principal,
      caller.workspace,
      caller.workspaceBindingHash,
      caller.viewSession,
      caller.viewIncarnation,
      caller.lane,
      caller.purpose,
      input.viewOwnerBindingHash,
      [...new Set(sources)].sort(),
    ]),
  )
}
