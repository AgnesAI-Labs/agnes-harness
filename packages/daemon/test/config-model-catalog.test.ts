import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeModel, ScriptedProvider } from '@agnes/ai/testkit'
import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { registerConfiguration } from '@agnes/daemon-rpc/local/methods/config'
import { createConfigurationService, readConfigurationProfileInputs } from '@agnes/host'
import { createTestHost } from '@agnes/host/testkit'
import type { ConfigSnapshot } from '@agnes/protocol'
import { createClient } from '@agnes/sdk'
import { accountDefaultModel, resolveNewSessionSelection } from '@agnes/sdk/composer-selection'
import { createPrivateDirectorySync } from '@agnes/system-node'
import { expect, it } from 'vitest'
import { createLocalEndpoint } from '../src/local/index.js'
import { configurationApplication } from '../src/supervisor/configuration.js'

it('refreshes the composer RPC catalog after account changes following a bundle install', async () => {
  const fixtureRoot = await mkdtemp(join(tmpdir(), 'agnes-config-catalog-'))
  const home = join(fixtureRoot, 'home')
  createPrivateDirectorySync(home)
  let offered = ['deepseek-flash', 'deepseek-v4-pro']
  const server = createServer((_request, response) => {
    response.setHeader('content-type', 'application/json')
    response.end(JSON.stringify({ data: offered.map((id) => ({ id })) }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fixture did not bind')
  const inputs = await readConfigurationProfileInputs({
    home,
    workspaceRoot: home,
    profile: 'local-dev',
    agnesVersion: '0.0.0',
    demoFallback: true,
  })
  const { host } = await createTestHost({
    dataDir: join(home, 'data'),
    profileInputs: { user: { ...inputs.user, name: 'local-dev' } },
  })
  const initial = host.profile
  const service = createConfigurationService({ home, profile: 'local-dev' })
  let rejectSaveActivation = true
  const application = await configurationApplication({
    profile: initial,
    service,
    reloadProfile: async () => {
      const input = await service.profileInput()
      return {
        ...initial,
        hash: 'desired',
        provider: { ...initial.provider, ...input.provider },
        adapters: { ...initial.adapters, ...input.adapters },
        // These are the fields the real boot reader adds after an installed bundle enters inventory.
        composition: {},
        compositionSources: {},
        bundleCatalog: {},
        bundlePresets: {},
        adminBundles: [],
      }
    },
    activate: async (profile) => {
      if (rejectSaveActivation) {
        rejectSaveActivation = false
        throw Error('injected activation failure')
      }
      await host.applyModelProfile(profile)
    },
  })
  const endpoint = new LocalEndpoint({ clock: Date.now, principalId: 'local-test' })
  endpoint.register('initialize', async () => {
    endpoint.conn.initialized = true
    endpoint.conn.authKind = 'local'
    endpoint.conn.credentialKind = 'local'
    return { protocolVersion: 1, agentCapabilities: {}, _meta: { agnes: { agnesVersion: '0.0.0' } } }
  })
  registerConfiguration(endpoint, service, application.apply, application.present)
  const config = createClient({ transport: { kind: 'inproc', endpoint } })
  const projection = createClient({ transport: { kind: 'inproc', endpoint: createLocalEndpoint(host) } })
  const catalog = async () => (await projection.apis()).profile.models ?? []
  const assertSelection = async (saved: ConfigSnapshot, route: string, id: string) => {
    expect(saved.effect).toBe('new-sessions')
    const models = await catalog()
    const accountDefault = accountDefaultModel(models, saved.provider)
    expect(
      resolveNewSessionSelection({
        remembered: { model: { route: 'demo', id: 'demo-model' } },
        models,
        ...(accountDefault ? { accountDefault } : {}),
      }).model,
    ).toMatchObject({ route, id })
    const session = await host.createSession({
      cwd: join(home, 'data'),
      key: `new-default-${saved.revision}-${saved.executionRevision}`,
    })
    try {
      expect(session.preset.model.route.primary).toBe(route)
      expect(session.preset.model.id.primary).toBe(id)
    } finally {
      await session.close()
    }
  }
  try {
    expect((await catalog()).map((model) => model.id)).toEqual(['demo-model'])
    const work = await config.config.save({
      accountId: 'work',
      providerId: 'deepseek',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'test-key',
      model: 'deepseek-flash',
      expectedRevision: 0,
      makeDefault: true,
    })
    expect(work.effect).toBe('restart-required')
    expect(await config.config.test({ providerId: 'deepseek', accountId: 'work' })).toMatchObject({
      catalogueEffect: 'new-sessions',
    })
    await assertSelection(await config.config.get(), 'account-work', 'deepseek-flash')
    expect((await catalog()).map((model) => model.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    offered = ['deepseek-flash', 'replacement']
    await config.config.test({ providerId: 'deepseek', accountId: 'work' })
    expect((await catalog()).map((model) => model.id)).toEqual(offered)
    const updated = await config.config.get()
    expect(updated.executionRevision).toBeGreaterThan(work.executionRevision!)
    await assertSelection(updated, 'account-work', 'deepseek-flash')
    offered = ['deepseek-flash', 'deepseek-v4-pro']
    const personal = await config.config.save({
      accountId: 'personal',
      providerId: 'deepseek',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'test-key',
      model: 'deepseek-v4-pro',
      expectedRevision: 1,
      makeDefault: true,
    })
    await assertSelection(personal, 'account-personal', 'deepseek-v4-pro')
    expect(new Set((await catalog()).map((model) => model.route))).toEqual(
      new Set(['account-personal', 'account-work']),
    )
    const disabled = await config.config.account({
      accountId: 'work',
      action: 'disable',
      expectedRevision: 2,
    })
    expect(disabled.effect).toBe('new-sessions')
    expect(new Set((await catalog()).map((model) => model.route))).toEqual(new Set(['account-personal']))
    const enabled = await config.config.account({ accountId: 'work', action: 'enable', expectedRevision: 3 })
    expect(enabled.effect).toBe('new-sessions')
    expect(new Set((await catalog()).map((model) => model.route))).toEqual(
      new Set(['account-personal', 'account-work']),
    )
    const changed = await config.config.save({
      accountId: 'work',
      providerId: 'deepseek',
      model: 'deepseek-v4-pro',
      expectedRevision: 4,
      makeDefault: true,
      label: 'Work renamed',
    })
    await assertSelection(changed, 'account-work', 'deepseek-v4-pro')
    expect((await config.config.get()).accounts?.find((account) => account.accountId === 'work')?.label).toBe(
      'Work renamed',
    )
    const removed = await config.config.account({
      accountId: 'personal',
      action: 'remove',
      expectedRevision: 5,
    })
    expect(removed.effect).toBe('new-sessions')
    expect(new Set((await catalog()).map((model) => model.route))).toEqual(new Set(['account-work']))
    await config.config.account({ accountId: 'work', action: 'remove', expectedRevision: 6 })
    expect(await catalog()).toEqual([])
  } finally {
    await Promise.all([config.close(), projection.close()])
    await host.close()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(fixtureRoot, { recursive: true, force: true })
  }
})

it('publishes media availability to new and open sessions after account and slot saves', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agnes-media-availability-'))
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [
      [
        { type: 'text_delta', delta: 'Done' },
        { type: 'done', reason: 'stop' },
      ],
    ],
  })
  const { host } = await createTestHost({
    dataDir: home,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    provider,
    disableSessionTitle: true,
  })
  const service = createConfigurationService({
    home,
    profile: host.profile.name,
    request: async () => Response.json({ data: [{ id: 'chat' }, { id: 'relay-img' }, { id: 'relay-vid' }] }),
  })
  const endpoint = new LocalEndpoint({ clock: Date.now, principalId: 'local-test' })
  endpoint.conn.initialized = true
  endpoint.conn.authKind = 'local'
  endpoint.conn.credentialKind = 'local'
  let failActivation = false
  const application = await configurationApplication({
    service,
    profile: host.profile,
    // The chat route stays unchanged while the independent media configuration changes.
    reloadProfile: async () => host.profile,
    activate: async (profile) => {
      if (failActivation) throw new Error('activation unavailable')
      await host.applyModelProfile(profile)
    },
  })
  registerConfiguration(endpoint, service, application.apply, application.present)
  const request = (method: string, params: unknown) =>
    endpoint.handle({
      jsonrpc: '2.0',
      id: 1,
      method: `_agnes/v1/config.${method}`,
      params,
    })
  const save = async (method: string, params: unknown) => {
    const response = await request(method, params)
    expect(response).not.toHaveProperty('error')
    expect(response).toHaveProperty('result')
    expect(application.present(await service.get()).effect).toBe('new-sessions')
  }
  try {
    const existing = await host.createSession({ cwd: home })
    const offered = async (session: typeof existing) => {
      await session.enqueue('next-turn', {
        content: [{ type: 'text', text: 'hello' }],
        actor: session.d.actor,
      })
      const index = provider.calls.length
      await session.run({ until: 'idle', signal: new AbortController().signal })
      return provider.calls[index]?.tools
        .map((tool) => tool.name)
        .filter((name) => name.startsWith('generate_'))
    }
    expect(await offered(existing)).toEqual([])
    await save('save', {
      providerId: 'openai-compatible',
      accountId: 'media',
      baseUrl: 'https://media.example/v1',
      apiKey: 'synthetic-key',
      model: 'chat',
      models: [
        { id: 'chat', name: 'Chat' },
        {
          id: 'relay-img',
          name: 'Image',
          contextWindow: 128000,
          maxTokens: 8192,
          mediaCapabilities: ['image'],
          mediaWire: 'openai-images',
        },
        {
          id: 'relay-vid',
          name: 'Video',
          contextWindow: 128000,
          maxTokens: 8192,
          mediaCapabilities: ['video'],
          mediaWire: 'openai-videos',
        },
      ],
    })
    expect(await offered(existing)).toEqual(['generate_image', 'generate_video'])
    const fresh = await host.createSession({ cwd: home, key: 'after-media-save' })
    expect(await offered(fresh)).toEqual(['generate_image', 'generate_video'])
    const frozen = fresh.freshTurn().snapshot
    await save('modelSlots.save', { revision: 1, slots: { image: null } })
    expect(await offered(existing)).toEqual(['generate_video'])
    expect(frozen.byName.has('generate_image')).toBe(true)
    expect(fresh.currentTools().resolve('generate_image')).toBeUndefined()
    expect(
      fresh
        .currentTools()
        .list()
        .map((tool) => tool.name),
    ).not.toContain('generate_image')
    expect(
      host
        .sessionCapabilities?.(fresh.key)
        .tools.some((tool) => tool.id === 'generate_image' && tool.enabled),
    ).toBe(false)
    await save('modelSlots.save', { revision: 2, slots: { video: null } })
    expect(await offered(fresh)).toEqual(['generate_image'])
    failActivation = true
    const pending = await request('modelSlots.save', { revision: 3, slots: {} })
    expect(pending).toMatchObject({ error: { data: { reason: 'CONFIG_APPLY_PENDING' } } })
    expect(await request('get', {})).toMatchObject({ result: { effect: 'restart-required' } })
    expect(await offered(fresh)).toEqual(['generate_image'])
    const retry = await service.modelSlots()
    expect(retry).toMatchObject({ revision: 4, slots: {} })
    failActivation = false
    await save('modelSlots.save', retry)
    expect(await offered(fresh)).toEqual(['generate_image', 'generate_video'])
    // A no-op or a verifier-only write should not put healthy media settings into restart-required.
    failActivation = true
    await save('modelSlots.save', { revision: 5, slots: {} })
    await save('modelSlots.save', { revision: 6, slots: { verifier: null } })
    failActivation = false
    expect(await offered(existing)).toEqual(['generate_image', 'generate_video'])
    await save('account', { accountId: 'media', action: 'remove', expectedRevision: 7 })
    expect(await offered(fresh)).toEqual([])
    expect(await offered(existing)).toEqual([])
  } finally {
    await endpoint.close()
    await host.close()
    await rm(home, { recursive: true, force: true })
  }
})
