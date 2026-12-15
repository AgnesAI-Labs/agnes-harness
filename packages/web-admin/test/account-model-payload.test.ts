import type { ConfigAccount, ConfigModel } from '@agnes/protocol'
import { expect, it } from 'vitest'
import {
  accountModelPayload,
  modelMembership,
  switchModelPayload,
} from '../src/settings/account-model-payload.js'

const original: ConfigModel = {
  id: 'Org/Chat:v1',
  name: 'Work Chat',
  contextWindow: 128000,
  maxTokens: 8192,
  input: ['text', 'image'],
  reasoning: true,
  thinkingLevelMap: { high: 'deep' },
  defaultSettings: { thinking: 'high', contextWindow: 32000 },
  mediaCapabilities: ['image'],
  mediaWire: 'chat-modalities',
}
const other: ConfigModel = { id: 'org/chat:v1', name: 'Other', reasoning: false, input: ['text'] }

it('sends only edited catalogue fields and explicit clears, leaving inherited values alone', () => {
  const baseline = new Map([original, other].map((model) => [model.id, model]))
  const payload = (row: ConfigModel) => accountModelPayload([other, row], false, baseline)
  expect(payload({ ...original })).toEqual({ modelSelection: [other.id, original.id], models: [] })
  expect(payload({ ...original, maxTokens: 2048 }).models).toEqual([
    { id: original.id, name: original.name, maxTokens: 2048 },
  ])
  const cleared: ConfigModel = { ...original, name: '', thinkingEfforts: false, mediaCapabilities: [] }
  delete cleared.defaultSettings
  delete cleared.mediaWire
  expect(payload(cleared).models).toEqual([
    {
      id: original.id,
      name: original.id,
      thinkingEfforts: false,
      defaultSettings: {},
      mediaCapabilities: [],
    },
  ])
  const automatic = { ...original }
  delete automatic.mediaWire
  delete automatic.maxTokens
  expect(payload(automatic)).toEqual({
    modelSelection: [other.id, original.id],
    models: [{ id: original.id, name: original.name, mediaCapabilities: ['image'] }],
    modelLimitResets: [{ id: original.id, field: 'maxTokens' }],
  })
})

it('never reports an unconfirmed omission as a removal', () => {
  const saved = new Set([original.id, other.id])
  const hidden = { id: 'hidden', name: 'Hidden' }
  const retained = new Map([[hidden.id, hidden]])
  const removed = new Map<string, ConfigModel>()
  const payload = () => modelMembership(saved, [original], retained, removed)
  expect(payload()).toEqual({ removedModelIds: [] })
  removed.set(hidden.id, hidden)
  removed.set('draft-only', { id: 'draft-only', name: 'Draft' })
  expect(payload()).toEqual({ removedModelIds: [hidden.id] })
})

it('projects compatible discovery maps and preserves explicit overrides when switching the default', () => {
  const explicit: ConfigModel = { ...original, thinkingEfforts: { high: 'custom' } }
  const row: ConfigAccount = {
    accountId: 'work',
    providerId: 'openai-compatible',
    baseUrl: 'https://example.test/v1',
    route: 'account-work',
    credentialConfigured: true,
    enabled: true,
    authType: 'api-key',
    label: 'Work',
    model: other.id,
    models: [other, explicit],
  }
  const declaration = {
    id: original.id,
    name: original.name,
    contextWindow: 128000,
    maxTokens: 8192,
    input: ['text', 'image'],
    defaultSettings: { thinking: 'high' },
    mediaCapabilities: ['image'],
    mediaWire: 'chat-modalities',
  }
  expect(accountModelPayload([original], true).models).toEqual([
    { ...declaration, thinkingEfforts: { high: 'deep' } },
  ])
  const next = switchModelPayload(row, explicit.id, 7, true)
  expect(next.modelSelection).toEqual([other.id, original.id])
  expect(next.models).toEqual([
    { id: other.id, name: other.name, input: other.input },
    { ...declaration, thinkingEfforts: { high: 'custom' } },
  ])
  expect(next).not.toHaveProperty('defaultSettings')
  expect(next).not.toHaveProperty('removedModelIds')
  expect(switchModelPayload(row, explicit.id, 7, true, true)).toEqual({
    ...next,
    removedModelIds: [],
    preserveModelSelection: true,
  })
  const legacy = switchModelPayload(row, explicit.id, 7, false)
  expect(legacy).not.toHaveProperty('modelSelection')
  expect(legacy).not.toHaveProperty('defaultSettings')
  expect(legacy.models?.[1]).toEqual({
    id: original.id,
    name: original.name,
    contextWindow: 128000,
    maxTokens: 8192,
    input: original.input,
    mediaCapabilities: ['image'],
    mediaWire: 'chat-modalities',
  })
  expect(explicit.thinkingEfforts).toEqual({ high: 'custom' })
})
