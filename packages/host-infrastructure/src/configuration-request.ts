import type { ConfigurationProvider } from './configuration.js'
import { checkedNetworkTimeouts } from './configuration-endpoint.js'
import { ConfigurationError } from './configuration-error.js'
import { isPayloadOnlyEntry } from './configuration-payload-only.js'

export function inputObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return value as Record<string, unknown>
}

export function stringField(value: unknown, max: number, nonempty = true): string {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    /\p{Cc}/u.test(value) ||
    (nonempty && value.length === 0)
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return value
}

export function parseModel(value: unknown): string {
  if (typeof value !== 'string' || !/^[^\p{Cc}\p{Z}\s]{1,256}$/u.test(value))
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return value
}

export function testRequest(value: unknown) {
  const input = inputObject(value)
  if (
    !Object.keys(input).every((key) =>
      [
        'providerId',
        'baseUrl',
        'apiKey',
        'credentialRef',
        'accountId',
        'model',
        'previewOnly',
        'includeRetainedModels',
      ].includes(key),
    )
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  if (
    input.includeRetainedModels !== undefined &&
    (input.includeRetainedModels !== true || input.previewOnly !== true)
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  if (input.previewOnly !== undefined && input.previewOnly !== true)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return input
}

export function parseSaveInput(
  value: unknown,
  parseTestInput: (value: unknown) => { entry: ConfigurationProvider; baseUrl: string; apiKey?: string },
): {
  entry: ConfigurationProvider
  baseUrl: string
  model: string
  expectedRevision?: number
  apiKey?: string
  models?: unknown
  credentialRef?: string
} {
  const input = inputObject(value)
  if (
    !Object.keys(input).every((key) =>
      [
        'providerId',
        'baseUrl',
        'apiKey',
        'model',
        'models',
        'modelSelection',
        'removedModelIds',
        'preserveModelSelection',
        'modelLimitResets',
        'credentialRef',
        'expectedRevision',
        'accountId',
        'label',
        'enabled',
        'makeDefault',
        'defaultSettings',
        'networkTimeouts',
      ].includes(key),
    )
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  const parsed = parseTestInput({
    providerId: input.providerId,
    ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
    ...(input.apiKey === undefined ? {} : { apiKey: input.apiKey }),
  })
  // Only payload accounts accept credential references.
  if (!isPayloadOnlyEntry(parsed.entry) && input.credentialRef)
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  if (
    input.modelSelection !== undefined &&
    (isPayloadOnlyEntry(parsed.entry) || !Array.isArray(input.modelSelection))
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  if (input.removedModelIds !== undefined) {
    const ids = input.removedModelIds
    if (
      !Array.isArray(input.modelSelection) ||
      !Array.isArray(ids) ||
      ids.length > 4096 ||
      new Set(ids.map(parseModel)).size !== ids.length
    )
      throw new ConfigurationError('CONFIG_INVALID_INPUT')
    const selected = new Set(input.modelSelection)
    if (ids.some((id) => selected.has(id))) throw new ConfigurationError('CONFIG_INVALID_INPUT')
  }
  if (
    input.preserveModelSelection !== undefined &&
    (input.preserveModelSelection !== true ||
      !Array.isArray(input.removedModelIds) ||
      input.removedModelIds.length)
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  if (
    input.modelLimitResets !== undefined &&
    (!input.modelSelection ||
      !Array.isArray(input.modelLimitResets) ||
      !input.modelLimitResets.length ||
      input.modelLimitResets.length > 8192)
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  if (input.networkTimeouts !== undefined) checkedNetworkTimeouts(input.networkTimeouts)
  const model = parseModel(input.model)
  if (
    input.expectedRevision !== undefined &&
    (!Number.isSafeInteger(input.expectedRevision) || (input.expectedRevision as number) < 0)
  )
    throw new ConfigurationError('CONFIG_INVALID_INPUT')
  return {
    ...parsed,
    model,
    ...(input.models === undefined ? {} : { models: input.models }),
    ...(input.credentialRef === undefined ? {} : { credentialRef: stringField(input.credentialRef, 2048) }),
    ...(input.expectedRevision === undefined ? {} : { expectedRevision: input.expectedRevision as number }),
  }
}
