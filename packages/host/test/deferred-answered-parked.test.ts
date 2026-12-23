import { runAnsweredParkedCall } from '@agnes/core/internal/answered-parked-run'
import type { ContentBlock } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import {
  actor,
  continuation,
  dispatch,
  enqueue,
  fixture,
  latch,
  queueFacts,
  rows,
  run,
} from './fixtures/deferred-answered-parked.js'

it('keeps the parked lane queue isolated through pause and resume while other Host sessions drain', async () => {
  const f = await fixture()
  const host = await f.start(true)
  const session = await f.open(host)
  const claim = await f.park(session)
  const queueFor = f.producer(session)
  const queue = queueFor(session)
  await queue.push('preexisting')
  await enqueue(session, 'next-turn', 'wait for a normal turn')
  await enqueue(session, 'next-step', 'keep preexisting steer')
  const unrelated = {
    owner: 'fixture/review',
    sourcePackage: 'fixture/review',
    packageVersion: '1.0.0',
    operationId: 'review',
    alive() {},
  }
  const handle = await session.decisions.port(unrelated).request({
    key: 'unrelated',
    purpose: 'review',
    subject: {},
    prompt: 'Review',
    options: ['approve', 'reject'],
  })
  await session.decisions.answer(
    { handle, revision: 1, commandId: 'answer-review', response: { option: 'approve', value: null } },
    { actor, category: 'human', authorize() {} },
  )
  const otherDecision = await session.decisions.get(handle)
  const entered = latch()
  const proceed = latch()
  const rehydrate = session.rehydrateTurn.bind(session)
  vi.spyOn(session, 'rehydrateTurn').mockImplementationOnce(async (op) => {
    entered.release()
    await proceed.wait
    await rehydrate(op)
  })
  const opening = runAnsweredParkedCall(session, claim, dispatch)
  try {
    await Promise.race([entered.wait, opening])
    await session.controls.apply('pause', actor, 'fixture-pause')
    await queue.push('during-explicit')
    await enqueue(session, 'next-step', 'keep new steer')
    const newHandle = await session.decisions.port({ ...unrelated, operationId: 'new-review' }).request({
      key: 'new-unrelated',
      purpose: 'review',
      subject: {},
      prompt: 'Review new work',
      options: ['approve', 'reject'],
    })
    const newDecision = await session.decisions.get(newHandle)
    const inbox = session.latest('inbox')
    const queued = await queueFacts(session)

    const other = await f.open(host, 'other-session')
    await queueFor(other).push('other-session-call')
    expect(await run(other)).toMatchObject({ reason: 'completed' })
    expect(await queueFor(other).read('other-session-call')).toMatchObject({ state: 'succeeded' })
    expect(f.changed).toEqual([
      'other-session-call:queued',
      'other-session-call:executing',
      'other-session-call:succeeded',
    ])

    proceed.release()
    expect(await opening).toMatchObject({ reason: 'parked' })
    await session.controls.apply('resume', actor, 'fixture-resume')
    expect(await run(session)).toMatchObject({ reason: 'completed' })
    expect(await queueFacts(session)).toEqual(queued)
    expect(session.latest('inbox')).toEqual(inbox)
    expect(await session.decisions.get(handle)).toEqual(otherDecision)
    expect(await session.decisions.get(newHandle)).toEqual(newDecision)
    expect(await rows(session, 'tool/result')).toHaveLength(1)

    expect(await run(session)).toMatchObject({ reason: 'completed' })
    for (const id of ['preexisting', 'during-explicit']) {
      expect(await queue.read(id)).toMatchObject({ state: 'succeeded' })
      expect(f.changed.filter((value) => value.startsWith(`${id}:`))).toEqual([
        `${id}:queued`,
        `${id}:executing`,
        `${id}:succeeded`,
      ])
    }
    expect(await rows(session, 'tool/result')).toHaveLength(3)
    const delivered = (await rows(session, 'user/message')).flatMap(
      (row) => (row.data as { content: ContentBlock[] }).content,
    )
    for (const text of ['wait for a normal turn', 'keep preexisting steer', 'keep new steer']) {
      expect(delivered.filter((part) => part.type === 'text' && part.text === text)).toHaveLength(1)
    }
  } finally {
    proceed.release()
    await opening.catch(() => undefined)
  }
})

it.each([
  ['allowed-once', 'live', 'succeeded'],
  ['allowed-once', 'restart', 'succeeded'],
  ['rejected', 'live', 'failed'],
  ['rejected', 'restart', 'failed'],
] as const)(
  'publishes the original %s deferred receipt once on the next normal run (%s)',
  async (option, when, state) => {
    const f = await fixture()
    const host = await f.start()
    const session = await f.open(host)
    const queue = f.producer(session)(session)
    await queue.push('parked-original', 'shell', { command: 'echo deferred synthetic' })
    expect(await run(session)).toMatchObject({ reason: 'parked' })
    const claim = await f.answer(session, option)
    await queue.push('behind-original')
    const queued = await queueFacts(session)
    expect(await queue.read('parked-original')).toMatchObject({ state: 'pending-approval' })

    expect(await runAnsweredParkedCall(session, claim, dispatch)).toMatchObject({ reason: 'completed' })
    expect((await continuation(session))?.sourceEventSeqs).toHaveLength(3)
    expect(await queueFacts(session)).toEqual(queued)
    const [result] = await rows(session, 'tool/result')
    expect(result?.data).toMatchObject(
      option === 'rejected' ? { code: 'APPROVAL_REJECTED' } : { isError: false },
    )
    expect(await queue.read('parked-original')).toMatchObject({
      state: 'pending-approval',
      resultSeq: result?.seq,
    })

    if (when === 'restart') await host.close()
    const normal = when === 'restart' ? await f.open(await f.start()) : session
    const normalQueue = normal === session ? queue : f.producer(normal)(normal)
    expect(await run(normal)).toMatchObject({ reason: 'completed' })
    expect(await normalQueue.read('parked-original')).toMatchObject({
      state,
      resultSeq: result?.seq,
      ...(option === 'rejected' ? { error: { code: 'APPROVAL_REJECTED', outcomeUnknown: false } } : {}),
    })
    expect(await normalQueue.read('behind-original')).toMatchObject({ state: 'succeeded' })
    expect(await rows(normal, 'tool/call')).toHaveLength(2)
    expect(await rows(normal, 'tool/result')).toHaveLength(2)
    const originalUse = (result?.data as { toolUseId?: string } | undefined)?.toolUseId
    expect(originalUse).toEqual(expect.any(String))
    const originalEffects = (await rows(normal, 'effect/intent')).filter(
      (row) => (row.data as { tool?: { toolUseId?: string } }).tool?.toolUseId === originalUse,
    )
    expect(originalEffects).toHaveLength(option === 'rejected' ? 0 : 1)
    expect(f.changed.filter((value) => value === `parked-original:${state}`)).toHaveLength(1)
  },
)
