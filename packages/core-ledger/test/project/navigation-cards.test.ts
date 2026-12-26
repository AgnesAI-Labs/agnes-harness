import { defaultIds } from '@agnes/core-common/ids'
import type { Event } from '@agnes/core-common/types'
import {
  type Actor,
  NAVIGATION_CARD_LIMITS,
  type NavigationCardPayload,
  type NavigationCardSource,
} from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { MemoryStorage } from '../../src/log/memory-storage.js'
import {
  INBOX_NAVIGATION_CARD_EVENT,
  inboxNavigationCardEvent,
  inboxNavigationCardOf,
  NavigationCardMarkerIndex,
  TURN_NAVIGATION_CARD_EVENT,
  turnNavigationCardEvent,
  turnNavigationCardOf,
} from '../../src/log/navigation-card.js'
import type { ScanRead } from '../../src/log/scan-pages.js'
import { SessionLogImpl } from '../../src/log/session-log.js'
import { projectNavigationCards } from '../../src/project/navigation-cards.js'

const actor: Actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }
const noTimers = { setTimeout: () => 0, clearTimeout: () => undefined }

function validCard(id: string, title = `Card ${id}`, status = 'ready'): NavigationCardPayload {
  return {
    surface: {
      id,
      revision: 1,
      title,
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'detail',
          kind: 'detail-card',
          dataKey: 'item',
          fields: [{ key: 'status', label: 'Status' }],
        },
      ],
      data: { item: { status } },
      actions: [],
    },
    navigation: {
      label: `Open ${id}`,
      pageId: 'acme.board',
      selection: { cardId: id },
    },
  }
}

function validCustomCard(
  id: string,
  title = `Custom ${id}`,
  kind = '@acme/board/status-card@1',
): NavigationCardPayload {
  return {
    surface: {
      id,
      revision: 1,
      title,
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'custom',
          kind,
          dataKey: 'card',
          fallback: 'Custom summary',
          actionIds: [],
        },
      ],
      data: { card: { status: 'ready' } },
      actions: [],
    },
    navigation: {
      label: `Open ${id}`,
      pageId: 'acme.board',
      selection: { cardId: id },
    },
  }
}

function makeRow(seq: number, type: string, data: unknown, extra: Partial<Event> = {}): Event {
  return {
    seq,
    ts: '2026-12-15T00:00:00Z',
    id: `01J6ZM2Q3R4S5T6V7W8X9Y${String(seq).padStart(4, '0')}`,
    type,
    data,
    actor,
    origin: 'system',
    trust: 'trusted',
    lane: 'main',
    v: 1,
    ...extra,
  } as Event
}

function turnStart(
  seq: number,
  turn: number,
  trigger: 'prompt' | 'steer' | 'follow_up' | 'job' | 'approval-resume' = 'prompt',
  continues?: { turn: number; step: number; toolUseId?: string; requestId?: string },
): Event {
  return makeRow(seq, 'turn/start', { turn, trigger, ...(continues ? { continues } : {}) })
}

function turnEnd(
  seq: number,
  reason: 'completed' | 'aborted' | 'error' | 'parked' | 'blocked' | 'budget' | 'max_steps' | 'interrupted',
): Event {
  return makeRow(seq, 'turn/end', { reason, lastAssistantSeq: null })
}

function cardRow(
  seq: number,
  packageId: string,
  card: NavigationCardPayload,
  source: NavigationCardSource = { kind: 'tool', toolUseId: `call-${seq}`, callSeq: Math.max(1, seq - 1) },
  extra: Partial<Event> = {},
): Event {
  return makeRow(
    seq,
    TURN_NAVIGATION_CARD_EVENT,
    { version: 1, packageId, source, card },
    { ignorable: true, ...extra },
  )
}

function readerFor(events: readonly Event[]): ScanRead<Event> {
  return async (query) => {
    const types = query.type === undefined ? undefined : Array.isArray(query.type) ? query.type : [query.type]
    let filtered = events.filter((event) => {
      if (query.lane !== undefined && event.lane !== query.lane) return false
      if (query.fromSeq !== undefined && event.seq < query.fromSeq) return false
      if (query.toSeq !== undefined && event.seq > query.toSeq) return false
      if (types && !types.includes(event.type)) return false
      return true
    })
    if (query.order === 'desc') filtered = [...filtered].reverse()
    if (query.limit !== undefined) filtered = filtered.slice(0, query.limit)
    return filtered
  }
}

describe('projectNavigationCards', () => {
  it('returns empty for empty or legacy sessions without navigation card rows', async () => {
    const legacy = [turnStart(1, 1), turnEnd(2, 'completed')]
    expect(await projectNavigationCards(readerFor([]), { lane: 'main', afterSeq: 0, toSeq: 0 })).toEqual([])
    expect(
      await projectNavigationCards(
        readerFor([]),
        { lane: 'main', afterSeq: 0, toSeq: 0 },
        { limit: 100, fits: () => true },
      ),
    ).toEqual({ upto: 0, items: [] })
    expect(await projectNavigationCards(readerFor(legacy), { lane: 'main', afterSeq: 0, toSeq: 2 })).toEqual(
      [],
    )
    expect(
      await projectNavigationCards(
        readerFor(legacy),
        { lane: 'main', afterSeq: 0, toSeq: 2 },
        { limit: 100, fits: () => true },
      ),
    ).toEqual({ upto: 2, items: [] })
  })

  it('emits nothing while a turn is running and promotes cards on completed turn/end', async () => {
    const events = [turnStart(1, 1), cardRow(2, 'acme/board', validCard('card-1')), turnEnd(5, 'completed')]
    expect(await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 4 })).toEqual(
      [],
    )
    const promoted = await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 5 })
    expect(promoted).toHaveLength(1)
    expect(promoted[0]).toMatchObject({
      seq: 2,
      completedSeq: 5,
      turnId: 'turn:1',
      packageId: 'acme/board',
      source: { kind: 'tool', toolUseId: 'call-2', callSeq: 1 },
      surface: { id: 'card-1', title: 'Card card-1' },
      navigation: { label: 'Open card-1', pageId: 'acme.board', selection: { cardId: 'card-1' } },
    })
  })

  it('preserves cards emitted before approval park across approval-resume continuations', async () => {
    const events = [
      turnStart(1, 1, 'prompt'),
      cardRow(2, 'acme/board', validCard('pre-park')),
      turnEnd(3, 'parked'),
      turnStart(4, 2, 'approval-resume', { turn: 1, step: 1, toolUseId: 'call-park', requestId: 'req-1' }),
      cardRow(5, 'acme/board', validCard('mid-resume')),
      turnEnd(6, 'parked'),
      turnStart(7, 3, 'approval-resume', { turn: 2, step: 1, toolUseId: 'call-park-2', requestId: 'req-2' }),
      cardRow(8, 'acme/board', validCard('post-resume')),
      turnEnd(9, 'completed'),
    ]
    expect(await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 3 })).toEqual(
      [],
    )
    expect(await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 6 })).toEqual(
      [],
    )

    const items = await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 9 })
    expect(items.map((item) => [item.surface.id, item.seq, item.completedSeq, item.turnId])).toEqual([
      ['pre-park', 2, 9, 'turn:1'],
      ['mid-resume', 5, 9, 'turn:1'],
      ['post-resume', 8, 9, 'turn:1'],
    ])
  })

  it('discards cards from approval-resumed turns that end in failure without poisoning retries', async () => {
    const events = [
      turnStart(1, 1, 'prompt'),
      cardRow(2, 'acme/board', validCard('retryable', 'Failed attempt')),
      turnEnd(3, 'parked'),
      turnStart(4, 2, 'approval-resume', { turn: 1, step: 1 }),
      turnEnd(5, 'aborted'),
      turnStart(6, 3, 'prompt'),
      cardRow(7, 'acme/board', validCard('retryable', 'Succeeded attempt')),
      turnEnd(8, 'completed'),
    ]
    const items = await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 8 })
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      seq: 7,
      completedSeq: 8,
      turnId: 'turn:3',
      surface: { id: 'retryable', title: 'Succeeded attempt' },
    })
  })

  it.each(['aborted', 'error', 'interrupted', 'blocked', 'budget', 'max_steps'] as const)(
    'discards buffered cards on %s turn/end and allows retries with the same surface.id',
    async (reason) => {
      const events = [
        turnStart(1, 1),
        cardRow(2, 'acme/board', validCard('task-1', 'Failed snapshot')),
        turnEnd(3, reason),
        turnStart(4, 2),
        cardRow(5, 'acme/board', validCard('task-1', 'Retry snapshot')),
        turnEnd(6, 'completed'),
      ]
      expect(
        await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 3 }),
      ).toEqual([])
      const items = await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 6 })
      expect(items).toHaveLength(1)
      expect(items[0]).toMatchObject({
        seq: 5,
        completedSeq: 6,
        turnId: 'turn:2',
        surface: { id: 'task-1', title: 'Retry snapshot' },
      })
    },
  )

  it('enforces first-write-wins dedup on (packageId, surface.id) and caps at 16 cards per logical turn', async () => {
    const events: Event[] = [
      turnStart(1, 1),
      cardRow(2, 'acme/board', validCard('shared-id', 'First snapshot', 'started')),
      cardRow(3, 'acme/board', validCard('shared-id', 'Duplicate in-turn', 'updated')),
      cardRow(4, '@other/tracker', validCard('shared-id', 'Other package snapshot', 'started')),
      cardRow(5, 'acme/board', validCard('run-1-finished', 'Finished snapshot', 'done')),
      turnEnd(6, 'completed'),
      turnStart(7, 2),
      cardRow(8, 'acme/board', validCard('shared-id', 'Duplicate later turn', 'overwritten')),
      turnEnd(9, 'completed'),
    ]
    const deduped = await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 9 })
    expect(deduped.map((c) => [c.packageId, c.surface.id, c.surface.title, c.turnId])).toEqual([
      ['acme/board', 'shared-id', 'First snapshot', 'turn:1'],
      ['@other/tracker', 'shared-id', 'Other package snapshot', 'turn:1'],
      ['acme/board', 'run-1-finished', 'Finished snapshot', 'turn:1'],
    ])

    const capEvents: Event[] = [turnStart(1, 1)]
    for (let i = 1; i <= 20; i++) capEvents.push(cardRow(i + 1, 'acme/board', validCard(`c-${i}`)))
    capEvents.push(turnEnd(22, 'completed'))
    capEvents.push(turnStart(23, 2))
    capEvents.push(cardRow(24, 'acme/board', validCard('c-17', 'Allowed in turn 2')))
    capEvents.push(turnEnd(25, 'completed'))

    const capped = await projectNavigationCards(readerFor(capEvents), {
      lane: 'main',
      afterSeq: 0,
      toSeq: 25,
    })
    expect(capped.filter((c) => c.turnId === 'turn:1')).toHaveLength(NAVIGATION_CARD_LIMITS.maxCardsPerTurn)
    expect(capped.filter((c) => c.turnId === 'turn:2').map((c) => c.surface.id)).toEqual(['c-17'])
  })

  it('anchors incremental afterSeq on completedSeq so mid-turn reads never miss cards', async () => {
    const events = [
      turnStart(100, 1),
      cardRow(105, 'acme/board', validCard('mid-turn')),
      makeRow(106, 'x/core/note', {}),
      turnEnd(110, 'completed'),
    ]
    const midTurn = await projectNavigationCards(
      readerFor(events),
      { lane: 'main', afterSeq: 0, toSeq: 106 },
      { limit: 100, fits: () => true },
    )
    expect(midTurn).toEqual({ upto: 106, items: [] })

    const afterComplete = await projectNavigationCards(
      readerFor(events),
      { lane: 'main', afterSeq: 106, toSeq: 110 },
      { limit: 100, fits: () => true },
    )
    expect(afterComplete.upto).toBe(110)
    expect(afterComplete.items).toHaveLength(1)
    expect(afterComplete.items[0]).toMatchObject({ seq: 105, completedSeq: 110, turnId: 'turn:1' })

    const caughtUp = await projectNavigationCards(
      readerFor(events),
      { lane: 'main', afterSeq: 110, toSeq: 110 },
      { limit: 100, fits: () => true },
    )
    expect(caughtUp).toEqual({ upto: 110, items: [] })
  })

  it('cuts pagination and byte-budget fits on whole completed-turn boundaries', async () => {
    const events = [
      turnStart(1, 1),
      cardRow(2, 'acme/board', validCard('t1-a')),
      cardRow(3, 'acme/board', validCard('t1-b')),
      turnEnd(10, 'completed'),
      turnStart(11, 2),
      cardRow(12, 'acme/board', validCard('t2-a')),
      cardRow(13, 'acme/board', validCard('t2-b')),
      cardRow(14, 'acme/board', validCard('t2-c')),
      turnEnd(20, 'completed'),
      turnStart(21, 3),
      cardRow(22, 'acme/board', validCard('t3-a')),
      cardRow(23, 'acme/board', validCard('t3-b')),
      turnEnd(30, 'completed'),
      makeRow(40, 'x/core/note', {}),
    ]
    const read = readerFor(events)

    const page1 = await projectNavigationCards(
      read,
      { lane: 'main', afterSeq: 0, toSeq: 40 },
      { limit: 4, fits: () => true },
    )
    expect(page1.upto).toBe(10)
    expect(page1.items.map((c) => c.surface.id)).toEqual(['t1-a', 't1-b'])

    const page2 = await projectNavigationCards(
      read,
      { lane: 'main', afterSeq: page1.upto, toSeq: 40 },
      { limit: 4, fits: () => true },
    )
    expect(page2.upto).toBe(20)
    expect(page2.items.map((c) => c.surface.id)).toEqual(['t2-a', 't2-b', 't2-c'])

    const page3 = await projectNavigationCards(
      read,
      { lane: 'main', afterSeq: page2.upto, toSeq: 40 },
      { limit: 4, fits: () => true },
    )
    expect(page3.upto).toBe(40)
    expect(page3.items.map((c) => c.surface.id)).toEqual(['t3-a', 't3-b'])

    const t1Bytes = JSON.stringify(page1.items).length
    const bytePage = await projectNavigationCards(
      read,
      { lane: 'main', afterSeq: 0, toSeq: 40 },
      { limit: 100, fits: (items) => JSON.stringify(items).length <= t1Bytes + 10 },
    )
    expect(bytePage.upto).toBe(10)
    expect(bytePage.items.map((c) => c.surface.id)).toEqual(['t1-a', 't1-b'])

    const tooLarge = await projectNavigationCards(
      read,
      { lane: 'main', afterSeq: 0, toSeq: 40 },
      { limit: 1, fits: () => true },
    )
    expect(tooLarge).toEqual({ upto: 0, items: [] })
    const fitsFalse = await projectNavigationCards(
      read,
      { lane: 'main', afterSeq: 10, toSeq: 40 },
      { limit: 100, fits: () => false },
    )
    expect(fitsFalse).toEqual({ upto: 10, items: [] })
  })

  it('continues a paged read across approval and deduplication when the scanned prefix is unavailable', async () => {
    const events = [
      turnStart(1, 1),
      cardRow(2, 'acme/board', validCard('seen')),
      turnEnd(3, 'completed'),
      turnStart(4, 2),
      cardRow(5, 'acme/board', validCard('held')),
      turnEnd(6, 'parked'),
      turnStart(7, 3, 'approval-resume', { turn: 2, step: 1 }),
      cardRow(8, 'acme/board', validCard('seen')),
      turnEnd(9, 'completed'),
    ]
    const page = { limit: 1, fits: () => true, checkpointOwner: {} }
    const first = await projectNavigationCards(
      readerFor(events),
      { lane: 'main', afterSeq: 0, toSeq: 6 },
      page,
    )
    expect(first.upto).toBe(6)
    const delta = await projectNavigationCards(
      readerFor(events.slice(6)),
      { lane: 'main', afterSeq: 6, toSeq: 9 },
      page,
    )
    expect(delta.items.map((c) => c.surface.id)).toEqual(['held'])
    expect(delta.upto).toBe(9)
    const replay = await projectNavigationCards(
      readerFor(events),
      { lane: 'main', afterSeq: 0, toSeq: 9 },
      page,
    )
    expect(replay.upto).toBe(3)
    const second = await projectNavigationCards(
      readerFor(events),
      { lane: 'main', afterSeq: 3, toSeq: 9 },
      page,
    )
    expect(second.items).toEqual(delta.items)
  })

  it('inherits parent cards across fork boundaries, keeps sibling branches independent, and dedups inherited keys', async () => {
    const storage = new MemoryStorage()
    const clock = () => 1_757_203_200_000
    const ids = defaultIds(clock)
    const parent = await SessionLogImpl.open({
      storage,
      key: 'parent',
      writerRunId: 'w-parent',
      ttlMs: 60_000,
      ids,
      clock,
      timers: noTimers,
    })
    await parent.append([
      {
        type: 'session/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { key: 'parent', agnesVersion: '0.1.0', preset: 'standard', resolvedProfileHash: null },
      },
      {
        type: 'turn/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { turn: 1, trigger: 'prompt' },
      },
      turnNavigationCardEvent(actor, 'main', {
        packageId: 'acme/board',
        source: { kind: 'tool', toolUseId: 'call-parent', callSeq: 2 },
        card: validCard('shared', 'Parent snapshot'),
      }),
      {
        type: 'turn/end',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { reason: 'completed', lastAssistantSeq: null },
      },
    ])
    const boundarySeq = parent.lastSeq
    const opener = (writerRunId: string) => ({
      actor,
      agnesVersion: '0.1.0',
      preset: 'standard',
      resolvedProfileHash: null,
      writerRunId,
      lane: 'main',
    })
    const childA = await parent.forkInto(boundarySeq, 'child-a', opener('w-a'))
    const childB = await parent.forkInto(boundarySeq, 'child-b', opener('w-b'))

    await childA.append([
      {
        type: 'turn/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { turn: 2, trigger: 'prompt' },
      },
      turnNavigationCardEvent(actor, 'main', {
        packageId: 'acme/board',
        source: { kind: 'tool', toolUseId: 'call-a-dup', callSeq: 5 },
        card: validCard('shared', 'Child A duplicate'),
      }),
      turnNavigationCardEvent(actor, 'main', {
        packageId: 'acme/board',
        source: { kind: 'tool', toolUseId: 'call-a-new', callSeq: 6 },
        card: validCard('branch-a', 'Child A only'),
      }),
      {
        type: 'turn/end',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { reason: 'completed', lastAssistantSeq: null },
      },
    ])

    await childB.append([
      {
        type: 'turn/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { turn: 2, trigger: 'prompt' },
      },
      turnNavigationCardEvent(actor, 'main', {
        packageId: 'acme/board',
        source: { kind: 'tool', toolUseId: 'call-b-new', callSeq: 5 },
        card: validCard('branch-b', 'Child B only'),
      }),
      {
        type: 'turn/end',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { reason: 'completed', lastAssistantSeq: null },
      },
    ])

    const readParent = await projectNavigationCards((q) => parent.scan(q), {
      lane: 'main',
      afterSeq: 0,
      toSeq: parent.lastSeq,
    })
    const readA = await projectNavigationCards((q) => childA.scan(q), {
      lane: 'main',
      afterSeq: 0,
      toSeq: childA.lastSeq,
    })
    const readB = await projectNavigationCards((q) => childB.scan(q), {
      lane: 'main',
      afterSeq: 0,
      toSeq: childB.lastSeq,
    })

    expect(readParent.map((c) => [c.surface.id, c.surface.title])).toEqual([['shared', 'Parent snapshot']])
    expect(readA.map((c) => [c.surface.id, c.surface.title])).toEqual([
      ['shared', 'Parent snapshot'],
      ['branch-a', 'Child A only'],
    ])
    expect(readB.map((c) => [c.surface.id, c.surface.title])).toEqual([
      ['shared', 'Parent snapshot'],
      ['branch-b', 'Child B only'],
    ])

    await childA.close()
    await childB.close()
    await parent.close()
  })

  it('skips foreign, untrusted, out-of-turn, and malformed rows without throwing', async () => {
    const events = [
      cardRow(1, 'acme/board', validCard('orphan')),
      turnStart(2, 1),
      cardRow(3, 'acme/board', validCard('imported'), undefined, {
        origin: 'import:agnes',
        trust: 'untrusted',
      }),
      cardRow(4, 'acme/board', validCard('untrusted'), undefined, { origin: 'system', trust: 'untrusted' }),
      cardRow(5, 'acme/board', validCard('ext-origin'), undefined, {
        origin: 'ext:acme/board',
        trust: 'trusted',
      }),
      makeRow(6, TURN_NAVIGATION_CARD_EVENT, { version: 2, packageId: 'acme/board' }, { ignorable: true }),
      makeRow(
        7,
        TURN_NAVIGATION_CARD_EVENT,
        {
          version: 1,
          packageId: '../escape',
          source: { kind: 'tool', toolUseId: 't', callSeq: 1 },
          card: validCard('bad-pkg'),
        },
        { ignorable: true },
      ),
      makeRow(
        8,
        TURN_NAVIGATION_CARD_EVENT,
        {
          version: 1,
          packageId: 'acme/board',
          source: { kind: 'tool', toolUseId: 't', callSeq: 0 },
          card: validCard('bad-seq'),
        },
        { ignorable: true },
      ),
      makeRow(
        9,
        TURN_NAVIGATION_CARD_EVENT,
        {
          version: 1,
          packageId: 'acme/board',
          source: { kind: 'tool', toolUseId: 't', callSeq: 1 },
          card: { surface: { id: 'bad' }, navigation: { label: 'x', pageId: 'BAD' } },
        },
        { ignorable: true },
      ),
      cardRow(10, 'acme/board', validCard('good')),
      turnEnd(11, 'completed'),
    ]
    const items = await projectNavigationCards(readerFor(events), { lane: 'main', afterSeq: 0, toSeq: 11 })
    expect(items.map((c) => c.surface.id)).toEqual(['good'])
    const importedRow = events[2]
    const badPkgRow = events[6]
    expect(importedRow && turnNavigationCardOf(importedRow)).toBeUndefined()
    expect(badPkgRow && turnNavigationCardOf(badPkgRow)).toBeUndefined()
  })
})

describe('NavigationCardMarkerIndex & inboxNavigationCardOf', () => {
  it('parses valid set and clear rows, ignores foreign rows, and retries after a failed initial scan', async () => {
    const card = validCard('wake-1')
    const setRow = makeRow(
      1,
      INBOX_NAVIGATION_CARD_EVENT,
      inboxNavigationCardEvent(actor, 'item-1', { packageId: 'acme/board', commandId: 'cmd-1', card }, 'main')
        .data,
      { ignorable: true },
    )
    const clearRow = makeRow(
      2,
      INBOX_NAVIGATION_CARD_EVENT,
      inboxNavigationCardEvent(actor, 'item-1', undefined, 'main').data,
      { ignorable: true },
    )
    const foreignRow = makeRow(
      3,
      INBOX_NAVIGATION_CARD_EVENT,
      inboxNavigationCardEvent(actor, 'item-2', { packageId: 'acme/board', commandId: 'cmd-2', card }, 'main')
        .data,
      { origin: 'import:agnes', trust: 'untrusted', ignorable: true },
    )

    expect(inboxNavigationCardOf(setRow)).toEqual({
      kind: 'set',
      itemId: 'item-1',
      entry: { packageId: 'acme/board', commandId: 'cmd-1', card },
    })
    expect(inboxNavigationCardOf(clearRow)).toEqual({ kind: 'clear', itemId: 'item-1' })
    expect(inboxNavigationCardOf(foreignRow)).toBeUndefined()

    let calls = 0
    const index = new NavigationCardMarkerIndex(async () => {
      calls += 1
      if (calls === 1) throw new Error('transient scan failure')
      return calls === 2 ? [setRow, foreignRow] : []
    })
    await expect(index.get('item-1')).rejects.toThrow('transient scan failure')
    await expect(index.get('item-1')).resolves.toEqual({ packageId: 'acme/board', commandId: 'cmd-1', card })
    await expect(index.get('item-2')).resolves.toBeUndefined()

    const callsBeforeObserve = calls
    index.observe([clearRow])
    await expect(index.get('item-1')).resolves.toBeUndefined()
    expect(calls).toBe(callsBeforeObserve)
  })

  it('projects and replays read-only custom navigation cards across dedupe, completed-only turns, forks, and restarts', async () => {
    const customParent = validCustomCard('custom-shared', 'Parent custom')
    const customDup = validCustomCard('custom-shared', 'Duplicate custom')
    const customChild = validCustomCard('custom-child', 'Child custom')
    const nativeCard = validCard('native-1', 'Native detail')

    const storage = new MemoryStorage()
    const clock = () => 1_757_203_200_000
    const ids = defaultIds(clock)
    const parent = await SessionLogImpl.open({
      storage,
      key: 'custom-parent',
      writerRunId: 'w-parent',
      ttlMs: 60_000,
      ids,
      clock,
      timers: noTimers,
    })
    await parent.append([
      {
        type: 'session/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { key: 'custom-parent', agnesVersion: '0.1.0', preset: 'standard', resolvedProfileHash: null },
      },
      inboxNavigationCardEvent(
        actor,
        'wake-item-1',
        { packageId: '@acme/board', commandId: 'cmd-custom', card: customParent },
        'main',
      ),
      {
        type: 'turn/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { turn: 1, trigger: 'prompt' },
      },
      turnNavigationCardEvent(actor, 'main', {
        packageId: '@acme/board',
        source: { kind: 'tool', toolUseId: 'call-1', callSeq: 2 },
        card: customParent,
      }),
      turnNavigationCardEvent(actor, 'main', {
        packageId: '@acme/board',
        source: { kind: 'tool', toolUseId: 'call-2', callSeq: 3 },
        card: customDup,
      }),
      turnNavigationCardEvent(actor, 'main', {
        packageId: '@acme/board',
        source: { kind: 'tool', toolUseId: 'call-3', callSeq: 4 },
        card: nativeCard,
      }),
    ])
    expect(
      await projectNavigationCards((q) => parent.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: parent.lastSeq,
      }),
    ).toEqual([])
    await parent.append([
      {
        type: 'turn/end',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { reason: 'completed', lastAssistantSeq: null },
      },
    ])

    const child = await parent.forkInto(parent.lastSeq, 'custom-child', {
      actor,
      agnesVersion: '0.1.0',
      preset: 'standard',
      resolvedProfileHash: null,
      writerRunId: 'w-child',
      lane: 'main',
    })
    await child.append([
      {
        type: 'turn/start',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { turn: 2, trigger: 'prompt' },
      },
      turnNavigationCardEvent(actor, 'main', {
        packageId: '@acme/board',
        source: { kind: 'tool', toolUseId: 'call-child-dup', callSeq: 8 },
        card: customDup,
      }),
      turnNavigationCardEvent(actor, 'main', {
        packageId: '@acme/board',
        source: { kind: 'tool', toolUseId: 'call-child-new', callSeq: 9 },
        card: customChild,
      }),
      {
        type: 'turn/end',
        origin: 'system',
        trust: 'trusted',
        actor,
        lane: 'main',
        data: { reason: 'completed', lastAssistantSeq: null },
      },
    ])
    await child.close()
    await parent.close()

    const reopenedParent = await SessionLogImpl.open({
      storage,
      key: 'custom-parent',
      writerRunId: 'w-parent-2',
      ttlMs: 60_000,
      ids,
      clock,
      timers: noTimers,
    })
    const reopenedChild = await SessionLogImpl.open({
      storage,
      key: 'custom-child',
      writerRunId: 'w-child-2',
      ttlMs: 60_000,
      ids,
      clock,
      timers: noTimers,
    })
    try {
      expect(await reopenedParent.navigationCards.get('wake-item-1')).toEqual({
        packageId: '@acme/board',
        commandId: 'cmd-custom',
        card: customParent,
      })
      const parentProjected = await projectNavigationCards((q) => reopenedParent.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: reopenedParent.lastSeq,
      })
      expect(parentProjected.map((c) => [c.surface.id, c.surface.title])).toEqual([
        ['custom-shared', 'Parent custom'],
        ['native-1', 'Native detail'],
      ])
      const childProjected = await projectNavigationCards((q) => reopenedChild.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: reopenedChild.lastSeq,
      })
      expect(childProjected.map((c) => [c.surface.id, c.surface.title])).toEqual([
        ['custom-shared', 'Parent custom'],
        ['native-1', 'Native detail'],
        ['custom-child', 'Child custom'],
      ])
    } finally {
      await reopenedChild.close()
      await reopenedParent.close()
    }
  })
})
