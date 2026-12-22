import { isCredentialFieldName, redactSecrets } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import type { Preparation } from '../preparation.js'

export async function maskCredentialValues(
  value: JsonValue,
  scope: Preparation,
  authenticationArgs: readonly string[] = [],
): Promise<JsonValue> {
  const waiting = scope.step()
  if (waiting) await waiting
  if (Array.isArray(value)) {
    const out: JsonValue[] = []
    for (const child of value) out.push(await maskCredentialValues(child, scope))
    return out
  }
  if (value && typeof value === 'object') {
    const out: Record<string, JsonValue> = Object.create(null)
    for (const [key, child] of Object.entries(value)) {
      const waiting = scope.step()
      if (waiting) await waiting
      const safeKey = redactSecrets(key)
      if (Object.hasOwn(out, safeKey)) throw new Error('Ambiguous masked field')
      out[safeKey] =
        authenticationArgs.includes(key) || isCredentialFieldName(key) || isCredentialFieldName(safeKey)
          ? '[REDACTED]'
          : await maskCredentialValues(child, scope)
    }
    return out
  }
  return typeof value === 'string' ? redactSecrets(value) : value
}
