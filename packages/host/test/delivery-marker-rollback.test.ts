import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { defaultIds, foldEvents, initialState, reduce } from '@agnes/core'
import { prepareEvents } from '@agnes/core-ledger'
import {
  INBOX_NAVIGATION_CARD_EVENT,
  inboxNavigationCardEvent,
  TURN_NAVIGATION_CARD_EVENT,
  turnNavigationCardEvent,
} from '@agnes/core-ledger/log/navigation-card'
import { projectNavigationCards } from '@agnes/core-ledger/project/navigation-cards'
import type { NavigationCardPayload } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { expect, it } from 'vitest'
import { assertMigrationSettled } from '../src/runtime/generation/migration-state.js'
import { createTestHost } from '../testkit/index.js'

/**
 * session-v1.json as a release from before the delivery marker validates its rows: the same document without the
 * field. (Checked equal, definition for definition, to that release's own schema when the marker was introduced.)
 */
function preMarkerValidator(): (definition: 'Inbox' | 'UserMessage', data: unknown) => string[] {
  const document = JSON.parse(
    readFileSync(new URL('../../protocol/schema/session-v1.json', import.meta.url), 'utf8'),
  )
  delete document.$defs.InboxItem.properties.deliveredBy
  delete document.$defs.UserMessage.properties.deliveredBy
  delete document.$defs.InputDeliverer
  const ajv = new Ajv2020({ strict: false, validateFormats: false })
  ajv.addSchema(document)
  return (definition, data) => {
    const validate = ajv.getSchema(`${document.$id}#/$defs/${definition}`)
    if (!validate) throw new Error(`no definition ${definition}`)
    return validate(data)
      ? []
      : (validate.errors ?? []).map((error) => `${error.instancePath} ${error.message}`)
  }
}

const say = (text: string) => [
  { type: 'text_delta' as const, delta: text },
  { type: 'done' as const, reason: 'stop' as const },
]

it('writes only inbox and message rows a release from before the delivery marker accepts', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-delivery-marker-')))
  const h = await createTestHost({ dataDir, script: [say('one'), say('two'), say('three')] })
  const validate = preMarkerValidator()
  try {
    const session = await h.host.createSession({ cwd: dataDir, preset: 'standard' })
    const actor = session.d.actor
    const deliveredBy = { kind: 'bundled-app' as const, appId: '@agnes/superagent/superagent' }
    const text = (value: string) => [{ type: 'text' as const, text: value }]
    // Marked and plain input queued, one marked item edited and one removed, then every item claimed.
    for (const value of ['marked one', 'marked two', 'marked three'])
      await session.enqueue('next-turn', { content: text(value), actor, deliveredBy })
    await session.enqueue('next-turn', { content: text('plain'), actor })
    const items = () => (session.latest('inbox') as { items: Array<{ itemId: string }> }).items
    await session.controls.edit(items()[1]?.itemId ?? '', text('edited'), actor, 'edit')
    await session.removeQueuedInput(items()[2]?.itemId ?? '', actor, 'remove')
    for (let turn = 0; turn < 3; turn++)
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const rows = await session.scan({ type: ['inbox', 'user/message'], limit: 100 })
    expect(rows.filter((row) => row.type === 'inbox').length).toBeGreaterThan(4)
    expect(rows.filter((row) => row.type === 'user/message')).toHaveLength(3)
    for (const row of rows)
      expect(
        validate(row.type === 'inbox' ? 'Inbox' : 'UserMessage', row.data),
        `${row.type} #${row.seq}`,
      ).toEqual([])
    // The marker still reaches the reader, from Core's own side rows.
    const shown = (await session.projectUI()).nodes.flatMap((node) =>
      node.kind === 'user'
        ? [[node.content[0]?.type === 'text' ? node.content[0].text : '', node.deliveredBy]]
        : [],
    )
    expect(shown).toEqual([
      ['marked one', deliveredBy],
      ['edited', undefined],
      ['plain', undefined],
    ])
  } finally {
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})

function navigationCard(id: string): NavigationCardPayload {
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
          dataKey: 'item',
          fields: [{ key: 'status', label: 'Status' }],
        },
      ],
      data: { item: { status: 'ok' } },
      actions: [],
    },
    navigation: {
      label: `Open ${id}`,
      pageId: 'acme.board',
      selection: { id },
    },
  }
}

it('keeps navigation card rows rollback-compatible through prepareEvents and reduce without touching closed schemas', () => {
  const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }
  const clock = () => 1_757_203_200_000
  const ids = defaultIds(clock)
  const card = navigationCard('rollback-1')
  const prepared = prepareEvents(
    [
      inboxNavigationCardEvent(
        actor,
        'item-1',
        { packageId: 'acme/board', commandId: 'cmd-1', card },
        'main',
      ),
      inboxNavigationCardEvent(actor, 'item-1', undefined, 'main'),
      turnNavigationCardEvent(actor, 'main', {
        packageId: 'acme/board',
        source: { kind: 'tool', toolUseId: 'call-1', callSeq: 2 },
        card,
      }),
    ],
    { ids, clock, refineCaller: false },
  )
  expect(prepared.map((row) => row.type)).toEqual([
    INBOX_NAVIGATION_CARD_EVENT,
    INBOX_NAVIGATION_CARD_EVENT,
    TURN_NAVIGATION_CARD_EVENT,
  ])
  expect(prepared.every((row) => row.ignorable === true)).toBe(true)

  const events = prepared.map((row, index) => ({ ...row, seq: index + 1 }))
  let state = initialState()
  for (const event of events) state = reduce(state, event)
  expect(state.lastSeq).toBe(3)
  expect(foldEvents(events).lastSeq).toBe(3)
})

it('handles 20+ navigation cards alongside ui_render without triggering open-surface or the 16 liveSurfaces cap', async () => {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'agh-nav-cards-host-')))
  const baseDir = fileURLToPath(new URL('../../base', import.meta.url))
  const scripts = [
    // Turn 1: emit 12 cards via plugin tool (plus wake-0 = 13 cards).
    [
      ...Array.from({ length: 12 }, (_, i) => ({
        type: 'toolcall_end' as const,
        call: { toolUseId: '', name: 'emit_nav_card', args: { id: `card-${i + 1}` }, ordinal: i },
        via: 'native' as const,
      })),
      { type: 'done' as const, reason: 'toolUse' as const },
    ],
    say('Turn 1 complete.'),
    // Turn 2: emit 10 more navigation cards (23 total > 16 liveSurfaces cap), then open and close a ui_render surface.
    [
      ...Array.from({ length: 10 }, (_, i) => ({
        type: 'toolcall_end' as const,
        call: { toolUseId: '', name: 'emit_nav_card', args: { id: `card-${i + 13}` }, ordinal: i },
        via: 'native' as const,
      })),
      {
        type: 'toolcall_end' as const,
        call: {
          toolUseId: '',
          name: 'ui_render',
          args: {
            surface: {
              id: 'live-1',
              revision: 1,
              title: 'Live panel',
              placement: { inline: true, workbench: false, preferred: 'inline' },
              components: [{ id: 'txt', kind: 'text', dataKey: 'body' }],
              data: { body: 'hello' },
              actions: [],
            },
          },
          ordinal: 10,
        },
        via: 'native' as const,
      },
      { type: 'done' as const, reason: 'toolUse' as const },
    ],
    [
      {
        type: 'toolcall_end' as const,
        call: {
          toolUseId: '',
          name: 'ui_close',
          args: { surfaceId: 'live-1', expectedRevision: 1 },
          ordinal: 0,
        },
        via: 'native' as const,
      },
      { type: 'done' as const, reason: 'toolUse' as const },
    ],
    say('Turn 2 complete.'),
  ]
  const provider = new ScriptedProvider({
    models: [
      {
        id: 'm1',
        name: 'm1',
        api: 'openai-completions',
        route: 'gw',
        baseUrl: 'http://127.0.0.1:1/v1',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 200000,
        maxTokens: 8192,
        toolCallFormats: ['native'],
        thinkingReplay: 'native',
        contract_id: null,
      },
    ],
    scripts,
    onExhausted: 'error',
  })
  const h = await createTestHost({
    dataDir,
    packageDirs: { '@agnes/base': baseDir },
    provider,
    disableSessionTitle: true,
  })
  const validate = preMarkerValidator()
  const signal = new AbortController().signal
  try {
    const session = await h.host.createSession({ cwd: dataDir })
    session.currentTools().add(
      {
        name: 'emit_nav_card',
        description: 'Emit a read-only navigation card',
        parameters: Type.Object({ id: Type.String() }),
        meta: {
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
        },
        execute: async (args) => {
          const { id } = args as { id: string }
          return {
            content: [{ type: 'text', text: `emitted ${id}` }],
            details: { navigationCard: navigationCard(id) },
          }
        },
      },
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )

    const actor = session.d.actor
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Render live panel and 12 cards' }],
      actor,
      navigationCard: { packageId: 'acme/board', card: navigationCard('wake-0') },
    })
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'Emit 10 more cards' }],
      actor,
    })

    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
    expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')

    // 1 wake card + 12 + 10 tool cards = 23 navigation cards (> 16 liveSurfaces cap).
    const cards = await projectNavigationCards((q) => session.scan(q), {
      lane: 'main',
      afterSeq: 0,
      toSeq: session.lastSeq,
    })
    expect(cards).toHaveLength(23)

    // Closed inbox and user/message rows remain valid under pre-marker schemas.
    const closedRows = await session.scan({ type: ['inbox', 'user/message'], limit: 100 })
    for (const row of closedRows)
      expect(
        validate(row.type === 'inbox' ? 'Inbox' : 'UserMessage', row.data),
        `${row.type} #${row.seq}`,
      ).toEqual([])

    // Model prompts never receive navigationCard payloads.
    for (const call of provider.calls) {
      const wire = JSON.stringify(call)
      expect(wire).not.toContain('navigationCard')
      expect(wire).not.toContain('Open card-1')
      expect(wire).not.toContain('Open wake-0')
    }

    // All 23 navigation cards do not occupy intelligent-ui liveSurfaces or trip assertMigrationSettled.
    const live = await session.intelligentUi?.read({ sessionId: session.key }, signal)
    expect(live?.surfaces).toEqual([])
    const closedPanel = await session.intelligentUi?.read(
      { sessionId: session.key, surfaceId: 'live-1' },
      signal,
    )
    expect(closedPanel?.surfaces.map((s) => [s.surface.id, s.status])).toEqual([['live-1', 'closed']])
    await assertMigrationSettled(session.d.log.storage, session.key, 'gen-nav-test')
  } finally {
    await h.host.close()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
