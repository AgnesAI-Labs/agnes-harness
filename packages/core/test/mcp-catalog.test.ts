import { presetDefaults } from '@agnes/core-common/step/preset'
import { mcpPublicToolName, mcpServerExtensionId } from '@agnes/extension-api/mcp-naming'
import type { ToolDef } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import { admitTurnMcpCatalog, restoreTurnMcpCatalog } from '../src/execution/turn/mcp-catalog.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { filteredTools, toolFilterRule } from '../src/step/tool-filter.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const ownerOf = (serverId: string) => ({
  source: mcpServerExtensionId(serverId),
  trust: 'builtin' as const,
  packageIdentity: '@agnes/base',
})

function pingTool(name: string, description: string): ToolDef {
  const base = readTool(async () => ({ content: [{ type: 'text', text: 'pong' }] })) as ToolDef
  return { ...base, name, description }
}

describe('turn MCP catalog admission', () => {
  it('admits a late owned tool into the open turn and drops it when the recorded fingerprint no longer matches', async () => {
    const registry = new ToolRegistry()
    const name = mcpPublicToolName('lookup', 'ping')
    const source = ownerOf('lookup')
    let session!: Awaited<ReturnType<typeof openSession>>['session']
    registry.add(
      readTool(async (_args, ctx) => {
        const remove = registry.add(pingTool(name, 'Ping one'), source)
        await admitTurnMcpCatalog(session, 'lookup', ctx.signal)
        expect(session.turn?.snapshot.byName.has(name)).toBe(true)
        remove()
        registry.add(pingTool(name, 'Ping two'), source)
        const turn = session.turn
        const op = session.op()
        if (!turn || !op) throw new Error('expected an open turn')
        turn.snapshot = session.currentTools().snapshot(session.lastSeq)
        await restoreTurnMcpCatalog(session, op, turn)
        expect(turn.snapshot.byName.has(name)).toBe(false)
        return { content: [{ type: 'text', text: 'revoked' }] }
      }),
      { source: 'test', trust: 'builtin' },
    )
    const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
    const opened = await openSession({ provider, registry })
    session = opened.session
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
    expect(admitted).toHaveLength(1)
    expect(admitted[0]?.data).toMatchObject({ serverId: 'lookup', tools: [{ name }] })
    await session.close()
  })

  it('does not admit an owned tool hidden by the session allow list', async () => {
    const registry = new ToolRegistry()
    const name = mcpPublicToolName('lookup', 'ping')
    let session!: Awaited<ReturnType<typeof openSession>>['session']
    registry.add(
      readTool(async (_args, ctx) => {
        registry.add(pingTool(name, 'Ping'), ownerOf('lookup'))
        await admitTurnMcpCatalog(session, 'lookup', ctx.signal)
        return { content: [{ type: 'text', text: 'hidden' }] }
      }),
      { source: 'test', trust: 'builtin' },
    )
    const preset = presetDefaults()
    const provider = fakeProvider([toolTurn('read', {}), textTurn('done')])
    const opened = await openSession({
      provider,
      registry,
      preset: { ...preset, tools: { ...preset.tools, allow: ['read'] } },
    })
    session = opened.session
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'find ping' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })).toEqual([])
    expect(session.turn).toBeNull()
    await session.close()
  })

  it('loads an allow-list name eagerly when tool_describe is filtered out', () => {
    const registry = new ToolRegistry()
    const base = readTool() as ToolDef
    registry.add(
      { ...base, name: 'later', meta: { ...base.meta, deferLoading: true } },
      { source: 's', trust: 'builtin' },
    )
    const filter = { deny: ['tool_describe'], allow: ['later'] }
    const view = filteredTools(registry, () => filter, () =>
      toolFilterRule(filter, 'tool_describe') ? (filter.allow ?? []) : [],
    )
    expect(view.snapshot(1).defs.find((tool) => tool.name === 'later')?.meta.deferLoading).toBe(false)
  })
})
