import { SECRET_KEY, scanCredentials } from './credential-scanner.js'
import { prepareCustomRule } from './custom-rules.js'
import { redactReferenceBindings } from './reference-bindings.js'
export type RedactRules = {
  placeholder?: string
  secrets: boolean
  paths: { home?: string; workspaceRoot?: string; extraRoots?: readonly string[]; username?: string } | false
  pii: boolean
  custom: Array<{ pattern: string; flags?: string; replace: string }>
}

export const DEFAULT_RULES: RedactRules = {
  secrets: true,
  paths: {},
  pii: true,
  custom: [],
}

type HitMap = Record<string, number>

const PII: ReadonlyArray<readonly [string, RegExp]> = [
  ['email', /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['phone', /(?<!\d)1[3-9]\d{9}(?!\d)/g],
  ['id', /(?<!\d)\d{17}[\dXx](?!\d)/g],
]

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

function addHits(hits: HitMap, kind: string, count: number): void {
  if (count > 0) hits[kind] = (hits[kind] ?? 0) + count
}

function replaceCount(
  text: string,
  pattern: RegExp,
  replacement: (...match: string[]) => string,
): { text: string; count: number } {
  let count = 0
  pattern.lastIndex = 0
  const result = text.replace(pattern, (...args: unknown[]) => {
    count++
    const captures = args.slice(0, -2) as string[]
    return replacement(...captures)
  })
  return { text: result, count }
}

function replaceLiteralPath(
  text: string,
  value: string,
  replacement: string,
): { text: string; count: number } {
  const windows = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
  const normalized = value.length > 1 ? value.replace(windows ? /[\\/]+$/ : /\/+$/, '') : value
  if (!normalized || normalized === '/') return { text, count: 0 }
  const source = windows
    ? normalized.split(/[\\/]/).map(escapeRegExp).join('(?:\\\\\\\\|\\\\|/)')
    : escapeRegExp(normalized)
  const delimiters = "[\\s`\u0022',;:)\\]}>!?]"
  const boundary = `(?=$|${windows ? '[\\\\/]' : '/'}|${delimiters}|\\.(?=$|${delimiters}))`
  return replaceCount(text, new RegExp(`${source}${boundary}`, windows ? 'gi' : 'g'), () => replacement)
}

/** Applies the fixed privacy waterfall: secrets, paths, PII, then caller-supplied rules. */
export function redactText(text: string, rules: RedactRules): { text: string; hits: HitMap } {
  const customPatterns = rules.custom.map(prepareCustomRule)
  const hits: HitMap = {}
  let out = text

  if (rules.secrets) {
    const references = out.includes('secret://')
      ? redactReferenceBindings(out, rules.placeholder)
      : { text: out, count: 0 }
    out = references.text
    addHits(hits, 'secret', references.count)
    const scanned = scanCredentials(out, rules.placeholder)
    out = scanned.text
    for (const [kind, count] of Object.entries(scanned.hits)) addHits(hits, kind, count)
  }

  if (rules.paths) {
    const paths = rules.paths
    const roots = [paths.workspaceRoot, ...(paths.extraRoots ?? [])].flatMap((root) => {
      if (!root) return []
      // Apple workspaces can be recorded under /private and mentioned using the public alias.
      return /^\/private\/(?:var|tmp)(?:\/|$)/.test(root) ? [root, root.slice('/private'.length)] : [root]
    })
    for (const root of roots.sort((a, b) => b.length - a.length)) {
      const result = replaceLiteralPath(out, root, '<workspace>')
      out = result.text
      addHits(hits, 'path:workspace', result.count)
    }
    if (paths.home) {
      const result = replaceLiteralPath(out, paths.home, '~')
      out = result.text
      addHits(hits, 'path:home', result.count)
    }
    if (paths.username) {
      const pattern = new RegExp(`/(?:Users|home)/${escapeRegExp(paths.username)}(?=$|/)`, 'g')
      const result = replaceCount(out, pattern, () => '~')
      out = result.text
      addHits(hits, 'path:username', result.count)
    }
  }

  if (rules.pii) {
    for (const [kind, pattern] of PII) {
      if (kind === 'email' && !out.includes('@')) continue
      const result = replaceCount(out, pattern, () => rules.placeholder ?? `[REDACTED:${kind}]`)
      out = result.text
      addHits(hits, kind, result.count)
    }
  }

  for (const [index, custom] of rules.custom.entries()) {
    const result = customPatterns[index]!(out)
    out = result.text
    addHits(hits, `custom:${custom.pattern}`, result.count)
  }

  return { text: out, hits }
}

/** Returns a redacted JSON-shaped copy. Object keys are identifiers and deliberately stay unchanged. */
export function redact<T>(value: T, rules: RedactRules): T {
  if (typeof value === 'string') return redactText(value, rules).text as T
  if (Array.isArray(value)) return value.map((item) => redact(item, rules)) as T
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => {
        if (
          rules.secrets &&
          SECRET_KEY.test(key) &&
          item !== null &&
          (typeof item === 'string' || typeof item === 'object')
        ) {
          const marker = rules.placeholder ?? '[REDACTED:secret]'
          if (typeof item !== 'string' || !/^secret:\/\/[a-z0-9-]+\/[a-z0-9._-]+$/i.test(item))
            return [key, marker]
        }
        return [key, redact(item, rules)]
      }),
    ) as T
  }
  return value
}
