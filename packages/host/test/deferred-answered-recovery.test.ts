import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runAnsweredParkedCall } from '@agnes/core/internal/answered-parked-run'
import { DEFERRED_NOTIFICATION_EVENT } from '@agnes/host-providers/assemble/deferred-invocations'
import { type TurnStart, validateAgainst } from '@agnes/protocol'
import { EventEnvelope } from '@agnes/protocol/gen/session-v1'
import { expect, it, vi } from 'vitest'
import {
  continuation,
  dispatch,
  enqueue,
  fixture,
  queueFacts,
  rows,
  run,
  signal,
} from './fixtures/deferred-answered-parked.js'

it.each([
  ['allowed-once', 'completed'],
  ['allowed-once', 'aborted'],
  ['rejected', 'completed'],
] as const)(
  'reopens a committed %s with a lost admission reply on a new SQLite Host and settles %s',
  async (option, reason) => {
    const f = await fixture()
    const first = await f.start(true)
    const session = await f.open(first)
    const claim = await f.park(session, option)
    await f.producer(session)(session).push('after-restart')
    await enqueue(session, 'next-turn', 'save for later')
    await enqueue(session, 'next-step', 'save steer for later')
    const queued = await queueFacts(session)
    const inbox = session.latest('inbox')
    const admitted = vi.fn(() => {
      throw new Error('admission reply lost')
    })
    vi.spyOn(session, 'rehydrateTurn').mockRejectedValueOnce(new Error('restart before first phase'))
    await expect(runAnsweredParkedCall(session, claim, { ...dispatch, admitted })).rejects.toThrow(
      'restart before first phase',
    )
    const start = await continuation(session)
    expect(start?.sourceEventSeqs).toHaveLength(3)
    expect(validateAgainst(EventEnvelope, start).ok).toBe(true)
    expect(admitted).toHaveBeenCalledWith(start?.seq)
    await first.close()
    expect((await stat(join(f.root, 'sessions.db'))).size).toBeGreaterThan(0)

    const restarted = await f.start()
    const recovered = await f.open(restarted)
    const queue = f.producer(recovered)(recovered)
    expect(await continuation(recovered)).toEqual(start)
    const recoveredSignal = reason === 'aborted' ? AbortSignal.abort() : signal
    expect(await run(recovered, recoveredSignal)).toMatchObject({ reason })
    expect(await queueFacts(recovered)).toEqual(queued)
    expect(recovered.latest('inbox')).toEqual(inbox)
    expect(f.changed).toEqual([])
    expect(await rows(recovered, 'tool/result')).toHaveLength(1)

    expect(await run(recovered)).toMatchObject({ reason: 'completed' })
    expect(await queue.read('after-restart')).toMatchObject({ state: 'succeeded' })
    const notifications = await rows(recovered, DEFERRED_NOTIFICATION_EVENT)
    expect(notifications).toHaveLength(3)
    expect(await continuation(recovered)).toEqual(start)
  },
)

it('reopens a two-source ordinary approval continuation and takes the queue at its next step', async () => {
  const f = await fixture()
  const original = await f.start(true)
  const session = await f.open(original)
  await f.park(session)
  await session.step()
  const start = await continuation(session)
  expect(start?.sourceEventSeqs).toHaveLength(2)
  expect(validateAgainst(EventEnvelope, start).ok).toBe(true)
  await f.producer(session)(session).push('ordinary')
  await enqueue(session, 'next-turn', 'later prompt')
  await original.close()

  const restarted = await f.start()
  const recovered = await f.open(restarted)
  const queue = f.producer(recovered)(recovered)
  expect(await continuation(recovered)).toEqual(start)
  await recovered.step()
  expect(f.changed).toContain('ordinary:queued')
  expect(await run(recovered)).toMatchObject({ reason: 'completed' })
  expect(await queue.read('ordinary')).toMatchObject({ state: 'succeeded' })
  expect(await rows(recovered, 'tool/result')).toHaveLength(2)
})

it.each(['reordered', 'cross-lane'] as const)('refuses a %s source on SQLite reopen', async (fault) => {
  const f = await fixture()
  const original = await f.start(true)
  const session = await f.open(original)
  const claim = await f.park(session)
  const foreign = session.ev('x/fixture/deferred-source', {}, { ignorable: true })
  const { firstSeq: foreignSeq } = await session.append([{ ...foreign, lane: 'other' }])
  await f.producer(session)(session).push('stay-queued')

  // Write a schema-valid fixture through the real log and SQLite integrity path.
  const log = session.d.log
  const append = log.append.bind(log)
  vi.spyOn(log, 'append').mockImplementation((events, options) =>
    append(
      events.map((event) => {
        if (event.type !== 'turn/start' || (event.data as TurnStart).trigger !== 'approval-resume')
          return event
        const [turn, call, answer] = event.sourceEventSeqs ?? []
        if (!turn || !call || !answer) throw new Error('missing expected fixture sources')
        return {
          ...event,
          sourceEventSeqs: fault === 'reordered' ? [call, turn, answer] : [turn, call, foreignSeq],
        }
      }),
      options,
    ),
  )
  vi.spyOn(session, 'rehydrateTurn').mockRejectedValueOnce(new Error('restart before first phase'))
  await expect(runAnsweredParkedCall(session, claim, dispatch)).rejects.toThrow('restart before first phase')
  expect(validateAgainst(EventEnvelope, await continuation(session)).ok).toBe(true)
  await original.close()

  using ledger = new DatabaseSync(join(f.root, 'sessions.db'), { readOnly: true })
  const head = ledger.prepare('SELECT max(seq) AS seq FROM events WHERE session_key = ?')
  const before = head.get(session.key)
  const restarted = await f.start()
  await expect(f.open(restarted)).rejects.toMatchObject({
    code: 'E_RELATION',
    detail: { reason: fault === 'reordered' ? 'parked-sources-invalid' : 'parked-answer-invalid' },
  })
  expect(head.get(session.key)).toEqual(before)
})
