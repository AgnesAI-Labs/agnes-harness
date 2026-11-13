import type { ObservabilityExportScope } from './contract.js'

/** Methods and live abort state cannot be synthesized by event JSON. Owner composition supplies them. */
export function validExportScope(value: unknown): value is ObservabilityExportScope {
  if (!value || typeof value !== 'object') return false
  const scope = value as Partial<ObservabilityExportScope>
  return (
    scope.signal instanceof AbortSignal &&
    typeof scope.destinationKey === 'string' &&
    /^[0-9a-f]{64}$/.test(scope.destinationKey) &&
    typeof scope.authorizeSend === 'function' &&
    typeof scope.beforeSend === 'function'
  )
}
