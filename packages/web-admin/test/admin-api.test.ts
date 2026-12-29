import type { PackageCatalogPage, PackageSource } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { type AdminApiError, PluginAdminApi } from '../src/admin/plugins/api.js'
import { PluginConfigApi } from '../src/admin/plugins/config-api.js'
import { ADMIN_FEATURES, hasFeature } from '../src/admin/plugins/types.js'
import { loadAuxiliaryModelDefaults, loadRuntimeCatalog } from '../src/settings/api.js'

const context = {
  profile: 'local-dev',
  clientId: 'web-client',
  permissions: ['packages.read', 'packages.install'] as const,
  readOnly: false,
  authScope: 'auth.test-scope',
  features: ['packages.composite-activation.v1'],
}

it('shows newly installed bundles from the admin catalog while the shared worker retains its boot profile', async () => {
  const runtime = {
    providers: [],
    presets: [{ id: 'standard', isDefault: true }],
    bundles: [],
    localPluginFolders: { home: '/fixture/home-plugins', workspace: '/workspace/plugins' },
  }
  const catalog = [{ id: '@agnes-fde/knowledge-qa#knowledge-qa', sourcePackage: '@agnes-fde/knowledge-qa' }]
  let release: () => void = () => {}
  const together = new Promise<void>((resolve) => {
    release = resolve
  })
  const requested = new Set<string>()
  const fetcher = vi.fn<typeof fetch>(async (url) => {
    requested.add(String(url))
    if (requested.size === 2) release()
    await together
    return new Response(
      JSON.stringify(
        url === '/admin/api/runtime'
          ? runtime
          : { revision: 0, bundles: [], effect: 'restart-required', catalog },
      ),
    )
  })
  expect(await loadRuntimeCatalog(fetcher)).toEqual({ ...runtime, bundles: catalog })
  for (const invalid of [{ catalog: 'unknown' }, { catalog: [{ id: 1 }] }, null]) {
    fetcher.mockImplementation(
      async (url) => new Response(JSON.stringify(url === '/admin/api/runtime' ? runtime : invalid)),
    )
    await expect(loadRuntimeCatalog(fetcher)).rejects.toThrow('invalid bundle catalog')
  }
  fetcher.mockImplementation(async (url) =>
    url === '/admin/api/runtime' ? new Response(JSON.stringify(runtime)) : new Response('', { status: 503 }),
  )
  await expect(loadRuntimeCatalog(fetcher)).rejects.toThrow('bundle catalog unavailable')
})

it('reads typed composition information through the existing route and retains legacy tool groups', async () => {
  const snapshot = {
    status: 'live',
    validation: 'static',
    sessions: [
      {
        sessionKey: 'fixture',
        compositionHash: 'hash',
        preset: 'standard',
        bundles: [],
        toolGroups: [{ packageId: 'fixture', reason: 'enabled-plugin', bundles: [], tools: ['read'] }],
      },
    ],
  }
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(snapshot)))
  const api = new PluginAdminApi(context, fetcher)
  expect(await api.composition()).toEqual(snapshot)
  expect(fetcher.mock.calls[0]?.[0]).toBe('/admin/api/composition')
  fetcher.mockResolvedValue(new Response(JSON.stringify({ ...snapshot, capabilities: { tools: [] } })))
  await expect(api.composition()).rejects.toThrow()
})

it('sends the generated install DTO through the fixed BFF route', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ operationId: 'op-1', profile: 'local-dev' }), { status: 200 }),
    )
  const api = new PluginAdminApi(context, fetcher)

  await api.install(
    { type: 'npm', ref: 'npm:@acme/plugin@1.2.3' },
    'sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  )

  expect(fetcher).toHaveBeenCalledOnce()
  const [url, init] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('/admin/plugins/api/install')
  expect(init?.credentials).toBe('same-origin')
  expect(init?.method).toBe('POST')
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>
  expect(body).toMatchObject({
    profile: 'local-dev',
    clientId: 'web-client',
    source: { type: 'npm', ref: 'npm:@acme/plugin@1.2.3' },
    expectedIntegrity: 'sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  })
  expect(body.commandId).toEqual(expect.stringMatching(/^web-/))
  expect(body).not.toHaveProperty('profileId')
  expect(body).not.toHaveProperty('pluginId')
})

it('reads only the installed Docs DTO and binds the reply to the requested connection', async () => {
  const docsConnectionEpoch = 'docs.browser-connection'
  const fetcher = vi.fn<typeof fetch>()
  const activeContext = {
    ...context,
    features: [...context.features, 'packages.docs.v1'],
    docsConnectionEpoch,
  }
  const api = new PluginAdminApi(activeContext, fetcher)
  const input = {
    id: '@acme/plugin',
    expectedIntegrity: `sha256-${'a'.repeat(64)}`,
    locale: 'zh-CN',
  } as const
  const signal = new AbortController().signal
  const markdown = '中'.repeat(21_845) + 'a'
  fetcher.mockResolvedValueOnce(Response.json({ found: true, locale: 'en', markdown, docsConnectionEpoch }))
  await expect(api.docsGet(input, signal)).resolves.toEqual({ found: true, locale: 'en', markdown })
  expect(fetcher).toHaveBeenCalledWith(
    '/admin/plugins/api/docs/get',
    expect.objectContaining({
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      signal,
    }),
  )
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
    profile: 'local-dev',
    ...input,
    docsConnectionEpoch,
  })

  for (const body of [
    { found: true, locale: 'en', markdown },
    { found: true, locale: 'en', markdown, docsConnectionEpoch: 'another-connection' },
    { found: true, locale: 'en', markdown: `${markdown}b`, docsConnectionEpoch },
    { found: true, locale: 'en', markdown: '# Article', docsConnectionEpoch, path: 'README.md' },
    { found: false, docsConnectionEpoch, markdown: 'Never return content on a miss' },
    { found: true, locale: 'en', markdown: ' \n ', docsConnectionEpoch },
    { found: true, locale: 'en', markdown: 'Text\u0000', docsConnectionEpoch },
  ]) {
    fetcher.mockResolvedValueOnce(Response.json(body))
    await expect(api.docsGet(input, signal)).rejects.toMatchObject({
      details: { code: 'ADMIN_RESPONSE_INVALID' },
    })
  }
  fetcher.mockResolvedValueOnce(Response.json({ found: false, docsConnectionEpoch }))
  await expect(api.docsGet(input, signal)).resolves.toEqual({ found: false })
  fetcher.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await expect(api.docsGet(input, signal)).resolves.toBeUndefined()
  fetcher.mockImplementationOnce(async () => {
    activeContext.authScope = 'auth.reconnected'
    return Response.json({ found: true, locale: 'en', markdown, docsConnectionEpoch })
  })
  await expect(api.docsGet(input, signal)).resolves.toBeUndefined()
})

it('does not request Docs without both negotiated support and packages.read', async () => {
  const fetcher = vi.fn<typeof fetch>()
  const docs = { features: ['packages.docs.v1'], docsConnectionEpoch: 'connection' }
  const input = { id: '@acme/plugin', expectedIntegrity: `sha256-${'a'.repeat(64)}`, locale: 'en' } as const
  for (const adminContext of [
    context,
    { ...context, features: docs.features },
    { ...context, docsConnectionEpoch: docs.docsConnectionEpoch },
    { ...context, ...docs, permissions: [] },
  ]) {
    await expect(new PluginAdminApi(adminContext, fetcher).docsGet(input)).resolves.toBeUndefined()
  }
  expect(fetcher).not.toHaveBeenCalled()
})

it('sends a revocation DTO through the fixed BFF route with its immutable CAS baselines', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ operationId: 'op-untrust', profile: 'local-dev' }), { status: 200 }),
    )
  const api = new PluginAdminApi(context, fetcher)
  const integrity = `sha256-${'a'.repeat(64)}`
  const capabilityHash = 'b'.repeat(64)

  await api.untrust('acme/plugin', integrity, capabilityHash)

  const [url, init] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('/admin/plugins/api/untrust')
  expect(JSON.parse(String(init?.body))).toMatchObject({
    profile: 'local-dev',
    clientId: 'web-client',
    id: 'acme/plugin',
    expectedIntegrity: integrity,
    capabilityHash,
  })
})

it('calls a stored fetch without rebinding its browser receiver to the API facade', async () => {
  let receiver: unknown = 'not-called'
  const fetcher = function (this: unknown): Promise<Response> {
    receiver = this
    return Promise.resolve(new Response(JSON.stringify({ packages: [] }), { status: 200 }))
  } as typeof fetch
  const api = new PluginAdminApi(context, fetcher)

  await api.list()

  expect(receiver).toBeUndefined()
  const configFetcher = function (this: unknown): Promise<Response> {
    receiver = this
    return Promise.resolve(Response.json({ revision: 'r1', entries: [], audit: [] }))
  } as typeof fetch
  await new PluginConfigApi(context, configFetcher).get('fixture/plugin')
  expect(receiver).toBeUndefined()
  receiver = 'not-called'
  const agentFetcher = function (this: unknown): Promise<Response> {
    receiver = this
    return Promise.resolve(Response.json({ state: 'unknown' }))
  } as typeof fetch
  await new PluginAdminApi(context, agentFetcher).readAgent('op-1')
  expect(receiver).toBeUndefined()
})

it('reads validated same-origin Surface links from the admin BFF', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      surfaces: [{ packageId: 'agnes/demo-surface', surfaceId: 'demo', mount: '/demo' }],
    }),
  )
  const api = new PluginAdminApi(context, fetcher)

  await expect(api.surfaceLinks()).resolves.toEqual({
    surfaces: [{ packageId: 'agnes/demo-surface', surfaceId: 'demo', mount: '/demo' }],
  })
  expect(fetcher).toHaveBeenCalledWith('/admin/plugins/api/surfaces', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })

  fetcher.mockResolvedValueOnce(
    Response.json({
      surfaces: [{ packageId: 'agnes/demo-surface', surfaceId: 'demo', mount: 'https://evil.example' }],
    }),
  )
  await expect(api.surfaceLinks()).rejects.toMatchObject({
    details: { code: 'ADMIN_RESPONSE_INVALID' },
  })
})

it('keeps a read-only recovery context available when inventory reads need separate recovery', async () => {
  const recovery = { ...context, readOnly: true }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(recovery), { status: 200 }))

  await expect(PluginAdminApi.context(fetcher)).resolves.toEqual(recovery)
  expect(fetcher).toHaveBeenCalledWith('/admin/plugins/api/context', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'X-Agnes-Package-Docs': '1' },
  })
})

it('joins concurrent context probes but checks authority again on the next request', async () => {
  const validContext = { ...context, authScope: `auth.${'a'.repeat(32)}` }
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(validContext))
  const [first, second] = await Promise.all([
    PluginAdminApi.context(fetcher),
    PluginAdminApi.context(fetcher),
  ])
  expect(first).toEqual(second)
  expect(first).not.toBe(second)
  expect(fetcher).toHaveBeenCalledTimes(1)
  await PluginAdminApi.context(fetcher)
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('coalesces overlapping overview reads without caching authority and rejects invalid inventory', async () => {
  const validContext = { ...context, authScope: `auth.${'a'.repeat(32)}` }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => Response.json({ context: validContext, inventory: { packages: [] } }))
  const [first, second] = await Promise.all([
    PluginAdminApi.overview(fetcher),
    PluginAdminApi.overview(fetcher),
  ])
  expect(first).toEqual(second)
  expect(first).not.toBe(second)
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(fetcher).toHaveBeenCalledWith('/admin/plugins/api/overview', {
    method: 'GET',
    credentials: 'same-origin',
    headers: { Accept: 'application/json', 'X-Agnes-Package-Docs': '1', 'x-agnes-additive-ui': '1' },
  })
  await PluginAdminApi.overview(fetcher)
  expect(fetcher).toHaveBeenCalledTimes(2)
  fetcher.mockImplementation(async () =>
    Response.json({ context: validContext, inventory: { packages: [], secret: 'leak' } }),
  )
  await expect(PluginAdminApi.overview(fetcher)).rejects.toMatchObject({
    details: { code: 'ADMIN_RESPONSE_INVALID' },
  })
})

it('accepts a legacy context but treats every optional hot-update feature as unsupported', async () => {
  const legacy = {
    profile: context.profile,
    clientId: context.clientId,
    permissions: [...context.permissions],
    readOnly: false,
  }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify(legacy), { status: 200 }))

  const resolved = await PluginAdminApi.context(fetcher)

  expect(resolved).toEqual(legacy)
  expect(hasFeature(resolved, ADMIN_FEATURES.compositeActivation)).toBe(false)
  expect(hasFeature(resolved, ADMIN_FEATURES.rollbackTarget)).toBe(false)
  expect(hasFeature(resolved, ADMIN_FEATURES.operationControl)).toBe(false)
})

it('uses the public BFF error contract instead of raw backend prose', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({ error: { code: 'E_PACKAGE_BLOCKED', message: '部署引用仍在使用此插件。' } }),
      {
        status: 409,
      },
    ),
  )
  const api = new PluginAdminApi(context, fetcher)

  await expect(api.remove('acme/plugin')).rejects.toMatchObject<Partial<AdminApiError>>({
    name: 'AdminApiError',
    details: {
      code: 'E_PACKAGE_BLOCKED',
      message:
        'Plugin publication was refused by trust or capability policy. Review the candidate, declared capabilities and publication approval.',
    },
  })
})

it('forwards the atomic activation binding for update and rollback', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(() =>
    Promise.resolve(
      new Response(JSON.stringify({ operationId: 'op-composite', profile: 'local-dev' }), {
        status: 200,
      }),
    ),
  )
  const api = new PluginAdminApi(context, fetcher)
  const oldIntegrity = `sha256-${'a'.repeat(64)}`
  const targetIntegrity = `sha256-${'b'.repeat(64)}`
  const activation = {
    expectedInstalledIntegrity: oldIntegrity,
    expectedActiveIntegrity: oldIntegrity,
    trust: { integrity: targetIntegrity, capabilityHash: 'c'.repeat(64) },
  }

  await api.update('acme/plugin', { type: 'npm', ref: 'npm:@acme/plugin@2.0.0' }, targetIntegrity, activation)
  await api.rollback('acme/plugin', targetIntegrity, activation)

  const bodies = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(bodies[0]).toMatchObject({ activation })
  expect(bodies[1]).toMatchObject({ expectedTargetIntegrity: targetIntegrity, activation })
})

it('reuses an auth-scope intent identity after an ambiguous network failure', async () => {
  const values = new Map<string, string>()
  const storage = {
    get length() {
      return values.size
    },
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  } as Storage
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage')
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage })
  sessionStorage.clear()
  const fetcher = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new TypeError('network unavailable'))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ operationId: 'op-recovered', profile: 'local-dev' }), { status: 200 }),
    )
  const api = new PluginAdminApi(context, fetcher)

  try {
    await expect(api.remove('acme/plugin')).rejects.toThrow('network unavailable')
    await expect(api.remove('acme/plugin')).resolves.toEqual({
      operationId: 'op-recovered',
      profile: 'local-dev',
    })

    const commands = fetcher.mock.calls.map(([, init]) => {
      const body = JSON.parse(String(init?.body)) as { commandId: string }
      return body.commandId
    })
    expect(commands[0]).toBe(commands[1])
    expect([...Array(sessionStorage.length)].map((_, index) => sessionStorage.key(index))).not.toEqual(
      expect.arrayContaining([expect.stringContaining('agnes-plugin-intent:auth.test-scope:local-dev')]),
    )
  } finally {
    if (previous) Object.defineProperty(globalThis, 'sessionStorage', previous)
    else Reflect.deleteProperty(globalThis, 'sessionStorage')
  }
})

it('rejects unknown context fields instead of widening the browser boundary', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ ...context, actor: 'browser' }), { status: 200 }))
  await expect(PluginAdminApi.context(fetcher)).rejects.toMatchObject({
    details: { code: 'ADMIN_CONTEXT_INVALID' },
  })
})

it('rejects unknown fields in successful BFF results', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ packages: [], secret: 'not-a-dto' }), { status: 200 }))
  const api = new PluginAdminApi(context, fetcher)
  await expect(api.list()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })
})

it('pinsInspect calls packages.pins.inspect and returns orphaned pins', async () => {
  const orphan = {
    pinId: 'pin-1',
    purpose: 'candidate',
    packageId: 'acme/plugin',
    version: '1.0.0',
    snapshotId: 'snap-1',
    operationId: 'op-1',
  }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ orphans: [orphan] }), { status: 200 }))
  const api = new PluginAdminApi(context, fetcher)

  const result = await api.pinsInspect()

  expect(fetcher).toHaveBeenCalledOnce()
  const [url, init] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('/admin/plugins/api/pins/inspect')
  expect(init?.method).toBe('POST')
  expect(JSON.parse(String(init?.body))).toEqual({ profile: 'local-dev' })
  expect(result).toEqual({ orphans: [orphan] })
})

it('pinsRelease calls packages.pins.release with clientId/commandId', async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ results: [{ pinId: 'pin-1', outcome: 'released' }] }), { status: 200 }),
    )
  const api = new PluginAdminApi(context, fetcher)

  const result = await api.pinsRelease(['pin-1'])

  expect(fetcher).toHaveBeenCalledOnce()
  const [url, init] = fetcher.mock.calls[0] ?? []
  expect(url).toBe('/admin/plugins/api/pins/release')
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>
  expect(body).toMatchObject({ profile: 'local-dev', clientId: 'web-client', pinIds: ['pin-1'] })
  expect(body.commandId).toEqual(expect.stringMatching(/^web-/))
  expect(result).toEqual({ results: [{ pinId: 'pin-1', outcome: 'released' }] })
})

it('treeList and treeApply use the plugins.tree BFF routes', async () => {
  const view = {
    actual: false,
    pending: true,
    desiredDigest: `sha256-${'a'.repeat(64)}`,
  }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 200 }))
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ desiredDigest: view.desiredDigest, pending: true }), { status: 200 }),
    )
  const api = new PluginAdminApi(context, fetcher)
  await expect(api.treeList()).resolves.toEqual(view)
  expect(String(fetcher.mock.calls[0]?.[0])).toBe('/admin/plugins/api/tree/list')
  await expect(
    api.treeApply({
      encoding: 'base64',
      canonicalBase64: 'Zg==',
      digest: view.desiredDigest,
      identity: {
        treeHash: 'b'.repeat(64),
        resourceRevision: 'c'.repeat(64),
        compositeRevision: 'd'.repeat(64),
      },
    }),
  ).resolves.toEqual({ desiredDigest: view.desiredDigest, pending: true })
  expect(String(fetcher.mock.calls[1]?.[0])).toBe('/admin/plugins/api/tree/apply')
})

it('validates catalogs and sends defaults through fixed same-origin GET/PUT routes', async () => {
  const loop = { id: 'loop', version: '1.0.0', sourcePackage: '@acme/loop', capabilities: ['resume'] }
  const snapshot = {
    revision: 1,
    defaults: { providers: { loop: { provider: loop.id, version: loop.version } } },
  }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ loops: [loop], ...snapshot }))
    .mockResolvedValueOnce(
      Response.json({
        modelAdapters: [
          {
            ...loop,
            wireApi: 'custom',
            capabilities: { imageInput: true, tools: true, streaming: true },
            models: [{ id: 'model' }],
          },
        ],
      }),
    )
    .mockResolvedValueOnce(Response.json({ ...snapshot, revision: 2 }))
  const api = new PluginAdminApi(context, fetcher)
  expect((await api.loops()).loops).toEqual([loop])
  expect((await api.modelAdapters()).modelAdapters[0]?.models).toEqual([{ id: 'model' }])
  await expect(api.saveDefaults(snapshot)).resolves.toEqual({ ...snapshot, revision: 2 })
  expect(fetcher.mock.calls.map(([path, init]) => [path, init?.method, init?.credentials])).toEqual([
    ['/admin/api/loops', 'GET', 'same-origin'],
    ['/admin/api/model-adapters', 'GET', 'same-origin'],
    ['/admin/api/defaults', 'PUT', 'same-origin'],
  ])
  expect(JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))).toEqual(snapshot)
  fetcher.mockResolvedValueOnce(Response.json({ loops: [{ ...loop, token: 'secret' }], ...snapshot }))
  await expect(api.loops()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })
  fetcher.mockResolvedValueOnce(
    Response.json({
      modelAdapters: [
        {
          ...loop,
          wireApi: 'custom',
          capabilities: { imageInput: true, tools: true, streaming: true },
          models: [null],
        },
      ],
    }),
  )
  await expect(api.modelAdapters()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })
  fetcher.mockResolvedValueOnce(
    Response.json({ error: { code: 'CONFIG_REVISION_CONFLICT', message: 'Reload.' } }, { status: 409 }),
  )
  await expect(api.saveDefaults(snapshot)).rejects.toMatchObject({
    details: { code: 'CONFIG_REVISION_CONFLICT' },
  })
})

it('reads publication reports and migrates a session through the scoped BFF contracts', async () => {
  const report = {
    publication: {
      operation: 'models',
      ok: false,
      recovery: 'retry-same-input',
      containers: [
        { compositionHash: 'reader', status: 'applied' },
        { compositionHash: 'writer', status: 'failed' },
      ],
    },
  }
  const migration = {
    previousGenerationId: '11111111-1111-4111-8111-111111111111',
    generationId: '22222222-2222-4222-8222-222222222222',
    changed: true,
  }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(report))
    .mockResolvedValueOnce(Response.json(migration))
    .mockResolvedValueOnce(Response.json({ publication: { ok: true } }))
  const api = new PluginAdminApi({ ...context, permissions: ['packages.read', 'packages.activate'] }, fetcher)
  await expect(api.publicationStatus()).resolves.toEqual(report)
  await expect(api.migrateSession('closed')).resolves.toEqual(migration)
  expect(fetcher.mock.calls[0]?.[0]).toBe('/admin/plugins/api/publication-status')
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ profile: 'local-dev' })
  expect(fetcher.mock.calls[1]?.[0]).toBe('/admin/plugins/api/sessions/migrate')
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({
    profile: 'local-dev',
    clientId: 'web-client',
    commandId: expect.any(String),
    sessionId: 'closed',
  })
  await expect(api.publicationStatus()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })
})

it('reads the background model usage of one plugin and refuses an invalid answer', async () => {
  const usage = {
    days: 30,
    models: [
      {
        route: 'gateway',
        model: 'chat-1',
        calls: 2,
        input: 10,
        output: 4,
        cacheRead: 0,
        cacheWrite: 0,
        usdMicros: 700,
        unpricedCalls: 1,
      },
    ],
  }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(usage))
    .mockResolvedValueOnce(Response.json({ days: 30, models: [{ route: 'gateway' }] }))
  const api = new PluginAdminApi({ ...context, permissions: ['packages.read'] }, fetcher)
  await expect(api.modelUsage('@acme/paa')).resolves.toEqual(usage)
  expect(fetcher.mock.calls[0]?.[0]).toBe('/admin/plugins/api/model-usage')
  expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({
    profile: 'local-dev',
    id: '@acme/paa',
  })
  await expect(api.modelUsage('@acme/paa')).rejects.toMatchObject({
    details: { code: 'ADMIN_RESPONSE_INVALID' },
  })
})

it('notifies the workbench only after validated default and bundle saves', async () => {
  const events = new EventTarget()
  const notified = vi.fn()
  events.addEventListener('agnes:session-configuration-changed', notified)
  vi.stubGlobal('window', events)
  const defaults = { revision: 1, defaults: {} }
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(defaults))
    .mockResolvedValueOnce(Response.json({ effect: 'restart-required' }))
    .mockResolvedValueOnce(Response.json({ invalid: true }))
    .mockResolvedValueOnce(Response.json({ effect: 'invalid' }))
  const api = new PluginAdminApi(context, fetcher)
  try {
    await api.saveDefaults(defaults)
    await api.saveBundles({ revision: 1, bundles: ['synthetic#bundle'] })
    expect(notified).toHaveBeenCalledTimes(2)
    await expect(api.saveDefaults(defaults)).rejects.toMatchObject({
      details: { code: 'ADMIN_RESPONSE_INVALID' },
    })
    await expect(api.saveBundles({ revision: 1, bundles: [] })).rejects.toMatchObject({
      details: { code: 'ADMIN_RESPONSE_INVALID' },
    })
    expect(notified).toHaveBeenCalledTimes(2)
  } finally {
    vi.unstubAllGlobals()
  }
})

it('deduplicates concurrent tree and candidate reads and releases failed reads for retry', async () => {
  let finish: ((response: Response) => void) | undefined
  const fetcher = vi.fn<typeof fetch>(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve
      }),
  )
  const api = new PluginAdminApi(context, fetcher)
  for (const read of [() => api.treeList(), () => api.candidatesList()]) {
    fetcher.mockClear()
    const first = read()
    const second = read()
    expect(second).toBe(first)
    expect(fetcher).toHaveBeenCalledTimes(1)
    finish?.(Response.json({ error: { code: 'UNAVAILABLE', message: 'unavailable' } }, { status: 503 }))
    await expect(first).rejects.toThrow()
    const retry = read()
    expect(fetcher).toHaveBeenCalledTimes(2)
    finish?.(Response.json({ error: { code: 'UNAVAILABLE' } }, { status: 503 }))
    await expect(retry).rejects.toThrow()
  }
})

it('resolves auxiliary defaults from explicit slots and the actual automatic fast model, rejecting invalid reads', async () => {
  const target = { route: 'synthetic', model: 'fast' }
  for (const [snapshot, expected] of [
    [
      { revision: 1, slots: {}, auto: { fast: { ...target, accountId: 'synthetic' } } },
      { fast: { ...target, accountId: 'synthetic' }, verifier: null },
    ],
    [
      { revision: 1, slots: { fast: null, verifier: target } },
      { fast: null, verifier: target },
    ],
  ]) {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(snapshot))
    expect(await loadAuxiliaryModelDefaults(fetcher)).toEqual(expected)
    expect(fetcher.mock.calls[0]?.[0]).toBe('/admin/api/model-slots')
  }
  for (const response of [
    Response.json({ slots: {} }),
    Response.json({ revision: 1, slots: { fast: { route: 'x' } } }),
    new Response('', { status: 503 }),
  ]) {
    await expect(loadAuxiliaryModelDefaults(async () => response)).rejects.toThrow()
  }
})

it('reads an agent start receipt through the same fixed launch facade', async () => {
  let body: unknown
  const fetcher: typeof fetch = async (url, init) => {
    expect(url).toBe('/api/agents/launch')
    body = JSON.parse(String(init?.body))
    return Response.json({ state: 'completed', sessionId: 'original-session' })
  }
  const api = new PluginAdminApi(context, fetcher)
  await expect(api.readAgent('original-operation')).resolves.toEqual({
    state: 'completed',
    sessionId: 'original-session',
  })
  expect(body).toEqual({ request: { action: 'read', operationId: 'original-operation' } })
})

it.each([
  { features: [], version: undefined },
  { features: ['packages.community-discovery.v1'], version: undefined },
  { features: ['packages.community-discovery.v1', 'packages.community-discovery.v2'], version: 2 },
  { features: ['packages.community-discovery.v2', 'packages.community-discovery.v3'], version: 3 },
  { features: ['packages.community-discovery.v3', 'packages.community-discovery.v4'], version: 4 },
])(
  'chooses the highest advertised community discovery version for $features',
  async ({ features, version }) => {
    const snapshot = {
      state: 'ready',
      lastSuccessAt: null,
      nextAttemptAt: null,
      error: null,
      totalReported: 0,
      items: [],
    }
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      if (version) {
        expect(body).toMatchObject({ communityVersion: version })
        expect(body).not.toHaveProperty('includeCommunity')
        return Response.json({ items: [], nextCursor: null, communityIndex: snapshot })
      }
      expect(body).not.toHaveProperty('communityVersion')
      expect(body.includeCommunity).toBe(features.length ? true : undefined)
      return Response.json({
        items: [],
        nextCursor: null,
        ...(features.length ? { community: snapshot } : {}),
      })
    })
    const api = new PluginAdminApi({ ...context, features }, fetcher)
    const page = await api.catalog()
    expect(page.community).toEqual(features.length ? snapshot : undefined)
    expect(page.communityVersion).toBe(version === 3 || version === 4 ? undefined : version)
  },
)

it('accepts an actual v2 downgrade, follows refreshed context, and refuses v3 data for a v2 request', async () => {
  const source: PackageSource = {
    type: 'git',
    ref: `git:https://github.com/acme/fixture.git#${'a'.repeat(40)}`,
  }
  const release = { version: '1.2.3', source }
  const row = { id: 'acme/fixture', fullName: 'acme/fixture', description: 'Fixture' }
  const base = {
    state: 'ready',
    lastSuccessAt: null,
    nextAttemptAt: null,
    error: null,
    totalReported: 1,
    items: [{ ...row, versions: [release] }],
  } satisfies NonNullable<PackageCatalogPage['communityIndex']>
  const latest: NonNullable<PackageCatalogPage['communityIndex']> = {
    ...base,
    items: [
      {
        ...row,
        versions: [
          {
            ...release,
            provides: ['tool', 'mcp'],
            publishTimestamp: 1_700_000_000,
            compatibility: { kind: 'declared-compatible', range: '>=1.2.0' },
          },
        ],
      },
    ],
  }
  let daemon: 2 | 3 | undefined = 3
  let request: unknown
  let ignoreOptIn = false
  let empty = false
  const fetcher: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/context'))
      return Response.json({
        ...context,
        features:
          daemon === 3
            ? ['packages.community-discovery.v2', 'packages.community-discovery.v3']
            : daemon === 2
              ? ['packages.community-discovery.v2']
              : [],
      })
    request = JSON.parse(String(init?.body))
    const asksV3 =
      request &&
      typeof request === 'object' &&
      'communityVersion' in request &&
      request.communityVersion === 3
    const projection = daemon === 3 && (ignoreOptIn || asksV3) ? latest : daemon ? base : undefined
    return Response.json({
      items: [],
      nextCursor: 'next',
      ...(projection
        ? { communityIndex: empty ? { ...projection, totalReported: 0, items: [] } : projection }
        : {}),
    })
  }
  const web = async () => new PluginAdminApi(await PluginAdminApi.context(fetcher), fetcher)
  const v3 = await web()
  await expect(v3.catalog('tools', 'cursor')).resolves.toEqual({
    items: [],
    nextCursor: 'next',
    community: latest,
    communityVersion: 3,
  })
  expect(request).toEqual({
    profile: 'local-dev',
    query: 'tools',
    cursor: 'cursor',
    limit: 50,
    communityVersion: 3,
  })

  daemon = 2
  await expect(v3.catalog()).resolves.toMatchObject({ community: base, communityVersion: 2 })
  expect(request).toHaveProperty('communityVersion', 3)
  empty = true
  await expect(v3.catalog()).resolves.toEqual({
    items: [],
    nextCursor: 'next',
    community: { ...base, totalReported: 0, items: [] },
  })
  empty = false
  const v2 = await web()
  await expect(v2.catalog()).resolves.toMatchObject({ community: base, communityVersion: 2 })
  expect(request).toHaveProperty('communityVersion', 2)

  daemon = undefined
  await expect(v3.catalog()).resolves.toEqual({ items: [], nextCursor: 'next' })
  daemon = 3
  await expect(v2.catalog()).resolves.toMatchObject({ community: base, communityVersion: 2 })
  const upgraded = await web()
  await expect(upgraded.catalog()).resolves.toMatchObject({ community: latest, communityVersion: 3 })
  ignoreOptIn = true
  await expect(v2.catalog()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })
})

it('refreshes the community catalog through catalog/refresh with v3/v2 negotiation and strict validation', async () => {
  const source: PackageSource = {
    type: 'git',
    ref: `git:https://github.com/acme/fixture.git#${'b'.repeat(40)}`,
  }
  const release = { version: '2.0.0', source }
  const row = { id: 'acme/fixture', fullName: 'acme/fixture', description: 'Fixture' }
  const v2Snapshot = {
    state: 'ready',
    lastSuccessAt: '2026-12-23T00:00:00.000Z',
    nextAttemptAt: null,
    error: null,
    totalReported: 1,
    items: [{ ...row, versions: [release] }],
  } satisfies NonNullable<PackageCatalogPage['communityIndex']>
  const v3Snapshot: NonNullable<PackageCatalogPage['communityIndex']> = {
    ...v2Snapshot,
    items: [
      {
        ...row,
        versions: [
          {
            ...release,
            provides: ['tool'],
            publishTimestamp: 1_700_000_000,
            compatibility: { kind: 'declared-compatible', range: '>=1.0.0' },
          },
        ],
      },
    ],
  }

  let responseBody: unknown = { items: [], nextCursor: null, communityIndex: v3Snapshot }
  const calls: Array<{ url: string; body: unknown }> = []
  const fetcher: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return Response.json(responseBody)
  }

  const v3Api = new PluginAdminApi(
    {
      ...context,
      features: [
        'packages.community-discovery.v2',
        'packages.community-discovery.v3',
        ADMIN_FEATURES.communityRefresh,
      ],
    },
    fetcher,
  )
  await expect(v3Api.refreshCatalog()).resolves.toEqual({
    items: [],
    nextCursor: null,
    community: v3Snapshot,
    communityVersion: 3,
  })
  expect(calls.at(-1)).toEqual({
    url: '/admin/plugins/api/catalog/refresh',
    body: { profile: 'local-dev', communityVersion: 3 },
  })

  responseBody = { items: [], nextCursor: null, communityIndex: v2Snapshot }
  await expect(v3Api.refreshCatalog()).resolves.toMatchObject({
    community: v2Snapshot,
    communityVersion: 2,
  })

  const v2Api = new PluginAdminApi(
    {
      ...context,
      features: ['packages.community-discovery.v2', ADMIN_FEATURES.communityRefresh],
    },
    fetcher,
  )
  await expect(v2Api.refreshCatalog()).resolves.toMatchObject({
    community: v2Snapshot,
    communityVersion: 2,
  })
  expect(calls.at(-1)).toEqual({
    url: '/admin/plugins/api/catalog/refresh',
    body: { profile: 'local-dev', communityVersion: 2 },
  })

  responseBody = { items: [], nextCursor: null, communityIndex: v3Snapshot }
  await expect(v2Api.refreshCatalog()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })

  const v4Api = new PluginAdminApi(
    { ...context, features: ['packages.community-discovery.v4', ADMIN_FEATURES.communityRefresh] },
    fetcher,
  )
  for (const items of [[], [row]]) {
    const snapshot = { ...v3Snapshot, items, featured: ['official:@example/host'] }
    responseBody = { items: [], nextCursor: null, communityIndex: snapshot }
    await expect(v3Api.catalog()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })
    await expect(v3Api.refreshCatalog()).rejects.toMatchObject({
      details: { code: 'ADMIN_RESPONSE_INVALID' },
    })
    await expect(v4Api.catalog()).resolves.toMatchObject({ community: snapshot })
  }

  responseBody = { items: [], nextCursor: null, communityIndex: { state: 'ready', unexpected: true } }
  await expect(v3Api.refreshCatalog()).rejects.toMatchObject({ details: { code: 'ADMIN_RESPONSE_INVALID' } })

  const bareApi = new PluginAdminApi({ ...context, features: [ADMIN_FEATURES.communityRefresh] }, fetcher)
  responseBody = { items: [], nextCursor: null }
  await expect(bareApi.refreshCatalog()).resolves.toEqual({ items: [], nextCursor: null })
  expect(calls.at(-1)).toEqual({
    url: '/admin/plugins/api/catalog/refresh',
    body: { profile: 'local-dev' },
  })
})
