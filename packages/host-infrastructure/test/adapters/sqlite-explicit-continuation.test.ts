import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import type { CommitTx, PreparedEvent } from '@agnes/core'
import { type IntegrityState, prepareIntegrity } from '@agnes/core-ledger/log/integrity'
import { runAnsweredParkedCall } from '@agnes/host/internal/answered-parked-run'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { answeredDecision, pendingDecision } from '../../../core-ledger/testkit/decision.js'
import { ev } from '../../../host/test/adapters/events.js'
import { fixture } from '../../../host/test/fixtures/deferred-answered-parked.js'
import {
  inspectSqliteExplicitContinuation,
  readExplicitContinuation,
} from '../../src/adapters/sqlite-explicit-continuation.js'
import { guardedTransaction } from '../../src/adapters/sqlite-guard.js'
import { createSqliteStorage, type SqliteStorage } from '../../src/adapters/storage-sqlite.js'

const key = 'synthetic-session'
const claim = { writerRunId: 'synthetic-owner', ttlMs: 60_000 }
let dir: string
let storage: SqliteStorage
let file: string
let integrity: IntegrityState | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agnes-explicit-continuation-'))
  file = join(dir, 'sessions.db')
  storage = createSqliteStorage({ file })
  integrity = undefined
})

afterEach(async () => {
  vi.restoreAllMocks()
  await storage.close()
  rmSync(dir, { recursive: true, force: true })
})

const inspect = (session = key) => inspectSqliteExplicitContinuation(storage, session)

function marker(type: string, data: unknown, lane: string, sourceEventSeqs?: number[]): PreparedEvent {
  return ev(type, data, { origin: 'system', lane, ...(sourceEventSeqs ? { sourceEventSeqs } : {}) })
}

function op(lane: string, turn: number, triggerSeq: number): CommitTx['opState'] {
  return {
    lane,
    data: {
      meta: {
        lane,
        turn,
        triggerSeq,
        acceptedAt: '2026-09-07T00:00:00.000Z',
        presetName: 'synthetic',
        profileHash: 'a'.repeat(64),
        depthLimit: 0,
      },
      control: { status: 'running' },
      step: 0,
      latestAssistantSeq: null,
      taint: false,
      phase: { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq },
    },
  }
}

async function commit(events: PreparedEvent[], opState?: CommitTx['opState'], session = key) {
  const previous = integrity
  const batch =
    previous &&
    prepareIntegrity(
      session,
      events.map((event, i) => ({ ...event, seq: previous.lastSeq + i + 1 })),
      previous,
    )
  const result = await storage.commit(session, {
    events,
    expectedWriterRunId: claim.writerRunId,
    ...(opState ? { opState } : {}),
    ...(batch ? { integrity: batch.entries } : {}),
  })
  if (batch) integrity = batch.state
  return result
}

async function openOrdinary(lane: string, session = key) {
  await storage.open(session, claim)
  await commit(
    [
      ev('user/message', { kind: 'prompt', content: [{ type: 'text', text: 'synthetic input' }] }, { lane }),
      marker('turn/start', { turn: 1, trigger: 'prompt' }, lane),
    ],
    op(lane, 1, 1),
    session,
  )
}

type Lineage = 'explicit' | 'two-source' | 'no-source' | 'reconciliation' | 'gate'

async function openContinuation(lane: string, lineage: Lineage, preceding: number, option = 'allowed-once') {
  const owner =
    lineage === 'gate'
      ? 'core/gate'
      : lineage === 'reconciliation'
        ? 'core/unknown-outcome'
        : 'core/tool-permission'
  const decision = pendingDecision('request', { sessionId: key, lane, operationId: 'call', owner })
  if (owner === 'core/tool-permission') decision.request.category = 'permission'
  const start = preceding + 2
  const call = preceding + 4
  const answer = preceding + 8
  const resume = preceding + 9
  await commit(
    [
      ev('user/message', { kind: 'prompt', content: [{ type: 'text', text: 'synthetic input' }] }, { lane }),
      marker('turn/start', { turn: 1, trigger: 'prompt' }, lane),
    ],
    op(lane, 1, preceding + 1),
  )
  await commit(
    [
      marker('step/start', { turn: 1, step: 1 }, lane, [start]),
      ev(
        'tool/call',
        { toolUseId: 'call', name: 'synthetic', args: {}, ordinal: 0 },
        { lane, origin: 'model' },
      ),
      ev('decision/state', decision, { lane, origin: 'system', register: 'decision/state' }),
      marker('step/end', { turn: 1, step: 1 }, lane),
      marker('turn/end', { reason: 'parked', lastAssistantSeq: null }, lane, [start]),
    ],
    { lane, data: null },
  )
  await commit([
    ev('decision/state', answeredDecision(decision, answer, option), {
      lane,
      origin: 'system',
      register: 'decision/state',
    }),
  ])
  const sources = {
    explicit: [start, call, answer],
    'two-source': [start, call],
    reconciliation: [call],
    gate: [call, answer],
    'no-source': undefined,
  }
  await commit(
    [
      marker(
        'turn/start',
        {
          turn: 2,
          trigger: 'approval-resume',
          continues: { turn: 1, step: 1, toolUseId: 'call', requestId: 'request' },
        },
        lane,
        sources[lineage],
      ),
      marker('step/start', { turn: 2, step: 1 }, lane, [resume]),
    ],
    op(lane, 2, resume),
  )
  return { start, call, answer, resume }
}

function withPeer(run: (peer: DatabaseSync) => void) {
  const peer = new DatabaseSync(file)
  try {
    run(peer)
  } finally {
    peer.close()
  }
}

it('distinguishes an absent history from an open turn with a missing operation cell', async () => {
  expect(inspect()).toBe('clear')
  expect(inspectSqliteExplicitContinuation({ ...storage }, key)).toBe('unknown')
  await storage.open(key, claim)
  await storage.commit(key, {
    events: [ev('turn/start', { turn: 1, trigger: 'prompt' }, { origin: 'system' })],
    expectedWriterRunId: claim.writerRunId,
  })
  expect(inspect()).toBe('unknown')
})

it.each<Lineage>(['no-source', 'two-source', 'reconciliation', 'gate'])(
  'accepts a legacy %s start',
  async (lineage) => {
    await storage.open(key, claim)
    await openContinuation('main', lineage, 0)
    expect(inspect()).toBe('clear')
  },
)

it('keeps a non-approval turn with three trace sources clear', async () => {
  await storage.open(key, claim)
  await commit(
    [
      marker('x/test/context', {}, 'main'),
      marker('x/test/context', {}, 'main'),
      ev('user/message', { kind: 'prompt', content: [{ type: 'text', text: 'synthetic input' }] }),
      marker('turn/start', { turn: 1, trigger: 'prompt' }, 'main', [1, 2, 3]),
    ],
    op('main', 1, 3),
  )
  expect(inspect()).toBe('clear')
})

it('keeps a cancelled continuation blocked until the turn is closed', async () => {
  await storage.open(key, claim)
  const { resume } = await openContinuation('main', 'explicit', 0)
  const active = op('main', 2, resume)?.data
  if (!active) throw new Error('Missing synthetic operation')
  const mark = marker('x/core/op-mark', { control: 'cancel_requested' }, 'main')
  await commit([mark], {
    lane: 'main',
    data: {
      ...active,
      control: { status: 'cancel_requested', requestedAt: mark.ts, by: mark.actor },
    },
  })
  expect(inspect()).toBe('open')
  await commit(
    [
      marker('step/end', { turn: 2, step: 1 }, 'main'),
      marker('turn/end', { reason: 'aborted', lastAssistantSeq: null }, 'main', [resume]),
    ],
    { lane: 'main', data: null },
  )
  expect(inspect()).toBe('clear')
})

it.each(['completed', 'aborted', 'interrupted'])(
  'blocks a live explicit continuation on another lane and clears it after %s',
  async (reason) => {
    await openOrdinary('main')
    expect(inspect()).toBe('clear')
    const lane = 'tool-续跑'
    const { resume } = await openContinuation(
      lane,
      'explicit',
      2,
      reason === 'completed' ? 'rejected' : 'allowed-once',
    )
    await openOrdinary('other-lane', 'another-session')
    expect(inspect()).toBe('open')
    expect(inspect('another-session')).toBe('clear')
    await commit(
      [
        marker('step/end', { turn: 2, step: 1 }, lane),
        marker('turn/end', { reason, lastAssistantSeq: null }, lane, [resume]),
      ],
      { lane, data: null },
    )
    expect(inspect()).toBe('clear')
  },
)

it.each(['allowed-once', 'rejected'] as const)('inspects a Host continuation for %s', async (option) => {
  const f = await fixture()
  const host = await f.start(true)
  const session = await f.open(host)
  const answer = await f.park(session, option)
  // The Host persistence port wraps its SQLite adapter. Read the real committed ledger from a peer.
  const peer = new DatabaseSync(join(f.root, 'sessions.db'), { readOnly: true })
  const read = () =>
    guardedTransaction(
      peer,
      () => readExplicitContinuation(peer, session.key),
      () => {},
      'read',
    )
  try {
    expect(read()).toBe('clear')
    let admitted: ReturnType<typeof read> | undefined
    await expect(
      runAnsweredParkedCall(session, answer, {
        async ready() {},
        admitted() {
          admitted = read()
        },
      }),
    ).resolves.toMatchObject({ reason: 'completed' })
    expect(admitted).toBe('open')
    expect(read()).toBe('clear')
  } finally {
    peer.close()
  }
})

it.each([
  ['missing cell', "DELETE FROM registers WHERE session_key = ? AND register = 'op.state'"],
  ['malformed cell', "UPDATE registers SET data = '[' WHERE session_key = ? AND register = 'op.state'"],
  [
    'cell assigned to the wrong lane',
    "UPDATE registers SET key = x'6f74686572', data = json_set(data, '$.meta.lane', 'other') WHERE session_key = ? AND register = 'op.state'",
  ],
  [
    'wrong trigger',
    "UPDATE registers SET data = json_set(data, '$.meta.triggerSeq', 2) WHERE session_key = ? AND register = 'op.state'",
  ],
  ['malformed sources', "UPDATE events SET source_event_seqs = 'null' WHERE session_key = ? AND seq = 9"],
  [
    'not the original start',
    "UPDATE events SET source_event_seqs = '[1,4,8]' WHERE session_key = ? AND seq = 9",
  ],
  ['cross-lane call', "UPDATE events SET lane = x'6f74686572' WHERE session_key = ? AND seq = 4"],
  [
    'end attributed to the wrong start',
    "UPDATE events SET source_event_seqs = '[1]' WHERE session_key = ? AND seq = 7",
  ],
  [
    'cross-session answer',
    "UPDATE events SET session_key = 'another-session' WHERE session_key = ? AND seq = 8",
  ],
  [
    'wrong decision id',
    "UPDATE events SET data = json_set(data, '$.handle.id', 'other-request') WHERE session_key = ? AND seq = 8",
  ],
  [
    'wrong answer receipt',
    "UPDATE events SET data = json_set(data, '$.answerCommand.seq', 7) WHERE session_key = ? AND seq = 8",
  ],
  [
    'automatic answer',
    "UPDATE events SET data = json_set(data, '$.result.answeredBy.role', 'system') WHERE session_key = ? AND seq = 8",
  ],
  [
    'no matching end',
    'UPDATE events SET type = \'turn/end\', data = \'{"reason":"completed","lastAssistantSeq":null}\' WHERE session_key = ? AND seq = 10',
  ],
])('refuses %s in the current ledger', async (_name, sql) => {
  await storage.open(key, claim)
  await openContinuation('main', 'explicit', 0)
  expect(inspect()).toBe('open')
  withPeer((peer) => peer.prepare(sql).run(key))
  expect(inspect()).toBe('unknown')
})

it('declines forked history, unavailable reads and a substituted reader', async () => {
  await openOrdinary('main')
  await storage.createChild(key, 2, 'fork')
  expect(inspect('fork')).toBe('unknown')
  const scan = storage.scan
  storage.scan = () => Promise.resolve([])
  expect(inspect()).toBe('unknown')
  storage.scan = scan
  const get = StatementSync.prototype.get
  const fault = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (
    this: StatementSync,
    ...args: Parameters<StatementSync['get']>
  ) {
    if (this.sourceSQL.includes('FROM sessions AS s WHERE session_key = ?'))
      throw new Error('synthetic read failure')
    return Reflect.apply(get, this, args)
  })
  expect(inspect()).toBe('unknown')
  fault.mockRestore()
  expect(inspect()).toBe('clear')
  await storage.close()
  expect(inspect()).toBe('unknown')
})

it('uses the live connection after retirement and never opens one by inspecting', async () => {
  await storage.open(key, claim)
  await openContinuation('main', 'explicit', 0)
  const exec = DatabaseSync.prototype.exec
  const fault = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ) {
    if (sql === 'COMMIT' || sql === 'ROLLBACK') throw new Error('synthetic transaction failure')
    return exec.call(this, sql)
  })
  expect(inspect()).toBe('unknown')
  fault.mockRestore()
  expect(inspect()).toBe('unknown')
  await storage.scan(key, { limit: 1 })
  expect(inspect()).toBe('open')
})

it('holds one read snapshot across a peer commit and observes the new state on the next inspection', async () => {
  await storage.open(key, claim)
  await openContinuation('main', 'explicit', 0)
  withPeer((peer) => {
    peer.exec('BEGIN IMMEDIATE')
    peer.prepare("DELETE FROM registers WHERE session_key = ? AND register = 'op.state'").run(key)
    const get = StatementSync.prototype.get
    const during = vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (
      this: StatementSync,
      ...args: Parameters<StatementSync['get']>
    ) {
      const result = Reflect.apply(get, this, args)
      if (this.sourceSQL.includes('FROM sessions AS s WHERE session_key = ?') && peer.isTransaction)
        peer.exec('COMMIT')
      return result
    })
    try {
      expect(inspect()).toBe('open')
      expect(peer.isTransaction).toBe(false)
      expect(inspect()).toBe('unknown')
    } finally {
      during.mockRestore()
    }
  })
})

it('refuses removal of the answer source when the remaining sources look like a valid legacy start', async () => {
  integrity = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
  await storage.open(key, claim)
  const { start, call, resume } = await openContinuation('main', 'explicit', 0)
  expect(inspect()).toBe('open')
  withPeer((peer) =>
    peer
      .prepare('UPDATE events SET source_event_seqs = ? WHERE session_key = ? AND seq = ?')
      .run(JSON.stringify([start, call]), key, resume),
  )
  expect(inspect()).toBe('unknown')
})

it.each([
  ['a fabricated step end', "UPDATE events SET type = 'step/end' WHERE session_key = ? AND seq = ?", 2],
  [
    'a missing step start',
    "UPDATE events SET type = 'x/test/step-marker' WHERE session_key = ? AND seq = ?",
    1,
  ],
] as const)('does not accept %s as evidence that a continuation settled', async (_name, sql, offset) => {
  integrity = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
  await storage.open(key, claim)
  const { resume } = await openContinuation('main', 'explicit', 0)
  await commit(
    [
      marker('x/test/step-marker', { turn: 2, step: 1 }, 'main'),
      marker('turn/end', { reason: 'completed', lastAssistantSeq: null }, 'main', [resume]),
    ],
    { lane: 'main', data: null },
  )
  expect(inspect()).toBe('unknown')
  withPeer((peer) => peer.prepare(sql).run(key, resume + offset))
  expect(inspect()).toBe('unknown')
})

it('refuses an integrity-sealed history', async () => {
  await openOrdinary('main')
  expect(inspect()).toBe('clear')
  await storage.writeIntegrityFailure(key, { seq: 1 })
  expect(inspect()).toBe('unknown')
})
