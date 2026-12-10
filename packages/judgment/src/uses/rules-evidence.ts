import { isCredentialFieldName, redactionEdits, redactionFeatures, redactSecrets } from '@agnes/extension-api'
import type { JsonValue } from '@agnes/protocol'
import type { Preparation } from '../preparation.js'
import { maskCredentialValues } from './credential-values.js'
import { redactedRanges } from './redacted-range.js'

export function secretEvidence(
  text: string,
  edits: ReturnType<typeof redactionEdits> = redactionEdits(text),
  page: (ReturnType<typeof redactionFeatures> & { count: number })[] = [],
  display?: { text: string; edits: ReturnType<typeof redactionEdits> },
) {
  const kinds = new Set<string>()
  let count = 0
  const consider = (f: ReturnType<typeof redactionFeatures>, n: number) => {
    const { kind } = f
    if (['syntax', 'container'].includes(kind) || (kind === 'assigned' && !f.field)) return
    if (kind === 'pem' && !f.material) return
    if (kind === 'sk' && f.example) return
    if (
      ['assigned', 'secret', 'basic', 'bearer'].includes(kind) &&
      (f.example || f.spaced || f.length < (kind === 'basic' || kind === 'bearer' ? 20 : 8))
    )
      return
    kinds.add(kind)
    count += n
  }
  let masked = !!page.length
  for (const input of [{ text, edits }, ...(display ? [display] : [])]) {
    for (const e of input.edits) {
      if (e.kind !== 'syntax') masked = true
      consider(redactionFeatures(input.text, e), 1)
    }
  }
  for (const f of page) consider(f, f.count)
  return {
    maskedByTrustedRedactor: masked,
    hasHighConfidenceSecret: count > 0,
    count,
    kinds: [...kinds],
  }
}

/** Compare two structural representations while advancing in original serialized coordinates. */
function argumentPrefix(
  value: JsonValue,
  masked: JsonValue,
  complete: boolean,
  authenticationArgs: readonly string[],
) {
  let cursor = 0
  let output = ''
  const emit = (raw: string, safe = raw) => {
    const room = 2000 - cursor
    if (room > 0) output += raw === safe ? safe.slice(0, room) : room >= raw.length ? safe : '[REDACTED]'
    cursor += raw.length
  }
  const visit = (raw: JsonValue, safe: JsonValue) => {
    if (cursor >= 2000) return
    if (Array.isArray(raw) && Array.isArray(safe)) {
      emit('[')
      for (const [i, v] of raw.entries()) {
        if (cursor >= 2000) break
        if (i) emit(',')
        visit(v, safe[i]!)
      }
      emit(']')
    } else if (
      raw !== null &&
      typeof raw === 'object' &&
      !Array.isArray(raw) &&
      safe !== null &&
      typeof safe === 'object' &&
      !Array.isArray(safe)
    ) {
      emit('{')
      let i = 0
      for (const [key, v] of Object.entries(raw)) {
        if (cursor >= 2000) break
        if (i++) emit(',')
        const safeKey = redactSecrets(key)
        if (complete && key !== safeKey) throw new Error('Masked argument name')
        emit(JSON.stringify(key), JSON.stringify(safeKey))
        emit(':')
        const changed = safe[safeKey]!
        if (isCredentialFieldName(key) || (raw === value && authenticationArgs.includes(key))) {
          if (complete && (raw !== value || typeof v !== 'string' || !authenticationArgs.includes(key)))
            throw new Error('Masked action field')
          emit(JSON.stringify(v), JSON.stringify(changed))
        } else visit(v, changed)
      }
      emit('}')
    } else {
      if (complete && raw !== safe) throw new Error('Masked action value')
      const json = JSON.stringify(raw)
      if (raw === safe) emit(json)
      else if (json.length <= 2000 - cursor) emit(json, JSON.stringify(safe))
      else {
        const room = 2000 - cursor
        // A scalar can contain both public and secret text. Escaping after selecting the
        // raw prefix preserves the JSON representation's source window.
        let pos = 0,
          encoded = 1
        if (typeof raw === 'string') {
          for (const cp of raw) {
            const size = JSON.stringify(cp).length - 2
            if (size + encoded > room) break
            encoded += size
            pos += cp.length
          }
          output += JSON.stringify(redactedRanges(raw)(0, pos, Math.max(0, room - 1))).slice(0, -1)
        }
        cursor += json.length
      }
    }
  }
  visit(value, masked)
  return output.replace(/[\uD800-\uDBFF]$/, '')
}

export async function argumentWindow(
  value: JsonValue,
  scope: Preparation,
  complete = false,
  authenticationArgs: readonly string[] = [],
) {
  scope.check()
  const masked = await maskCredentialValues(value, scope, authenticationArgs)
  scope.check()
  const original = JSON.stringify(value)
  const json = JSON.stringify(masked)
  if (complete && (original.length > 2000 || json.length > 2000)) throw new Error('Incomplete tool arguments')
  if (!complete && original.length <= 2000 && json.length <= 2000) return { text: json, truncated: false }
  const prefix = argumentPrefix(value, masked, complete, authenticationArgs)
  let end = Math.min(2000, prefix.length)
  if (end < prefix.length) {
    const start = prefix.lastIndexOf('[', end - 1)
    const marker = start < 0 ? undefined : /^\[REDACTED(?::[a-z]+)?\]/.exec(prefix.slice(start, start + 32))
    if (marker && start + marker[0].length > end) end = start
  }
  return {
    text: prefix.slice(0, end).replace(/[\uD800-\uDBFF]$/, ''),
    truncated: original.length > 2000 || end < prefix.length,
  }
}
