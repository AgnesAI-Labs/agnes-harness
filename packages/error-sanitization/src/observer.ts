import { isAbsolute, relative, resolve } from 'node:path'
import { looksLikeSecret } from './index.js'

const sensitive = /secret|password|authorization|credential|api.?key|cookie|token/i
const normalize = (value: string) => {
  const path = value.replaceAll('\\', '/')
  return /^[a-z]:\//i.test(path) || path.startsWith('//') ? path.toLowerCase() : path
}
export function observerPrivateText(context: { workspace?: string; privateRoots: readonly string[] }) {
  const roots = context.privateRoots.filter(Boolean).map((root) => normalize(root).replace(/\/+$/, '') || '/')
  const references = context.workspace
    ? roots.map((root) => normalize(relative(context.workspace!, root))).filter(Boolean)
    : []
  return (text: string): boolean => {
    const normalized = normalize(text)
    if (
      roots.some((root) => normalized.includes(root)) ||
      references.some((root) => normalized.includes(root))
    )
      return true
    if (!context.workspace || isAbsolute(text) || !roots.length) return false
    // The workspace-relative reading of the text is the same for every root; resolve it once.
    const path = normalize(resolve(context.workspace, text))
    return roots.some((root) => path === root || path.startsWith(root === '/' ? '/' : `${root}/`))
  }
}
export function observerSecretText(secrets: readonly string[] = []) {
  const known = secrets
    .filter(Boolean)
    .flatMap((value) => [value, value.replace(/^(?:Bearer|Basic)\s+/i, '')])
    .filter(Boolean)
  return (text: string) =>
    looksLikeSecret(text) ||
    known.some((secret) => text.includes(secret)) ||
    /\bBearer\s+\S+|\b(?:password|secret|api[_-]?key|token)\s*[:=]\s*\S+/i.test(text)
}
/**
 * Values of secret-named variables, matched later as substrings. A short value such as `1` or `true`
 * (for example `SOME_TOKEN_ENABLED=1`) is a setting, not a credential; matching it would redact or
 * refuse almost every text, so only values of at least eight characters count.
 */
export function observerEnvironmentSecrets(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.entries(env).flatMap(([name, value]) =>
    sensitive.test(name) && value && value.trim().length >= 8 ? [value] : [],
  )
}
/**
 * Both text predicates are pure for a fixed context, and events repeat the same keys and short
 * values, so each context keeps a bounded memo of its answers for short strings: at most 1024
 * strings of at most 256 characters (most other strings are one-off ids that never repeat).
 */
function memoized(test: (text: string) => boolean): (text: string) => boolean {
  const answers = new Map<string, boolean>()
  return (text) => {
    if (text.length > 256) return test(text)
    let answer = answers.get(text)
    if (answer === undefined) {
      answer = test(text)
      if (answers.size >= 1024) answers.clear()
      answers.set(text, answer)
    }
    return answer
  }
}
const contexts = new Map<string, (text: string) => boolean>()
function cached(key: string, create: () => (text: string) => boolean) {
  let test = contexts.get(key)
  if (!test) {
    if (contexts.size >= 32) contexts.clear()
    test = memoized(create())
    contexts.set(key, test)
  }
  return test
}
const sameStrings = (a: readonly string[], b: readonly string[]) => {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}
// Consecutive calls nearly always repeat one context. Comparing it to a copy of the previous one
// (contents, never identity: a caller may change a list in place) skips building the cache key.
let lastPrivate:
  | { workspace?: string; base: string; roots: string[]; test: (text: string) => boolean }
  | undefined
let lastSecret: { secrets: string[]; test: (text: string) => boolean } | undefined
function cachedPrivateText(context: { workspace?: string; privateRoots: readonly string[] }) {
  // A relative workspace resolves against the current directory, which is then part of the context.
  const base = context.workspace === undefined || isAbsolute(context.workspace) ? '' : process.cwd()
  const last = lastPrivate
  if (
    last &&
    last.workspace === context.workspace &&
    last.base === base &&
    sameStrings(last.roots, context.privateRoots)
  )
    return last.test
  const test = cached(
    JSON.stringify(['private', context.workspace ?? null, base, context.privateRoots]),
    () => observerPrivateText({ ...context, privateRoots: [...context.privateRoots] }),
  )
  lastPrivate = {
    ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
    base,
    roots: [...context.privateRoots],
    test,
  }
  return test
}
function cachedSecretText(secrets: readonly string[]) {
  const last = lastSecret
  if (last && sameStrings(last.secrets, secrets)) return last.test
  const test = cached(JSON.stringify(['secret', secrets]), () => observerSecretText([...secrets]))
  lastSecret = { secrets: [...secrets], test }
  return test
}
const eventBytes = 4 * 1024 * 1024
// A string that JSON escapes; any other string serializes as its UTF-8 bytes plus two quotes.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what JSON escapes
const escaped = /["\\\u0000-\u001f\ud800-\udfff]/
/**
 * What `scrubObserverValue` decides about a value without building its scrubbed copy: the same
 * walk with the same node and depth refusals, whether a string or key matches `privateText` (only
 * when one is given), and an upper bound on the bytes of the copy's JSON, assuming every string
 * and every value under a sensitive key could become `<omitted>` or `<redacted>`. Undefined means
 * the value holds something JSON cannot carry (a bigint, symbol or function), where only the
 * materializing scrub is exact.
 */
function measureObserverValue(
  value: unknown,
  privateText?: (text: string) => boolean,
): { bytes: number; private: boolean } | undefined {
  let nodes = 0,
    privateFound = false,
    plain = true
  const text = (item: string) =>
    item.length > 4096 && !escaped.test(item) ? Buffer.byteLength(item) + 2 : item.length * 6 + 2
  const visit = (item: unknown, depth: number): number => {
    if (++nodes > 65536 || depth > 64) throw new Error('eventTooLarge')
    switch (typeof item) {
      case 'string':
        if (privateText && !privateFound && privateText(item)) privateFound = true
        return Math.max(text(item), 12)
      case 'number':
        return 32
      case 'boolean':
        return 5
      case 'undefined':
        return 4
      case 'object': {
        if (item === null) return 4
        if (Array.isArray(item)) {
          let bytes = 1 + Math.max(item.length, 1)
          for (let index = 0; index < item.length; index++)
            bytes += index in item ? visit(item[index], depth + 1) : 4
          return bytes
        }
        const keys = Object.keys(item)
        let bytes = 1 + Math.max(keys.length, 1)
        for (const key of keys) {
          bytes += Math.max(visit((item as Record<string, unknown>)[key], depth + 1), 12) + text(key) + 1
          if (privateText && !privateFound && privateText(key)) privateFound = true
        }
        return bytes
      }
      default:
        plain = false
        return 0
    }
  }
  const bytes = visit(value, 0)
  return plain ? { bytes, private: privateFound } : undefined
}

/** Full-event bounds. Preview consumers apply their own smaller whole-value limits afterward. */
export function scrubObserverValue(
  value: unknown,
  privateText: (text: string) => boolean,
  secrets: readonly string[] = [],
): { value: unknown; private: boolean } {
  let nodes = 0,
    privateFound = false
  const secret = cachedSecretText(secrets)
  const visit = (item: unknown, depth: number): unknown => {
    if (++nodes > 65536 || depth > 64) throw new Error('eventTooLarge')
    if (typeof item === 'string') {
      if (privateText(item)) {
        privateFound = true
        return '<omitted>'
      }
      return secret(item) ? '<redacted>' : item
    }
    if (!item || typeof item !== 'object') return item
    if (Array.isArray(item)) return item.map((child) => visit(child, depth + 1))
    const result: Record<string, unknown> = Object.create(null)
    for (const [key, child] of Object.entries(item)) {
      const safe = visit(child, depth + 1)
      if (privateText(key)) {
        privateFound = true
        continue
      }
      if (secret(key)) continue
      result[key] = sensitive.test(key) && !['tokens', 'tokenObservation'].includes(key) ? '<redacted>' : safe
    }
    return result
  }
  const result = visit(value, 0)
  if (Buffer.byteLength(JSON.stringify(result) ?? 'null') > eventBytes) throw new Error('eventTooLarge')
  return { value: result, private: privateFound }
}

function requirePrivacy(privacy: { workspace?: string; privateRoots: readonly string[]; memory: boolean }) {
  if (
    !privacy ||
    typeof privacy.memory !== 'boolean' ||
    !Array.isArray(privacy.privateRoots) ||
    !privacy.privateRoots.length ||
    privacy.privateRoots.some((root) => typeof root !== 'string' || !root)
  )
    throw Error('observerPrivacyUnavailable')
}

/**
 * Exactly `mandatoryObserverEvent(...)?.tainted`, refusals included, for callers that only need
 * the taint: both scrub passes are measured instead of built. Once the event is already tainted
 * the private-text tests cannot change the answer and are skipped. A value outside JSON data, or
 * one whose size bound passes the event limit, takes the materializing path.
 */
export function mandatoryObserverTaint<T>(
  event: T,
  privacy: { workspace?: string; privateRoots: readonly string[]; memory: boolean },
  tainted: boolean,
  semantics: { private(event: T): boolean; structural(event: T): T },
  secrets?: readonly string[],
): boolean | undefined {
  requirePrivacy(privacy)
  if (semantics.private(event)) return undefined
  // Resolved even when unused: building it can refuse (a relative workspace reads the current directory).
  const privateText = cachedPrivateText(privacy)
  const first = measureObserverValue(event, tainted ? undefined : privateText)
  if (first && first.bytes <= eventBytes) {
    const structural = privacy.memory || tainted || first.private
    const second = structural ? measureObserverValue(semantics.structural(event)) : first
    if (second && second.bytes <= eventBytes) return tainted || first.private
  }
  return mandatoryObserverEvent(event, privacy, tainted, semantics, secrets)!.tainted
}

/** Consumers supply their existing event classifiers; all mandatory content decisions stay shared. */
export function mandatoryObserverEvent<T>(
  event: T,
  privacy: { workspace?: string; privateRoots: readonly string[]; memory: boolean },
  tainted: boolean,
  semantics: { private(event: T): boolean; structural(event: T): T },
  secrets: readonly string[] = observerEnvironmentSecrets(process.env),
): { event: T; tainted: boolean } | undefined {
  requirePrivacy(privacy)
  if (semantics.private(event)) return undefined
  const privateText = cachedPrivateText(privacy)
  const scrubbed = scrubObserverValue(event, privateText, secrets)
  const structural = privacy.memory || tainted || scrubbed.private
  return {
    event: (structural
      ? scrubObserverValue(semantics.structural(event), privateText, secrets).value
      : scrubbed.value) as T,
    tainted: tainted || scrubbed.private,
  }
}
