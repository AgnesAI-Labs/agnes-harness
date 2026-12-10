import type { ConfigModel } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { accountModelInputs } from '../src/settings/account-model-inputs.js'
import { modelInputChanges, sameCatalogueConnection } from '../src/settings/model-input-changes.js'

it('saves inherited relay input as an echo and sends no declarations for an unedited built-in model', () => {
  const drafts = accountModelInputs(undefined, () => {})
  const models: ConfigModel[] = [{ id: 'vision', name: 'Vision', input: ['text', 'image'] }]
  expect(modelInputChanges(drafts, undefined, { models })).toEqual({})
  expect(modelInputChanges(drafts, models, undefined)).toEqual({ models })
  expect(modelInputChanges(drafts, models, undefined).models?.[0]).not.toHaveProperty('inputUserOverride')
})

it('invalidates inherited capability facts after an endpoint or credential edit', () => {
  const row = {
    providerId: 'example',
    authType: 'api-key',
    baseUrl: 'https://example.invalid/',
  } as Parameters<typeof sameCatalogueConnection>[0]
  expect(sameCatalogueConnection(row, 'example', 'api-key', 'https://example.invalid', '')).toBe(true)
  expect(sameCatalogueConnection(row, 'example', 'api-key', 'https://relay.invalid', '')).toBe(false)
  expect(sameCatalogueConnection(row, 'example', 'api-key', 'https://example.invalid', 'replacement')).toBe(
    false,
  )
})
