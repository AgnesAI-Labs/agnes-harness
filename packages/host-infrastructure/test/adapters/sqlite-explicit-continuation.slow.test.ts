import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { type CommitTx, defaultIds, type PreparedEvent } from '@agnes/core'
import { type IntegrityState, prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { expect, it } from 'vitest'
import { answeredDecision, pendingDecision } from '../../../core-ledger/testkit/decision.js'
import { ev } from '../../../host/test/adapters/events.js'
import { inspectSqliteExplicitContinuation } from '../../src/adapters/sqlite-explicit-continuation.js'
import { createSqliteStorage } from '../../src/adapters/storage-sqlite.js'

it('classifies a long signed history with an older parked call and interleaved lanes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agnes-explicit-continuation-history-'))
  const file = join(dir, 'sessions.db')
  const storage = createSqliteStorage({ file })
  const key = 'synthetic-history'
  const lane = 'tool-续跑'
  const claim = { writerRunId: 'synthetic-owner', ttlMs: 60_000 }
  const ids = defaultIds()
  let integrity: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }

  async function commit(events: PreparedEvent[], opState?: CommitTx['opState']) {
    const uniqueEvents = events.map((event) => ({ ...event, id: ids.ulid() }))
    const batch = prepareIntegrity(
      key,
      uniqueEvents.map((event, index) => ({ ...event, seq: integrity.lastSeq + index + 1 })),
      integrity,
    )
    await storage.commit(key, {
      events: uniqueEvents,
      expectedWriterRunId: claim.writerRunId,
      integrity: batch.entries,
      ...(opState ? { opState } : {}),
    })
    integrity = batch.state
  }

  const marker = (type: string, data: unknown, markerLane: string, sourceEventSeqs?: number[]) =>
    ev(type, data, { origin: 'system', lane: markerLane, ...(sourceEventSeqs ? { sourceEventSeqs } : {}) })
  const message = (messageLane: string, text = 'synthetic input') =>
    ev('user/message', { kind: 'prompt', content: [{ type: 'text', text }] }, { lane: messageLane })
  const inspect = () => inspectSqliteExplicitContinuation(storage, key)

  try {
    await storage.open(key, claim)
    const start = 2
    const decision = pendingDecision('request', {
      sessionId: key,
      lane,
      operationId: 'call',
      owner: 'core/tool-permission',
    })
    decision.request.category = 'permission'
    await commit([
      message(lane),
      marker('turn/start', { turn: 1, trigger: 'prompt' }, lane),
      marker('step/start', { turn: 1, step: 1 }, lane, [start]),
    ])
    const steps = Array.from({ length: 260 }, (_, i) => ({ turn: 1, step: i + 1 }))
    const unrelated = marker('turn/start', { turn: 1, trigger: 'prompt' }, 'main')
    await commit([
      message('main', 'x'.repeat(1024 * 1024)),
      { ...unrelated, actor: { ...unrelated.actor, attrs: { context: 'x'.repeat(512 * 1024) } } },
      ...steps.flatMap((step) => [marker('step/start', step, 'main'), marker('step/end', step, 'main')]),
      marker('turn/end', { reason: 'completed', lastAssistantSeq: null }, 'main'),
    ])
    const call = integrity.lastSeq + 1
    await commit([
      ev(
        'tool/call',
        { toolUseId: 'call', name: 'synthetic', args: {}, ordinal: 0 },
        { lane, origin: 'model' },
      ),
      ev('decision/state', decision, { lane, origin: 'system', register: 'decision/state' }),
      marker('step/end', { turn: 1, step: 1 }, lane),
      marker('turn/end', { reason: 'parked', lastAssistantSeq: null }, lane, [start]),
    ])

    for (let turn = 2; turn <= 2501; turn++) {
      for (const ordinaryLane of [lane, 'main']) {
        const startSeq = integrity.lastSeq + 2
        await commit([
          message(ordinaryLane),
          marker('turn/start', { turn, trigger: 'prompt' }, ordinaryLane),
          marker('turn/end', { reason: 'completed', lastAssistantSeq: null }, ordinaryLane, [startSeq]),
        ])
      }
    }
    expect(inspect()).toBe('clear')

    const answer = integrity.lastSeq + 1
    const resume = answer + 1
    const turn = 2502
    await commit([
      ev('decision/state', answeredDecision(decision, answer), {
        lane,
        origin: 'system',
        register: 'decision/state',
      }),
    ])
    await commit(
      [
        marker(
          'turn/start',
          {
            turn,
            trigger: 'approval-resume',
            continues: { turn: 1, step: 1, toolUseId: 'call', requestId: 'request' },
          },
          lane,
          [start, call, answer],
        ),
        marker('step/start', { turn, step: 1 }, lane, [resume]),
      ],
      {
        lane,
        data: {
          meta: {
            lane,
            turn,
            triggerSeq: resume,
            acceptedAt: '2026-09-07T00:00:00.000Z',
            presetName: 'synthetic',
            profileHash: 'a'.repeat(64),
            depthLimit: 0,
          },
          control: { status: 'running' },
          step: 0,
          latestAssistantSeq: null,
          taint: false,
          phase: { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: resume },
        },
      },
    )
    await commit([
      message('main'),
      marker('turn/start', { turn, trigger: 'prompt' }, 'main'),
      marker('turn/end', { reason: 'completed', lastAssistantSeq: null }, 'main'),
    ])
    expect(inspect()).toBe('open')

    const peer = new DatabaseSync(file)
    try {
      peer.prepare("DELETE FROM registers WHERE session_key = ? AND register = 'op.state'").run(key)
      expect(inspect()).toBe('unknown')
    } finally {
      peer.close()
    }

    await commit(
      [
        marker('step/end', { turn, step: 1 }, lane),
        marker('turn/end', { reason: 'interrupted', lastAssistantSeq: null }, lane, [resume]),
      ],
      { lane, data: null },
    )
    expect(inspect()).toBe('clear')
  } finally {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
