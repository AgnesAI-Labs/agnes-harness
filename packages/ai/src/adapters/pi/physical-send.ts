export const guardedApis = new Set([
  'openai-completions',
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'mistral-conversations',
  'pi-messages',
])

export const sendRefused = {
  type: 'error',
  reason: 'error',
  code: 'AUTH',
  retryable: false,
  message: 'Physical model send refused',
} as const
