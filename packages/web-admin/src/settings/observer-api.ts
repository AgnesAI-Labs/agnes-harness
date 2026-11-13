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
