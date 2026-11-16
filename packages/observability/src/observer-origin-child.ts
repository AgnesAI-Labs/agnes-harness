import { inspectJsonData, jcs } from '@agnes/protocol'
export type ObserverOriginChildQuery = Readonly<{ version: 1; childSessionId: string; creationId: string }>
export type ObserverOriginChild = Readonly<{
  version: 1
  parentSessionId: string
  childSessionId: string
  creationId: string
  record: null | Readonly<{
    kind: 'fork' | 'spawn'
    boundarySeq: number
    creationPhase: 'creating' | 'deferred' | 'committed' | 'cancelled'
    creationRevision: number
  }>
}>
function object(value: unknown, keys: string): value is Record<string, unknown> {
  return (
    !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join() === keys
  )
}
const text = (value: unknown) => typeof value === 'string' && value.length >= 1 && value.length <= 512
const bounded = (value: unknown) =>
  inspectJsonData(value, 65536).ok && Buffer.byteLength(jcs(value)) <= 16 * 1024
/** Closed data validation, never a phase capability or a source-absence assertion. */
export function isObserverOriginChildQuery(value: unknown): value is ObserverOriginChildQuery {
  return (
    object(value, 'childSessionId,creationId,version') &&
    value.version === 1 &&
    text(value.childSessionId) &&
    text(value.creationId) &&
    bounded(value)
  )
}
export function isObserverOriginChild(value: unknown): value is ObserverOriginChild {
  if (
    !object(value, 'childSessionId,creationId,parentSessionId,record,version') ||
    value.version !== 1 ||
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
