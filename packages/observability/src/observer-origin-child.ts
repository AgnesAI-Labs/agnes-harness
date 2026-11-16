import { inspectJsonData, jcs } from '@agnes/protocol'

type OriginBinding = { childSessionId: string; creationId: string }
type OriginVersion = { version: 1 } | { version: 2; originSeq: number; originDigest: string }
export type ObserverOwnBirth = Readonly<{
  lane: string
  ownStartSeq: number
  ownStartDigest: string
  parent: null | { sessionId: string; boundarySeq: number }
}>
type BirthQuery = Readonly<{ version: 3; kind: 'own-birth' }>
export type ObserverOriginChildQuery = Readonly<OriginBinding & OriginVersion> | BirthQuery
export type ObserverOriginChild =
  | Readonly<
      OriginBinding &
        OriginVersion & {
          parentSessionId: string
          record: null | Readonly<{
            kind: 'fork' | 'spawn'
            boundarySeq: number
            creationPhase: 'creating' | 'deferred' | 'committed' | 'cancelled'
            creationRevision: number
          }>
        }
    >
  | Readonly<BirthQuery & { sessionId: string; record: ObserverOwnBirth | null }>
function object(value: unknown, keys: string): value is Record<string, unknown> {
  return (
    !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === keys
  )
}
const text = (value: unknown) => typeof value === 'string' && value.length >= 1 && value.length <= 512
const bounded = (value: unknown) =>
  inspectJsonData(value, 65536).ok && Buffer.byteLength(jcs(value)) <= 16 * 1024
function version(value: Record<string, unknown>) {
  return (
    value.version === 1 ||
    (value.version === 2 &&
      Number.isSafeInteger(value.originSeq) &&
      (value.originSeq as number) >= 1 &&
      typeof value.originDigest === 'string' &&
      /^[a-f0-9]{64}$/.test(value.originDigest))
  )
}
function keys(value: unknown, base: string) {
  const second = !!value && typeof value === 'object' && 'version' in value && value.version === 2
  return [base, ...(second ? ['originDigest', 'originSeq'] : [])].join(',').split(',').sort().join(',')
}
/** Closed metadata only. V2 must also be authenticated by the actual Host's retained issuer. */
export function isObserverOriginChildQuery(value: unknown): value is ObserverOriginChildQuery {
  if (!inspectJsonData(value, 16 * 1024).ok) return false
  if (object(value, 'kind,version') && value.version === 3 && value.kind === 'own-birth')
    return inspectJsonData(value, 1024).ok
  return (
    object(value, keys(value, 'childSessionId,creationId,version')) &&
    version(value) &&
    text(value.childSessionId) &&
    text(value.creationId) &&
    bounded(value)
  )
}
export function isObserverOriginChild(value: unknown): value is ObserverOriginChild {
  if (!inspectJsonData(value, 16 * 1024).ok) return false
  if (object(value, 'kind,record,sessionId,version') && value.version === 3)
    return (
      value.kind === 'own-birth' &&
      birthKey(value.sessionId) &&
      inspectJsonData(value, 1024).ok &&
      (value.record === null || isObserverOwnBirth(value.record))
    )
  if (
    !object(value, keys(value, 'childSessionId,creationId,parentSessionId,record,version')) ||
    !version(value) ||
    !text(value.parentSessionId) ||
    !text(value.childSessionId) ||
    !text(value.creationId) ||
    !bounded(value)
  )
    return false
  const row = value.record
  return (
    row === null ||
    (object(row, 'boundarySeq,creationPhase,creationRevision,kind') &&
      ['fork', 'spawn'].includes(String(row.kind)) &&
      ['creating', 'deferred', 'committed', 'cancelled'].includes(String(row.creationPhase)) &&
      Number.isSafeInteger(row.boundarySeq) &&
      (row.boundarySeq as number) >= 1 &&
      Number.isSafeInteger(row.creationRevision) &&
      (row.creationRevision as number) >= 0)
  )
}
const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0
const birthKey = (value: unknown) =>
  typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256
export function isObserverOwnBirth(value: unknown): value is ObserverOwnBirth {
  if (!object(value, 'lane,ownStartDigest,ownStartSeq,parent') || !inspectJsonData(value, 1024).ok)
    return false
  return (
    typeof value.lane === 'string' &&
    value.lane.length > 0 &&
    value.lane.length <= 64 &&
    positive(value.ownStartSeq) &&
    typeof value.ownStartDigest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.ownStartDigest) &&
    (value.parent === null ||
      (object(value.parent, 'boundarySeq,sessionId') &&
        birthKey(value.parent.sessionId) &&
        positive(value.parent.boundarySeq)))
  )
}
