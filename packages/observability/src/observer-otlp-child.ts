/**
 * Closed shapes for a live resident child's own OTLP work. Internal to this package and never re-exported:
 * other packages see them only through the existing `OtlpScopeDescriptor`.
 */
export type OtlpScopeChild = Readonly<{ parentSessionId: string; childIncarnation: string }>

/** The exact keys, a parent id of at most 512 UTF-8 bytes and a 64 lowercase hex incarnation. */
export function isOtlpScopeChild(value: unknown): value is OtlpScopeChild {
  const child = value as OtlpScopeChild
  return (
    !!child &&
    typeof child === 'object' &&
    !Array.isArray(child) &&
    Object.keys(child).sort().join() === 'childIncarnation,parentSessionId' &&
    typeof child.parentSessionId === 'string' &&
    child.parentSessionId.length > 0 &&
    new TextEncoder().encode(child.parentSessionId).byteLength <= 512 &&
    typeof child.childIncarnation === 'string' &&
    /^[a-f0-9]{64}$/.test(child.childIncarnation)
  )
}
