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

/** Whether every request of this wire calls `onPhysicalDispatch` at the moment it leaves. */
export const reportsPhysicalDispatch = (api: string): boolean => guardedApis.has(api)

export const sendRefused = {
  type: 'error',
  reason: 'error',
  code: 'AUTH',
  retryable: false,
  message: 'Physical model send refused',
} as const
