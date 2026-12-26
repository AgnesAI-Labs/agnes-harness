import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Finer than the wire error code. Overload stays TRANSPORT on the wire. */
export type ModelFailureClass = 'rate_limit' | 'server' | 'timeout' | 'overload' | 'permanent'

export type ClassifiedModelFailure = {
  class: ModelFailureClass
  retryable: boolean
  retryAfterMs?: number
}

// Some SDKs flatten the fetch/body exception to just its message. Match the complete diagnostic:
// e.g. an account being terminated is not evidence that a socket was terminated.
export const streamDisconnect =
  /^(?:(?:type)?error:\s*)?(?:transport|terminated|unexpected (?:eof|end of (?:stream|file))|(?:socket|connection) (?:was |is )?(?:closed|reset)(?: by (?:peer|server))?|other side closed|premature close)[.!]?$/i

const CLASSES: Array<[RegExp, ModelFailureClass]> = [
  [/\b429\b|rate limit/i, 'rate_limit'],
  [/\b408\b|timed? ?out|ETIMEDOUT|deadline/i, 'timeout'],
  [/overloaded|at capacity/i, 'overload'],
  [streamDisconnect, 'server'],
  [/\b5\d{2}\b|ECONN|EAI_AGAIN|socket hang up/i, 'server'],
]

export function permanentClientError(status?: number) {
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429
}

export function diagnosticStatus(text: string): number | undefined {
  const prefix = /^\s*(?:HTTP\s+)?(4\d\d)\b/iu.exec(text)
  return prefix ? Number(prefix[1]) : undefined
}

function parseRetryAfter(value: string | undefined, wallNow: number): number | undefined {
  if (!value) return
  if (/^\d+$/.test(value)) return Math.min(Number.MAX_SAFE_INTEGER, Number(value) * 1000)
  const asctime = /^[A-Z][a-z]{2} [A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/.test(value)
  if (!asctime && !/^[A-Z][a-z]{2,8}, .+ GMT$/.test(value)) return
  const date = Date.parse(asctime ? value + ' GMT' : value)
  if (Number.isFinite(date)) return Math.max(0, date - wallNow)
}

/** Classify raw provider text. Redacted messages drop the words this looks for. */
export function classifyModelFailure(text: string): ClassifiedModelFailure {
  if (permanentClientError(diagnosticStatus(text))) return { class: 'permanent', retryable: false }
  for (const [pattern, failureClass] of CLASSES) {
    if (!pattern.test(text)) continue
    const retryAfter = parseRetryAfter(
      /retry[- ]after:\s*(\d+|[A-Z][a-z]{2}, [^\r\n]*? GMT)\b/i.exec(text)?.[1],
      Date.now(),
    )
    return {
      class: failureClass,
      retryable: true,
      ...(retryAfter === undefined ? {} : { retryAfterMs: retryAfter }),
    }
  }
  return { class: 'permanent', retryable: false }
}

export function retryHeadersRefused(headers: Headers): boolean {
  return (
    headers.get('x-should-retry')?.toLowerCase() === 'false' ||
    [
      'x-ratelimit-remaining-tokens',
      'x-ratelimit-remaining-requests',
      'x-quota-remaining',
      'ratelimit-remaining',
    ].some((name) => headers.get(name)?.trim() === '0')
  )
}

// Convert wall-clock HTTP dates once, while receiving headers. Delay decisions use a monotonic clock.
export function responseRetryPolicy(headers: Headers, wallNow = Date.now(), now = performance.now()) {
  const value = headers.get('retry-after')?.trim()
  const delay = parseRetryAfter(value, wallNow)
  const refused =
    (delay !== undefined && (!Number.isSafeInteger(delay) || delay > 8.64e15 - wallNow)) ||
    retryHeadersRefused(headers)
  return {
    refused,
    retryAt: delay !== undefined && !Number.isNaN(delay) ? now + Math.max(0, delay) : undefined,
    resumeAt: delay === undefined || refused ? undefined : wallNow + delay,
  }
}

export const DEFAULT_MAX_DELAY_MS = 10_000

export type RetryDelayOptions = {
  initialDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
  retryAfterMs?: number
  random?: () => number
}

/** First retry (retryNumber 1) is 500ms before jitter, then doubles until 10s. */
export function nextRetryDelay(retryNumber: number, options: RetryDelayOptions = {}): number {
  if (options.retryAfterMs !== undefined) return options.retryAfterMs
  const initial = options.initialDelayMs ?? 500
  const max = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const jitterRatio = options.jitterRatio ?? 0.1
  const exponent = Math.max(0, retryNumber - 1)
  const base = Math.min(initial * 2 ** exponent, max)
  const random = options.random ?? Math.random
  if (base === max && jitterRatio > 0) return Math.round(max * (0.5 + random() * 0.5))
  const delta = base * jitterRatio * (random() * 2 - 1)
  return Math.max(0, Math.round(base + delta))
}

export type RetryCooldownCode = 'RATE_LIMIT' | 'TIMEOUT' | 'TRANSPORT'

export type RetryAttemptRecord = {
  count: number
  updatedAt: number
  resumeAt?: number
  code?: RetryCooldownCode
}

export interface RetryAttemptLedger {
  read(key: string): RetryAttemptRecord | undefined
  /** `resumeAt` is when a committed sleep ends. The count stays fresh through that wait. */
  commit(key: string, count: number, resumeAt?: number, code?: RetryCooldownCode): void
  clear(key: string): void
}

/** A count is fresh until its planned resume, then for the usual stale window. */
export function retryAttemptFresh(record: RetryAttemptRecord, now: number): boolean {
  const until =
    record.resumeAt !== undefined
      ? record.resumeAt + RETRY_ATTEMPT_STALE_MS
      : record.updatedAt + RETRY_ATTEMPT_STALE_MS
  return now < until
}

export function memoryRetryLedger(now: () => number = Date.now): RetryAttemptLedger {
  const records = new Map<string, RetryAttemptRecord>()
  return {
    read: (key) => records.get(key),
    commit(key, count, resumeAt, code) {
      records.set(key, {
        count,
        updatedAt: now(),
        ...(resumeAt !== undefined ? { resumeAt } : {}),
        ...(code === undefined ? {} : { code }),
      })
    },
    clear(key) {
      records.delete(key)
    },
  }
}

/** Writes the next count before the caller sleeps. A crash during that sleep keeps the count. */
export function fileRetryLedger(dir: string): RetryAttemptLedger {
  const pathFor = (key: string) => join(dir, `${createHash('sha256').update(key).digest('hex')}.json`)
  const ensure = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
  }
  return {
    read(key) {
      try {
        const parsed = JSON.parse(readFileSync(pathFor(key), 'utf8')) as Partial<RetryAttemptRecord>
        if (typeof parsed.count === 'number' && typeof parsed.updatedAt === 'number')
          return {
            count: parsed.count,
            updatedAt: parsed.updatedAt,
            ...(typeof parsed.resumeAt === 'number' ? { resumeAt: parsed.resumeAt } : {}),
            ...(parsed.code === 'RATE_LIMIT' || parsed.code === 'TIMEOUT' || parsed.code === 'TRANSPORT'
              ? { code: parsed.code }
              : {}),
          }
      } catch {
        return undefined
      }
      return undefined
    },
    commit(key, count, resumeAt, code) {
      ensure()
      const path = pathFor(key)
      const temporary = `${path}.${process.pid}.tmp`
      writeFileSync(
        temporary,
        JSON.stringify({
          count,
          updatedAt: Date.now(),
          ...(resumeAt !== undefined ? { resumeAt } : {}),
          ...(code !== undefined ? { code } : {}),
        }),
      )
      renameSync(temporary, path)
    },
    clear(key) {
      rmSync(pathFor(key), { force: true })
    },
  }
}

/** Drop a count that has sat unused longer than this. The adapter applies it on read. */
export const RETRY_ATTEMPT_STALE_MS = 120_000
