import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@agnes/ai/testkit'
import { createConfigurationService } from '@agnes/host-infrastructure'
import { buildRuntimeTarget } from '@agnes/plugin-runtime/host'
import { expect, it } from 'vitest'
import { createTestHost } from '../testkit/index.js'

it('publishes a new catalogue to existing sessions and keeps the old runtime after candidate failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-model-update-'))
  let failOnBuild = 0
  const { host } = await createTestHost({
    dataDir: root,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    disableSessionTitle: true,
    provider: (profile) => {
      if (failOnBuild && --failOnBuild === 0) throw new Error('second generation rejected provider')
      return new ScriptedProvider({
        models: profile.provider.routes?.flatMap((r) => r.models ?? []) ?? [],
        scripts: [],
      })
    },
  })
  try {
    const session = await host.createSession({ cwd: root })
    const next = structuredClone(host.profile)
    const route = next.provider.routes?.find((row) => row.route === 'gw')
    const first = route?.models?.[0]
    if (!route || !first) throw new Error('fixture model missing')
    route.models = [...(route.models ?? []), { ...first, id: 'hot-model', name: 'hot-model' }]
    await host.applyModelProfile(next)
    host.validateModelSwitch({ slot: 'primary', route: route.route, model: 'hot-model' })
    await session.setModel({ slot: 'primary', route: route.route, model: 'hot-model' })
    expect(session.preset.model.id.primary).toBe('hot-model')
    const configuration = createConfigurationService({ home: root, profile: host.profile.name })
    await configuration.save({
      providerId: 'openai-compatible',
      accountId: 'media',
      apiKey: 'synthetic-key',
      baseUrl: 'https://media.example/v1',
      model: 'relay',
      models: [{ id: 'relay', name: 'Relay', mediaCapabilities: ['image'] }],
    })
    const before = host.provider
    const invalid = structuredClone(next)
    const invalidModels = invalid.provider.routes?.[0]?.models
    if (!invalidModels) throw new Error('fixture catalogue missing')
    invalidModels.push({
      ...first,
      id: 'broken',
      contract_id: 'missing-contract',
    })
    await expect(host.applyModelProfile(invalid)).rejects.toThrow()
    expect(host.provider).toBe(before)
    expect(session.currentTools().resolve('generate_image')).toBeUndefined()
    expect(host.provider.models().some((model) => model.id === 'broken')).toBe(false)
    await expect(host.applyModelProfile({ ...next, dataDir: join(root, 'other') })).rejects.toThrow(
      'non-model configuration',
    )
    expect(host.provider).toBe(before)
    await host.applyModelProfile(next)
    expect(host.provider.models().some((model) => model.id === 'hot-model')).toBe(true)
    expect(session.currentTools().resolve('generate_image')).toBeDefined()
    const target = host.runtimeTargetSnapshot?.()
    if (!target) throw new Error('fixture runtime target missing')
    await host.applyRuntimeTarget(
      buildRuntimeTarget({
        rows: target.tree.rows.filter((row) => row.id !== 'ext:agnes/tools-web'),
        resources: target.resource.resources,
        resourceRevision: 'f'.repeat(64),
        compositeRevision: 'f'.repeat(64),
      }),
    )
    const fresh = await host.createSession({ cwd: root, key: 'after-model-configuration' })
    await fresh.setModel({ slot: 'primary', route: route.route, model: 'hot-model' })
    const generationId = fresh.pluginGenerationId
    const broadcast = structuredClone(next)
    const liveRoute = broadcast.provider.routes?.find((row) => row.route === route.route)
    if (!liveRoute) throw new Error('fixture live route missing')
    liveRoute.baseUrl = 'https://live.example/v1'
    liveRoute.models = [
      ...(liveRoute.models ?? []),
      { ...first, id: 'after-fork', name: 'after-fork', baseUrl: liveRoute.baseUrl },
    ]
    expect(fresh.currentTools().resolve('generate_image')).toBeDefined()
    await configuration.saveModelSlots({ revision: 1, slots: { image: null } })
    expect(session.pluginGenerationId).not.toBe(generationId)
    const images = () => [session, fresh].map((s) => s.freshTurn().snapshot.byName.has('generate_image'))
    failOnBuild = 2
    await expect(host.applyModelProfile(broadcast)).rejects.toThrow('second generation rejected provider')
    expect(images()).toEqual([true, true])
    await host.applyModelProfile(broadcast)
    expect(images()).toEqual([false, false])
    await configuration.saveModelSlots({ revision: 2, slots: {} })
    failOnBuild = 2
    await expect(host.applyModelProfile(broadcast)).rejects.toThrow('second generation rejected provider')
    expect(images()).toEqual([false, false])
    for (const current of [fresh, session]) {
      expect(current.currentTools().resolve('generate_image')).toBeUndefined()
    }
    await session.setModel({ slot: 'primary', route: route.route, model: 'after-fork' })
    await fresh.setModel({ slot: 'primary', route: route.route, model: 'after-fork' })
    expect(session.preset.model.id.primary).toBe('after-fork')
    expect(session.d.provider.models().find((model) => model.id === 'after-fork')?.baseUrl).toBe(
      'https://live.example/v1',
    )
    expect(fresh.pluginGenerationId).toBe(generationId)
    await fresh.close()
    await host.close()
    const { adapters: _selectedAdapters, ...providerInput } = broadcast.provider
    const cold = await createTestHost({
      dataDir: root,
      packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
      disableSessionTitle: true,
      profileInputs: {
        user: {
          name: next.name,
          provider: {
            ...providerInput,
            routes: (broadcast.provider.routes ?? []).filter((row) => row.route !== 'demo'),
          },
          adapters: next.adapters,
        },
      },
      provider: (profile) =>
        new ScriptedProvider({
          models: profile.provider.routes?.flatMap((r) => r.models ?? []) ?? [],
          scripts: [],
        }),
    })
    try {
      const resumed = await cold.host.createSession({ cwd: root, key: fresh.key })
      expect(resumed.pluginGenerationId).toBe(generationId)
      await resumed.setModel({ slot: 'primary', route: route.route, model: 'hot-model' })
      expect(resumed.preset.model.id.primary).toBe('hot-model')
      const historical = await cold.host.createSession({ cwd: root, key: session.key })
      expect(historical.pluginGenerationId).toBe(session.pluginGenerationId)
      await historical.setModel({ slot: 'primary', route: route.route, model: 'after-fork' })
      expect(historical.d.provider.models().find((model) => model.id === 'after-fork')?.baseUrl).toBe(
        'https://live.example/v1',
      )
    } finally {
      await cold.host.close()
    }
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('isolates custom media capability failures at startup and during refresh', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-media-probes-'))
  const failing = new Set(['image'])
  const { host } = await createTestHost({
    dataDir: root,
    packageDirs: { '@agnes/base': fileURLToPath(new URL('../../base', import.meta.url)) },
    disableSessionTitle: true,
    mediaProvider: {
      hasCapability(kind) {
        if (!failing.has(kind)) return Promise.resolve(true)
        if (kind === 'image') throw new Error('image probe failed')
        return Promise.reject(new Error('video probe failed'))
      },
      generateImage: async () => [],
      generateVideo: async () => {
        throw new Error('unexpected video generation')
      },
    },
  })
  try {
    const session = await host.createSession({ cwd: root })
    const offered = () => {
      const { byName } = session.freshTurn().snapshot
      return ['generate_image', 'generate_video'].filter((name) => byName.has(name))
    }
    expect.soft(offered()).toEqual(['generate_video'])
    failing.delete('image')
    failing.add('video')
    await host.applyModelProfile(host.profile)
    expect(offered()).toEqual(['generate_image'])
    failing.add('image')
    await host.refreshMediaCredentials?.()
    expect(offered()).toEqual([])
    failing.clear()
    await host.applyModelProfile(host.profile)
    expect(offered()).toEqual(['generate_image', 'generate_video'])
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('opens history with a removed selection and lets the user select an available model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agnes-model-restore-'))
  const { host } = await createTestHost({ dataDir: root, disableSessionTitle: true })
  try {
    const initial = structuredClone(host.profile)
    const next = structuredClone(initial)
    const route = next.provider.routes?.[0]
    const first = route?.models?.[0]
    if (!route?.models || !first) throw new Error('fixture model missing')
    route.models.push({ ...first, id: 'removed-model', name: 'removed-model' })
    await host.applyModelProfile(next)
    const session = await host.createSession({ cwd: root, key: 'removed-selection' })
    await session.setModel({ slot: 'primary', route: route.route, model: 'removed-model' })
    await session.close()
    await host.applyModelProfile(initial)
    const reopened = await host.createSession({ cwd: root, key: 'removed-selection' })
    expect(reopened.preset.model.id.primary).toBe('removed-model')
    expect(() =>
      host.validateModelSwitch({ slot: 'primary', route: route.route, model: 'removed-model' }),
    ).toThrow()
    await expect(
      reopened.setModel({ slot: 'primary', route: route.route, model: 'removed-model' }),
    ).rejects.toThrow()
    expect((await reopened.scan({ type: 'x/core/model-switch', limit: 20 })).length).toBe(1)
    await reopened.setModel({ slot: 'primary', route: route.route, model: first.id })
    expect(reopened.preset.model.id.primary).toBe(first.id)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
