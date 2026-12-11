// Shared helpers of the compaction acceptance kit (test-plan items 04 and 05).
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Kit token estimator (same definition in the Python scripts): 0.3 per ASCII char, 0.6 per other char. */
export function estTokens(text: string): number {
  let ascii = 0
  let other = 0
  for (const ch of text) {
    if (ch.codePointAt(0)! < 128) ascii += 1
    else other += 1
  }
  return Math.ceil(0.3 * ascii + 0.6 * other)
}

export const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex')

export function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T)
}

export const appendJsonl = (file: string, row: unknown): void => appendFileSync(file, `${JSON.stringify(row)}\n`)

export type Prices = { input: number; output: number; cacheRead: number; cacheWrite: number }
export type UsageRow = {
  runId: string
  seq: number
  at: string
  mode: 'forward' | 'scripted' | 'refused'
  kind: string
  status: number
  ms: number
  input: number | null
  output: number | null
  cacheRead: number | null
  estInput: number
  usage: 'reported' | 'estimated' | 'none'
}

/** USD of forwarded (real-model) rows. `input` is the provider's prompt total including cached tokens. */
export function costOf(rows: UsageRow[], prices: Prices): number {
  let usd = 0
  for (const r of rows) {
    if (r.mode !== 'forward') continue
    const input = r.input ?? r.estInput
    const cached = Math.min(r.cacheRead ?? 0, input)
    usd += ((input - cached) * prices.input + cached * prices.cacheRead + (r.output ?? 0) * prices.output) / 1e6
  }
  return usd
}

/** Every usage row under a budget directory (one log per process, `usage-*.jsonl`, searched one level deep). */
export function allUsage(dir: string): UsageRow[] {
  if (!existsSync(dir)) return []
  const out: UsageRow[] = []
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.isFile() && /^usage.*\.jsonl$/.test(name.name)) out.push(...readJsonl<UsageRow>(join(dir, name.name)))
    else if (name.isDirectory())
      for (const inner of readdirSync(join(dir, name.name)))
        if (/^usage.*\.jsonl$/.test(inner)) out.push(...readJsonl<UsageRow>(join(dir, name.name, inner)))
  }
  return out
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export async function waitFor<T>(
  probe: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs: number,
  what: string,
  pollMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`)
    await sleep(pollMs)
  }
}

/** An event barrier: a promise the driver releases explicitly. No wall-clock timing involved. */
export function barrier(): { promise: Promise<void>; release(): void; released: boolean } {
  let release!: () => void
  const b = {
    released: false,
    promise: new Promise<void>((resolve) => {
      release = resolve
    }),
    release() {
      b.released = true
      release()
    },
  }
  return b
}

export function shardOf<T>(items: T[], shard: string | undefined): T[] {
  if (!shard) return items
  const m = /^(\d+)\/(\d+)$/.exec(shard)
  if (!m) throw new Error(`--shard must be i/n, got ${shard}`)
  const i = Number(m[1])
  const n = Number(m[2])
  return items.filter((_, index) => index % n === i - 1)
}
