import type { Session } from './session.js'

export type PromptPolicy = {
  unattendedApproval?: 'notify' | 'refuse'
  wrapUpOnMaxSteps?: boolean
  hardTimeLimit?: boolean
}

/** Send per-turn policy through the ordinary prompt, including its transport recovery and cancellation. */
export function promptWithPolicy(
  session: Pick<Session, 'prompt'>,
  input: Parameters<Session['prompt']>[0],
  options: NonNullable<Parameters<Session['prompt']>[1]> & PromptPolicy,
) {
  return session.prompt(input, { ...options, ...(options.unattendedApproval ? { unattended: true } : {}) })
}
