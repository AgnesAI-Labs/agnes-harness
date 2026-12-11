import { CoreError } from '@agnes/core-common/types'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { CommitTx } from '@agnes/core-ledger/log/storage'
import { validateAgainst } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { INBOX_BUDGET_EVENT, observeAdmittedInput } from '../src/step/inbox.js'
import { fakeProvider } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

describe('Inbox segment', () => {
  it('wakes a planner only for a newly committed item, including direct inbox appends', async () => {
    const { session } = await openSession({ provider: fakeProvider([]) })
    // Legacy sessions need no admission stamp; attach the same W0 observer used by v2 sessions.
    const { observeInputAdmission } = await import('../src/step/input-admission.js')
    const off = observeInputAdmission(session)
    const stamps: number[] = []
    const detach = observeAdmittedInput(session, () => stamps.push(session.admittedInputStamp))
    try {
      const message = { content: [{ type: 'text' as const, text: 'once' }], actor, commandId: 'one' }
      await session.enqueue('next-turn', message, { dedupeByCommandId: true })
      await session.enqueue('next-turn', message, { dedupeByCommandId: true })
      expect(await session.acceptInput()).toBe(true)
      await session.enqueue('next-step', { ...message, commandId: 'two' })
      const inbox = session.latest('inbox') as import('@agnes/core-ledger/reduce/shapes').Inbox
      const item = inbox.items[0]!
      await session.removeQueuedInput(item.itemId, actor, 'clear')
      await session.append([
        {
          type: 'inbox',
          register: 'inbox',
          lane: session.lane,
          trust: 'trusted',
          origin: 'system',
          actor,
          data: inbox,
        },
      ])
      expect(stamps).toEqual([1, 2])
      await session.append([
        {
          type: 'inbox',
          register: 'inbox',
          lane: session.lane,
          trust: 'trusted',
          origin: 'system',
          actor,
          data: { items: [{ ...item, itemId: 'direct' }] },
        },
      ])
      expect(stamps).toEqual([1, 2, 3])
    } finally {
      detach()
      off()
      await session.close()
    }
  })

  it('atomically refuses automatic continuation behind pending input', async () => {
    const { session } = await openSession({ provider: fakeProvider([]) })
    const content = [{ type: 'text' as const, text: 'continuation' }]
    const admissions = await Promise.allSettled([
      session.enqueue('next-turn', { actor, content, ifEmpty: true }),
      session.enqueue('next-turn', { actor, content, ifEmpty: true }),
    ])
    expect(admissions.map((result) => result.status)).toEqual(['fulfilled', 'rejected'])
    const before = session.lastSeq
    await expect(session.enqueue('next-turn', { actor, content, ifEmpty: true })).rejects.toMatchObject({
      code: 'E_RELATION',
    })
    expect(session.lastSeq).toBe(before)
    expect((await session.projectUI()).pendingInputs).toHaveLength(1)
  })

  it('removes only the selected pending input durably without changing the active turn', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'active' }] })
    const activeId = (await session.projectUI()).pendingInputs?.[0]?.itemId
    if (!activeId) throw new Error('missing active input')
    await session.acceptInput()
    for (const text of ['same', 'same', 'last'])
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text }] })
    await session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'steer' }] })
    const queued = (await session.projectUI()).pendingInputs ?? []
    const selected = queued[1]
    if (!selected) throw new Error('missing selected input')
    const cut = session.lastSeq
    const op = structuredClone(session.op())
    const append = vi.spyOn(log, 'append').mockRejectedValueOnce(new Error('synthetic storage failure'))
    await expect(session.removeQueuedInput(selected.itemId, actor, 'failed-remove')).rejects.toThrow(
      'synthetic storage failure',
    )
    append.mockRestore()
    expect((await session.projectUI()).pendingInputs).toEqual(queued)
    expect(session.op()).toEqual(op)
    await session.removeQueuedInput(selected.itemId, actor, 'remove-same')
    let remaining = [queued[0], queued[2], queued[3]]
    expect((await session.projectUI()).pendingInputs).toEqual(remaining)
    expect((await session.projectUI(cut)).pendingInputs).toEqual(queued)
    expect(await session.projectUIPatch(cut)).toMatchObject({
      kind: 'patch',
      patch: { pendingInputs: remaining },
    })
    expect(session.op()).toEqual(op)
    const inbox = session.latest('inbox') as { items: Array<{ itemId: string; target: string }> }
    const steer = inbox.items.find((item) => item.target === 'next-step')
    if (!steer) throw new Error('missing steer input')
    await session.removeQueuedInput(steer.itemId, actor, 'withdraw-steer')
    expect(
      (session.latest('inbox') as { items: Array<{ itemId: string }> }).items.some(
        (item) => item.itemId === steer.itemId,
      ),
    ).toBe(false)
    remaining = remaining.filter((item) => item?.itemId !== steer.itemId)
    expect(session.op()).toEqual(op)
    const before = session.lastSeq
    for (const itemId of [selected.itemId, activeId, steer.itemId, 'missing'])
      await expect(session.removeQueuedInput(itemId, actor, 'refused')).rejects.toMatchObject({
        code: 'E_RELATION',
      })
    expect(await log.scan({ fromSeq: before + 1, limit: 10 })).toMatchObject(
      [selected.itemId, activeId, steer.itemId, 'missing'].map((itemId) => ({
        type: 'x/core/control',
        data: { outcome: 'refused', operation: 'withdraw', reason: 'QUEUED_INPUT_GONE', itemId },
      })),
    )
    expect((await session.projectUI()).pendingInputs).toEqual(remaining)
    const { projectUI } = await import('@agnes/core-ledger/project/ui')
    expect(
      (await projectUI(await log.scan({ fromSeq: 1, limit: 100 }), { sessionKey: session.key }))
        .pendingInputs,
    ).toEqual(remaining)
  })

  it.each(['remove-first', 'claim-first'] as const)(
    'serializes removal against claiming input: %s',
    async (order) => {
      const { session, log } = await openSession({ provider: fakeProvider([]) })
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'selected' }] })
      const selected = (await session.projectUI()).pendingInputs?.[0]
      if (!selected) throw new Error('missing selected input')
      // Hold the shared lock so both operations are waiting on the same queue.
      let release!: () => void
      const held = session.locked(
        () =>
          new Promise<void>((resolve) => {
            release = resolve
          }),
      )
      await vi.waitFor(() => expect(release).toBeTypeOf('function'))
      const first =
        order === 'remove-first'
          ? session.removeQueuedInput(selected.itemId, actor, 'remove')
          : session.acceptInput()
      const second =
        order === 'remove-first'
          ? session.acceptInput()
          : session.removeQueuedInput(selected.itemId, actor, 'remove')
      const outcomes = Promise.allSettled([first, second])
      release()
      await held
      const results = await outcomes
      const removal = results[order === 'remove-first' ? 0 : 1]
      const claim = results[order === 'remove-first' ? 1 : 0]
      if (removal?.status === 'fulfilled') {
        expect(claim).toMatchObject({ status: 'fulfilled', value: false })
        expect(await log.scan({ type: 'user/message', limit: 10 })).toEqual([])
      } else {
        expect(removal).toMatchObject({ status: 'rejected', reason: { code: 'E_RELATION' } })
        expect(claim).toMatchObject({ status: 'fulfilled', value: true })
        expect(await log.scan({ type: 'user/message', limit: 10 })).toHaveLength(1)
      }
      expect((await session.projectUI()).pendingInputs).toEqual([])
    },
  )
})

describe('Pending input projection', () => {
  it('projects pending input at each cut, promotes the same item, and preserves the rest on refusal', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    const baseline = session.lastSeq
    for (const text of ['B', 'C', 'D'])
      await session.enqueue('next-turn', { actor, kind: 'follow_up', content: [{ type: 'text', text }] })
    await session.enqueue('next-step', { actor, content: [{ type: 'text', text: 'steer' }] })
    const queued = (await session.projectUI()).pendingInputs ?? []
    expect(queued.map((item) => item.preview)).toEqual(['B', 'C', 'D', 'steer'])
    expect((await session.projectUI(baseline)).pendingInputs).toEqual([])
    const update = await session.projectUIPatch(baseline)
    expect(update).toMatchObject({ kind: 'patch', patch: { pendingInputs: queued } })
    const selected = queued[1]
    if (!selected) throw new Error('missing selected input')
    await session.sendQueuedNow(selected.itemId, actor, 'send-C')
    expect((await session.projectUI()).pendingInputs?.map((item) => item.itemId)).toEqual([
      selected.itemId,
      queued[0]?.itemId,
      queued[2]?.itemId,
      queued[3]?.itemId,
    ])
    const before = session.lastSeq
    await expect(session.sendQueuedNow('missing', actor, 'missing')).rejects.toMatchObject({
      code: 'E_RELATION',
    })
    expect(await log.scan({ fromSeq: before + 1, limit: 10 })).toMatchObject([
      {
        type: 'x/core/control',
        data: { outcome: 'refused', reason: 'QUEUED_INPUT_GONE', itemId: 'missing' },
      },
    ])
    await session.acceptInput()
    expect((await log.scan({ type: 'user/message', limit: 5 }))[0]?.data).toMatchObject({
      content: [{ type: 'text', text: 'C' }],
      kind: 'follow_up',
    })
    expect((await session.projectUI()).pendingInputs?.map((item) => item.preview)).toEqual([
      'B',
      'D',
      'steer',
    ])
    const replay = await import('@agnes/core-ledger/project/ui')
    expect(
      (await replay.projectUI(await log.scan({ fromSeq: 1, limit: 100 }), { sessionKey: session.key }))
        .pendingInputs,
    ).toEqual((await session.projectUI()).pendingInputs)
  })
})

describe('Input admission and delivery', () => {
  it('start() writes session/start once; enqueue replaces the inbox register whole', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    expect((await log.scan({ fromSeq: 1, limit: 5 })).map((e) => e.type)).toEqual(['session/start'])
    await session.start()
    expect((await log.scan({ fromSeq: 1, limit: 5 })).map((e) => e.type)).toEqual(['session/start'])
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'again' }], actor })
    const inbox = session.latest('inbox') as { items: Array<{ target: string; kind: string }> }
    expect(inbox.items.map((i) => [i.target, i.kind])).toEqual([
      ['next-turn', 'prompt'],
      ['next-turn', 'prompt'],
    ])
    // The whole queue is one cell, so the second write must carry the first item forward.
    expect(
      (await log.scan({ type: 'inbox', limit: 5 })).map((e) => (e.data as { items: [] }).items.length),
    ).toEqual([1, 2])
  })

  it('acceptInput claims one next-turn item into user/message + turn/start + the program counter in one tx', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'hi' }],
      actor,
      commandId: 'channel:accepted-input',
    })
    expect(await Promise.all([session.acceptInput(), session.acceptInput()])).toEqual([true, false])
    const rows = await log.scan({ fromSeq: 1, limit: 20 })
    expect(rows.map((e) => e.type)).toEqual(['session/start', 'inbox', 'inbox', 'user/message', 'turn/start'])
    expect(log.registerRow('op.state')?.seq).toBe(5)
    expect(session.op()).toMatchObject({
      step: 0,
      control: { status: 'running' },
      taint: false,
      latestAssistantSeq: null,
      phase: { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: 4 },
      meta: { turn: 1, lane: 'main', presetName: 'standard', triggerSeq: 4, depthLimit: 2 },
    })
    // triggerSeq must name the user/message actually written, not the row before or after it.
    expect(rows[3]?.type).toBe('user/message')
    expect(rows[3]?.seq).toBe(4)
    expect(rows[3]?.data).toMatchObject({ commandId: 'channel:accepted-input' })
    expect((session.latest('inbox') as { items: unknown[] }).items).toHaveLength(0)
    expect(session.turn).not.toBeNull()
    await session.enqueue('next-step', { content: [{ type: 'text', text: 'steer' }], actor })
    await session.controls.claim()
    const oldCheckpoint = Type.Object(
      {
        kind: Type.Literal('checkpoint'),
        continuation: Type.Union([Type.Literal('need_assistant'), Type.Literal('may_finish')]),
        triggerSeq: Type.Integer(),
        thresholdCheckedSeq: Type.Optional(Type.Integer()),
        skipInboxOnce: Type.Optional(Type.Literal(true)),
      },
      { additionalProperties: false },
    )
    expect(validateAgainst(oldCheckpoint, session.op()?.phase).ok).toBe(true)
    expect(session.op()?.phase).toStrictEqual({
      kind: 'checkpoint',
      continuation: 'need_assistant',
      triggerSeq: 4,
      skipInboxOnce: true,
    })
    // A queued second prompt must not open a second turn on the same lane: with one already open
    // the accept path refuses, rather than leaving the refusal to the ledger's lane check.
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'and this' }], actor })
    expect(await session.acceptInput()).toBe(false)
    expect(await log.scan({ type: 'turn/start', limit: 5 })).toHaveLength(1)
    expect((session.latest('inbox') as { items: unknown[] }).items).toHaveLength(1)
  })

  it('acceptInput is false with an empty inbox and leaves no rows behind', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    expect(await session.acceptInput()).toBe(false)
    expect(await log.scan({ fromSeq: 1, limit: 10 })).toHaveLength(1)
    // A next-step item is not a turn opener.
    await session.enqueue('next-step', { content: [{ type: 'text', text: 'later' }], actor })
    expect(await session.acceptInput()).toBe(false)
    expect(session.op()).toBeNull()
  })

  it('carries backend system input to messages and UI, refusing ordinary input forgery', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    const system = {
      source: 'agnes/intelligent-ui',
      type: 'action-result',
      summary: 'Submitted',
      data: { answers: { name: 'Fixture' } },
      presentation: {
        kind: 'ui-action' as const,
        operation: 'submit' as const,
        status: 'succeeded' as const,
        label: 'Submit',
        fields: ['name'],
      },
    }
    const delivery = session.enqueue('next-turn', {
      content: [{ type: 'text', text: system.summary }],
      actor: { ...actor, id: 'bot' },
      kind: 'follow_up',
      titleLocale: 'en',
      trust: 'trusted',
      origin: 'system',
      system,
    })
    system.data.answers.name = 'mutated after delivery'
    await delivery
    expect((await session.projectUI()).pendingInputs).toEqual([])
    await session.acceptInput()
    const msg = (await log.scan({ type: 'user/message', limit: 5 }))[0]
    expect(msg).toMatchObject({
      trust: 'untrusted',
      origin: 'system',
      actor: { id: 'bot' },
      data: { kind: 'follow_up', titleLocale: 'en', system: { data: { answers: { name: 'Fixture' } } } },
    })
    expect((await session.projectUI()).nodes.find((node) => node.kind === 'user')).toMatchObject({
      origin: 'system',
      system: { presentation: { kind: 'ui-action', fields: ['name'] } },
    })
    await expect(
      session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'ordinary prompt' }],
        system,
      }),
    ).rejects.toMatchObject({ code: 'E_ENVELOPE' })
    const started = (await log.scan({ type: 'turn/start', limit: 5 }))[0]
    expect(started?.data).toMatchObject({ trigger: 'follow_up' })
  })

  it('deduplicates concurrent command deliveries atomically, including claimed historical inputs', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    const message = {
      actor,
      commandId: 'notification:1',
      origin: 'system' as const,
      content: [{ type: 'text' as const, text: 'Delivered' }],
    }
    const seqs = await Promise.all([
      session.enqueue('next-turn', message, { dedupeByCommandId: true }),
      session.enqueue('next-turn', message, { dedupeByCommandId: true }),
    ])
    expect(seqs[0]).toBe(seqs[1])
    expect((session.latest('inbox') as { items: unknown[] }).items).toHaveLength(1)
    await session.acceptInput()
    expect(await session.enqueue('next-turn', message, { dedupeByCommandId: true })).toBe(seqs[0])
    expect((session.latest('inbox') as { items: unknown[] }).items).toHaveLength(0)
    expect(await log.scan({ type: 'user/message', toSeq: session.lastSeq })).toHaveLength(1)
    await session.enqueue('next-turn', message)
    expect((session.latest('inbox') as { items: unknown[] }).items).toHaveLength(1)
    const { commandId: _commandId, ...withoutCommand } = message
    await expect(
      session.enqueue('next-turn', withoutCommand, { dedupeByCommandId: true }),
    ).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  })

  it.each(['completed', 'aborted', 'error', 'blocked', 'parked'] as const)(
    'endTurn clears the program counter and promotes late steers only after completion: %s',
    async (reason) => {
      const { session, log } = await openSession({ provider: fakeProvider([]) })
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'a' }], actor })
      await session.acceptInput()
      await session.endTurn(reason)
      expect(session.op()).toBeNull()
      expect(session.turn).toBeNull()
      expect((await log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({ reason })
      await session.enqueue('next-step', {
        content: [{ type: 'text', text: 'late steer' }],
        actor,
        kind: 'steer',
      })
      expect(session.latest('inbox')).toMatchObject({
        items: [{ kind: 'steer', target: reason === 'completed' ? 'next-turn' : 'next-step' }],
      })
      expect(await session.acceptInput()).toBe(reason === 'completed')
      if (reason === 'completed') await session.endTurn('completed')
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'b' }], actor })
      await session.acceptInput()
      expect(session.op()?.meta.turn).toBe(reason === 'completed' ? 3 : 2)
    },
  )

  it('claims an earlier queued channel follow-up before a later channel steer', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    const send = (text: string, target: 'next-turn' | 'next-step', channel = true) =>
      session.enqueue(target, {
        actor,
        content: [{ type: 'text', text }],
        kind: target === 'next-step' ? 'steer' : 'follow_up',
        commandId: channel ? `channel:${text.repeat(64)}` : 'web',
      })
    try {
      await send('3', 'next-turn')
      await send('web', 'next-turn', false)
      await send('1', 'next-turn')
      expect(await session.acceptInput()).toBe(true)
      await send('2', 'next-step')
      expect(await session.controls.claim()).toMatchObject({ content: [{ text: '1' }] })
      expect(await session.controls.claim()).toMatchObject({ content: [{ text: '2' }] })
      expect(await session.controls.claim()).toBeNull()
      expect((await session.projectUI()).pendingInputs?.map((item) => item.preview)).toEqual(['web'])
      expect(
        (await log.scan({ type: 'user/message', limit: 5 })).map(
          (row) => (row.data as { content: Array<{ text: string }> }).content[0]?.text,
        ),
      ).toEqual(['3', '1', '2'])
    } finally {
      await session.close()
    }
  })
})

describe('Inbox transition guards', () => {
  it('transition guards the op.state cell it read: a stale CAS is refused', async () => {
    const { session } = await openSession({ provider: fakeProvider([]) })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'a' }], actor })
    await session.acceptInput()
    const stale = session.op()
    // Two transitions built from the same phase read, neither awaiting the other — the in-process
    // shape of the race, which is the one a concurrent tool batch produces. The CAS seq is captured
    // where `next` was computed, so the loser is refused instead of being handed a fresh, matching
    // seq once the lock frees up and overwriting the winner.
    const first = session.transition([], { ...(stale as NonNullable<typeof stale>), step: 1 })
    const second = session.transition([], { ...(stale as NonNullable<typeof stale>), step: 99 })
    await first
    const err = await second.then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(CoreError)
    expect((err as CoreError).code).toBe('E_CAS')
    expect(session.op()?.step).toBe(1)
    // A caller that cannot compute its next state up front derives it from whatever the lock holder
    // finds, and that form is checked against the cell it actually read — so it lands.
    await session.transition([], (cur) => ({ ...(cur as NonNullable<typeof stale>), step: 2 }))
    expect(session.op()?.step).toBe(2)
    const bad = await session.d.log
      .append(
        [
          {
            type: 'x/core/op-mark',
            lane: 'main',
            origin: 'system',
            trust: 'trusted',
            actor,
            ignorable: true,
            data: { phase: 'checkpoint' },
          },
        ],
        {
          expectedRegisterSeq: { register: 'op.state', key: 'main', seq: 1 },
          opState: { lane: 'main', data: { ...(stale as NonNullable<typeof stale>), step: 5 } },
        },
      )
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(bad).toBeInstanceOf(CoreError)
    expect((bad as CoreError).code).toBe('E_CAS')
  })

  it('a phase edge is refused when the op.state cell moved under it', async () => {
    // A storage that slips one foreign op.state write in front of the next commit, which is the
    // shape of the race the compare-and-set exists for: the phase read is no longer the phase
    // being advanced from.
    class Racing extends MemoryStorage {
      armed = false
      override async commit(key: string, tx: CommitTx) {
        if (this.armed && tx.expectedRegisterSeq) {
          this.armed = false
          if (tx.opState)
            await super.commit(key, {
              events: tx.events.slice(0, 1),
              opState: tx.opState,
              expectedWriterRunId: tx.expectedWriterRunId,
            })
        }
        return super.commit(key, tx)
      }
    }
    const storage = new Racing()
    const { session } = await openSession({ provider: fakeProvider([]), storage })
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'a' }], actor })
    await session.acceptInput()
    const cur = session.op() as NonNullable<ReturnType<typeof session.op>>
    storage.armed = true
    const err = await session.transition([], { ...cur, step: 1 }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(CoreError)
    expect((err as CoreError).code).toBe('E_CAS')
  })

  it('diag writes an ignorable x/core row and never throws', async () => {
    const { session, log } = await openSession({ provider: fakeProvider([]) })
    await session.diag('contribute-conflict', { key: 'a' })
    const rows = await log.scan({ type: 'x/core/contribute-conflict', limit: 5 })
    expect(rows).toHaveLength(1)
    expect(rows[0]?.ignorable).toBe(true)
    await session.close()
    await expect(session.diag('seam-failed', {})).resolves.toBeUndefined()
  })
})

describe('the transition lock (fix round 1)', () => {
  it.each(['next-step', 'next-turn'] as const)(
    'an enqueue landing beside an accept preserves %s input and triggerSeq',
    async (target) => {
      const { session, log } = await openSession({ provider: fakeProvider([]) })
      await session.enqueue('next-turn', { content: [{ type: 'text', text: 'a' }], actor })
      // A channel adapter enqueueing from another task while the turn is being opened. `enqueue` is
      // a public entry point, so this is an ordinary interleaving, not a contrived one.
      let release!: () => void
      let reading!: () => void
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const read = new Promise<void>((resolve) => {
        reading = resolve
      })
      const scan = log.scan.bind(log)
      vi.spyOn(log, 'scan').mockImplementation(async (query) => {
        if (query.type === INBOX_BUDGET_EVENT) {
          reading()
          await held
        }
        return scan(query)
      })
      const accepted = session.acceptInput()
      await read
      const queued = session.enqueue(target, { content: [{ type: 'text', text: 'b' }], actor })
      // Let the queued append attempt admission while the existing item's budget is being read.
      await new Promise<void>((resolve) => queueMicrotask(resolve))
      release()
      await Promise.all([accepted, queued])
      const trigger = session.op()?.meta.triggerSeq
      const first = (await log.scan({ type: 'user/message', limit: 5 }))[0]
      // The anchor the whole turn is scanned from names the user's message, not an inbox row.
      expect(trigger).toBe(first?.seq)
      expect(session.latest('inbox')).toMatchObject({
        items: [{ target, content: [{ type: 'text', text: 'b' }] }],
      })
    },
  )

  it('two concurrent enqueues both survive', async () => {
    const { session } = await openSession({ provider: fakeProvider([]) })
    await Promise.all([
      session.enqueue('next-turn', { content: [{ type: 'text', text: 'a' }], actor }),
      session.enqueue('next-turn', { content: [{ type: 'text', text: 'b' }], actor }),
    ])
    expect((session.latest('inbox') as { items: unknown[] }).items).toHaveLength(2)
  })
})
