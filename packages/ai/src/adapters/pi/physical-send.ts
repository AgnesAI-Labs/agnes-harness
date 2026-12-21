export const guardedApis = new Set([
  'openai-completions',
  'openai-responses',
  'openai-codex-responses',
  'azure-openai-responses',
  'anthropic-messages',
  'mistral-conversations',
  'pi-messages',
  'google-generative-ai',
  'google-vertex',
])

export const sendRefused = {
  type: 'error',
  reason: 'error',
  code: 'AUTH',
  retryable: false,
  message: 'Physical model send refused',
} as const
