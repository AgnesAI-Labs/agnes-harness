import { types as utilTypes } from 'node:util'
import type { ArtifactRef } from '@agnes/protocol'

export const ARTIFACT_HASH = /^[0-9a-f]{64}$/u
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/u

export function exactOwn(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Readonly<Record<string, unknown>> | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || utilTypes.isProxy(value))
      return undefined
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return undefined
    const descriptors = Object.getOwnPropertyDescriptors(value)
    const keys = Reflect.ownKeys(descriptors)
    const allowed = new Set([...required, ...optional])
    if (
      required.some((key) => !Object.hasOwn(descriptors, key)) ||
      keys.some((key) => typeof key !== 'string' || !allowed.has(key)) ||
      Object.values(descriptors).some(
        (descriptor) => descriptor.enumerable !== true || !Object.hasOwn(descriptor, 'value'),
      )
    )
      return undefined
    const copy = Object.create(null) as Record<string, unknown>
    for (const key of keys as string[]) copy[key] = descriptors[key]?.value
    return Object.freeze(copy)
  } catch {
    return undefined
  }
}

export function snapshotRef(value: unknown): ArtifactRef | undefined {
  const ref = exactOwn(value, ['sha256', 'size', 'mime'])
  if (
    !ref ||
    typeof ref.sha256 !== 'string' ||
    !ARTIFACT_HASH.test(ref.sha256) ||
    !Number.isSafeInteger(ref.size) ||
    (ref.size as number) < 0 ||
    typeof ref.mime !== 'string' ||
    !MIME.test(ref.mime)
  )
    return undefined
  return Object.freeze({ sha256: ref.sha256, size: ref.size as number, mime: ref.mime })
}
