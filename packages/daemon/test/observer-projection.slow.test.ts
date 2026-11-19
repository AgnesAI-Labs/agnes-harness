import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  type ObserverProjectionIndex,
  openObserverSessionProjection,
} from '@agnes/core-ledger/project/observer-projection'
import { observerRecordBytes, projectObserverTurn } from '@agnes/core-ledger/project/observer-usage'
import { createUsageStorageBudget, openUsageProjection } from '@agnes/observability/observer'
import { type EventEnvelope, jcs, type ObserverProjectionRules, sha256Hex } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { privateTempRoot } from './fixtures/private-temp.js'

it('reconstructs a long single turn with separately indexed cells and unchanged original-rule bytes', async () => {
  // The usage directory's parent stands in for an admitted private home.
  const root = privateTempRoot('observer-long-turn-')
  const rules: ObserverProjectionRules = {
    rulesVersion: 'v1',
    schemaVersion: 1,
    canonicalizationVersion: 'jcs-utf8-lf-v1',
    accountingVersion: 'v1',
    classificationVersion: 'v1',
    timingVersion: 'v1',
    redactionVersion: 'v1',
    toolCategories: [],
  }
  const rulesDigest = sha256Hex(jcs(rules)),
    events: EventEnvelope[] = []
  const append = (type: string, data: unknown) =>
    events.push({
      v: 1,
      seq: events.length + 1,
      id: String(events.length + 1).padStart(26, '0'),
      ts: '2026-11-01T00:00:00.000Z',
      type,
      data,
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      actor: { id: 'owner', org: 'test', role: 'owner', deptPath: [], attrs: {} },
    } as EventEnvelope)
  append('x/observer/rules', { rules, rulesDigest })
  append('x/observer/identity', { streamId: 'long-turn', rulesDigest, rulesEventSeq: 1 })
  append('x/observer/local-admission', { schemaVersion: 1, rulesEventSeq: 1, identitySeq: 2, rulesDigest })
  append('turn/start', { turn: 1, trigger: 'prompt' })
  for (let i = 0; i < 256; i++)
    append('cost/ledger', {
      effectId: `effect-${i}`,
      model: 'synthetic/model',
      credits: 1,
      creditSource: 'gateway',
      purpose: 'inference',
      tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      invocationSeq: events.length + 1,
      callOrdinal: i,
    })
  append('turn/end', { turn: 1, reason: 'completed' })
  let maximumHeader = 0,
    maximumValue = 0
  const run = async () => {
    const storage = await openUsageProjection({
      directory: join(root, 'index'),
      budget: createUsageStorageBudget(),
    })
    const index: ObserverProjectionIndex = {
      ...storage,
      set: async (key, value) => {
        const size = Buffer.byteLength(jcs(value))
        maximumValue = Math.max(maximumValue, size)
        if (key.endsWith('/header')) maximumHeader = Math.max(maximumHeader, size)
        await storage.set(key, value)
      },
    }
    try {
      const projector = openObserverSessionProjection('session', index)
      for (const event of events) await projector.fold([event])
      const result = await projector.nextRecord()
      expect(result?.record.cost.credits).toBe(256)
      expect(await projector.hasOpenTurns()).toBe(false)
      return observerRecordBytes(result!.record)
    } finally {
      await storage.close()
    }
  }
  try {
    const first = await run(),
      second = await run()
    expect(second).toEqual(first)
    expect(first).toEqual(
      observerRecordBytes(
        projectObserverTurn({
          streamId: 'long-turn',
          turnStartSeq: 4,
          sourceCut: events.length,
          rules,
          events,
        }),
      ),
    )
    expect(maximumHeader).toBeLessThan(16 * 1024)
    expect(maximumValue).toBeLessThan(16 * 1024)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}, 120000)
