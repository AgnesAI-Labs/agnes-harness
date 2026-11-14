import { jcs, type ObserverGrant, sha256Hex, validateAgainst } from '@agnes/protocol'
import { ObserverGrant as GrantSchema } from '@agnes/protocol/gen/session-v1'
import { parseIngestJson, validateIngestManifest } from './ingest-contract.js'
import type {
  TrajectoryDraft,
  TrajectoryEnrollment,
  TrajectoryHead,
  TrajectoryStageAdmission,
  TrajectoryStored,
} from './trajectory-spool-contract.js'
import { usageChainBytes } from './usage-chain.js'
import type { CatalogPrefix } from './usage-checkpoint-contract.js'
import { usageFailure } from './usage-journal.js'

export const hex = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
export const uuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v)
export const integer = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min
export const same = (a: unknown, b: unknown) => jcs(a) === jcs(b)
export const valueDigest = (v: unknown) => sha256Hex(jcs(v))
export function freeze<T>(v: T): T {
  if (v && typeof v === 'object') {
    for (const c of Object.values(v)) freeze(c)
    Object.freeze(v)
  }
  return v
}
export function snapshot<T>(v: unknown, max = 16383): T {
  return freeze(parseIngestJson(v, max)) as T
}
export function closed(v: unknown, keys: string): void {
  if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).sort().join() !== keys)
    throw usageFailure('trajectoryMetadataInvalid')
}
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024
const minimumRecord = usageChainBytes(null, 1, '0'.repeat(64), true).length
export function prefix(value: unknown, quota: number): CatalogPrefix {
  const p = snapshot<CatalogPrefix>(value, 2047)
  closed(p, 'digest,endOffset,id,segment,sequence')
  if (
    !uuid(p.id) ||
    !hex(p.digest) ||
    !integer(p.sequence, 1) ||
    p.sequence > Math.floor(quota / minimumRecord) ||
    !integer(p.segment, 1) ||
    p.segment > Math.ceil(quota / (1024 * 1024 - 32768)) + 1 ||
    !integer(p.endOffset, 1) ||
    p.endOffset > 1024 * 1024
  )
    throw usageFailure('replayWindowUnknown')
  return p
}
export type TrajectoryBinding = Readonly<{
  namespace: string
  continuityId: string
  bindingDigest: string
  inventory: 'complete'
  firstEver: boolean
}>
export function binding(value: unknown): TrajectoryBinding {
  const v = snapshot<TrajectoryBinding>(value, 2047)
  closed(v, 'bindingDigest,continuityId,firstEver,inventory,namespace')
  if (
    !hex(v.namespace) ||
    !hex(v.bindingDigest) ||
    !uuid(v.continuityId) ||
    v.inventory !== 'complete' ||
    typeof v.firstEver !== 'boolean'
  )
    throw usageFailure('trajectoryOwnerUnavailable')
  return v
}
export function head(value: unknown, bind: TrajectoryBinding, quota: number): TrajectoryHead {
  const h = snapshot<TrajectoryHead>(value, 2047)
  closed(
    h,
    'bindingDigest,catalog,continuityId,enrollmentId,generation,intentId,kind,maxObservedAt,namespace,unpreparedCount,version',
  )
  if (
    h.version !== 1 ||
    h.kind !== 'trajectory-head' ||
    h.namespace !== bind.namespace ||
    h.continuityId !== bind.continuityId ||
    h.bindingDigest !== bind.bindingDigest ||
    !uuid(h.enrollmentId) ||
    !integer(h.generation) ||
    !integer(h.maxObservedAt) ||
    !integer(h.unpreparedCount) ||
    h.unpreparedCount > Math.floor(quota / minimumRecord) ||
    (h.intentId !== null && !uuid(h.intentId))
  )
    throw usageFailure('replayWindowUnknown')
  prefix(h.catalog, quota)
  return h
}
export function enrollment(value: unknown, bind: TrajectoryBinding): TrajectoryEnrollment {
  const m = snapshot<TrajectoryEnrollment>(value, 1023)
  closed(m, 'bindingDigest,continuityId,enrollmentId,phase,version')
  if (
    m.version !== 1 ||
    !uuid(m.enrollmentId) ||
    m.continuityId !== bind.continuityId ||
    m.bindingDigest !== bind.bindingDigest ||
    !['intent', 'ready'].includes(m.phase)
  )
    throw usageFailure('replayWindowUnknown')
  return m
}
export function grant(value: unknown): Readonly<ObserverGrant> {
  const v = snapshot<ObserverGrant>(value)
  if (!validateAgainst(GrantSchema, v).ok || v.channel !== 'trajectory')
    throw usageFailure('trajectoryGrantInvalid')
  return v
}
export function admission(value: unknown): TrajectoryStageAdmission {
  const a = snapshot<TrajectoryStageAdmission>(value)
  closed(a, 'fromSeq,grant,policyContextDigest,retentionReason,sessionId,target')
  const g = grant(a.grant),
    t = a.target
  closed(
    t,
    'fixedSourceCut,fixedSourceDigest,grantDigest,integrityDigest,ownerGeneration,policyContextDigest,rulesDigest,seq',
  )
  if (
    !text(a.sessionId) ||
    !text(a.retentionReason) ||
    !integer(a.fromSeq, 1) ||
    a.fromSeq <= g.grantCut ||
    !hex(a.policyContextDigest) ||
    !integer(t.seq, a.fromSeq) ||
    !integer(t.fixedSourceCut, t.seq) ||
    !integer(t.ownerGeneration, 1) ||
    ![t.integrityDigest, t.fixedSourceDigest, t.rulesDigest, t.grantDigest, t.policyContextDigest].every(
      hex,
    ) ||
    t.grantDigest !== valueDigest(g) ||
    t.rulesDigest !== g.rulesDigest ||
    t.policyContextDigest !== a.policyContextDigest ||
    (t.seq === t.fixedSourceCut && t.integrityDigest !== t.fixedSourceDigest)
  )
    throw usageFailure('trajectoryAdmissionInvalid')
  return a
}
export function draft(value: unknown): TrajectoryDraft {
  const d = snapshot<TrajectoryDraft>(value)
  closed(
    d,
    'firstPreparedAt,fromSeq,grant,grantDigest,intentId,kind,policyContextDigest,retentionReason,sessionId,target,version',
  )
  const { version, kind, intentId, grantDigest, firstPreparedAt, ...a } = d
  admission(a)
  if (
    version !== 1 ||
    kind !== 'draft' ||
    !uuid(intentId) ||
    grantDigest !== valueDigest(d.grant) ||
    !Number.isFinite(Date.parse(firstPreparedAt)) ||
    new Date(firstPreparedAt).toISOString() !== firstPreparedAt
  )
    throw usageFailure('trajectoryMetadataInvalid')
  return d
}
export function stored(value: unknown): TrajectoryStored {
  const s = snapshot<TrajectoryStored>(value)
  closed(
    s,
    'frame0,frameDigests,grant,grantDigest,intentId,kind,payloadBytes,policyContextDigest,retentionReason,sessionId,sourceCount,version',
  )
  const g = grant(s.grant),
    f = validateIngestManifest(s.frame0)
  if (
    s.version !== 1 ||
    s.kind !== 'batch' ||
    !uuid(s.intentId) ||
    !text(s.sessionId) ||
    !text(s.retentionReason) ||
    s.grantDigest !== valueDigest(g) ||
    !hex(s.policyContextDigest) ||
    f.channel !== 'trajectory' ||
    f.frameIndex !== 0 ||
    f.streamId !== g.streamId ||
    f.epoch !== g.epoch ||
    f.destinationId !== g.destinationId ||
    f.rulesDigest !== g.rulesDigest ||
    f.fromSeq <= g.grantCut ||
    s.sourceCount !== f.toSeq - f.fromSeq + 1 ||
    !integer(s.sourceCount, 1) ||
    s.sourceCount > 64 ||
    !integer(s.payloadBytes, 1) ||
    s.payloadBytes > 8 * 1024 * 1024 ||
    !Array.isArray(s.frameDigests) ||
    s.frameDigests.length !== f.frameCount ||
    s.frameDigests.length > 32 ||
    !s.frameDigests.every(hex) ||
    s.frameDigests[0] !== f.frameDigest ||
    Math.ceil(s.payloadBytes / 262144) !== s.frameDigests.length
  )
    throw usageFailure('trajectoryMetadataInvalid')
  return s
}
export const qPrefix = (digest: string) => `q|${digest}|`
export const qKey = (s: TrajectoryStored) =>
  `${qPrefix(s.grantDigest)}${String(s.frame0.fromSeq).padStart(16, '0')}|${s.intentId}`
export function time(now: number, max: number, first?: string): void {
  if (!integer(now)) throw usageFailure('observerClockRegression')
  if (now < max - 300000) throw usageFailure('observerClockRegression')
  if (first && now - Date.parse(first) >= 90 * 86400000) throw usageFailure('replayWindowExpired')
}
