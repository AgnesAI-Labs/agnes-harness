import { presetDefaults, ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, readTool, textTurn, toolTurn } from '@agnes/core/testkit'
import { checkToolDef, type ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { MetadataToolIndex, type ToolIndex } from '../../../src/mcp/index-table.js'
import { mcpPublicToolName, mcpServerExtensionId, mcpStablePrefix } from '../../../src/mcp/naming.js'
import { MemFts } from '../../../testkit/mem-fts.js'
import { MemNamespace } from '../../../testkit/seam-init.js'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createMcpCatalogHub, type McpDiscoverySource } from '../../mcp-server/src/catalog-hub.js'
import { pluginCreatorTools } from '../../plugin-creator/src/index.js'
import { createWebSearchTool } from '../../tools-web/src/search.js'
import { toolDescribeTool, toolSearchTool } from '../src/search-tools.js'

const unknownAvailability =
  '\nAvailability unknown (request snapshot unavailable); use the schemas supplied in the current model request and refresh discovery after the next model request.'

const rows = [
  {
    name: 'mcp_gh_list_prs',
    description: 'list pull requests 拉取请求',
    schema: '{"repo":"string"}',
  },
  { name: 'mcp_gh_merge', description: 'merge a pull request', schema: '{}' },
  { name: 'mcp_db_query', description: '查询销售数据', schema: '{"sql":"string"}' },
]

const runInWorkspace = async <T>(_sessionKey: string, invoke: () => Promise<T>): Promise<T> => invoke()

describe('MemFts', () => {
  it('ranks weighted matches, handles Chinese substrings, and breaks ties by name', () => {
    const index = new MemFts()
    index.upsert(rows)
    expect(index.search('pull', 5).map((hit) => hit.name)).toEqual(['mcp_gh_list_prs', 'mcp_gh_merge'])
    expect(index.search('销售', 5)).toEqual([{ name: 'mcp_db_query', score: 1 }])

    index.upsert([
      { name: 'z_tool', description: 'same', schema: '{}' },
      { name: 'a_tool', description: 'same', schema: '{}' },
    ])
    expect(index.search('same', 2).map((hit) => hit.name)).toEqual(['a_tool', 'z_tool'])
    index.upsert([
      { name: 'ui_render', description: 'Render a bounded surface', schema: '{}' },
      { name: 'render_card', description: 'ui_render render detail card UI', schema: '{}' },
    ])
    expect(index.search('UI_RENDER render detail card UI', 1).map((hit) => hit.name)).toEqual(['ui_render'])
    expect(index.search('render detail card', 2).map((hit) => hit.name)).toEqual(['render_card', 'ui_render'])
    expect(index.search('ui_render extra terms', 0)).toEqual([])
  })

  it('replaces rows by exact name and does not match an empty query', () => {
    const index = new MemFts()
    index.upsert([{ name: 'one', description: 'before', schema: '{}' }])
    index.upsert([{ name: 'one', description: 'after', schema: '{"x":true}' }])
    expect(index.get('one')).toEqual({ name: 'one', description: 'after', schema: '{"x":true}' })
    expect(index.search('', 5)).toEqual([])
  })
})

describe('MetadataToolIndex', () => {
  it('replaces a row on upsert and ranks with the portable scorer', () => {
    const index = new MetadataToolIndex(new MemNamespace())
    index.upsert(rows)
    index.upsert([{ name: 'mcp_gh_merge', description: 'updated', schema: '{"n":1}' }])
    expect(index.search('pull', 5).map((hit) => hit.name)).toEqual(['mcp_gh_list_prs'])
    expect(index.search('销售', 5)).toEqual([{ name: 'mcp_db_query', score: 1 }])
    expect(index.get('mcp_gh_merge')).toEqual({
      name: 'mcp_gh_merge',
      description: 'updated',
      schema: '{"n":1}',
    })
  })

  it('ranks an exact tool-name match above a row that only repeats the terms in its description', () => {
    const index = new MetadataToolIndex(new MemNamespace())
    index.upsert([
      { name: 'ui_render', description: 'Render a bounded surface', schema: '{}' },
      { name: 'render_card', description: 'ui_render render detail card UI', schema: '{}' },
    ])
    expect(index.search('UI_RENDER render detail card UI', 1).map((hit) => hit.name)).toEqual(['ui_render'])
    // Without an exact name term the description-heavy row wins on plain substring score.
    expect(index.search('render detail card', 2).map((hit) => hit.name)).toEqual(['render_card', 'ui_render'])
  })

  it.each([
    ['MCP__tracker__create_issue extra details', ['mcp__tracker__create_issue']],
    ['MCP__TRACKER__CLOSEISSUE', ['mcp__tracker__closeIssue']],
    ['CLOSEISSUE', ['mcp__tracker__closeIssue']],
    ['create-issue', ['mcp__tracker__create_issue']],
    ['createIssue', ['mcp__tracker__create_issue']],
    ['create issues', ['mcp__tracker__create_issue']],
    ['crea issu', ['mcp__tracker__create_issue']],
    ['close_issues', ['mcp__tracker__closeIssue']],
    ['请帮我看一下商品还有多少库存', ['mcp__shop__list_products']],
    ['linked repository', ['mcp__tracker__create_issue']],
    ['容差范围', ['mcp__tracker__create_issue']],
    ['string object properties type required sampleFixture', []],
  ])('ranks tool intent and meaningful parameters for %s', (query, expected) => {
    const index = new MetadataToolIndex(new MemNamespace())
    index.upsert([
      {
        name: 'mcp__archive__browse',
        description: 'Read documentation about how to create issues and close issues.',
        schema: JSON.stringify({
          type: 'object',
          properties: { path: { type: 'string', examples: ['sampleFixture'] } },
          required: ['path'],
        }),
      },
      {
        name: 'mcp__tracker__create_issue',
        description: 'Open a work item',
        schema: JSON.stringify({
          type: 'object',
          properties: {
            linkedRepository: { type: 'string' },
            batch: {
              type: 'array',
              items: { type: 'object', properties: { tolerance: { description: '容差范围' } } },
            },
          },
        }),
      },
      { name: 'mcp__tracker__closeIssue', description: '关闭工单', schema: '{}' },
      { name: 'mcp__shop__list_products', description: '搜索商品库存', schema: '{}' },
      { name: 'mcp__shop__get_prices', description: '查看商品价格', schema: '{}' },
    ])
    expect(index.search(query, 1).map(({ name }) => name)).toEqual(expected)
  })

  it.each(['$defs', 'definitions'])('finds declared parameters under %s', (definitions) => {
    const index = new MetadataToolIndex(new MemNamespace())
    const name = 'mcp__tracker__create_issue'
    index.upsert([
      {
        name,
        description: 'Open a work item',
        schema: JSON.stringify({
          type: 'object',
          properties: { payload: { $ref: `#/${definitions}/internalFixture` } },
          [definitions]: {
            internalFixture: { type: 'object', properties: { recordOwner: { type: 'string' } } },
          },
        }),
      },
    ])
    expect(index.search('record owner', 1).map((hit) => hit.name)).toEqual([name])
    expect(index.search('internal fixture', 1)).toEqual([])
  })

  it('delete removes exactly the named rows and leaves the rest untouched', () => {
    const index = new MetadataToolIndex(new MemNamespace())
    index.upsert(rows)
    index.delete(['mcp_gh_list_prs'])
    expect(index.get('mcp_gh_list_prs')).toBeUndefined()
    expect(index.get('mcp_gh_merge')).toEqual(rows[1])
    // A name the index never held is a no-op, not an error.
    index.delete(['never-existed'])
    expect(index.get('mcp_gh_merge')).toEqual(rows[1])
  })
})

describe('tool_search / tool_describe', () => {
  const populated = (): ToolIndex => {
    const index = new MemFts()
    index.upsert(rows)
    return index
  }

  it('defines safe, eager tools and honors search limits', async () => {
    const search = toolSearchTool(populated())
    const describe = toolDescribeTool(populated())
    expect(checkToolDef(search).ok).toBe(true)
    expect(checkToolDef(describe).ok).toBe(true)
    expect(search.meta).toMatchObject({ deferLoading: false, replay: 'safe', isReadOnly: true })
    expect(describe.meta).toMatchObject({ deferLoading: false, replay: 'safe', isReadOnly: true })

    const result = await search.execute({ query: 'pull', limit: 1 }, fakeToolContext())
    expect(result.content).toEqual([
      { type: 'text', text: 'mcp_gh_list_prs — list pull requests 拉取请求' + unknownAvailability },
    ])
    expect((await search.execute({ query: 'absent' }, fakeToolContext())).content).toEqual([
      { type: 'text', text: 'no matching tools' },
    ])
  })

  it('applies the limit after session admission even when several forbidden tools rank first', async () => {
    const candidates = ['a_widget', 'aa_widget', 'b_widget', 'z_widget']
    const index = Object.assign(new MemFts(), { ownerOf: (name: string) => name.split('_')[0] })
    index.upsert(candidates.map((name) => ({ name, description: 'widget', schema: '{}' })))
    for (const limit of [1, 2]) {
      const ctx = fakeToolContext()
      const def = readTool(async () => ({ content: [] })) as ToolDef
      const visible = [{ ...def, name: 'z_widget', description: 'widget' }]
      const result = await toolSearchTool(index).execute(
        { query: 'widget', limit },
        {
          ...ctx,
          tools: {
            ...ctx.tools,
            list: () => visible,
            authorizeMcpCatalog: (id) => id === 'b',
            admitMcpCatalog: async () => {
              visible.push({ ...def, name: 'b_widget', description: 'widget' })
            },
            availability: () => ({ status: 'offered', message: 'available' }),
          },
        },
      )
      const text = (result.content[0] as { text: string }).text
      expect(text.match(/\w+_widget/g)).toEqual(['b_widget', 'z_widget'].slice(0, limit))
    }
  })

  it('joins one connecting catalog and admits its tools before listing', async () => {
    let state: 'connecting' | 'ready' | 'failed' = 'connecting'
    let waited = false
    const source: McpDiscoverySource = {
      id: 'lookup',
      label: 'Lookup',
      state: () => state,
      waitForCatalog: async () => {
        waited = true
        state = 'ready'
      },
    }
    const index = Object.assign(new MemFts(), { discoverySources: () => [source] })
    const visible: ToolDef[] = []
    let admitted: string | undefined
    const ctx = fakeToolContext()
    const result = await toolSearchTool(index).execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => visible,
          admitMcpCatalog: async (serverId: string) => {
            admitted = serverId
            const ping = readTool(async () => ({ content: [{ type: 'text', text: 'pong' }] })) as ToolDef
            visible.push({ ...ping, name: `${mcpStablePrefix(serverId)}ping`, description: 'Lookup ping' })
          },
        },
      },
    )
    expect(waited).toBe(true)
    expect(admitted).toBe('lookup')
    expect((result.content[0] as { text: string }).text).toContain(`${mcpStablePrefix('lookup')}ping`)
  })

  it.each([
    ['slow', 'ready'],
    ['Slow Desk', 'ready'],
    ['slow__desk', 'ready'],
    ['slow', 'denied'],
    ['slow', 'server withdrawn'],
    ['slow', 'tool withdrawn'],
    ['slow', 'pending review'],
  ])('describes a late exact MCP tool under real session admission (%s, %s)', async (id, outcome) => {
    const hub = createMcpCatalogHub(new MemFts())
    const registry = new ToolRegistry()
    const name = mcpPublicToolName(id, 'ping__one')
    const sibling = mcpPublicToolName(id, 'status')
    const owner = {
      source: mcpServerExtensionId(id),
      trust: 'builtin' as const,
      packageIdentity: '@agnes/base',
    }
    const ping = { ...(readTool() as ToolDef), name, description: 'Late ping' }
    const status = { ...ping, name: sibling, description: 'Current status' }
    let state: 'connecting' | 'ready' = 'connecting'
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const available = new Promise<void>((resolve) => {
      release = resolve
    })
    hub.trackDiscoverySource?.({
      id,
      label: 'Synthetic desk',
      state: () => state,
      async waitForCatalog(signal) {
        entered()
        await Promise.race([
          available,
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ])
      },
    })
    const publish = () => {
      const tools = [status, ...(outcome === 'pending review' ? [] : [ping])]
      if (outcome !== 'tool withdrawn') registry.add(status, owner)
      if (outcome !== 'pending review') registry.add(ping, owner)
      else
        hub.adjusted(
          id,
          {},
          {
            name: 'Synthetic desk',
            skipped: [],
            renamed: [],
            withheld: { pending: true, rejected: false },
          },
        )
      hub.upsert(
        id,
        tools.map((tool) => ({ name: tool.name, description: tool.description, schema: '{}' })),
      )
      state = 'ready'
      release()
    }
    registry.add(toolDescribeTool(hub), {
      source: 'agnes/mcp-search',
      trust: 'builtin',
      packageIdentity: '@agnes/base',
    })
    const provider = fakeProvider([toolTurn('tool_describe', { name }), textTurn('done')])
    const preset = presetDefaults()
    preset.tools.allow = ['tool_describe', sibling, ...(outcome === 'denied' ? [] : [name])]
    const { session } = await openSession({ provider, registry, preset })
    try {
      await session.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'Describe the ping tool' }],
      })
      const pending = session.run({ until: 'turn-end', signal: new AbortController().signal })
      const first = await Promise.race([started.then(() => 'waiting'), pending.then(() => 'completed')])
      expect(first).toBe(outcome === 'denied' ? 'completed' : 'waiting')
      if (outcome === 'server withdrawn') await session.setToolFilter({ allow: ['tool_describe'] })
      if (outcome === 'tool withdrawn') {
        registry.add(status, owner)
        await session.setToolFilter({ allow: ['tool_describe', sibling] })
      }
      if (outcome === 'server withdrawn' || outcome === 'tool withdrawn')
        expect((await pending).reason).toBe('completed')
      if (outcome !== 'denied') publish()
      expect((await pending).reason).toBe('completed')
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      const admitted = await session.scan({ type: 'x/core/mcp-catalog-admitted', toSeq: session.lastSeq })
      const nextNames = provider.requests[1]?.tools.map((tool) => tool.name)
      if (outcome === 'ready') {
        expect(results[0]?.data).toMatchObject({
          content: [{ text: expect.stringContaining(`${name}: Late ping\nparameters:`) }],
        })
        expect(admitted[0]?.data).toMatchObject({
          serverId: id,
          tools: expect.arrayContaining([{ name, owner: owner.source, fingerprint: expect.any(String) }]),
        })
        expect(nextNames).toContain(name)
      } else {
        expect(results[0]?.data).toMatchObject({
          isError: true,
          content: [{ text: `unknown tool: ${name}` }],
        })
        expect(admitted).toEqual([])
        expect(nextNames).not.toContain(name)
      }
    } finally {
      release()
      await session.close()
    }
  })

  function coldDescribe(id = 'slow') {
    const hub = createMcpCatalogHub(new MemFts())
    const name = mcpPublicToolName(id, 'ping')
    const tool = { ...(readTool() as ToolDef), name, description: 'Late ping' }
    const row = { name, description: 'Indexed ping', schema: '{}' }
    const ctx = fakeToolContext()
    const visible: ToolDef[] = []
    const admit = vi.fn(async () => {
      visible.push(tool)
    })
    const disclose = vi.fn(async (_name: string) => undefined)
    const ports = {
      ...ctx.tools,
      list: () => visible,
      admitMcpCatalog: admit,
      authorizeMcpCatalog: (_id: string, _name?: string) => true,
      disclose,
    }
    return { hub, name, row, ctx, visible, admit, disclose, ports, describe: toolDescribeTool(hub) }
  }

  it('only waits for an unambiguous complete public name and keeps exact hits fast', async () => {
    const id = 'slow__desk'
    const { hub, name, row, ctx, visible, ports, admit, describe } = coldDescribe(id)
    const wait = vi.fn(async () => undefined)
    hub.trackDiscoverySource?.({ id, label: 'Desk', state: () => 'connecting', waitForCatalog: wait })
    for (const input of ['ping', mcpStablePrefix(id), name.toUpperCase(), ` ${name}`, `${name}.old`]) {
      await expect(describe.execute({ name: input }, { ...ctx, tools: ports })).resolves.toMatchObject({
        isError: true,
        content: [{ text: `unknown tool: ${input}` }],
      })
    }
    const unmount = hub.trackDiscoverySource?.({
      id: 'slow',
      label: 'Other',
      state: () => 'connecting',
      waitForCatalog: wait,
    })
    const scoped = { ...ports, authorizeMcpCatalog: (server: string) => server === id }
    await expect(describe.execute({ name }, { ...ctx, tools: scoped })).resolves.toMatchObject({
      isError: true,
    })
    unmount?.()
    hub.trackDiscoverySource?.({ id: 'slow', label: 'Other', state: () => 'failed' })
    await expect(describe.execute({ name }, { ...ctx, tools: ports })).resolves.toMatchObject({
      isError: true,
    })
    expect(wait).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()

    hub.upsert(id, [row])
    await expect(describe.execute({ name }, { ...ctx, tools: ports })).resolves.toMatchObject({
      content: [{ text: expect.stringContaining('Late ping') }],
    })
    expect(admit).toHaveBeenCalledWith(id)
    admit.mockClear()
    hub.remove(id)
    // Keep a visible exact definition to exercise precedence over the retired index entry and overlapping prefixes.
    await expect(describe.execute({ name }, { ...ctx, tools: ports })).resolves.toMatchObject({
      content: [{ text: expect.stringContaining('Late ping') }],
    })
    visible.length = 0
    await expect(describe.execute({ name }, { ...ctx, tools: ports })).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('Retired MCP tool') }],
    })
    expect(wait).not.toHaveBeenCalled()
    expect(admit).not.toHaveBeenCalled()
  })

  it.each([
    'deadline',
    'ordinary failure',
    'hard failure',
    'replacement',
    'different owner',
    'still hidden',
    'replacement during admission',
    'hard admission failure',
  ])('keeps a cold describe fail-closed when the first attempt ends with %s', async (outcome) => {
    const id = 'slow'
    const { hub, name, row, ctx, ports, admit, disclose, visible, describe } = coldDescribe(id)
    let state: 'connecting' | 'ready' = 'connecting'
    hub.trackDiscoverySource?.({
      id,
      label: 'Desk',
      state: () => state,
      async waitForCatalog() {
        if (outcome === 'ordinary failure') throw new Error('connection failed')
        if (outcome === 'hard failure') throw Object.assign(new Error('disk'), { code: 'E_STORAGE_FAULT' })
        if (outcome === 'deadline') return
        state = 'ready'
        if (outcome === 'replacement') hub.trackDiscoverySource?.({ id, label: 'Desk', state: () => 'ready' })
        hub.upsert(outcome === 'different owner' ? 'other' : id, [row])
      },
    })
    if (outcome === 'still hidden') admit.mockImplementation(async () => undefined)
    if (outcome === 'replacement during admission')
      admit.mockImplementation(async () => {
        hub.trackDiscoverySource?.({ id, label: 'Desk', state: () => 'ready' })
        visible.push({ ...(readTool() as ToolDef), name })
      })
    if (outcome === 'hard admission failure')
      admit.mockRejectedValue(Object.assign(new Error('ledger'), { code: 'E_LEDGER_INTEGRITY' }))
    const pending = describe.execute({ name }, { ...ctx, tools: ports })
    if (outcome === 'hard failure') await expect(pending).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
    else if (outcome === 'hard admission failure')
      await expect(pending).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
    else
      await expect(pending).resolves.toMatchObject({
        isError: true,
        content: [{ text: `unknown tool: ${name}` }],
      })
    expect(disclose).not.toHaveBeenCalled()
    if (['still hidden', 'replacement during admission', 'hard admission failure'].includes(outcome))
      expect(admit).toHaveBeenCalledWith(id)
    else expect(admit).not.toHaveBeenCalled()
    if (outcome === 'deadline') {
      hub.upsert(id, [row])
      state = 'ready'
      await expect(describe.execute({ name }, { ...ctx, tools: ports })).resolves.toMatchObject({
        content: [{ text: expect.stringContaining('Late ping') }],
      })
    }
  })

  it.each(['at subscription', 'before ready', 'after ready'])(
    'does not reuse a wait withdrawn %s even after the exact tool is reauthorized',
    async (when) => {
      const id = 'slow'
      const { hub, name, row, ctx, ports, admit, disclose, describe } = coldDescribe(id)
      let state: 'connecting' | 'ready' = 'connecting'
      let resolve!: () => void
      let withdraw!: () => void
      let allowed = true
      let child: AbortSignal | undefined
      const stop = vi.fn()
      const gate = new Promise<void>((done) => {
        resolve = done
      })
      const ready = () => {
        state = 'ready'
        hub.upsert(id, [row])
        resolve()
      }
      hub.trackDiscoverySource?.({
        id,
        label: 'Desk',
        state: () => state,
        waitForCatalog: (signal) => {
          child = signal
          return gate
        },
      })
      const scoped = {
        ...ports,
        authorizeMcpCatalog: (_id: string, target?: string) => target !== name || allowed,
        watchMcpCatalog: (server: string, onWithdrawn: () => void, target?: string) => {
          expect([server, target]).toEqual([id, name])
          withdraw = () => {
            allowed = false
            onWithdrawn()
            allowed = true
          }
          if (when === 'at subscription') {
            withdraw()
            ready()
          }
          return stop
        },
      }
      const pending = describe.execute({ name }, { ...ctx, tools: scoped })
      if (when === 'before ready') {
        withdraw()
        ready()
      }
      if (when === 'after ready') {
        ready()
        withdraw()
      }
      await expect(pending).resolves.toMatchObject({
        isError: true,
        content: [{ text: `unknown tool: ${name}` }],
      })
      expect(stop).toHaveBeenCalled()
      expect(child?.aborted).toBe(when === 'at subscription' ? undefined : true)
      expect(ctx.signal.aborted).toBe(false)
      expect(admit).not.toHaveBeenCalled()
      expect(disclose).not.toHaveBeenCalled()
    },
  )

  it('cancels one describe without cancelling a concurrent waiter or blocking another tool', async () => {
    const id = 'slow'
    const { hub, name, row, ctx, ports, describe, disclose, visible } = coldDescribe(id)
    const caller = new AbortController()
    let state: 'connecting' | 'ready' = 'connecting'
    let resolve!: () => void
    const ready = new Promise<void>((done) => {
      resolve = done
    })
    hub.trackDiscoverySource?.({
      id,
      label: 'Desk',
      state: () => state,
      waitForCatalog: (signal) =>
        Promise.race([
          ready,
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ]),
    })
    const watching = new Set<() => void>()
    const watched = {
      ...ports,
      watchMcpCatalog: (_id: string, callback: () => void) => {
        watching.add(callback)
        return () => {
          watching.delete(callback)
        }
      },
    }
    const cancelled = describe.execute({ name }, { ...ctx, signal: caller.signal, tools: watched })
    const remaining = describe.execute({ name }, { ...ctx, tools: watched })
    visible.push(readTool() as ToolDef)
    await expect(describe.execute({ name: 'read' }, { ...ctx, tools: watched })).resolves.toMatchObject({
      content: [{ text: expect.stringMatching(/^read:/) }],
    })
    caller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    expect(watching.size).toBe(1)
    expect(disclose).not.toHaveBeenCalledWith(name)
    expect(ctx.signal.aborted).toBe(false)
    hub.upsert(id, [row])
    state = 'ready'
    resolve()
    await expect(remaining).resolves.toMatchObject({
      content: [{ text: expect.stringContaining('Late ping') }],
    })
    expect(disclose).toHaveBeenCalledWith(name)
    expect(watching.size).toBe(0)
  })

  it('does not admit when the named catalog failed or more than one catalog matches', async () => {
    const hang = async () => {
      throw new Error('joined')
    }
    const sources: McpDiscoverySource[] = [
      { id: 'down', label: 'Down', state: () => 'failed' },
      { id: 'a', label: 'Desk', state: () => 'connecting', waitForCatalog: hang },
      { id: 'b', label: 'Desk', state: () => 'connecting', waitForCatalog: hang },
    ]
    const index = Object.assign(new MemFts(), { discoverySources: () => sources })
    const ctx = fakeToolContext()
    let admitted = false
    const result = await toolSearchTool(index).execute(
      { query: 'Desk', source: 'Desk' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async () => {
            admitted = true
          },
        },
      },
    )
    expect(admitted).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'no matching tools' }])
  })

  it('joins the server whose id or display name is the whole query', async () => {
    const run = async (shortId: string, shortLabel: string, query: string) => {
      let state: 'connecting' | 'ready' = 'connecting'
      const waited: string[] = []
      const sources: McpDiscoverySource[] = [
        { id: shortId, label: shortLabel, state: () => 'ready' },
        {
          id: 'alpha__beta',
          label: 'Alpha Beta',
          state: () => state,
          waitForCatalog: async () => {
            waited.push('alpha__beta')
            state = 'ready'
          },
        },
      ]
      const index = Object.assign(new MemFts(), { discoverySources: () => sources })
      const admitted: string[] = []
      const ctx = fakeToolContext()
      const search = toolSearchTool(index)
      const shown = search.modelParameters as { properties?: Record<string, unknown> }
      expect(Object.keys(shown.properties ?? {}).sort()).toEqual(['limit', 'query'])
      await search.execute(
        { query },
        {
          ...ctx,
          tools: {
            ...ctx.tools,
            list: () => [],
            authorizeMcpCatalog: () => true,
            admitMcpCatalog: async (serverId: string) => {
              admitted.push(serverId)
            },
          },
        },
      )
      return { waited, admitted }
    }
    for (const query of ['alpha__beta', 'Alpha Beta']) {
      expect(await run('unrelated', 'Unrelated', query)).toEqual({
        waited: ['alpha__beta'],
        admitted: ['alpha__beta'],
      })
      expect(await run('alpha', 'Alpha', query)).toEqual({
        waited: ['alpha__beta'],
        admitted: ['alpha__beta'],
      })
    }

    let siblingWaited = false
    const sibling: McpDiscoverySource[] = [
      { id: 'alpha', label: 'Alpha', state: () => 'ready' },
      {
        id: 'alpha__beta',
        label: 'Alpha Beta',
        state: () => 'connecting',
        waitForCatalog: async () => {
          siblingWaited = true
        },
      },
    ]
    const admitted: string[] = []
    const ctx = fakeToolContext()
    const admit = async (serverId: string) => {
      admitted.push(serverId)
    }
    await toolSearchTool(Object.assign(new MemFts(), { discoverySources: () => sibling })).execute(
      { query: 'alpha' },
      {
        ...ctx,
        tools: { ...ctx.tools, list: () => [], authorizeMcpCatalog: () => true, admitMcpCatalog: admit },
      },
    )
    expect(siblingWaited).toBe(false)
    expect(admitted).toEqual(['alpha'])

    admitted.length = 0
    await toolSearchTool(Object.assign(new MemFts(), { discoverySources: () => sibling })).execute(
      { query: 'compare alpha with Alpha Beta' },
      {
        ...ctx,
        tools: { ...ctx.tools, list: () => [], authorizeMcpCatalog: () => true, admitMcpCatalog: admit },
      },
    )
    expect(admitted).toEqual([])

    await toolSearchTool(Object.assign(new MemFts(), { discoverySources: () => sibling })).execute(
      { query: 'Alpha Beta' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          authorizeMcpCatalog: (serverId: string) => serverId !== 'alpha__beta',
          admitMcpCatalog: admit,
        },
      },
    )
    expect(admitted).toEqual([])
    expect(siblingWaited).toBe(false)
  })

  it('does not replace a failed exact server with a shorter live name', async () => {
    let alpha: 'connecting' | 'ready' = 'connecting'
    const waited: string[] = []
    const admitted: string[] = []
    const sources: McpDiscoverySource[] = [
      {
        id: 'alpha',
        label: 'Desk',
        state: () => alpha,
        waitForCatalog: async () => {
          waited.push('alpha')
          alpha = 'ready'
        },
      },
      { id: 'alpha__beta', label: 'Desk Plus', state: () => 'failed' },
    ]
    const run = async (args: { query: string; source?: string }) => {
      alpha = 'connecting'
      waited.length = 0
      admitted.length = 0
      const ctx = fakeToolContext()
      await toolSearchTool(Object.assign(new MemFts(), { discoverySources: () => sources })).execute(args, {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          authorizeMcpCatalog: () => true,
          admitMcpCatalog: async (serverId: string) => {
            admitted.push(serverId)
          },
        },
      })
    }
    for (const query of ['alpha__beta', 'Desk Plus']) {
      await run({ query })
      expect(waited).toEqual([])
      expect(admitted).toEqual([])
    }
    await run({ query: 'alpha', source: 'alpha__beta' })
    expect(waited).toEqual([])
    expect(admitted).toEqual([])
    await run({ query: 'Desk Plus', source: 'Desk' })
    expect(waited).toEqual(['alpha'])
    expect(admitted).toEqual(['alpha'])

    const ambiguous: McpDiscoverySource[] = [
      { id: 'down', label: 'Desk', state: () => 'failed' },
      {
        id: 'live',
        label: 'Desk',
        state: () => 'connecting',
        waitForCatalog: async () => {
          waited.push('live')
        },
      },
    ]
    waited.length = 0
    admitted.length = 0
    const ctx = fakeToolContext()
    await toolSearchTool(Object.assign(new MemFts(), { discoverySources: () => ambiguous })).execute(
      { query: 'Desk' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          authorizeMcpCatalog: () => true,
          admitMcpCatalog: async (serverId: string) => {
            admitted.push(serverId)
          },
        },
      },
    )
    expect(waited).toEqual([])
    expect(admitted).toEqual([])
  })

  it('selects an explicit source even when the query names a different server', async () => {
    const sources: McpDiscoverySource[] = [
      { id: 'docs', label: 'Docs', state: () => 'ready' },
      { id: 'wiki', label: 'Wiki', state: () => 'ready' },
    ]
    const index = Object.assign(new MemFts(), { discoverySources: () => sources })
    const admitted: string[] = []
    const ctx = fakeToolContext()
    await toolSearchTool(index).execute(
      { query: 'Wiki', source: 'Docs' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async (serverId: string) => {
            admitted.push(serverId)
          },
        },
      },
    )
    expect(admitted).toEqual(['docs'])
  })

  it('admits a later sibling, repeats a search, and refuses a server the session did not allow', async () => {
    let waited = 0
    const source: McpDiscoverySource = {
      id: 'lookup',
      label: 'Lookup',
      state: () => 'ready',
      waitForCatalog: async () => {
        waited += 1
      },
    }
    const index = Object.assign(new MemFts(), { discoverySources: () => [source] })
    const prefix = mcpStablePrefix('lookup')
    const admitted: string[] = []
    const ctx = fakeToolContext()
    const listed = readTool(async () => ({ content: [{ type: 'text', text: 'first' }] })) as ToolDef
    const tools = {
      ...ctx.tools,
      list: () => [{ ...listed, name: `${prefix}first` }],
      admitMcpCatalog: async (serverId: string) => {
        admitted.push(serverId)
      },
      authorizeMcpCatalog: () => true,
    }
    const search = toolSearchTool(index)
    await search.execute({ query: 'Lookup', source: 'Lookup' }, { ...ctx, tools })
    await search.execute({ query: 'Lookup', source: 'Lookup' }, { ...ctx, tools })
    expect(admitted).toEqual(['lookup', 'lookup'])
    expect(waited).toBe(0)
    let blocked = false
    await search.execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        tools: {
          ...tools,
          authorizeMcpCatalog: () => false,
          admitMcpCatalog: async () => {
            blocked = true
          },
        },
      },
    )
    expect(blocked).toBe(false)
  })

  it('propagates cancellation and storage failure and keeps an ordinary catalog failure soft', async () => {
    const failure = (error: unknown): McpDiscoverySource => ({
      id: 'lookup',
      label: 'Lookup',
      state: () => 'connecting',
      waitForCatalog: async () => {
        throw error
      },
    })
    const run = (source: McpDiscoverySource) => {
      const index = Object.assign(new MemFts(), { discoverySources: () => [source] })
      const ctx = fakeToolContext()
      return toolSearchTool(index).execute(
        { query: 'Lookup', source: 'Lookup' },
        { ...ctx, tools: { ...ctx.tools, list: () => [], admitMcpCatalog: async () => undefined } },
      )
    }
    await expect(run(failure(new DOMException('aborted', 'AbortError')))).rejects.toMatchObject({
      name: 'AbortError',
    })
    await expect(
      run(failure(Object.assign(new Error('disk'), { code: 'E_STORAGE_FAULT' }))),
    ).rejects.toMatchObject({
      code: 'E_STORAGE_FAULT',
    })
    await expect(run(failure(new Error('joined')))).resolves.toMatchObject({
      content: [{ type: 'text', text: 'no matching tools' }],
    })
    const ready: McpDiscoverySource = { id: 'lookup', label: 'Lookup', state: () => 'ready' }
    const index = Object.assign(new MemFts(), { discoverySources: () => [ready] })
    const ctx = fakeToolContext()
    await expect(
      toolSearchTool(index).execute(
        { query: 'Lookup', source: 'Lookup' },
        {
          ...ctx,
          tools: {
            ...ctx.tools,
            list: () => [],
            admitMcpCatalog: async () => {
              throw Object.assign(new Error('ledger'), { code: 'E_LEDGER_INTEGRITY' })
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'E_LEDGER_INTEGRITY' })
    await expect(
      toolSearchTool(index).execute(
        { query: 'Lookup', source: 'Lookup' },
        {
          ...ctx,
          tools: {
            ...ctx.tools,
            list: () => [],
            admitMcpCatalog: async () => {
              throw new Error('admission failed')
            },
          },
        },
      ),
    ).rejects.toThrow('admission failed')
  })

  it('does not wait when authority is already gone at subscription', async () => {
    let waited = false
    let disposed = false
    const source: McpDiscoverySource = {
      id: 'lookup',
      label: 'Lookup',
      state: () => 'connecting',
      waitForCatalog: async () => {
        waited = true
      },
    }
    const index = Object.assign(new MemFts(), { discoverySources: () => [source] })
    const ctx = fakeToolContext()
    let admitted = false
    const result = await toolSearchTool(index).execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async () => {
            admitted = true
          },
          authorizeMcpCatalog: () => true,
          watchMcpCatalog: (_serverId, onWithdrawn) => {
            onWithdrawn()
            return () => {
              disposed = true
            }
          },
        },
      },
    )
    expect(waited).toBe(false)
    expect(admitted).toBe(false)
    expect(disposed).toBe(true)
    expect(ctx.signal.aborted).toBe(false)
    expect(result.content).toEqual([{ type: 'text', text: 'no matching tools' }])

    let checks = 0
    let rechecked = false
    const again = await toolSearchTool(index).execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async () => {
            admitted = true
          },
          authorizeMcpCatalog: () => {
            checks += 1
            return checks === 1
          },
          watchMcpCatalog: () => () => {
            rechecked = true
          },
        },
      },
    )
    expect(checks).toBeGreaterThan(1)
    expect(waited).toBe(false)
    expect(rechecked).toBe(true)
    expect(again.content).toEqual([{ type: 'text', text: 'no matching tools' }])
  })

  it('returns the ordinary result when authority is withdrawn during the wait', async () => {
    const connected = false
    let child: AbortSignal | undefined
    let notify: (() => void) | undefined
    let subscribed!: () => void
    const ready = new Promise<void>((resolve) => {
      subscribed = resolve
    })
    let disposed = false
    const source: McpDiscoverySource = {
      id: 'lookup',
      label: 'Lookup',
      state: () => (connected ? 'ready' : 'connecting'),
      waitForCatalog: (signal) =>
        new Promise<void>((_resolve, reject) => {
          child = signal
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        }),
    }
    const index = Object.assign(new MemFts(), { discoverySources: () => [source] })
    const ctx = fakeToolContext()
    let admitted = false
    const pending = toolSearchTool(index).execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async () => {
            admitted = true
          },
          authorizeMcpCatalog: () => true,
          watchMcpCatalog: (_serverId, onWithdrawn) => {
            notify = onWithdrawn
            subscribed()
            return () => {
              disposed = true
            }
          },
        },
      },
    )
    await ready
    expect(child?.aborted).toBe(false)
    expect(disposed).toBe(false)
    notify?.()
    await expect(pending).resolves.toMatchObject({ content: [{ type: 'text', text: 'no matching tools' }] })
    expect(admitted).toBe(false)
    expect(connected).toBe(false)
    expect(child?.aborted).toBe(true)
    expect(ctx.signal.aborted).toBe(false)
    expect(disposed).toBe(true)
  })

  it('disposes the authority subscription when the watched catalog becomes ready or the caller aborts', async () => {
    let state: 'connecting' | 'ready' = 'connecting'
    let disposed = 0
    const source: McpDiscoverySource = {
      id: 'lookup',
      label: 'Lookup',
      state: () => state,
      waitForCatalog: async () => {
        state = 'ready'
      },
    }
    const index = Object.assign(new MemFts(), { discoverySources: () => [source] })
    const ctx = fakeToolContext()
    const admitted: string[] = []
    await toolSearchTool(index).execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async (serverId: string) => {
            admitted.push(serverId)
          },
          authorizeMcpCatalog: () => true,
          watchMcpCatalog: () => () => {
            disposed += 1
          },
        },
      },
    )
    expect(admitted).toEqual(['lookup'])
    expect(disposed).toBe(1)

    const caller = new AbortController()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const hanging: McpDiscoverySource = {
      id: 'lookup',
      label: 'Lookup',
      state: () => 'connecting',
      waitForCatalog: (signal) =>
        new Promise<void>((_resolve, reject) => {
          entered()
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          })
        }),
    }
    const hung = Object.assign(new MemFts(), { discoverySources: () => [hanging] })
    const cancelled = toolSearchTool(hung).execute(
      { query: 'Lookup', source: 'Lookup' },
      {
        ...ctx,
        signal: caller.signal,
        tools: {
          ...ctx.tools,
          list: () => [],
          admitMcpCatalog: async () => undefined,
          authorizeMcpCatalog: () => true,
          watchMcpCatalog: () => () => {
            disposed += 1
          },
        },
      },
    )
    await started
    caller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    expect(disposed).toBe(2)
    expect(ctx.signal.aborted).toBe(false)
  })

  it.each(['my skill', 'my skills', '请列出技能'])('finds catalogued ready Skills for %s', async (query) => {
    const index = populated()
    const search = toolSearchTool(index, {
      runInWorkspace,
      list: () => [
        {
          resourceId: 'skill/user/teacher',
          name: 'chinese-teacher',
          description: 'Teach Chinese.',
          revision: 'a'.repeat(64),
          sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'teacher' },
          actual: 'ready',
        },
        {
          resourceId: 'skill/user/disabled',
          name: 'disabled-skill',
          revision: 'b'.repeat(64),
          sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'disabled' },
          actual: 'disabled',
        },
      ],
    })
    const result = await search.execute({ query }, fakeToolContext())
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('Skill chinese-teacher — Teach Chinese.'),
    })
    expect((result.content[0] as { text: string }).text).toContain('Call skill_read with this exact name')
    expect((result.content[0] as { text: string }).text).not.toContain('disabled-skill')
    expect(index.get('skill/user/teacher')).toBeUndefined()
  })

  it('omits a user-only skill from tool_search', async () => {
    const search = toolSearchTool(populated(), {
      runInWorkspace,
      list: () => [
        {
          resourceId: 'skill/user/people',
          name: 'people-only',
          description: 'Teach Chinese.',
          revision: 'c'.repeat(64),
          sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'people' },
          actual: 'ready',
        },
      ],
      invocation: () => ({ modelInvocable: false, userInvocable: true, disabled: false }),
    })
    const result = await search.execute({ query: 'my skills' }, fakeToolContext())
    expect((result.content[0] as { text: string }).text).not.toContain('people-only')
  })

  it('fails closed before Skill discovery when the workspace invocation is missing', async () => {
    const list = vi.fn(() => [])
    const search = toolSearchTool(new MemFts(), { list } as never)

    await expect(search.execute({ query: 'my skills' }, fakeToolContext())).rejects.toMatchObject({
      code: 'E_WORKSPACE_REQUIRED',
    })
    expect(list).not.toHaveBeenCalled()
  })

  it('keeps Skill discovery inside the requesting session workspace invocation', async () => {
    const events: string[] = []
    const search = toolSearchTool(new MemFts(), {
      list: () => {
        events.push('list')
        return []
      },
      runInWorkspace: async <T>(sessionKey: string, invoke: () => Promise<T>) => {
        events.push(`acquire:${sessionKey}`)
        try {
          return await invoke()
        } finally {
          events.push(`release:${sessionKey}`)
        }
      },
    })

    await expect(search.execute({ query: 'my skills' }, fakeToolContext())).resolves.toMatchObject({
      content: [{ text: 'no matching tools or ready Skills' }],
    })
    expect(events).toEqual(['acquire:agnes:t:a:cli:dm:x', 'list', 'release:agnes:t:a:cli:dm:x'])
  })

  it('ranks a catalogued Skill name ahead of earlier description matches', async () => {
    const index = new MemFts()
    const target = 'skill/user/chinese-teacher'
    const search = toolSearchTool(index, {
      runInWorkspace,
      list: () => [
        ...Array.from({ length: 5 }, (_, index) => ({
          resourceId: `skill/user/earlier-${index}`,
          name: `earlier-${index}`,
          description: 'chinese-teacher 中文教学',
          revision: 'a'.repeat(64),
          sourceIdentity: {
            scope: 'user' as const,
            rootKey: 'user-agnes' as const,
            sourceId: `earlier-${index}`,
          },
          actual: 'ready' as const,
        })),
        {
          resourceId: target,
          name: 'chinese-teacher',
          description: '中文教学',
          revision: 'b'.repeat(64),
          sourceIdentity: { scope: 'user' as const, rootKey: 'user-agnes' as const, sourceId: 'target' },
          actual: 'ready' as const,
        },
      ],
    })
    const ranked = await search.execute(
      { query: 'chinese-teacher skill 中文教学', limit: 5 },
      fakeToolContext(),
    )
    const rankedText = (ranked.content[0] as { text: string }).text
    expect(rankedText).toMatch(/^Skill chinese-teacher —/u)
    expect(rankedText.match(/^Skill /gmu)).toHaveLength(5)
    expect(rankedText).not.toContain(target)

    const unrelated = await search.execute({ query: 'weather forecast' }, fakeToolContext())
    expect(unrelated.content).toEqual([{ type: 'text', text: 'no matching tools or ready Skills' }])
  })

  it('finds catalogued Chinese Skills and ignores untrusted entries', async () => {
    const search = toolSearchTool(new MemFts(), {
      runInWorkspace,
      list: () => [
        {
          resourceId: 'skill/user/teacher',
          name: '语文老师',
          description: '讲解古诗',
          revision: 'a'.repeat(64),
          sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'teacher' },
          actual: 'ready',
        },
        {
          resourceId: 'skill/user/untrusted',
          name: '语文老师备份',
          description: '讲解古诗',
          revision: 'b'.repeat(64),
          sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'backup' },
          actual: 'unavailable',
        },
      ],
    })
    const chinese = await search.execute({ query: '语文老师' }, fakeToolContext())
    const chineseText = (chinese.content[0] as { text: string }).text
    expect(chineseText).toContain('Skill 语文老师 — 讲解古诗')
    expect(chineseText).not.toContain('语文老师备份')
    const partial = await search.execute({ query: '语文' }, fakeToolContext())
    expect((partial.content[0] as { text: string }).text).toContain('Skill 语文老师 —')
    expect((partial.content[0] as { text: string }).text).not.toContain('skill/user/teacher')
    const description = await search.execute({ query: '古诗' }, fakeToolContext())
    expect((description.content[0] as { text: string }).text).toContain('Skill 语文老师 —')
    expect((description.content[0] as { text: string }).text).not.toContain('语文老师备份')
  })

  it('reserves a result for an exact Skill, but keeps the tool limit when no Skill matches', async () => {
    const index = populated()
    index.upsert([
      { name: 'mcp_web_access', description: 'web-access skill', schema: '{}' },
      { name: 'mcp_weather', description: 'weather skill', schema: '{}' },
    ])
    const list = vi.fn(() =>
      ['web', 'web-access'].map((name) => ({
        resourceId: `skill/user/${name}`,
        name,
        description: 'Read web pages',
        revision: 'a'.repeat(64),
        sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: name },
        actual: 'ready' as const,
      })),
    )
    const search = toolSearchTool(index, { list, runInWorkspace })
    for (const query of ['web-access', ' WEB-ACCESS ', 'web-access skill']) {
      list.mockClear()
      const result = await search.execute({ query, limit: 1 }, fakeToolContext())
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Skill web-access —') })
      expect((result.content[0] as { text: string }).text).not.toContain('mcp_web_access')
      expect((result.content[0] as { text: string }).text.match(/^Skill /gmu)).toHaveLength(1)
      expect(list).toHaveBeenCalledTimes(1)
    }
    const noSkill = await search.execute({ query: 'weather skill', limit: 1 }, fakeToolContext())
    expect(noSkill.content).toEqual([
      { type: 'text', text: 'mcp_weather — weather skill' + unknownAvailability },
    ])
    const ctx = fakeToolContext()
    ctx.tools.list = () => [{ ...toolSearchTool(index), name: 'web-access' }]
    const collision = await search.execute({ query: 'web-access', limit: 1 }, ctx)
    expect(collision.content[0]).toMatchObject({ text: expect.stringMatching(/^Skill web-access —/u) })
    const both = await search.execute({ query: 'web-access', limit: 2 }, ctx)
    const text = (both.content[0] as { text: string }).text
    expect(text).toContain('Availability unknown')
    expect(text.match(/^Skill /gmu)).toHaveLength(1)
    expect(text).toContain('Skill web-access —')
  })

  it('returns a ready Skill beyond the name-only catalog budget', async () => {
    const target = 'skill/user/late-skill'
    const search = toolSearchTool(new MemFts(), {
      runInWorkspace,
      list: () => [
        ...Array.from({ length: 600 }, (_, index) => ({
          resourceId: `skill/user/early-${String(index).padStart(2, '0')}`,
          name: `early-${String(index).padStart(3, '0')}`.padEnd(128, 'n'),
          description: 'd'.repeat(400),
          revision: 'a'.repeat(64),
          sourceIdentity: {
            scope: 'user' as const,
            rootKey: 'user-agnes' as const,
            sourceId: `early-${index}`,
          },
          actual: 'ready' as const,
        })),
        {
          resourceId: target,
          name: 'zebra-review',
          description: 'late catalog entry',
          revision: 'b'.repeat(64),
          sourceIdentity: { scope: 'user' as const, rootKey: 'user-agnes' as const, sourceId: 'late' },
          actual: 'ready' as const,
        },
      ],
    })
    const found = await search.execute({ query: 'zebra' }, fakeToolContext())
    expect((found.content[0] as { text: string }).text).toContain('Call skill_read with this exact name')
    expect((found.content[0] as { text: string }).text).not.toContain(target)
  })

  it('describes and finds an eager tool only while present in the invocation view', async () => {
    const ctx = fakeToolContext()
    const eager = toolSearchTool(populated())
    ctx.tools.list = () => [eager]
    const index = populated()
    expect(await toolDescribeTool(index).execute({ name: eager.name }, ctx)).toMatchObject({
      content: [{ text: expect.stringContaining('parameters:') }],
    })
    expect(await toolSearchTool(index).execute({ query: eager.name }, ctx)).toMatchObject({
      content: [{ text: expect.stringContaining('Availability unknown') }],
    })
    const web = createWebSearchTool()
    const deferred = {
      ...eager,
      name: 'search_panel',
      description: 'A search tool panel',
      meta: { ...eager.meta, deferLoading: true },
    }
    ctx.tools.list = () => [web, deferred]
    // Indexed duplicates must not consume slots or override the visible catalog's description/rank.
    index.upsert(
      [web, deferred].map((tool) => ({
        name: tool.name,
        description: tool.description,
        schema: JSON.stringify(tool.parameters),
      })),
    )
    for (const query of ['public web', 'search tool', 'queries']) {
      const result = await toolSearchTool(index).execute({ query, limit: 2 }, ctx)
      const text = (result.content[0] as { text: string }).text
      expect(text).toMatch(query === 'search tool' ? /^search_panel —/ : /^web_search —/)
      expect(text.match(/web_search —/g)).toHaveLength(1)
      expect(text).toContain('Availability unknown')
      const visibleOnly = await toolSearchTool(new MemFts()).execute(
        { query, limit: query === 'queries' ? 1 : 2 },
        ctx,
      )
      if (query === 'queries') {
        const visibleText = (visibleOnly.content[0] as { text: string }).text
        expect(text).toBe(`${visibleText}\nmcp_db_query — 查询销售数据${unknownAvailability}`)
      } else {
        expect(result).toEqual(visibleOnly)
      }
      if (query === 'search tool') expect(text).toContain('search_panel —')
    }
    expect(await toolSearchTool(index).execute({ query: 'query', limit: 1 }, ctx)).toMatchObject({
      content: [{ text: 'mcp_db_query — 查询销售数据' + unknownAvailability }],
    })
    // Matching metadata in a stale indexed duplicate must not revive a hidden description.
    index.upsert([{ name: web.name, description: 'retired-provider-marker', schema: '{}' }])
    expect(await toolSearchTool(index).execute({ query: 'retired-provider-marker' }, ctx)).toMatchObject({
      content: [{ text: 'no matching tools' }],
    })
    index.upsert([{ name: 'z_docs', description: 'retired-provider-marker', schema: '{}' }])
    expect(
      await toolSearchTool(index).execute({ query: 'retired-provider-marker', limit: 1 }, ctx),
    ).toMatchObject({ content: [{ text: 'z_docs — retired-provider-marker' + unknownAvailability }] })
    ctx.tools.list = () => []
    expect(await toolDescribeTool(index).execute({ name: eager.name }, ctx)).toMatchObject({ isError: true })
  })

  it.each([
    ['read', {}, 'offered', undefined],
    ['cx_brief', { deferLoading: true }, 'deferred', undefined],
    ['run_code', {}, 'unavailable', 'mode'],
    ['compact', {}, 'unavailable', 'policy'],
    ['internal', { modelVisible: false }, 'unavailable', 'policy'],
    ['camera', { requiresImageInput: true }, 'unavailable', 'model_capability'],
  ] as const)(
    'reports request availability for %s and agrees with Core refusal',
    async (name, meta, status, reason) => {
      const index = new MemFts()
      const target = { ...(readTool() as ToolDef), name, meta: { ...(readTool() as ToolDef).meta, ...meta } }
      index.upsert([{ name, description: target.description, schema: '{}' }])
      const registry = new ToolRegistry()
      const states: unknown[] = []
      const search = toolSearchTool(index)
      registry.add(
        {
          ...search,
          async execute(
            args: Parameters<typeof search.execute>[0],
            ctx: Parameters<typeof search.execute>[1],
          ) {
            states.push(ctx.tools.availability?.(name))
            return search.execute(args, ctx)
          },
        },
        { source: 'test', trust: 'builtin' },
      )
      registry.add(toolDescribeTool(index), { source: 'test', trust: 'builtin' })
      registry.add(target, { source: 'test', trust: 'builtin' })
      const provider = fakeProvider([
        toolTurn('tool_search', { query: name }),
        toolTurn(name, {}),
        ...(status === 'deferred'
          ? [
              toolTurn('tool_describe', { name }),
              toolTurn('tool_search', { query: name }),
              toolTurn(name, {}),
            ]
          : []),
        textTurn('done'),
      ])
      const preset = presetDefaults()
      preset.compaction.agentCallable = false
      const { session } = await openSession({ provider, registry, preset })
      try {
        await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'discover' }] })
        await session.run({ until: 'turn-end', signal: new AbortController().signal })
        expect(states[0]).toMatchObject({ status, ...(reason ? { reason } : {}) })
        const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
        const message = (states[0] as { message: string }).message
        expect(results[0]?.data).toMatchObject({
          content: [
            {
              type: 'text',
              text: expect.stringContaining(
                ['internal', 'camera'].includes(name)
                  ? 'no matching tools'
                  : status === 'deferred'
                    ? 'Loaded for the next model request'
                    : message,
              ),
            },
          ],
        })
        expect(provider.requests[0]?.tools.some((tool) => tool.name === name)).toBe(status === 'offered')
        if (status === 'deferred') {
          expect(provider.requests[1]?.tools.map((tool) => tool.name)).toContain(name)
          const calls = await session.scan({ type: 'tool/call', toSeq: session.lastSeq })
          const ids = calls.map((call) => (call.data as { toolUseId: string }).toolUseId)
          expect(new Set(ids).size).toBe(ids.length)
          expect(results.map((row) => (row.data as { toolUseId: string }).toolUseId)).toEqual(ids)
          expect(states[1]).toMatchObject({ status: 'offered' })
          expect(provider.requests[3]?.tools.some((tool) => tool.name === name)).toBe(true)
          expect(results[3]?.data).toMatchObject({
            content: [{ text: expect.stringContaining('Offered in this request; call it directly') }],
          })
          expect(results[4]?.data).not.toMatchObject({ isError: true })
        }
        if (status === 'offered' || status === 'deferred')
          expect(results[1]?.data).not.toMatchObject({ isError: true })
        else
          expect(results[1]?.data).toMatchObject({
            code: 'TOOL_NOT_DISCLOSED',
            // A deferred tool the model calls directly is loaded by that refusal, as describe would.
            content: [
              {
                text: expect.stringContaining(message),
              },
            ],
          })
      } finally {
        await session.close()
      }
    },
  )

  it('describes an exact tool, caps schema bytes, and errors on unknown names', async () => {
    const index = populated()
    const names = Array.from({ length: 1000 }, (_, i) => `选项${i}`)
    const fields = Object.fromEntries(names.map((name) => [name, { type: 'string' }]))
    const large = [
      '🙂'.repeat(5000),
      JSON.stringify({ type: 'object', properties: fields, required: names }),
      JSON.stringify({
        type: 'object',
        properties: { key: { type: 'string', enum: names } },
        required: ['key'],
      }),
    ]
    index.upsert(large.map((schema, i) => ({ name: 'huge' + i, description: 'large', schema })))
    const describe = toolDescribeTool(index)
    const result = await describe.execute({ name: 'mcp_db_query' }, fakeToolContext())
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('"sql"') })

    const exact = JSON.stringify({ type: 'object', description: '界'.repeat(2719) + '.' })
    expect(new TextEncoder().encode(exact)).toHaveLength(8192)
    index.upsert([{ name: 'boundary', description: 'lookup', schema: exact }])
    expect((await describe.execute({ name: 'boundary' }, fakeToolContext())).content[0]).toMatchObject({
      text: `boundary: lookup\nparameters: ${exact}`,
    })

    for (const i of large.keys()) {
      const huge = await describe.execute({ name: 'huge' + i }, fakeToolContext())
      const text = (huge.content[0] as { text: string }).text
      expect(text.includes('schema omitted')).toBe(true)
      expect(new TextEncoder().encode(text.slice(text.indexOf('\n') + 1)).byteLength).toBeLessThanOrEqual(
        8192,
      )
      expect(text).toContain('Do not call')
      expect(text).not.toContain('\nparameters: ')
      expect(text).not.toContain('�')
    }
    expect(await describe.execute({ name: 'nope' }, fakeToolContext())).toMatchObject({
      content: [{ text: 'unknown tool: nope' }],
      isError: true,
    })
  })

  it.each(['index', 'equivalent', 'missing field', 'different default'])(
    'preserves constraints and defaults past long UTF-8 field descriptions (%s)',
    async (mode) => {
      const schema = (description: string, scale = 1) =>
        Type.Object(
          {
            location: Type.String({ description, minLength: 1 }),
            description: Type.Optional(Type.String({ default: '原文' })),
            scale: Type.Number({ default: scale, minimum: 0 }),
          },
          { additionalProperties: false },
        )
      const parameters = schema('中文说明'.repeat(900))
      const concise = schema('位置', mode === 'different default' ? 2 : 1)
      const modelParameters = mode === 'missing field' ? Type.Object({ location: Type.String() }) : concise
      const ctx = fakeToolContext()
      const disclosed: string[] = []
      ctx.tools.disclose = async (name) => {
        disclosed.push(name)
      }
      const index = new MemFts()
      const tool = { ...(readTool() as ToolDef), name: 'locate', parameters, modelParameters }
      if (mode === 'index')
        index.upsert([{ name: tool.name, description: 'lookup', schema: JSON.stringify(parameters) }])
      else ctx.tools.list = () => [tool]
      const result = await toolDescribeTool(index).execute({ name: tool.name }, ctx)
      const text = (result.content[0] as { text: string }).text
      const shown = JSON.parse(text.split('\nparameters: ')[1]!)
      expect(text).toContain('shortened')
      expect(new TextEncoder().encode(text.slice(text.indexOf('\n') + 1)).byteLength).toBeLessThanOrEqual(
        8192,
      )
      expect(shown).toMatchObject({
        required: ['location', 'scale'],
        properties: {
          location: { minLength: 1 },
          description: { default: '原文' },
          scale: { default: 1, minimum: 0 },
        },
        additionalProperties: false,
      })
      if (mode === 'equivalent') expect(shown).toEqual(JSON.parse(JSON.stringify(concise)))
      else expect(shown.properties.location.description).toBeUndefined()
      expect(disclosed).toEqual(mode === 'index' ? [] : [tool.name])
    },
  )

  it('describes an MCP tool by its bare name when one server offers it, and lists the servers when several do', async () => {
    const index = populated()
    index.upsert([
      { name: 'mcp__tracker__create_issue', description: 'Create an issue', schema: '{"title":"string"}' },
      { name: 'mcp__wiki__edit_page', description: 'Edit a page in the wiki', schema: '{}' },
      { name: 'mcp__notes__edit_page', description: 'Edit a note page', schema: '{}' },
    ])
    const describe = toolDescribeTool(index)
    const text = async (name: string) =>
      ((await describe.execute({ name }, fakeToolContext())).content[0] as { text: string }).text
    expect(await text('create_issue')).toBe(
      'mcp__tracker__create_issue: Create an issue\nparameters: {"title":"string"}',
    )
    expect(await describe.execute({ name: 'edit_page' }, fakeToolContext())).toMatchObject({
      content: [
        {
          text: 'ambiguous tool name: edit_page; more than one MCP server offers it. Use one exact name: mcp__notes__edit_page, mcp__wiki__edit_page',
        },
      ],
      isError: true,
    })
    // A visible deferred MCP tool resolves the same way, and is the one loaded.
    const ctx = fakeToolContext()
    const disclosed: string[] = []
    ctx.tools.list = () => [{ ...describe, name: 'mcp__jira__close_issue', description: 'Close an issue' }]
    ctx.tools.disclose = async (name: string) => {
      disclosed.push(name)
    }
    expect(
      ((await describe.execute({ name: 'close_issue' }, ctx)).content[0] as { text: string }).text,
    ).toMatch(/^mcp__jira__close_issue: Close an issue/)
    expect(disclosed).toEqual(['mcp__jira__close_issue'])
    const raw = 'tool'.repeat(48)
    const publicName = 'mcp__tracker__hashed'
    const mapped = Object.assign(index, {
      adjustments: () => [{ name: 'tracker', renamed: [{ name: raw, as: publicName }], skipped: [] }],
      retiredBy: (name: string) => (name === 'mcp__tracker__gone' ? 'tracker' : undefined),
    })
    ctx.tools.list = () => [{ ...describe, name: publicName }]
    expect(await toolDescribeTool(mapped).execute({ name: raw }, ctx)).toMatchObject({
      content: [{ text: expect.stringContaining(publicName) }],
    })
    expect(await toolDescribeTool(mapped).execute({ name: 'mcp__tracker__gone' }, ctx)).toMatchObject({
      content: [{ text: 'unknown tool: mcp__tracker__gone' }],
    })
    ctx.tools.authorizeMcpCatalog = (server, name) => server === 'tracker' && name === 'mcp__tracker__gone'
    expect(await toolDescribeTool(mapped).execute({ name: 'mcp__tracker__gone' }, ctx)).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('Retired MCP tool') }],
    })
    expect(await text('issue')).toBe('unknown tool: issue')
  })

  it('finds deferred plugin tools outside the MCP index and loads only the described available tool', async () => {
    const ctx = fakeToolContext()
    const template = toolSearchTool(populated())
    const tool = {
      ...template,
      name: 'ui_render',
      description: 'Render a review surface',
      meta: { ...template.meta, deferLoading: true },
    }
    const disclosed: string[] = []
    ctx.tools.list = () => [tool]
    ctx.tools.disclose = async (name) => {
      disclosed.push(name)
    }
    const index = new MemFts()
    expect(await toolSearchTool(index).execute({ query: 'review' }, ctx)).toMatchObject({
      content: [{ text: expect.stringContaining('ui_render — Render a review surface') }],
    })
    ctx.tools.list = () => [tool, { ...tool, name: 'render_card', description: 'render detail card UI' }]
    const search = toolSearchTool(index, {
      runInWorkspace,
      list: () => [
        {
          resourceId: 'skill/user/ui-review',
          name: 'ui-review',
          description: 'ui_render render detail card UI',
          revision: 'a'.repeat(64),
          sourceIdentity: { scope: 'user', rootKey: 'user-agnes', sourceId: 'ui-review' },
          actual: 'ready',
        },
      ],
    })
    const query = 'ui_render render detail card UI'
    expect(await search.execute({ query, limit: 1 }, ctx)).toMatchObject({
      content: [{ text: expect.stringMatching(/^ui_render —/) }],
    })
    expect(await search.execute({ query: query + ' Skill', limit: 2 }, ctx)).toMatchObject({
      content: [{ text: expect.stringMatching(/^ui_render —[\s\S]*Skill ui-review/) }],
    })
    expect(disclosed).toEqual([])
    expect(await toolDescribeTool(index).execute({ name: 'ui_render' }, ctx)).toMatchObject({
      content: [{ text: expect.stringContaining('parameters:') }],
    })
    expect(disclosed).toEqual(['ui_render'])
    ctx.tools.list = () => []
    expect(await toolSearchTool(index).execute({ query: 'review' }, ctx)).toMatchObject({
      content: [{ text: 'no matching tools' }],
    })
    expect(await toolDescribeTool(index).execute({ name: 'ui_render' }, ctx)).toMatchObject({ isError: true })
    expect(disclosed).toEqual(['ui_render'])
  })

  it('keeps plugin and Skill authoring absent from ordinary requests, then offers described tools', async () => {
    const registry = new ToolRegistry()
    const index = new MemFts()
    const add = (tool: ToolDef) =>
      registry.add(tool, {
        source: 'test',
        trust: 'builtin',
        packageIdentity: 'test-authoring',
        packageVersion: '1.0.0',
      })
    add(toolSearchTool(index))
    add(toolDescribeTool(index))
    for (const tool of pluginCreatorTools) add(tool)
    const helper = await import(
      new URL('../../../../package-manager/bundled-plugins/plugin-helper/index.mjs', import.meta.url).href
    )
    const skills = await import(
      new URL('../../../../package-manager/bundled-plugins/skill-helper/index.mjs', import.meta.url).href
    )
    helper.pluginHelper.apply({ tools: { register: add } })
    skills.skillHelper.apply({ tools: { register: add } })
    const authoring = registry
      .snapshot(0)
      .defs.filter((tool) => tool.name.startsWith('plugin_') || tool.name.startsWith('skill_helper_'))
    const provider = fakeProvider([
      toolTurn('tool_search', { query: 'plugin_creator_guide' }),
      ...authoring.map((tool) => toolTurn('tool_describe', { name: tool.name })),
      textTurn('ready'),
    ])
    const preset = presetDefaults()
    preset.compaction.agentCallable = false
    const { session } = await openSession({ provider, registry, preset })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'build a plugin' }] })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      const first = provider.requests[0]!
      expect(first.tools.map((tool) => tool.name)).toEqual(
        expect.arrayContaining(['tool_search', 'tool_describe']),
      )
      for (const tool of authoring) {
        expect(first.tools.map((t) => t.name)).not.toContain(tool.name)
        expect(provider.requests.at(-1)!.tools.map((t) => t.name)).toContain(tool.name)
      }
      expect(authoring.length).toBeGreaterThanOrEqual(14)
      const results = await session.scan({ type: 'tool/result', toSeq: session.lastSeq })
      expect(results[0]?.data).toMatchObject({
        content: [{ text: expect.stringContaining('plugin_creator_guide') }],
      })
      expect(results.every((row) => !(row.data as { isError?: boolean }).isError)).toBe(true)
    } finally {
      await session.close()
    }
  })

  it('finds deferred MCP tools by name, description and server name', async () => {
    const ctx = fakeToolContext()
    const template = toolSearchTool(populated())
    const remote = (name: string, description: string, group: string) => ({
      ...template,
      name,
      description,
      meta: { ...template.meta, deferLoading: true, discoveryGroup: group },
    })
    ctx.tools.list = () => [
      remote('mcp__tracker__create_issue', 'Create an issue', 'MCP server Acme Tracker'),
      remote('mcp__tracker__close_issue', 'Close an issue', 'MCP server Acme Tracker'),
      remote('mcp__wiki__edit_page', 'Edit a page', 'MCP server Team Wiki'),
    ]
    const names = async (query: string) =>
      (
        (await toolSearchTool(new MemFts()).execute({ query, limit: 5 }, ctx)).content[0] as { text: string }
      ).text
        .split('\n')
        .filter((line) => line.includes(' — '))
        .map((line) => line.split(' — ')[0])
    expect(await names('create_issue')).toEqual(['mcp__tracker__create_issue'])
    expect(await names('edit page')).toEqual(['mcp__wiki__edit_page'])
    expect(await names('Acme Tracker')).toEqual(['mcp__tracker__close_issue', 'mcp__tracker__create_issue'])
    // The label only helps ranking; the model still sees the tool's own description.
    expect(
      (
        (await toolSearchTool(new MemFts()).execute({ query: 'Team Wiki' }, ctx)).content[0] as {
          text: string
        }
      ).text,
    ).toBe('mcp__wiki__edit_page — Edit a page' + unknownAvailability)
  })
})
