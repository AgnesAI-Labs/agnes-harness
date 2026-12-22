import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { HostSession } from '@agnes/host'
import type {
  NavigationCardPayload,
  NavigationCardSource,
  SessionNavigationCard,
  SessionNavigationCardsResult,
} from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerToolRecordReads } from '../src/local/methods/tool-records.js'
import { openTestHost } from './host.js'

const initialize = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
  },
}

type Endpoint = ReturnType<Awaited<ReturnType<typeof openTestHost>>['endpoint']>
type Response<T> = { result?: T; error?: { code?: number; data?: { code?: string; reason?: string } } }
let nextId = 2
const rpc = async <T>(ep: Endpoint, method: string, params: unknown): Promise<Response<T>> =>
  (await ep.handle({ jsonrpc: '2.0', id: nextId++, method, params })) as Response<T>
const must = <T>(response: Response<T>): T => {
  if (!response.result) throw new Error(JSON.stringify(response))
  return response.result
}

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function setup() {
  const h = await openTestHost()
  const ep = h.endpoint({ pollMs: 5 })
  cleanup.push(() => h.close())
  cleanup.push(() => ep.close())
  await ep.handle(initialize)
  const sessionId = must(
    await rpc<{ sessionId: string }>(ep, 'session/new', { cwd: h.dataDir, mcpServers: [] }),
  ).sessionId
  const session = h.host.kernel.get(sessionId)
  if (!session) throw new Error('session missing')
  return { h, ep, session, sessionId }
}

function makeCard(id: string, note = 'Ready'): NavigationCardPayload {
  return {
    surface: {
      id,
      revision: 1,
      title: `Card ${id}`,
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'detail',
          kind: 'detail-card',
          dataKey: 'summary',
          fields: [{ key: 'status', label: 'Status' }],
        },
      ],
      data: { summary: { status: note } },
      actions: [],
    },
    navigation: {
      label: `Open ${id}`,
      pageId: 'items.detail',
      selection: { itemId: id },
    },
  }
}

function cardEvent(
  session: HostSession,
  packageId: string,
  source: NavigationCardSource,
  card: NavigationCardPayload,
  lane?: string,
) {
  return session.ev(
    'x/core/turn-navigation-card',
    { version: 1, packageId, source, card },
    { origin: 'system', trust: 'trusted', ignorable: true, ...(lane ? { lane } : {}) },
  )
}

async function readAllPages(ep: Endpoint, sessionId: string, afterSeq = 0, limit?: number) {
  const pages: SessionNavigationCardsResult[] = []
  const items: SessionNavigationCard[] = []
  for (let next: number | undefined = afterSeq; next !== undefined; ) {
    const page: SessionNavigationCardsResult = must(
      await rpc<SessionNavigationCardsResult>(ep, '_agnes/v1/session.navigationCards', {
        sessionId,
        afterSeq: next,
        ...(limit === undefined ? {} : { limit }),
      }),
    )
    pages.push(page)
    items.push(...page.items)
    next = page.nextAfterSeq
  }
  return { pages, items }
}

describe('session.navigationCards', () => {
  it('is announced in apis.list under session and returns empty items for an older/empty session', async () => {
    const { ep, session, sessionId } = await setup()
    const listed = must(
      await rpc<{ families: Array<{ name: string; methods: string[] }> }>(ep, '_agnes/v1/apis.list', {}),
    )
    expect(listed.families.find((family) => family.name === 'session')?.methods).toContain(
      '_agnes/v1/session.navigationCards',
    )
    const empty = must(
      await rpc<SessionNavigationCardsResult>(ep, '_agnes/v1/session.navigationCards', { sessionId }),
    )
    expect(empty).toEqual({ sessionId, upto: session.lastSeq, items: [] })
    expect(empty).not.toHaveProperty('nextAfterSeq')
  })

  it('projects completed turns with pagination and completedSeq incremental cursor without missing mid-turn cards', async () => {
    const { ep, session, sessionId } = await setup()
    const cardA = makeCard('card-a')
    const cardB = makeCard('card-b')
    const cardC = makeCard('card-c')
    const turn1 = (
      await session.append([
        session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
        cardEvent(session, '@acme/reports', { kind: 'tool', toolUseId: 't1', callSeq: 1 }, cardA),
        session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
      ])
    ).seqs
    await session.append([
      session.ev('turn/start', { turn: 2, trigger: 'prompt' }),
      cardEvent(session, '@acme/reports', { kind: 'tool', toolUseId: 't2', callSeq: 2 }, makeCard('aborted')),
      session.ev('turn/end', { reason: 'aborted', lastAssistantSeq: null }),
    ])
    const mid = (
      await session.d.log.append(
        [
          session.ev('turn/start', { turn: 3, trigger: 'follow_up' }),
          cardEvent(session, '@acme/tasks', { kind: 'wake', commandId: 'wake:3', messageId: 'msg-3' }, cardB),
        ],
        {
          opState: {
            lane: 'main',
            data: {
              meta: {
                turn: 3,
                lane: 'main',
                acceptedAt: '2026-12-15T00:00:00.000Z',
                triggerSeq: 1,
                presetName: 'standard',
                profileHash: 'test',
                depthLimit: 10,
              },
              control: { status: 'running' },
              step: 0,
              latestAssistantSeq: null,
              taint: false,
              phase: { kind: 'checkpoint', continuation: 'need_assistant', triggerSeq: 1 },
            },
          },
        },
      )
    ).seqs

    const first = must(
      await rpc<SessionNavigationCardsResult>(ep, '_agnes/v1/session.navigationCards', { sessionId }),
    )
    expect(first).toEqual({
      sessionId,
      upto: session.lastSeq,
      items: [
        {
          seq: turn1[1],
          completedSeq: turn1[2],
          turnId: 'turn:1',
          packageId: '@acme/reports',
          source: { kind: 'tool', toolUseId: 't1', callSeq: 1 },
          ...cardA,
        },
      ],
    })

    const turn3End = (
      await session.d.log.append([session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null })], {
        opState: { lane: 'main', data: null },
      })
    ).seqs[0]
    const turn4 = (
      await session.append([
        session.ev('turn/start', { turn: 4, trigger: 'prompt' }),
        cardEvent(session, '@acme/reports', { kind: 'tool', toolUseId: 't4', callSeq: 4 }, cardC),
        session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
      ])
    ).seqs

    const incremental = await readAllPages(ep, sessionId, first.upto, 1)
    expect(incremental.pages).toHaveLength(2)
    expect(incremental.pages[0]?.nextAfterSeq).toBe(turn3End)
    expect(incremental.pages[0]?.upto).toBe(turn3End)
    expect(incremental.pages[1]).not.toHaveProperty('nextAfterSeq')
    expect(incremental.pages[1]?.upto).toBe(session.lastSeq)
    expect(incremental.items).toEqual([
      {
        seq: mid[1],
        completedSeq: turn3End,
        turnId: 'turn:3',
        packageId: '@acme/tasks',
        source: { kind: 'wake', commandId: 'wake:3', messageId: 'msg-3' },
        ...cardB,
      },
      {
        seq: turn4[1],
        completedSeq: turn4[2],
        turnId: 'turn:4',
        packageId: '@acme/reports',
        source: { kind: 'tool', toolUseId: 't4', callSeq: 4 },
        ...cardC,
      },
    ])
  })

  it('refuses unknown sessions, invalid schema bounds, out-of-range afterSeq, and an unsplit turn exceeding limit', async () => {
    const { ep, session, sessionId } = await setup()
    expect(await rpc(ep, '_agnes/v1/session.navigationCards', { sessionId: 'missing' })).toHaveProperty(
      'error.data.code',
      'SESSION_NOT_FOUND',
    )
    for (const bounds of [{ afterSeq: -1 }, { afterSeq: 1.5 }, { limit: 0 }, { limit: 101 }, { cursor: 'x' }])
      expect(await rpc(ep, '_agnes/v1/session.navigationCards', { sessionId, ...bounds })).toHaveProperty(
        'error.code',
        -32602,
      )
    expect(
      await rpc(ep, '_agnes/v1/session.navigationCards', { sessionId, afterSeq: session.lastSeq + 1 }),
    ).toMatchObject({ error: { data: { code: 'INVALID_PARAMS', reason: 'after-seq-out-of-range' } } })

    await session.append([
      session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
      cardEvent(session, '@acme/reports', { kind: 'tool', toolUseId: 'a', callSeq: 1 }, makeCard('one')),
      cardEvent(session, '@acme/reports', { kind: 'tool', toolUseId: 'b', callSeq: 2 }, makeCard('two')),
      session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
    ])
    expect(await rpc(ep, '_agnes/v1/session.navigationCards', { sessionId, limit: 1 })).toMatchObject({
      error: { data: { code: 'INVALID_PARAMS', reason: 'navigation-card-too-large' } },
    })
  })

  it('serves a single completed turn carrying 16 near-max-size valid cards without exceeding page byte limits', async () => {
    const { ep, session, sessionId } = await setup()
    const largeNotes = 'x'.repeat(15_000)
    const largeSelection = { kind: 'training', blob: 'y'.repeat(3_900) }
    const rows = [session.ev('turn/start', { turn: 1, trigger: 'prompt' })]
    for (let i = 0; i < 16; i += 1) {
      const card: NavigationCardPayload = {
        surface: {
          id: `large-card-${i}`,
          revision: 1,
          title: `Large Card ${i}`,
          placement: { inline: true, workbench: false },
          components: [
            {
              id: 'detail',
              kind: 'detail-card',
              dataKey: 'summary',
              fields: [{ key: 'notes', label: 'Notes' }],
            },
          ],
          data: { summary: { notes: largeNotes } },
          actions: [],
        },
        navigation: {
          label: `Open Large Card ${i}`,
          pageId: 'workbench',
          selection: largeSelection,
        },
      }
      rows.push(
        cardEvent(session, '@acme/reports', { kind: 'tool', toolUseId: `t-${i}`, callSeq: i + 1 }, card),
      )
    }
    rows.push(session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }))
    await session.append(rows)

    const response = (await rpc(ep, '_agnes/v1/session.navigationCards', { sessionId })) as {
      result?: { upto: number; items: Array<{ surface: { id: string } }>; nextAfterSeq?: number }
      error?: unknown
    }
    expect(response.error).toBeUndefined()
    expect(response.result?.items).toHaveLength(16)
    expect(response.result?.nextAfterSeq).toBeUndefined()
  })

  it('lets a worker-backed session read in the worker and preserves refusals', async () => {
    const endpoint = new LocalEndpoint({ clock: () => 1, principalId: 'owner' })
    endpoint.conn.initialized = true
    const card = makeCard('worker-card')
    const page = {
      upto: 9,
      nextAfterSeq: 9,
      items: [
        {
          seq: 5,
          completedSeq: 9,
          turnId: 'turn:1',
          packageId: '@acme/reports',
          source: { kind: 'tool' as const, toolUseId: 't1', callSeq: 3 },
          ...card,
        },
      ],
    }
    const readNavigationCardsPage = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, page })
      .mockResolvedValueOnce({ ok: false, reason: 'after-seq-out-of-range' })
    const session = {
      readNavigationCardsPage,
      scan: () => Promise.reject(new Error('the daemon must not read a worker ledger')),
    }
    const owners: string[] = []
    registerToolRecordReads(
      endpoint,
      { registry: { require: () => ({ session: session as never }) } },
      (method) => {
        owners.push(method)
      },
    )
    const call = (params: Record<string, unknown>) =>
      endpoint.handle({ jsonrpc: '2.0', id: nextId++, method: '_agnes/v1/session.navigationCards', params })
    await expect(call({ sessionId: 's', afterSeq: 2, limit: 1 })).resolves.toMatchObject({
      result: { sessionId: 's', ...page },
    })
    await expect(call({ sessionId: 's' })).resolves.toMatchObject({
      error: { data: { code: 'INVALID_PARAMS', reason: 'after-seq-out-of-range' } },
    })
    expect(readNavigationCardsPage.mock.calls).toEqual([
      [{ afterSeq: 2, limit: 1 }],
      [{ afterSeq: 0, limit: 100 }],
    ])
    expect(owners).toEqual(['session.navigationCards', 'session.navigationCards'])
  })
})
