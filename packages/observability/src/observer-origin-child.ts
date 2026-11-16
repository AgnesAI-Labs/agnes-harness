import { inspectJsonData, jcs } from '@agnes/protocol'

type OriginBinding = { childSessionId: string; creationId: string }
type OriginVersion = { version: 1 } | { version: 2; originSeq: number; originDigest: string }
export type ObserverOriginChildQuery = Readonly<OriginBinding & OriginVersion>
export type ObserverOriginChild = Readonly<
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
  return (
    object(value, keys(value, 'childSessionId,creationId,version')) &&
    version(value) &&
    text(value.childSessionId) &&
    text(value.creationId) &&
    bounded(value)
  )
}
export function isObserverOriginChild(value: unknown): value is ObserverOriginChild {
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
