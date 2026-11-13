import {
  observerEnvironmentSecrets,
  observerPrivateText,
  observerSecretText,
} from '@agnes/error-sanitization/observer'

const sensitive = /secret|password|authorization|credential|api.?key|cookie|token/i

import { type ObservabilityConfig, resolveHeaders } from './config.js'
import type { ObservabilitySession } from './contract.js'

/** Bounded copy of public event content. No filesystem or secret-store reads. */
export function exportContent(
  value: unknown,
  config: ObservabilityConfig,
  context: ObservabilitySession,
): string {
  const privateText = observerPrivateText({ ...context, privateRoots: context.privateRoots ?? [] })
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  let nodes = 0,
    chars = 0
  while (pending.length) {
    const entry = pending.pop()!
    if (++nodes > 65536 || entry.depth > 64) return '<omitted>'
    if (typeof entry.value === 'string') {
      chars += entry.value.length
      if (chars > 16384 || privateText(entry.value)) return '<omitted>'
    } else if (entry.value && typeof entry.value === 'object') {
      for (const key in entry.value) {
        if (!Object.hasOwn(entry.value, key)) continue
        chars += key.length
        if (pending.length + nodes > 65536 || chars > 16384 || privateText(key)) return '<omitted>'
        pending.push({ value: (entry.value as Record<string, unknown>)[key], depth: entry.depth + 1 })
      }
    }
  }
  try {
    const json = JSON.stringify(value) ?? 'null'
    if (json.length > 16384) return '<omitted>'
    const secretText = observerSecretText([
      ...Object.values(resolveHeaders(config)),
      ...observerEnvironmentSecrets(process.env),
    ])
    // A key can itself contain a credential. Withhold the object rather than preserve that key.
    const scrubbed = JSON.stringify(JSON.parse(json), (key, item: unknown) => {
      if (secretText(key)) throw new Error('Content omitted')
      if (sensitive.test(key) || (typeof item === 'string' && secretText(item))) return '<redacted>'
      return item
    })
    return scrubbed.length <= 4096 ? scrubbed : '<omitted>'
  } catch {
    return '<omitted>'
  }
}
