import { type MethodName, validateMethod } from '@agnes/protocol'

const operations = [
  'get',
  'configure',
  'activate',
  'revoke',
  'enrollContinuation',
  'enrollPolicy',
  'usagePage',
  'status',
  'rebuild',
  'discard',
] as const
export type ObserverOperation = (typeof operations)[number]
export interface ObserverApi {
  call(operation: string, params: unknown, signal?: AbortSignal): Promise<unknown>
}
export class ObserverRequestError extends Error {
  constructor(readonly envelope: unknown) {
    super('Observer unavailable')
  }
}
const field = (value: unknown, name: string): unknown =>
  value && typeof value === 'object' && name in value ? (value as Record<string, unknown>)[name] : undefined
/**
 * The fixed reason a refusal carries, such as `observerRevisionChanged` or `E_ADMIN_READ_ONLY`. Anything
 * else, including a transport failure, is `observerPolicyUnavailable`; free text never reaches the page.
 */
export function observerFailure(error: unknown): string {
  const data = field(error instanceof ObserverRequestError ? error.envelope : undefined, 'data')
  for (const value of [field(data, 'reason'), field(data, 'code')])
    if (typeof value === 'string' && /^(?:observer|E_)[A-Za-z_]{1,64}$|^[a-z][A-Za-z]{1,64}$/.test(value))
      return value
  return 'observerPolicyUnavailable'
}
/** Revision and setup conflicts: the page re-reads the owner state so the next attempt uses it. */
export const observerConflict = (reason: string) =>
  reason === 'observerRevisionChanged' ||
  reason === 'observerSetupChanged' ||
  reason === 'observerMutationPending'

export function observerApi(): ObserverApi {
  return {
    async call(operation, params, signal) {
      if (
        !operations.includes(operation as ObserverOperation) ||
        !validateMethod(`_agnes/v1/admin.observer.${operation}` as MethodName, 'params', params).ok
      )
        throw new ObserverRequestError(undefined)
      const method = `_agnes/v1/admin.observer.${operation}` as MethodName
      const response = await fetch('/api/observer', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation, params }),
        ...(signal ? { signal } : {}),
      })
      const value: unknown = await response.json()
      if (!response.ok)
        throw new ObserverRequestError(
          value && typeof value === 'object' && 'error' in value ? value.error : undefined,
        )
      if (!validateMethod(method, 'result', value).ok) throw new ObserverRequestError(undefined)
      return value
    },
  }
}
