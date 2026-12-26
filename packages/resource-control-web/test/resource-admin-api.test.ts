import { expect, it, vi } from 'vitest'
import { ResourceAdminApi } from '../src/api.js'
import { resourceAdminLocaleCatalog } from '../src/locales/admin.js'
import { readMcpStatus } from '../src/mcp-detail-status.js'
import { SKILL_EMPTY_COPY, SKILL_LOCATION_HINTS } from '../src/skill-copy.js'

const context = {
  profile: 'local-dev',
  clientId: 'resource-web',
  permissions: ['resources.read'],
  readOnly: false,
}

it.each(['MCP_UNTRUSTED_REVISION', 'MCP_RESTART_REQUIRED'])(
  'renders the current MCP status detail for %s',
  async (code) => {
    const server = {
      kind: 'mcp' as const,
      resourceId: 'mcp/example',
      serverId: 'example',
      displayName: 'Example',
      revision: 'a'.repeat(64),
      definition: {
        serverId: 'example',
        displayName: 'Example',
        transport: { kind: 'http' as const, url: 'https://example.test/mcp' },
        secretBinding: { kind: 'none' as const },
      },
      transportKind: 'http' as const,
      secretBindingKind: 'none' as const,
      trust: 'untrusted' as const,
      desired: 'enabled' as const,
      actual: 'unavailable' as const,
      source: 'managed' as const,
    }
    const fetcher: typeof fetch = async () =>
      Response.json({
        serverId: server.serverId,
        connectionState: 'unavailable',
        observedRevision: null,
        catalogRevision: null,
        toolCount: 0,
        observedAt: new Date(0).toISOString(),
        lastSafeError: { code, message: 'Fixture status' },
      })
    const api = new ResourceAdminApi(context, fetcher)
    const messages: Record<string, string> = resourceAdminLocaleCatalog.en
    expect(
      await readMcpStatus(
        api,
        server,
        (key) => messages[key] ?? key,
        (key) => key,
        'en',
      ),
    ).toContainEqual([
      'Connection',
      code === 'MCP_UNTRUSTED_REVISION' ? 'Awaiting trust review' : 'unavailable',
    ])
  },
)

it('sends an MCP create only through its fixed resource BFF route and only with SecretRef DTO data', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ operationId: 'op-1', state: 'received' }), { status: 200 }),
    )
  const api = new ResourceAdminApi(context, fetcher)
  await api.mcpCreate({
    serverId: 'github',
    displayName: 'GitHub',
    transport: { kind: 'stdio', executable: 'mcp-github', args: [] },
    secretBinding: { kind: 'stdio-env', env: { TOKEN: 'secret://local/github' } },
  })
  const [url, init] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('/admin/resources/api/mcp/create')
  expect(init?.credentials).toBe('same-origin')
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>
  expect(body).toMatchObject({
    profile: 'local-dev',
    clientId: 'resource-web',
    definition: { secretBinding: { env: { TOKEN: 'secret://local/github' } } },
  })
  expect(body.commandId).toEqual(expect.stringMatching(/^web-resource-/))
  expect(JSON.stringify(body)).not.toContain('TOKEN=')
})

it('reads resource context from its independent fixed route', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(context), { status: 200 }))
  await expect(ResourceAdminApi.context(fetcher)).resolves.toEqual(context)
  expect(fetcher).toHaveBeenCalledWith('/admin/resources/api/context', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })
})

it('rejects malformed BFF context instead of rendering an unauthenticated resource page', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ profile: 'local-dev' })))
  await expect(ResourceAdminApi.context(fetcher)).rejects.toMatchObject({
    details: { code: 'RESOURCE_ADMIN_CONTEXT_INVALID' },
  })
})

it('keeps pagination, operation progress reads, and cancellation on fixed typed BFF routes', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ items: [], nextCursor: 'cursor-2' }), { status: 200 }),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          operationId: 'op-1',
          state: 'running',
          progress: 42,
          updatedAt: '2026-09-14T00:00:00.000Z',
        }),
        { status: 200 },
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ operationId: 'op-1', state: 'received' }), { status: 200 }),
    )
  const api = new ResourceAdminApi(context, fetcher)
  await expect(api.mcp('cursor-1')).resolves.toMatchObject({ nextCursor: 'cursor-2' })
  await expect(api.operation('op-1')).resolves.toMatchObject({ state: 'running', progress: 42 })
  await api.cancel('op-1')
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/admin/resources/api/mcp/list',
    '/admin/resources/api/operations/get',
    '/admin/resources/api/operations/cancel',
  ])
  const [, statusInit] = fetcher.mock.calls[1] ?? []
  const [, cancelInit] = fetcher.mock.calls[2] ?? []
  expect(JSON.parse(String(statusInit?.body))).toMatchObject({ profile: 'local-dev', operationId: 'op-1' })
  expect(JSON.parse(String(cancelInit?.body))).toMatchObject({
    profile: 'local-dev',
    operationId: 'op-1',
    clientId: 'resource-web',
  })
})

it('explains Skill roots with templates and never interpolates an absolute path', () => {
  expect(SKILL_LOCATION_HINTS).toEqual([
    '<current-workspace>/.agh/skills/<name>/SKILL.md',
    '~/.agh/skills/<name>/SKILL.md',
    '~/.agents/skills/<name>/SKILL.md',
    '~/.claude/skills/<name>/SKILL.md',
    '~/.codex/skills/<name>/SKILL.md',
  ])
  expect(SKILL_EMPTY_COPY).toContain('ordinary skills/ folders are not read')
  expect(SKILL_EMPTY_COPY).not.toMatch(/\/Users\/|\/home\/|[A-Za-z]:\\/)
})

it('sends deletion and priority changes by identity with revision and priority preconditions', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ operationId: 'op', state: 'received' }))
  const api = new ResourceAdminApi(context, fetcher)
  await api.skillRemove('skill/user/user-agnes/id', 'a'.repeat(64))
  await api.skillPriority('skill/user/user-agnes/id', 'a'.repeat(64), 400, 500)
  await api.skillPriority('skill/user/user-agnes/id', 'a'.repeat(64), 500, null)
  expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
    '/admin/resources/api/skills/remove',
    '/admin/resources/api/skills/priority',
    '/admin/resources/api/skills/priority',
  ])
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({
    expectedPriority: 400,
    priority: 500,
  })
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toMatchObject({
    expectedPriority: 500,
    priority: null,
  })
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).not.toHaveProperty('path')
})

it('rebases Skill pagination through the visible rows only when another page is requested', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ items: [{ resourceId: 'one' }, { resourceId: 'two' }], nextCursor: 'fresh-2' }),
    )
    .mockResolvedValueOnce(Response.json({ items: [{ resourceId: 'three' }], nextCursor: 'fresh-3' }))
  const api = new ResourceAdminApi(context, fetcher)
  expect(await api.skillsThrough(2)).toMatchObject({
    items: [{ resourceId: 'one' }, { resourceId: 'two' }, { resourceId: 'three' }],
    nextCursor: 'fresh-3',
  })
  expect(fetcher.mock.calls.map((call) => JSON.parse(String(call[1]?.body)).cursor)).toEqual([
    undefined,
    'fresh-2',
  ])
})

it('reads Skill feed from fixed BFF route and drops malformed entries', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      status: 'ok',
      entries: [
        {
          id: 'demo-skill',
          name: 'demo-skill',
          nameZh: '示例技能',
          description: 'Demo',
          source: {
            type: 'url',
            ref: 'url:https://agnescode.agnes-ai.com/skills-data-zips/demo-skill.zip',
          },
        },
        { id: 'bad', name: 123 },
      ],
    }),
  )
  const feed = await ResourceAdminApi.skillFeed({ force: true }, fetcher)
  expect(feed.status).toBe('ok')
  expect(feed.entries.map((entry) => entry.id)).toEqual(['demo-skill'])
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/admin/resources/api/skills/feed/refresh'])
})
