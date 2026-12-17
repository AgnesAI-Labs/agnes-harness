import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getApiKeyProvider, getSubscriptionProvider } from '@agnes/ai'
import { afterEach, expect, it, vi } from 'vitest'
import { createConfigurationService } from '../src/configuration.js'

const roots: string[] = []
afterEach(async () => {
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true })
})
async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'account-editor-'))
  roots.push(home)
  const data: Record<string, unknown>[] = [
    { id: 'chat', context_window: 32000, max_output_tokens: 8192 },
    { id: 'other' },
  ]
  const open = () =>
    createConfigurationService({ home, profile: 'test', request: async () => Response.json({ data }) })
  return { open, data }
}
const compat = {
  providerId: 'openai-compatible',
  baseUrl: 'http://localhost/v1',
  accountId: 'gateway',
  model: 'chat',
}
const chat = { id: 'chat', name: 'My Chat', contextWindow: 32000, maxTokens: 4000 }
const mapping = { high: 'intensive', low: 'quick' }
const custom = { ...chat, thinkingEfforts: mapping, defaultSettings: { thinking: 'high' as const } }
const dynamic = { providerId: 'deepseek', accountId: 'dynamic', model: 'chat' }

it('projects the configured effort and preserves hidden legacy budgets on an ordinary edit', async () => {
  const { open } = await setup()
  await open().save({ ...compat, models: [{ ...chat, defaultSettings: { contextWindow: 24000 } }] })
  const result = await open().save({
    ...compat,
    modelSelection: ['chat'],
    models: [custom],
    expectedRevision: 1,
  })
  expect(result.accounts?.[0]?.models?.[0]?.defaultSettings).toEqual({
    thinking: 'high',
    contextWindow: 24000,
  })
  const reopened = open()
  expect((await reopened.profileInput()).provider?.routes?.[0]?.models?.[0]).toMatchObject({
    name: chat.name,
    reasoning: true,
    thinkingLevelMap: mapping,
    defaultSettings: { thinking: 'high', contextWindow: 24000 },
  })
  // Pre-editor clients may send the entire row returned by config.get back to config.save.
  const echo = (await reopened.get()).accounts?.[0]?.models ?? []
  await reopened.save({ ...compat, models: echo, label: 'Legacy client' })
  expect((await open().get()).accounts?.[0]?.models[0]?.thinkingEfforts).toEqual(mapping)
  await expect(
    reopened.save({ ...compat, models: [{ ...custom, thinkingEfforts: { high: 'changed' } }] }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await reopened.save({ ...compat, modelSelection: ['chat'], models: [{ ...chat, thinkingEfforts: false }] })
  expect((await open().profileInput()).provider?.routes?.[0]?.models?.[0]).toMatchObject({
    reasoning: false,
    defaultSettings: { contextWindow: 24000 },
  })
})
it('rejects conflicting limits, invalid defaults, mismatched selections and bound model removals atomically', async () => {
  const { open } = await setup()
  const service = open()
  await service.save({ ...compat, models: [chat, { id: 'other', name: 'Other' }] })
  await service.saveModelSlots({ revision: 1, slots: { fast: { route: 'account-gateway', model: 'other' } } })
  const before = await service.get()
  for (const model of [
    { ...chat, maxTokens: 50000 },
    { ...custom, defaultSettings: { thinking: 'max' as const } },
    { ...chat, thinkingEfforts: {} },
    { ...chat, mediaCapabilities: ['video' as const], mediaWire: 'openai-images' as const },
  ]) {
    await expect(
      service.save({
        ...compat,
        modelSelection: ['chat', 'other'],
        models: [model, { id: 'other', name: 'Other' }],
      }),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  }
  await expect(
    service.save({ ...compat, modelSelection: ['chat', 'other'], models: [chat] }),
  ).rejects.toThrow()
  for (const change of [{ modelSelection: ['chat'] }, { modelSelection: ['chat'], apiKey: 'rotated' }, {}]) {
    await expect(service.save({ ...compat, models: [chat], ...change })).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
  }
  expect(await open().get()).toEqual(before)
  const account = { providerId: 'deepseek', accountId: 'dynamic', model: 'chat' }
  await service.save({ ...account, apiKey: 'fixture', modelSelection: ['chat', 'other'] })
  const slots = { verifier: { route: 'account-dynamic', model: 'other' } }
  await service.saveModelSlots({ revision: 3, slots })
  await expect(
    service.save({ ...account, apiKey: 'rotated', modelSelection: ['chat'] }),
  ).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
  expect(await open().modelSlots()).toMatchObject({ revision: 4, slots })
  await service.save({ ...account, apiKey: 'rotated', modelSelection: ['chat', 'other'] })
})
it('updates only the preferences edited by a legacy catalogue client across reads and live routes', async () => {
  const { open, data } = await setup()
  data[0] = { ...data[0], input_modalities: ['text', 'image'] }
  const service = open()
  await service.save({
    ...dynamic,
    apiKey: 'fixture',
    modelSelection: ['chat'],
    models: [
      { ...custom, input: ['text', 'image'], mediaCapabilities: ['image'], mediaWire: 'openai-images' },
    ],
  })
  const legacy = { id: 'chat', name: 'chat', input: ['text' as const] }
  const saved = await service.save({
    ...dynamic,
    models: [{ ...legacy, mediaCapabilities: [] }],
    defaultSettings: { thinking: 'low' },
  })
  const cold = open()
  for (const models of [
    saved.accounts?.[0]?.models,
    (await cold.get()).accounts?.[0]?.models,
    (await cold.profileInput()).provider?.routes?.[0]?.models,
  ]) {
    expect(models).toMatchObject([{ name: chat.name, input: ['text'], defaultSettings: { thinking: 'low' } }])
    expect(models?.[0]?.mediaCapabilities).toBeUndefined()
    expect(models?.[0]?.mediaWire).toBeUndefined()
  }
  await cold.save({ ...dynamic, models: [{ ...legacy, inputUserOverride: false }] })
  expect((await open().get()).accounts?.[0]?.models).toMatchObject([
    { ...custom, input: ['text', 'image'], defaultSettings: { thinking: 'low' } },
  ])
})

it('restores catalogue inputs immediately and after reopening an edited model', async () => {
  const { open, data } = await setup()
  data[0] = { ...data[0], input_modalities: ['text', 'image'] }
  const service = open()
  const fields = { ...dynamic, modelSelection: ['chat'] }
  const model = { id: 'chat', name: 'Alias' }
  await service.save({
    ...fields,
    apiKey: 'fixture',
    models: [{ ...model, input: ['text'], inputUserOverride: true }],
  })
  const saved = await service.save({
    ...fields,
    ...unchanged,
    models: [{ ...model, inputUserOverride: false }],
  })
  for (const models of [
    saved.accounts?.[0]?.models,
    (await service.profileInput()).provider?.routes?.[0]?.models,
    (await open().get()).accounts?.[0]?.models,
  ]) {
    expect(models?.[0]).toMatchObject({ ...model, input: ['text', 'image'] })
    expect(models?.[0]).not.toHaveProperty('inputUserOverride', true)
  }
})

it('keeps explicit dynamic selections and preferences through refresh, restart and old client saves', async () => {
  const { open, data } = await setup()
  const service = open(),
    account = { providerId: 'deepseek', accountId: 'dynamic', model: 'chat' }
  await service.save({ ...account, apiKey: 'fixture', defaultSettings: { contextWindow: 24000 } })
  await service.save({ ...account, modelSelection: ['chat'], models: [custom] })
  expect((await open().get()).accounts?.[0]?.models[0]?.defaultSettings).toEqual({
    contextWindow: 24000,
    thinking: 'high',
  })
  data.push({ id: 'new-model' })
  const cold = open()
  expect((await cold.test({ ...account, previewOnly: true })).models.map((m) => m.id)).toEqual([
    'chat',
    'other',
    'new-model',
  ])
  await cold.test(account)
  expect((await cold.get()).accounts?.[0]?.models).toMatchObject([custom])
  await cold.save({ ...account, label: 'Updated' })
  expect((await open().profileInput()).provider?.routes?.[0]?.models).toMatchObject([
    { ...chat, reasoning: true, thinkingLevelMap: mapping },
  ])
  const reset = { id: 'chat', field: 'maxTokens' as const }
  await expect(
    cold.save({ ...account, modelSelection: ['chat'], modelLimitResets: [reset], models: [custom] }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  data[0] = { id: 'chat', context_window: 64000, max_output_tokens: 7200 }
  await cold.save({ ...account, modelSelection: ['chat'], modelLimitResets: [reset] })
  expect((await open().get()).accounts?.[0]?.models[0]).toMatchObject({
    contextWindow: 32000,
    maxTokens: 7200,
  })
  await expect(cold.save({ ...account, modelSelection: ['chat', 'invented'] })).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
})

it('drops only a hidden budget that no longer fits after a capacity edit', async () => {
  const { open, data } = await setup()
  data[0] = { ...data[0], thinking_level_map: mapping }
  const service = open()
  const defaults = { contextWindow: 24000, thinking: 'high' as const }
  await service.save({ ...dynamic, apiKey: 'fixture', defaultSettings: defaults })
  const resize = (contextWindow: number) =>
    service.save({
      ...dynamic,
      modelSelection: ['chat'],
      models: [{ id: 'chat', name: 'Chat', contextWindow }],
    })
  expect((await resize(28000)).accounts?.[0]?.models[0]?.defaultSettings).toEqual(defaults)
  await resize(16000)
  const cold = open()
  for (const model of [
    (await cold.get()).accounts?.[0]?.models[0],
    (await cold.profileInput()).provider?.routes?.[0]?.models?.[0],
  ]) {
    expect(model).toMatchObject({ contextWindow: 16000, maxTokens: 8192 })
    expect(model?.defaultSettings).toEqual({ thinking: 'high' })
  }
  expect((await resize(32000)).accounts?.[0]?.models[0]?.defaultSettings).toEqual({ thinking: 'high' })
})

it.each([
  [['contextWindow'], 128000, 4096],
  [['maxTokens'], 64000, 8192],
  [['contextWindow', 'maxTokens'], 128000, 8192],
] as const)(
  'restores automatic %j even for a catalogue matching legacy fallback limits',
  async (fields, contextWindow, maxTokens) => {
    const { open, data } = await setup()
    data[0] = { id: 'chat', context_window: 128000, max_output_tokens: 8192 }
    const service = open()
    const account = { ...dynamic, modelSelection: ['chat'] }
    await service.save({ ...account, apiKey: 'fixture' })
    await service.save({ ...account, models: [{ ...chat, contextWindow: 64000, maxTokens: 4096 }] })
    const saved = await service.save({
      ...account,
      modelLimitResets: fields.map((field) => ({ id: 'chat', field })),
    })
    const expected = { contextWindow, maxTokens }
    expect(saved.accounts?.[0]?.models[0]).toMatchObject(expected)
    expect((await open().get()).accounts?.[0]?.models[0]).toMatchObject(expected)
    expect((await open().profileInput()).provider?.routes?.[0]?.models?.[0]).toMatchObject(expected)
    data[0] = { id: 'chat', context_window: 160000, max_output_tokens: 12000 }
    expect((await open().get()).accounts?.[0]?.models[0]).toMatchObject({
      contextWindow: contextWindow === 64000 ? 64000 : 160000,
      maxTokens: maxTokens === 4096 ? 4096 : 12000,
    })
  },
)

it.each([true, false])(
  'clears automatic catalogue ceilings across restarts (previous override: %s)',
  async (customized) => {
    const { open, data } = await setup()
    data[0] = { id: 'chat', context_window: 128000, max_output_tokens: 8192 }
    const svc = open()
    await svc.save({ ...dynamic, apiKey: 'fixture' })
    const edit = { ...dynamic, ...unchanged, modelSelection: ['chat', 'other'] }
    if (customized) await svc.save({ ...edit, models: [{ ...chat, contextWindow: 64000, maxTokens: 4096 }] })
    await svc.save({
      ...edit,
      models: [],
      modelLimitResets: [
        { id: 'chat', field: 'contextWindow' },
        { id: 'chat', field: 'maxTokens' },
      ],
    })
    data[0] = { id: 'chat', context_window: 160000, max_output_tokens: 12000 }
    data.push({ id: 'new' })
    const expected = { contextWindow: 160000, maxTokens: 12000 }
    const models = (await open().get()).accounts?.[0]?.models
    expect(models?.[0]).toMatchObject(expected)
    expect(models?.map((m) => m.id)).toContain('new')
    expect((await open().profileInput()).provider?.routes?.[0]?.models?.[0]).toMatchObject(expected)
  },
)

it.each(['before', 'after'])(
  'restores an unavailable selection when it returns %s saving the account',
  async (when) => {
    const { open, data } = await setup()
    const service = open()
    const both = { ...dynamic, modelSelection: ['chat', 'other'] }
    const other = { id: 'other', name: 'My other model' }
    await service.save({ ...both, apiKey: 'fixture', models: [other] })
    data.pop()
    await service.test(dynamic)
    const visible = (await service.get()).accounts?.[0]?.models.map((m) => m.id) ?? []
    expect(visible).toEqual(['chat'])
    if (when === 'before') data.push({ id: 'other' })
    await service.save({ ...dynamic, modelSelection: visible, models: [], label: 'Renamed' })
    if (when === 'after') {
      expect((await open().profileInput()).provider?.routes?.[0]?.models?.map((m) => m.id)).toEqual(['chat'])
      data.push({ id: 'other' })
    }
    await service.test(dynamic)
    expect((await service.get()).accounts?.[0]?.models).toMatchObject([{ id: 'chat' }, other])
    const cold = open()
    expect((await cold.profileInput()).provider?.routes?.[0]?.models).toMatchObject([{ id: 'chat' }, other])
    // A visible row removed by the user stays removed even if the save probe no longer lists it.
    data.pop()
    await cold.save({ ...dynamic, modelSelection: ['chat'], models: [] })
    data.push({ id: 'other' })
    await cold.test(dynamic)
    expect((await cold.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat'])
    await cold.save(both)
    expect((await open().get()).accounts?.[0]?.models[1]?.name).toBe('other')
  },
)

it('previews explicit gateway mappings without changing existing choices or guessing capabilities', async () => {
  const { open, data } = await setup()
  data[0] = { id: 'chat', thinking_level_map: mapping }
  const service = open()
  const preview = await service.test({ ...compat, previewOnly: true })
  expect(preview.models[0]).toMatchObject({ reasoning: true, thinkingLevelMap: mapping })
  expect(preview.models[1]?.thinkingLevelMap).toBeUndefined()
  expect((await service.get()).revision).toBe(0)
  expect((await service.test(compat)).models[0]?.thinkingLevelMap).toBeUndefined()
  await service.save({ ...compat, modelSelection: ['chat'], models: [{ ...chat, thinkingEfforts: false }] })
  expect((await service.test({ ...compat, previewOnly: true })).models[0]?.thinkingEfforts).toBe(false)
  await expect(
    service.save({
      ...compat,
      modelSelection: ['chat'],
      models: [{ ...chat, defaultSettings: { contextWindow: 24000 } }],
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
})

it('retains static catalogue edits without admitting an unreviewed id', async () => {
  const { open, data } = await setup()
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('missing provider')
  const model = (await entry.createAdapter()).models(entry.route)[0]?.id
  if (!model) throw new Error('missing catalogue')
  data.push({ id: model })
  const account = { providerId: entry.id, model, accountId: 'reviewed', modelSelection: [model] }
  const row = { ...custom, id: model }
  await open().save({ ...account, apiKey: 'fixture', models: [row] })
  expect((await open().get()).accounts?.[0]?.models).toMatchObject([row])
  expect((await open().profileInput()).provider?.routes?.[0]?.models).toMatchObject([
    { id: model, name: row.name, maxTokens: 4000, thinkingLevelMap: mapping },
  ])
  await expect(open().save({ ...account, modelSelection: [model, 'chat'] })).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
})

const unchanged = { removedModelIds: [], preserveModelSelection: true as const }
const preview = { ...dynamic, previewOnly: true, includeRetainedModels: true } as const

it.each(['offline', 'partial'])('keeps static account edits local when the catalogue is %s', async (mode) => {
  const home = await mkdtemp(join(tmpdir(), 'account-static-'))
  roots.push(home)
  const entry = getApiKeyProvider('openai')
  if (!entry) throw new Error('Missing provider')
  const [first, second] = (await entry.createAdapter()).models(entry.route)
  if (!first || !second) throw new Error('Missing catalogue')
  const ids = [first.id, second.id]
  const request = vi.fn(async () => Response.json({ data: ids.map((id) => ({ id })) }))
  const open = () => createConfigurationService({ home, profile: 'test', request })
  const svc = open()
  const account = { providerId: entry.id, accountId: 'work', model: first.id }
  const patch = { ...custom, id: second.id }
  const before = await svc.save({ ...account, apiKey: 'fixture', modelSelection: ids, models: [patch] })
  request.mockClear()
  if (mode === 'offline') request.mockRejectedValue(new Error('offline'))
  else request.mockImplementation(async () => Response.json({ data: [{ id: first.id }] }))
  const edit = { ...account, ...unchanged, modelSelection: ids, models: [], label: 'Edited' }
  const renamed = await svc.save({ ...edit, expectedRevision: before.revision })
  expect(renamed.accounts?.[0]).toMatchObject({ label: 'Edited', models: before.accounts?.[0]?.models })
  const networkTimeouts = { requestMs: 90000 }
  const saved = await open().save({ ...edit, networkTimeouts, expectedRevision: renamed.revision })
  const cold = open()
  expect(await cold.get()).toEqual(saved)
  expect(saved.accounts?.[0]).toMatchObject({ networkTimeouts, models: before.accounts?.[0]?.models })
  expect(
    (await cold.profileInput()).provider?.routes?.[0]?.models?.find((m) => m.id === second.id),
  ).toMatchObject({
    name: patch.name,
    thinkingLevelMap: mapping,
  })
  expect(request).not.toHaveBeenCalled()
  await expect(cold.save({ ...edit, expectedRevision: before.revision })).rejects.toMatchObject({
    code: 'CONFIG_REVISION_CONFLICT',
  })
  for (const change of [
    { modelSelection: [first.id, 'invented'] },
    { modelSelection: [first.id, first.id] },
    { model: second.id },
    { modelSelection: [first.id], removedModelIds: [second.id] },
    { apiKey: 'changed' },
    { models: [{ id: second.id, name: 'Updated' }] },
    { modelLimitResets: [{ id: second.id, field: 'maxTokens' as const }] },
  ]) {
    await expect(cold.save({ ...edit, label: 'Another', ...change })).rejects.toMatchObject({
      code: expect.stringMatching(/^CONFIG_(INVALID_INPUT|MODEL_UNAVAILABLE|TEST_FAILED)$/),
    })
  }
  expect(await cold.get()).toEqual(saved)
})

it.each(['openai', 'anthropic'])(
  'restores the saved %s selection only on a matching preview',
  async (providerId) => {
    const { open, data } = await setup()
    const entry = getApiKeyProvider(providerId)
    if (!entry) throw new Error('Missing provider')
    const [first, second] = (await entry.createAdapter()).models(entry.route)
    if (!first || !second) throw new Error('Missing catalogue')
    const ids = [first.id, second.id]
    data.splice(0, data.length, ...ids.map((id) => ({ id })))
    const svc = open()
    const account = { providerId, accountId: 'work', model: first.id, apiKey: 'fixture' }
    await svc.save({ ...account, modelSelection: ids, models: [] })
    const request = { ...preview, ...account }
    expect((await svc.test(request)).retainedModels).toEqual([])
    expect(await svc.test({ ...account, previewOnly: true })).not.toHaveProperty('retainedModels')
    expect(await svc.test({ ...request, apiKey: 'changed' })).not.toHaveProperty('retainedModels')
    data.pop()
    expect((await svc.test(request)).retainedModels?.map((m) => m.id)).toEqual([second.id])
    data.pop()
    expect(await svc.test(request)).not.toHaveProperty('retainedModels')
    data.push(...ids.map((id) => ({ id })))
    await svc.save({ ...account, modelSelection: [first.id], removedModelIds: [second.id], models: [] })
    const cold = open()
    expect((await cold.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual([first.id])
    expect((await cold.profileInput()).provider?.routes?.[0]?.models?.map((m) => m.id)).toEqual([first.id])
  },
)

it.each(['fast', 'verifier'] as const)(
  'retains an absent %s model without serving it or allowing its removal',
  async (slot) => {
    const { open, data } = await setup()
    const svc = open()
    const both = { ...dynamic, modelSelection: ['chat', 'other'] }
    const other = {
      id: 'other',
      name: 'Backup',
      thinkingEfforts: mapping,
      defaultSettings: { thinking: 'high' as const },
    }
    await svc.save({ ...both, apiKey: 'fixture', models: [other] })
    const target = { route: 'account-dynamic', model: 'other' }
    await svc.saveModelSlots({ revision: 1, slots: { [slot]: target } })
    data.pop()
    expect((await svc.test(preview)).retainedModels).toMatchObject([other])
    await svc.save({ ...both, ...unchanged, models: [], label: 'Renamed' })
    const cold = open()
    expect((await cold.profileInput()).provider?.routes?.[0]?.models?.map((m) => m.id)).toEqual(['chat'])
    await cold.save({ ...dynamic, label: 'Old client' })
    const visible = { ...dynamic, modelSelection: ['chat'], models: [] }
    await cold.save({ ...visible, ...unchanged, networkTimeouts: { requestMs: 90000 } })
    await expect(cold.save({ ...visible, removedModelIds: ['other'] })).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
    expect((await cold.modelSlots()).slots[slot]).toEqual(target)
    expect(await cold.test({ ...dynamic, previewOnly: true })).not.toHaveProperty('retainedModels')
    expect((await cold.test(preview)).retainedModels).toMatchObject([other])
    data.push({ id: 'other' })
    await cold.test(dynamic)
    await cold.save({ ...visible, ...unchanged, label: 'Back' })
    expect((await open().get()).accounts?.[0]?.models).toMatchObject([{ id: 'chat' }, other])
  },
)

it('rejects an oversized legacy merge without corrupting the last readable revision', async () => {
  const { open, data } = await setup()
  data.push(...Array.from({ length: 4094 }, (_, i) => ({ id: `model-${i}` })))
  const svc = open()
  await svc.save({ ...dynamic, apiKey: 'fixture' })
  data.pop()
  data.push({ id: 'replacement' })
  await expect(svc.save({ ...dynamic, networkTimeouts: { requestMs: 90000 } })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
  })
  const snapshot = await open().get()
  expect(snapshot.revision).toBe(1)
  expect(snapshot.accounts?.[0]?.models).toHaveLength(4096)
  expect(snapshot.accounts?.[0]?.networkTimeouts).toBeUndefined()
})

it.each(['legacy', 'current', 'stale'])(
  'retains a newly bound model after delisting on a %s edit',
  async (client) => {
    const { open, data } = await setup()
    const svc = open()
    await svc.save({ ...dynamic, apiKey: 'fixture' })
    data.push({ id: 'third' })
    await svc.test(dynamic)
    expect((await svc.get()).accounts?.[0]?.models.map((m) => m.id)).toContain('third')
    const target = { route: 'account-dynamic', model: 'third' }
    await svc.saveModelSlots({ revision: 1, slots: { fast: target } })
    data.pop()
    await svc.test(dynamic)
    const fields = { ...dynamic, modelSelection: ['chat', 'other'], models: [] }
    expect((await svc.test(preview)).retainedModels).toMatchObject([{ id: 'third' }])
    await expect(svc.save({ ...fields, removedModelIds: ['third'] })).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
    await expect(svc.save({ ...fields, ...unchanged, apiKey: 'rotated' })).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
    const edit =
      client === 'legacy'
        ? dynamic
        : {
            ...fields,
            ...unchanged,
            modelSelection: client === 'stale' ? ['chat', 'other', 'third'] : fields.modelSelection,
          }
    await svc.save({ ...edit, label: 'Renamed' })
    const cold = open()
    expect((await cold.modelSlots()).slots.fast).toEqual(target)
    expect((await cold.profileInput()).provider?.routes?.[0]?.models?.map((m) => m.id)).toEqual([
      'chat',
      'other',
    ])
    await expect(cold.save({ ...fields, removedModelIds: ['third'] })).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
    data.push({ id: 'third' })
    await cold.test(dynamic)
    expect((await cold.profileInput()).provider?.routes?.[0]?.models?.map((m) => m.id)).toContain('third')
  },
)

it.each([false, true])(
  'allows a rename when an unbound model disappears during editing (refresh: %s)',
  async (refresh) => {
    const { open, data } = await setup()
    await open().save({ ...dynamic, apiKey: 'fixture' })
    data.push({ id: 'third' })
    const svc = open()
    const initial = await svc.get()
    const ids = initial.accounts?.[0]?.models.map((m) => m.id) ?? []
    expect(ids).toEqual(['chat', 'other', 'third'])
    data.pop()
    const edit = {
      ...dynamic,
      ...unchanged,
      expectedRevision: initial.revision,
      label: 'Renamed',
      modelSelection: ids,
      models: [],
    }
    if (refresh) {
      data.push({ id: 'different' })
      await svc.test(dynamic)
      expect((await svc.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat', 'other', 'different'])
      data.pop()
      await svc.test(dynamic)
      expect((await svc.get()).revision).toBe(initial.revision)
      await expect(svc.save({ ...edit, modelSelection: [...ids, 'different'] })).rejects.toMatchObject({
        code: 'CONFIG_MODEL_UNAVAILABLE',
      })
      await expect(open().save(edit)).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
    }
    for (const invalid of [
      { ...edit, modelSelection: [...ids, 'invented'] },
      { ...edit, apiKey: 'rotated' },
      { ...edit, model: 'third' },
      { ...dynamic, modelSelection: ids, models: [], removedModelIds: [] },
    ])
      await expect(svc.save(invalid)).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
    await expect(svc.save({ ...edit, models: [{ id: 'third', name: 'Edited' }] })).rejects.toMatchObject({
      code: 'CONFIG_INVALID_INPUT',
    })
    const saved = await svc.save(edit)
    expect(saved.accounts?.[0]?.label).toBe('Renamed')
    expect(saved.accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat', 'other'])
    expect((await svc.profileInput()).provider?.routes?.[0]?.models?.map((m) => m.id)).toEqual([
      'chat',
      'other',
    ])
    await expect(svc.save({ ...edit, expectedRevision: saved.revision })).rejects.toMatchObject({
      code: 'CONFIG_MODEL_UNAVAILABLE',
    })
    data.push({ id: 'third' }, { id: 'fourth' })
    expect((await open().get()).accounts?.[0]?.models.map((m) => m.id)).toEqual([...ids, 'fourth'])
  },
)

it.each(['deepseek', 'agnes-ai'])(
  'keeps %s following the catalogue on a matching key preview and save',
  async (providerId) => {
    const { open, data } = await setup()
    const svc = open()
    const account = { ...dynamic, providerId, apiKey: 'fixture' }
    await svc.save(account)
    const request = { ...preview, ...account }
    expect(await svc.test({ ...request, apiKey: 'rotated' })).not.toHaveProperty('retainedModels')
    expect(await svc.test({ ...account, previewOnly: true })).not.toHaveProperty('retainedModels')
    expect((await svc.test(request)).retainedModels).toEqual([])
    await svc.save({ ...account, ...unchanged, modelSelection: ['chat', 'other'], models: [] })
    data.push({ id: 'new' })
    expect((await open().get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat', 'other', 'new'])
    await svc.save({ ...account, modelSelection: ['chat'], removedModelIds: ['other', 'new'], models: [] })
    expect((await open().get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat'])
  },
)

it('keeps legacy accounts following the catalogue until an explicit membership edit', async () => {
  const { open, data } = await setup()
  const svc = open()
  await svc.save({ ...dynamic, apiKey: 'fixture' })
  const fields = { ...dynamic, modelSelection: ['chat', 'other'], models: [] }
  data.pop()
  await svc.save({ ...fields, ...unchanged, label: 'Updated', networkTimeouts: { requestMs: 90000 } })
  data.push({ id: 'third' })
  const cold = open()
  expect((await cold.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat', 'third'])
  expect((await cold.test(preview)).retainedModels?.map((m) => m.id)).toEqual(['other'])
  await cold.save({ ...dynamic, modelSelection: ['chat', 'third'], removedModelIds: ['other'] })
  data.push({ id: 'other' }, { id: 'fourth' })
  expect((await open().get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat', 'third'])
})

it('honours an explicit removal after publication changes and rejects contradictory or invented IDs', async () => {
  const { open, data } = await setup()
  const svc = open()
  const both = { ...dynamic, modelSelection: ['chat', 'other'] }
  await svc.save({ ...both, apiKey: 'fixture', models: [{ id: 'other', name: 'Backup' }] })
  data.pop()
  await svc.test(dynamic)
  for (const removedModelIds of [['chat'], ['other', 'other']])
    await expect(svc.save({ ...both, removedModelIds })).rejects.toMatchObject({
      code: 'CONFIG_INVALID_INPUT',
    })
  await expect(
    svc.save({ ...dynamic, modelSelection: ['chat', 'invented'], removedModelIds: [] }),
  ).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
  await svc.save({ ...dynamic, modelSelection: ['chat'], removedModelIds: ['other'] })
  data.push({ id: 'other' })
  expect((await open().get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat'])
  await svc.save({ ...both, removedModelIds: [] })
  expect((await open().get()).accounts?.[0]?.models[1]?.name).toBe('other')
})

it('recovers missing compatible selections only on a verified preview of the saved connection', async () => {
  const { open, data } = await setup()
  const manual = { id: 'manual', name: 'Local alias' }
  const fields = { ...compat, apiKey: 'fixture', models: [chat, manual], modelSelection: ['chat', 'manual'] }
  await open().save(fields)
  const svc = open()
  const request = { ...compat, apiKey: 'fixture', previewOnly: true, includeRetainedModels: true } as const
  const { includeRetainedModels: _flag, ...plain } = request
  for (const draft of [
    { ...request, apiKey: 'changed' },
    { ...request, baseUrl: 'http://localhost/other' },
    plain,
  ])
    expect(await svc.test(draft)).not.toHaveProperty('retainedModels')
  const result = await svc.test(request)
  expect(result.models.map((m) => m.id)).toEqual(['chat', 'other'])
  expect(result.retainedModels).toMatchObject([manual])
  data.push({ id: 'manual' })
  expect((await svc.test(request)).retainedModels).toEqual([])
  const partial = { ...fields, models: [chat], modelSelection: ['chat'], removedModelIds: [] }
  await expect(svc.save(partial)).rejects.toMatchObject({ code: 'CONFIG_INVALID_INPUT' })
  await svc.save({ ...fields, ...unchanged })
  expect((await open().get()).accounts?.[0]?.models[1]).toMatchObject(manual)
  await svc.save({ ...partial, removedModelIds: ['manual'] })
  expect((await open().get()).accounts?.[0]?.models).toHaveLength(1)
})

it('retains a hand-declared compatible model when the verified listing omits it', async () => {
  const { open } = await setup()
  const fields = {
    ...compat,
    modelSelection: ['chat', 'custom-e'],
    models: [chat, { id: 'custom-e', name: 'Local E' }],
  }
  await open().save(fields)
  await open().save({ ...fields, ...unchanged, label: 'Updated' })
  expect((await open().get()).accounts?.[0]?.models[1]).toMatchObject({ id: 'custom-e', name: 'Local E' })
  await open().save({ ...compat, modelSelection: ['chat'], models: [chat], removedModelIds: ['custom-e'] })
  expect((await open().get()).accounts?.[0]?.models).toHaveLength(1)
})

it('protects exact secondary route bindings when removing a model or changing the primary transport', async () => {
  const home = await mkdtemp(join(tmpdir(), 'account-routes-'))
  roots.push(home)
  const providerId = 'github-copilot',
    accountId = 'multi'
  const records = getSubscriptionProvider(providerId)?.models() ?? []
  const model = records.find((m) => m.api === 'anthropic-messages')?.id
  const secondary = records.find((m) => m.api === 'openai-responses')?.id
  if (!model || !secondary) throw new Error('Missing transport')
  const availableModelIds = [model, secondary]
  const svc = createConfigurationService({
    home,
    profile: 'test',
    subscriptionTest: async () => true,
    request: async () => {
      throw new Error('unexpected network request')
    },
    subscriptionLogin: async (id, store) => {
      await store.modify(id, async () => ({
        type: 'oauth',
        access: 'fixture-access',
        refresh: 'fixture-refresh',
        expires: Date.now() + 3600000,
        availableModelIds,
      }))
    },
  })
  const owner = {},
    signal = new AbortController().signal
  const oauth = svc.oauth
  if (!oauth) throw new Error('Missing subscription service')
  const { operationId } = await oauth(
    {
      action: 'start',
      providerId,
      accountId,
      label: 'Multi',
      expectedRevision: 0,
      loginMethod: 'device_code',
    },
    owner,
    signal,
  )
  await vi.waitFor(async () =>
    expect((await oauth({ action: 'poll', operationId }, owner, signal)).state).toBe('ready'),
  )
  await oauth({ action: 'commit', operationId, model }, owner, signal)
  // Older editors could persist the entire static catalogue on a rename.
  const path = join(home, 'profiles', 'test', 'configuration.json')
  const historical = JSON.parse(await readFile(path, 'utf8'))
  const extra = records.find((m) => !availableModelIds.includes(m.id))
  if (!extra) throw new Error('Missing unentitled model')
  historical.accounts[0].models.push({ id: extra.id, name: extra.name })
  await writeFile(path, JSON.stringify(historical))
  expect((await svc.get()).accounts?.[0]?.models).toHaveLength(2)
  expect((await svc.profileInput()).provider?.routes?.flatMap((r) => r.models ?? [])).toHaveLength(2)
  const alt = (await svc.profileInput()).provider?.routes?.find((r) => r.api === 'openai-responses')
  if (!alt?.models?.[0]) throw new Error('Missing secondary transport')
  const target = { route: alt.route, model: alt.models[0].id }
  const { revision } = await svc.saveModelSlots({ revision: 1, slots: { fast: target, verifier: target } })
  const selection = (await svc.get()).accounts?.[0]?.models.map((m) => m.id) ?? []
  const account = { providerId, accountId, model, expectedRevision: revision }
  await expect(
    svc.save({
      ...account,
      modelSelection: selection.filter((id) => id !== target.model),
      removedModelIds: [target.model],
    }),
  ).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
  await expect(
    svc.save({ ...account, model: target.model, modelSelection: selection, ...unchanged }),
  ).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
  const saved = await svc.save({ ...account, modelSelection: selection, ...unchanged, label: 'Updated' })
  expect(JSON.parse(await readFile(path, 'utf8')).accounts[0].models).toHaveLength(2)
  expect(selection.sort()).toEqual(availableModelIds.sort())
  expect(saved.accounts?.[0]?.models.map((m) => m.id).sort()).toEqual(availableModelIds)
  const routes = (await svc.profileInput()).provider?.routes
  expect(routes?.flatMap((r) => r.models?.map((m) => m.id) ?? []).sort()).toEqual(availableModelIds)
  await expect(
    svc.save({ providerId, accountId, model, modelSelection: [...selection, extra.id] }),
  ).rejects.toMatchObject({ code: 'CONFIG_MODEL_UNAVAILABLE' })
  const declared = records.find((m) => m.id === model)
  if (!declared) throw new Error('Missing subscription model')
  const edit = { providerId, accountId, model, modelSelection: selection, ...unchanged }
  const input = declared.input.includes('image') ? ['text' as const] : ['image' as const]
  const alias = { id: model, name: 'Work' }
  await svc.save({ ...edit, models: [{ ...alias, input, inputUserOverride: true }] })
  const reset = await svc.save({ ...edit, models: [{ ...alias, inputUserOverride: false }] })
  expect(reset.accounts?.[0]?.models.find((m) => m.id === model)?.input).toEqual(declared.input)
  await svc.account({ accountId, action: 'remove', expectedRevision: reset.revision })
  expect((await svc.modelSlots()).slots).toEqual({ verifier: null })
})

it('can save metadata when a dynamic listing is offline without accepting new model IDs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'account-offline-'))
  roots.push(home)
  let offline = false
  const svc = createConfigurationService({
    home,
    profile: 'test',
    request: async () => {
      if (offline) throw new Error('offline')
      return Response.json({ data: [{ id: 'chat' }, { id: 'other' }] })
    },
  })
  await svc.save({ ...dynamic, apiKey: 'fixture' })
  offline = true
  const edit = {
    ...dynamic,
    models: [],
    modelSelection: ['chat', 'other'],
    label: 'Offline',
    networkTimeouts: { connectMs: 4000 },
    ...unchanged,
  }
  expect((await svc.save(edit)).accounts?.[0]).toMatchObject({
    label: 'Offline',
    networkTimeouts: { connectMs: 4000 },
  })
  await expect(svc.save({ ...edit, modelSelection: ['chat', 'invented'] })).rejects.toMatchObject({
    code: 'CONFIG_MODEL_UNAVAILABLE',
  })
  offline = false
  expect((await svc.get()).accounts?.[0]?.models.map((m) => m.id)).toEqual(['chat', 'other'])
})

it('retains automatic output limits across an alias edit and a missing default model', async () => {
  const { open, data } = await setup()
  const svc = open()
  const fixed = { ...dynamic, modelSelection: ['chat', 'other'] }
  const fields = { ...fixed, ...unchanged }
  await svc.save({ ...fixed, apiKey: 'fixture', models: [{ ...chat, contextWindow: 4096, maxTokens: 2048 }] })
  const alias = { id: 'chat', name: 'Short context' }
  await svc.save({ ...fields, models: [alias], modelLimitResets: [{ id: 'chat', field: 'maxTokens' }] })
  await expect(svc.save({ ...fields, models: [{ ...alias, maxTokens: 8192 }] })).rejects.toMatchObject({
    code: 'CONFIG_INVALID_INPUT',
  })
  const original = data.shift()
  if (!original) throw new Error('Missing primary model')
  const missing = await svc.save({ ...fields, label: 'Renamed', models: [] })
  expect(missing.accounts?.[0]?.model).toBe('chat')
  expect(missing.accounts?.[0]?.models.map((m) => m.id)).toEqual(['other'])
  expect(missing.provider).toBeNull()
  data.unshift(original)
  const cold = open()
  await cold.save({ ...fields, models: [{ ...alias, name: 'Recovered' }] })
  expect((await open().profileInput()).provider?.routes?.[0]?.models?.[0]).toMatchObject({
    name: 'Recovered',
    contextWindow: 4096,
    maxTokens: 4096,
  })
})
