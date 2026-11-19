import { createHash } from 'node:crypto'
import { appendFile, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { observerRecordBytes } from '@agnes/core-ledger/project/observer-usage'
import type { ObserverGrant, ObserverUsageRecord } from '@agnes/protocol'
import {
  openUsageStore,
  type UsagePreparationCheckpoint,
  type UsageStore,
  type UsageStoreOptions,
} from '../src/usage-store.js'
import { privateTempRoot } from './fixtures/private-temp.js'

const roots: string[] = []
const stores: UsageStore[] = []
export async function cleanupUsageFixtures() {
  await Promise.all(stores.splice(0).map((store) => store.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
}
/** Inflated payloads of the resident metadata index's spilled pages in one directory. */
export async function spilledPages(directory: string) {
  const pages: { path: string; bytes: number; page: { leaf: boolean; rows: [string, unknown][] } }[] = []
  for (const name of await readdir(directory)) {
    if (!/^projection-v1-\d{10}\.page$/.test(name)) continue
    const path = join(directory, name),
      payload = inflateRawSync(await readFile(path))
    pages.push({ path, bytes: payload.length, page: JSON.parse(payload.toString('utf8')) })
  }
  return pages
}
export const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
export const grant: ObserverGrant = {
  channel: 'usage',
  destinationId: 'fixture',
  streamId: 'stream',
  epoch: 1,
  grantCut: 5,
  policyRevision: 1,
  rulesDigest: 'a'.repeat(64),
  rulesEventSeq: 1,
  continuityId: 'continuous',
}
export function record(id = 1): ObserverUsageRecord {
  const unknown = { value: null, state: 'unknown' as const }
  const tool = { calls: 0, errors: null, durationMs: null }
  return {
    schemaVersion: 1,
    streamId: 'stream',
    turnId: 'b'.repeat(64),
    sourceCut: 10 + id,
    revision: 10 + id,
    recordId: id.toString(16).padStart(64, '0'),
    rulesDigest: 'a'.repeat(64),
    policyVersion: 'v1',
    startedAt: '2026-11-01T00:00:00.000Z',
    endedAt: '2026-11-01T00:00:01.000Z',
    elapsedMs: 1000,
    endReason: 'completed',
    complete: true,
    tokens: { input: unknown, output: unknown, cacheRead: unknown, cacheWrite: unknown, reasoning: unknown },
    cost: {
      usdMicros: null,
      credits: null,
      unit: 'credits',
      source: 'unknown',
      creditSource: 'unknown',
      complete: false,
      creditsComplete: false,
    },
    timing: {
      firstPublicTextMs: null,
      callOrdinal: null,
      measurement: 'provider_entry_to_first_public_text',
      observation: 'unknown',
    },
    tools: {
      filesystem: tool,
      shell: tool,
      network: tool,
      browser: tool,
      delegation: tool,
      mcp: tool,
      other: tool,
    },
    process: { steps: null, retries: null, compactions: null },
  }
}
export async function fixture() {
  const root = privateTempRoot('agh-usage-')
  roots.push(root)
  await writeFile(join(root, 'source-pins.jsonl'), '', { mode: 0o600 })
  let now = new Date('2026-11-01T00:00:00.000Z')
  const options: UsageStoreOptions = {
    directory: join(root, 'usage'),
    encode: observerRecordBytes,
    origin: async (id) => ({
      streamId: 'stream',
      turnStartSeq: Number.parseInt(id, 16) === 2 ? 4 : 6,
      sourceCut: 10 + Number.parseInt(id, 16),
      rulesDigest: grant.rulesDigest,
    }),
    eligible: async (g, origin) =>
      JSON.stringify(g) === JSON.stringify(grant) && origin.turnStartSeq > g.grantCut,
    preparation: {
      namespace: 'fixture-home/usage',
      read: async () => {
        try {
          return JSON.parse(await readFile(join(root, 'witness.json'), 'utf8')) as UsagePreparationCheckpoint
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
          throw error
        }
      },
      commit: async (next) => {
        await writeFile(join(root, 'witness.json'), JSON.stringify(next), { mode: 0o600, flush: true })
      },
    },
    retainSource: async (origin, recordId) => {
      await appendFile(join(root, 'source-pins.jsonl'), `${JSON.stringify({ recordId, origin })}\n`, {
        mode: 0o600,
        flush: true,
      })
    },
    now: () => now,
  }
  const open = async (override: Partial<UsageStoreOptions> = {}) => {
    const store = await openUsageStore({ ...options, ...override })
    stores.push(store)
    return store
  }
  return {
    root,
    options,
    open,
    advance: (days: number) => {
      now = new Date(now.getTime() + days * 86400000)
    },
  }
}
