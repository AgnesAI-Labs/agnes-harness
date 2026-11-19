/**
 * Whether `jcs(value)` would return exactly `jcs(canonical)`, for a `canonical` that jcs() accepts,
 * without serializing either. It holds only when `value` passes every check jcs() makes (plain
 * prototypes, own enumerable data properties under string keys, no array holes or extra array
 * properties) and has the same keys and the same primitives as `canonical`; for such values the
 * canonical texts differ exactly when the values do. Any doubt answers false, so a caller falls
 * back to jcs().
 */
export function sameJcsValue(value: unknown, canonical: unknown): boolean {
  if (value === canonical) return true
  if (typeof value !== 'object' || value === null || typeof canonical !== 'object' || canonical === null)
    return false
  const array = Array.isArray(value)
  if (array !== Array.isArray(canonical)) return false
  if (array && (value as unknown[]).length !== (canonical as unknown[]).length) return false
  const prototype = Object.getPrototypeOf(value)
  if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
    return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== Reflect.ownKeys(canonical).length) return false
  for (const key of keys) {
    if (typeof key !== 'string') return false
    if (array && key === 'length') continue
    const property = Object.getOwnPropertyDescriptor(value, key)!
    if (!property.enumerable || !Object.hasOwn(property, 'value') || !Object.hasOwn(canonical, key))
      return false
    if (!sameJcsValue(property.value, (canonical as Record<string, unknown>)[key])) return false
  }
  return true
}
