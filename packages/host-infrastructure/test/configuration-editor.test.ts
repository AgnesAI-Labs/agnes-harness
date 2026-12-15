import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getApiKeyProvider } from '@agnes/ai'
import { afterEach, expect, it } from 'vitest'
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
