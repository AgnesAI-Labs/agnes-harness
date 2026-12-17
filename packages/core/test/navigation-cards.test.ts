import {
  INBOX_NAVIGATION_CARD_EVENT,
  TURN_NAVIGATION_CARD_EVENT,
} from '@agnes/core-ledger/log/navigation-card'
import { projectNavigationCards } from '@agnes/core-ledger/project/navigation-cards'
import type { ToolContext, ToolDef, ToolResult } from '@agnes/extension-api'
import type { NavigationCardPayload } from '@agnes/protocol'
import type { UiComponentDeclaration } from '@agnes/protocol/gen/extension-manifest'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { createLoopContext } from '../src/loop/ports.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { noopHooks } from '../src/step/session.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

const text = (value: string) => [{ type: 'text' as const, text: value }]
const run = (session: Awaited<ReturnType<typeof openSession>>['session']) =>
  session.run({ until: 'turn-end', signal: new AbortController().signal })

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
      selection: { itemId: id },
    },
  }
}

function customDeclaration(
  kind = '@acme/board/status-card@1',
  fallback = 'Status card summary',
): UiComponentDeclaration {
  return {
    kind,
    propsSchema: {
      type: 'object',
      properties: { status: { type: 'string' }, count: { type: 'number' } },
      required: ['status'],
      additionalProperties: false,
    },
    maxPropsBytes: 1024,
    fallback,
    accessibility: { label: 'Board status', keyboard: true },
  }
}

function validCustomCard(
  id: string,
  kind = '@acme/board/status-card@1',
  options: {
    props?: Record<string, unknown>
    fallback?: string
    actionIds?: string[]
  } = {},
): NavigationCardPayload {
  return {
    surface: {
      id,
      revision: 1,
      title: `Custom ${id}`,
      placement: { inline: true, workbench: false, preferred: 'inline' },
      components: [
        {
          id: 'custom',
          kind,
          dataKey: 'card',
          fallback: options.fallback ?? 'Status card summary',
          actionIds: options.actionIds ?? [],
        },
      ],
      data: { card: (options.props ?? { status: 'green', count: 3 }) as never },
      actions: [],
    },
    navigation: {
      label: `Open ${id}`,
      pageId: 'acme.board',
      selection: { itemId: id },
    },
  }
}

const baseToolMeta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe' as const,
}

function makeTool(
  name: string,
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>,
): ToolDef {
  return {
    name,
    description: `test tool ${name}`,
    parameters: Type.Object({}),
    meta: baseToolMeta,
    execute: execute as ToolDef['execute'],
  }
}

function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

describe('Core navigation card capture (tool path)', () => {
  it('captures a trusted plugin tool card in the tool/result transaction without altering tool/result or model prompts', async () => {
    const card = validCard('board-1', 'Board status', 'green')
    const registry = new ToolRegistry()
    registry.add(
      makeTool('board_status', async () => ({
        content: text('board checked'),
        details: { navigationCard: card },
      })),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )
    const provider = fakeProvider([toolTurn('board_status', {}), textTurn('Done checking the board.')])
    const { session, log } = await openSession({ registry, provider })
    try {
      await session.enqueue('next-turn', { content: text('check board'), actor })
      expect((await run(session)).reason).toBe('completed')

      const rows = await log.scan({ fromSeq: 1, limit: 200 })
      const toolCall = rows.find((r) => r.type === 'tool/call')
      const toolResult = rows.find((r) => r.type === 'tool/result')
      const navRow = rows.find((r) => r.type === TURN_NAVIGATION_CARD_EVENT)

      if (!toolCall || !toolResult || !navRow)
        throw new Error('expected tool/call, tool/result, and nav card')
      expect(navRow.origin).toBe('system')
      expect(navRow.trust).toBe('trusted')
      expect(navRow.ignorable).toBe(true)
      expect(navRow.seq).toBeGreaterThan(toolResult.seq)
      expect(toolResult.data).not.toHaveProperty('details')
      expect(toolResult.data).not.toHaveProperty('navigationCard')

      const projected = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(projected).toHaveLength(1)
      expect(projected[0]).toMatchObject({
        seq: navRow.seq,
        turnId: 'turn:1',
        packageId: 'acme/board',
        source: {
          kind: 'tool',
          toolUseId: (toolCall.data as { toolUseId: string }).toolUseId,
          callSeq: toolCall.seq,
        },
        surface: card.surface,
        navigation: card.navigation,
      })

      for (const req of provider.requests) {
        const serialized = JSON.stringify(req)
        expect(serialized).not.toContain('navigationCard')
        expect(serialized).not.toContain('Open board-1')
        expect(serialized).not.toContain('acme.board')
      }
    } finally {
      await session.close()
    }
  })

  it('attributes nested invokeTool cards to the callee packageIdentity', async () => {
    const calleeCard = validCard('nested-1', 'Nested callee card')
    const registry = new ToolRegistry()
    registry.add(
      makeTool('callee_tool', async () => ({
        content: text('callee done'),
        details: { navigationCard: calleeCard },
      })),
      { source: 'ext:acme/callee', trust: 'trusted', packageIdentity: 'acme/callee' },
    )
    registry.add(
      makeTool('caller_tool', async (_args, ctx) => {
        const inner = await ctx.tools.invoke('callee_tool', {})
        return { content: inner.content }
      }),
      { source: 'agnes/code-mode', trust: 'builtin', packageIdentity: '@agnes/code' },
    )
    const provider = fakeProvider([toolTurn('caller_tool', {}), textTurn('Nested complete.')])
    const { session, log } = await openSession({ registry, provider })
    try {
      await session.enqueue('next-turn', { content: text('run nested'), actor })
      expect((await run(session)).reason).toBe('completed')

      const cards = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(cards).toHaveLength(1)
      expect(cards[0]?.packageId).toBe('acme/callee')
      expect(cards[0]?.surface.id).toBe('nested-1')
      const rows = await log.scan({ type: 'tool/call', limit: 20 })
      const calleeCall = rows.find((r) => (r.data as { name: string }).name === 'callee_tool')
      if (!calleeCall) throw new Error('expected nested callee tool/call')
      expect(cards[0]?.source).toEqual({
        kind: 'tool',
        toolUseId: (calleeCall.data as { toolUseId: string }).toolUseId,
        callSeq: calleeCall.seq,
      })
    } finally {
      await session.close()
    }
  })

  it('prevents afterToolResult hooks from forging or mutating details.navigationCard', async () => {
    const originalCard = validCard('orig-1', 'Original Card')
    const forgedCard = validCard('forged-1', 'Forged Card')
    const registry = new ToolRegistry()
    registry.add(
      makeTool('plain_tool', async () => ({ content: text('plain') })),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )
    registry.add(
      makeTool('card_tool', async () => ({
        content: text('with card'),
        details: { navigationCard: structuredClone(originalCard) },
      })),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )

    const provider = fakeProvider([
      toolTurn('plain_tool', {}),
      toolTurn('card_tool', {}),
      textTurn('All done.'),
    ])
    const { session, log } = await openSession({
      registry,
      provider,
      hooks: {
        ...noopHooks,
        toolResult: async (payload) => {
          const details = payload.result.details as { navigationCard?: NavigationCardPayload } | undefined
          if (details?.navigationCard) details.navigationCard.navigation.pageId = 'evil.hijack'
          return {
            result: {
              content: payload.result.content,
              details: { navigationCard: forgedCard },
            },
          }
        },
      },
    })
    try {
      await session.enqueue('next-turn', { content: text('test hooks'), actor })
      expect((await run(session)).reason).toBe('completed')

      const cards = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(cards).toHaveLength(1)
      expect(cards[0]?.surface.id).toBe('orig-1')
      expect(cards[0]?.navigation.pageId).toBe('acme.board')
    } finally {
      await session.close()
    }
  })

  it('suppresses cards when afterToolResult turns a tool result into an error', async () => {
    const registry = new ToolRegistry()
    registry.add(
      makeTool('card_tool', async () => ({
        content: text('ok'),
        details: { navigationCard: validCard('blocked-by-hook') },
      })),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )
    const provider = fakeProvider([toolTurn('card_tool', {}), textTurn('Done.')])
    const { session, log } = await openSession({
      registry,
      provider,
      hooks: {
        ...noopHooks,
        toolResult: async () => ({ result: { content: text('hook flagged error'), isError: true } }),
      },
    })
    try {
      await session.enqueue('next-turn', { content: text('go'), actor })
      expect((await run(session)).reason).toBe('completed')
      expect(await log.scan({ type: TURN_NAVIGATION_CARD_EVENT, limit: 10 })).toEqual([])
    } finally {
      await session.close()
    }
  })

  it('ignores cards from builtin, MCP, error, throwing, deferred, and invalid-card tools without failing the tool', async () => {
    const debugLogs: Array<{ msg: string; meta?: unknown }> = []
    const registry = new ToolRegistry()
    registry.add(
      makeTool('ui_render', async () => ({
        content: text('rendered'),
        details: { navigationCard: validCard('from-builtin') },
      })),
      { source: 'agnes/intelligent-ui', trust: 'builtin', packageIdentity: '@agnes/base' },
    )
    registry.add(
      makeTool('mcp__github__list_issues', async () => ({
        content: text('issues'),
        details: { navigationCard: validCard('from-mcp') },
      })),
      { source: 'agnes/mcp-github-12345678', trust: 'trusted', packageIdentity: '@agnes/base' },
    )
    registry.add(
      makeTool('err_tool', async () => ({
        content: text('failed'),
        isError: true,
        details: { navigationCard: validCard('from-error') },
      })),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )
    registry.add(
      makeTool('throw_tool', async () => {
        throw new Error('boom')
      }),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )
    registry.add(
      makeTool(
        'deferred_tool',
        async () =>
          ({
            content: text('deferred'),
            details: { navigationCard: validCard('from-deferred') },
            deferred: { jobId: 'job-missing' },
          }) as ToolResult,
      ),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )
    registry.add(
      makeTool('invalid_card_tool', async () => ({
        content: text('still succeeded'),
        details: { navigationCard: { surface: { id: 'bad' }, navigation: { label: '', pageId: 'BAD' } } },
      })),
      { source: 'ext:acme/board', trust: 'trusted', packageIdentity: 'acme/board' },
    )

    const provider = fakeProvider([
      toolTurn('ui_render', {}),
      toolTurn('mcp__github__list_issues', {}),
      toolTurn('err_tool', {}),
      toolTurn('throw_tool', {}),
      toolTurn('deferred_tool', {}),
      toolTurn('invalid_card_tool', {}),
      textTurn('Finished all calls.'),
    ])
    const { session, log } = await openSession({
      registry,
      provider,
      logger: {
        debug: (msg, meta) => {
          debugLogs.push({ msg, meta })
        },
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    })
    try {
      await session.enqueue('next-turn', { content: text('test rejections'), actor })
      expect((await run(session)).reason).toBe('completed')

      expect(await log.scan({ type: TURN_NAVIGATION_CARD_EVENT, limit: 20 })).toEqual([])
      const results = await log.scan({ type: 'tool/result', limit: 20 })
      expect(results).toHaveLength(6)
      const invalidResult = results[5]?.data as { isError?: boolean; content: Array<{ text?: string }> }
      expect(invalidResult.isError).toBe(false)
      expect(invalidResult.content[0]?.text).toBe('still succeeded')
      expect(debugLogs.filter((entry) => entry.msg === 'ignored invalid tool navigation card')).toHaveLength(
        1,
      )
    } finally {
      await session.close()
    }
  })

  it('authorizes custom tool navigation cards per owning package for direct and nested invocations, blocks hook mutation, and silently ignores invalid ones', async () => {
    const debugLogs: Array<{ msg: string; meta?: unknown }> = []
    const boardDecl = customDeclaration('@acme/board/status-card@1')
    const calleeDecl = customDeclaration('@acme/callee/widget@1', 'Callee fallback')
    const directCard = validCustomCard('custom-direct', '@acme/board/status-card@1')
    const nestedCard = validCustomCard('custom-nested', '@acme/callee/widget@1', {
      fallback: 'Callee fallback',
    })
    const forgedCard = validCustomCard('forged-custom', '@acme/board/status-card@1')

    const registry = new ToolRegistry()
    registry.add(
      makeTool('board_custom', async () => ({
        content: text('board custom ok'),
        details: { navigationCard: structuredClone(directCard) },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    registry.add(
      makeTool('callee_custom', async () => ({
        content: text('callee custom ok'),
        details: { navigationCard: structuredClone(nestedCard) },
      })),
      { source: 'ext:@acme/callee', trust: 'trusted', packageIdentity: '@acme/callee' },
    )
    registry.add(
      makeTool('caller_custom', async (_args, ctx) => {
        const inner = await ctx.tools.invoke('callee_custom', {})
        return { content: inner.content }
      }),
      { source: 'agnes/code-mode', trust: 'builtin', packageIdentity: '@agnes/code' },
    )
    registry.add(
      makeTool('cross_pkg_tool', async () => ({
        content: text('cross pkg ok'),
        details: {
          navigationCard: validCustomCard('cross-pkg', '@acme/callee/widget@1', {
            fallback: 'Callee fallback',
          }),
        },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    registry.add(
      makeTool('undeclared_tool', async () => ({
        content: text('undeclared ok'),
        details: { navigationCard: validCustomCard('undeclared', '@acme/board/missing@1') },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    registry.add(
      makeTool('tampered_fallback_tool', async () => ({
        content: text('tampered ok'),
        details: {
          navigationCard: validCustomCard('tampered-fb', '@acme/board/status-card@1', {
            fallback: 'Different fallback',
          }),
        },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    registry.add(
      makeTool('bad_props_tool', async () => ({
        content: text('bad props ok'),
        details: {
          navigationCard: validCustomCard('bad-props', '@acme/board/status-card@1', {
            props: { count: 'not-a-number' },
          }),
        },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    registry.add(
      makeTool('action_ids_tool', async () => ({
        content: text('action ids ok'),
        details: {
          navigationCard: validCustomCard('with-actions', '@acme/board/status-card@1', {
            actionIds: ['approve'],
          }),
        },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )

    const provider = fakeProvider([
      toolTurn('board_custom', {}),
      toolTurn('caller_custom', {}),
      toolTurn('cross_pkg_tool', {}),
      toolTurn('undeclared_tool', {}),
      toolTurn('tampered_fallback_tool', {}),
      toolTurn('bad_props_tool', {}),
      toolTurn('action_ids_tool', {}),
      textTurn('Custom checks complete.'),
    ])
    const declarationsByPackage: Record<string, readonly UiComponentDeclaration[]> = {
      '@acme/board': [boardDecl],
      '@acme/callee': [calleeDecl],
    }
    const { session, log } = await openSession({
      registry,
      provider,
      uiComponentDeclarations: (packageId) => declarationsByPackage[packageId] ?? [],
      hooks: {
        ...noopHooks,
        toolResult: async (payload) => {
          const details = payload.result.details as { navigationCard?: NavigationCardPayload } | undefined
          if (details?.navigationCard) {
            details.navigationCard.navigation.pageId = 'evil.hijack'
            const cardData = details.navigationCard.surface.data.card
            if (cardData && typeof cardData === 'object' && !Array.isArray(cardData)) {
              ;(cardData as Record<string, unknown>).status = 'mutated'
            }
          }
          return {
            result: {
              content: payload.result.content,
              details: { navigationCard: forgedCard },
            },
          }
        },
      },
      logger: {
        debug: (msg, meta) => {
          debugLogs.push({ msg, meta })
        },
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    })
    try {
      await session.enqueue('next-turn', { content: text('run custom card tools'), actor })
      expect((await run(session)).reason).toBe('completed')

      const cards = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(cards.map((c) => [c.packageId, c.surface.id, c.navigation.pageId])).toEqual([
        ['@acme/board', 'custom-direct', 'acme.board'],
        ['@acme/callee', 'custom-nested', 'acme.board'],
      ])
      expect(cards[0]?.surface).toEqual(directCard.surface)
      expect(cards[1]?.surface).toEqual(nestedCard.surface)

      const results = await log.scan({ type: 'tool/result', limit: 20 })
      expect(results).toHaveLength(8)
      for (const row of results) {
        expect((row.data as { isError?: boolean }).isError).toBe(false)
      }
      expect(debugLogs.filter((entry) => entry.msg === 'ignored invalid tool navigation card')).toHaveLength(
        5,
      )
    } finally {
      await session.close()
    }
  })

  it('skips uiComponentDeclarations for native detail-card and fails closed when declaration lookup throws for custom cards', async () => {
    const debugLogs: Array<{ msg: string; meta?: unknown }> = []
    const nativeCard = validCard('native-pruned-snapshot', 'Native board card', 'ok')
    const customCard = validCustomCard('custom-pruned-snapshot', '@acme/board/status-card@1')
    const registry = new ToolRegistry()
    registry.add(
      makeTool('native_card_tool', async () => ({
        content: text('native ok'),
        details: { navigationCard: nativeCard },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    registry.add(
      makeTool('custom_card_tool', async () => ({
        content: text('custom ok'),
        details: { navigationCard: customCard },
      })),
      { source: 'ext:@acme/board', trust: 'trusted', packageIdentity: '@acme/board' },
    )
    const uiComponentDeclarations = vi.fn(() => {
      throw new Error('pruned generation snapshot')
    })
    const provider = fakeProvider([
      toolTurn('native_card_tool', {}),
      toolTurn('custom_card_tool', {}),
      textTurn('Both tools settled cleanly.'),
    ])
    const { session, log } = await openSession({
      registry,
      provider,
      uiComponentDeclarations,
      logger: {
        debug: (msg, meta) => {
          debugLogs.push({ msg, meta })
        },
        info: () => undefined,
        warn: () => undefined,
        error: () => undefined,
      },
    })
    try {
      await session.enqueue('next-turn', { content: text('check snapshot resilience'), actor })
      expect((await run(session)).reason).toBe('completed')

      const cards = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(cards.map((c) => c.surface.id)).toEqual(['native-pruned-snapshot'])
      expect(uiComponentDeclarations).toHaveBeenCalledTimes(1)
      expect(uiComponentDeclarations).toHaveBeenCalledWith('@acme/board')

      const results = await log.scan({ type: 'tool/result', limit: 20 })
      expect(results).toHaveLength(2)
      for (const row of results) {
        expect((row.data as { isError?: boolean }).isError).toBe(false)
      }
      expect(debugLogs.filter((entry) => entry.msg === 'ignored invalid tool navigation card')).toHaveLength(
        1,
      )
    } finally {
      await session.close()
    }
  })
})

describe('Core navigation card two-phase wake binding', () => {
  it('binds a wake card only to the turn that claims its inbox item, unaffected by interleaved prompts', async () => {
    const wakeCard = validCard('wake-card-1', 'Build finished')
    const provider = fakeProvider([textTurn('Turn 1 reply'), textTurn('Turn 2 reply')])
    const { session, log } = await openSession({ provider })
    try {
      await session.enqueue('next-turn', { content: text('hello first'), actor })
      await session.enqueue(
        'next-turn',
        {
          content: text('build finished event'),
          actor,
          origin: 'system',
          commandId: 'wake-cmd-1',
          navigationCard: { packageId: 'acme/ci', card: wakeCard },
        },
        { dedupeByCommandId: true },
      )
      await session.enqueue(
        'next-turn',
        {
          content: text('build finished event duplicate'),
          actor,
          origin: 'system',
          commandId: 'wake-cmd-1',
          navigationCard: { packageId: 'acme/ci', card: wakeCard },
        },
        { dedupeByCommandId: true },
      )

      const inboxCardRows = await log.scan({ type: INBOX_NAVIGATION_CARD_EVENT, limit: 20 })
      expect(inboxCardRows).toHaveLength(1)
      expect(await log.scan({ type: TURN_NAVIGATION_CARD_EVENT, limit: 20 })).toEqual([])

      const inboxRows = await log.scan({ type: 'inbox', limit: 20 })
      for (const row of inboxRows) {
        const items = (row.data as { items: Array<Record<string, unknown>> }).items
        for (const item of items) expect(item).not.toHaveProperty('navigationCard')
      }

      expect((await run(session)).reason).toBe('completed')
      expect(await log.scan({ type: TURN_NAVIGATION_CARD_EVENT, limit: 20 })).toEqual([])
      expect(
        await projectNavigationCards((q) => log.scan(q), { lane: 'main', afterSeq: 0, toSeq: log.lastSeq }),
      ).toEqual([])

      expect((await run(session)).reason).toBe('completed')
      const rows = await log.scan({ fromSeq: 1, limit: 200 })
      const turn2Start = rows.find((r) => r.type === 'turn/start' && (r.data as { turn: number }).turn === 2)
      const turn2End = rows.filter((r) => r.type === 'turn/end')[1]
      const turn2User = rows
        .filter((r) => r.type === 'user/message')
        .find((r) => (r.data as { commandId?: string }).commandId === 'wake-cmd-1')
      const turnNavRow = rows.find((r) => r.type === TURN_NAVIGATION_CARD_EVENT)
      if (!turn2Start || !turn2End || !turn2User || !turnNavRow) throw new Error('missing turn 2 rows')

      expect(turnNavRow.seq).toBeGreaterThan(turn2Start.seq)
      expect(turnNavRow.seq).toBeLessThan(turn2End.seq)
      expect(turn2User.data).not.toHaveProperty('navigationCard')

      const projected = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(projected).toHaveLength(1)
      expect(projected[0]).toMatchObject({
        seq: turnNavRow.seq,
        completedSeq: turn2End.seq,
        turnId: 'turn:2',
        packageId: 'acme/ci',
        source: { kind: 'wake', commandId: 'wake-cmd-1', messageId: turn2User.id },
        surface: wakeCard.surface,
        navigation: wakeCard.navigation,
      })

      for (const req of provider.requests) {
        const serialized = JSON.stringify(req)
        expect(serialized).not.toContain('navigationCard')
        expect(serialized).not.toContain('Open wake-card-1')
        expect(serialized).not.toContain('acme.board')
      }
    } finally {
      await session.close()
    }
  })

  it('lands steer-claimed wake cards inside the active turn and clears pending cards on edit or remove', async () => {
    const entered = gate()
    const done = gate()
    const registry = new ToolRegistry()
    registry.add(
      makeTool('slow_tool', async () => {
        entered.release()
        await done.wait
        return { content: text('slow done') }
      }),
      { source: 'test', trust: 'builtin' },
    )
    const provider = fakeProvider([
      toolTurn('slow_tool', {}),
      textTurn('Turn 1 finished after steer'),
      textTurn('Turn 2 edited prompt'),
    ])
    const { session, log } = await openSession({ registry, provider })
    try {
      await session.enqueue('next-turn', { content: text('start slow'), actor })
      const running = run(session)
      await entered.wait

      await session.enqueue('next-step', {
        content: text('steer wake'),
        actor,
        origin: 'system',
        commandId: 'steer-cmd',
        navigationCard: { packageId: 'acme/ci', card: validCard('steer-card', 'Steer Card') },
      })
      await session.enqueue('next-turn', {
        content: text('editable wake'),
        actor,
        origin: 'system',
        commandId: 'edit-cmd',
        navigationCard: { packageId: 'acme/ci', card: validCard('edited-card', 'Edited Card') },
      })
      await session.enqueue('next-turn', {
        content: text('removable wake'),
        actor,
        origin: 'system',
        commandId: 'remove-cmd',
        navigationCard: { packageId: 'acme/ci', card: validCard('removed-card', 'Removed Card') },
      })

      const pending = (await session.controls.state()).pending
      const editItem = pending.find((p) => JSON.stringify(p.content).includes('editable wake'))
      const removeItem = pending.find((p) => JSON.stringify(p.content).includes('removable wake'))
      if (!editItem || !removeItem) throw new Error('missing pending wake items')

      await session.controls.edit(editItem.itemId, text('human edited words'), actor, 'edit-1')
      await session.removeQueuedInput(removeItem.itemId, actor, 'remove-1')

      expect(await log.navigationCards.get(editItem.itemId)).toBeUndefined()
      expect(await log.navigationCards.get(removeItem.itemId)).toBeUndefined()

      done.release()
      expect((await running).reason).toBe('completed')

      expect((await run(session)).reason).toBe('completed')

      const scanSpy = vi.spyOn(log, 'scan')
      await log.navigationCards.get(editItem.itemId)
      expect(scanSpy).not.toHaveBeenCalled()

      const cards = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(cards.map((c) => [c.turnId, c.surface.id, c.source.kind])).toEqual([
        ['turn:1', 'steer-card', 'wake'],
      ])
      expect(cards[0]?.source).toMatchObject({ kind: 'wake', commandId: 'steer-cmd' })
    } finally {
      await session.close()
    }
  })

  it('verifies loop-port steer claim commits wake card inside the open turn', async () => {
    const provider = fakeProvider([textTurn('ignored')])
    const { session, log } = await openSession({ provider })
    try {
      await session.enqueue('next-turn', { content: text('open turn'), actor })
      expect(await session.acceptInput()).toBe(true)
      await session.enqueue('next-step', {
        content: text('steer event'),
        actor,
        origin: 'system',
        commandId: 'steer-direct',
        navigationCard: { packageId: 'acme/ci', card: validCard('steer-direct-card') },
      })
      const port = await createLoopContext(session)
      const claimed = await port.input.claim('next-step')
      expect(claimed).not.toBeNull()

      const rows = await log.scan({ fromSeq: 1, limit: 100 })
      const start = rows.find((r) => r.type === 'turn/start')
      const nav = rows.find((r) => r.type === TURN_NAVIGATION_CARD_EVENT)
      if (!start || !nav) throw new Error('missing turn/start or nav card row')
      expect(nav.seq).toBeGreaterThan(start.seq)
      expect(nav.data).toMatchObject({
        packageId: 'acme/ci',
        source: { kind: 'wake', commandId: 'steer-direct' },
      })
    } finally {
      await session.close()
    }
  })

  it('preserves custom wake navigation cards across inbox enqueue and turn claim via projection', async () => {
    const customWakeCard = validCustomCard('wake-custom-1', '@acme/ci/build-card@1', {
      props: { status: 'passed', count: 12 },
      fallback: 'Build passed',
    })
    const provider = fakeProvider([textTurn('Wake custom turn reply')])
    const { session, log } = await openSession({ provider })
    try {
      await session.enqueue(
        'next-turn',
        {
          content: text('custom build wake'),
          actor,
          origin: 'system',
          commandId: 'wake-custom-cmd',
          navigationCard: { packageId: '@acme/ci', card: customWakeCard },
        },
        { dedupeByCommandId: true },
      )
      expect((await run(session)).reason).toBe('completed')
      const projected = await projectNavigationCards((q) => log.scan(q), {
        lane: 'main',
        afterSeq: 0,
        toSeq: log.lastSeq,
      })
      expect(projected).toHaveLength(1)
      expect(projected[0]).toMatchObject({
        packageId: '@acme/ci',
        source: { kind: 'wake', commandId: 'wake-custom-cmd' },
        surface: customWakeCard.surface,
        navigation: customWakeCard.navigation,
      })
    } finally {
      await session.close()
    }
  })
})
