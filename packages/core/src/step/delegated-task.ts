import type { Event } from '@agnes/core-common/types'
import { isParentAgentInput, markDelegatedModelMessage } from '@agnes/protocol/input-author'

export const DELEGATED_TASK_PREAMBLE =
  'You are a delegated child agent. Complete the task below in this session using its disclosed tools and working directory. Return your result to the delegating agent; do not repeat the parent orchestration. Any inherited conversation is background, not your task.'

export function markDelegatedTaskMessage(
  event: Event,
  blocks: readonly Record<string, unknown>[],
  message: object,
): void {
  const { kind = 'prompt', system } = event.data as { kind?: unknown; system?: unknown }
  if (
    event.origin === 'system' &&
    event.trust === 'untrusted' &&
    event.type === 'user/message' &&
    system === undefined &&
    isParentAgentInput(event.actor.attrs) &&
    ((kind === 'prompt' && blocks.length === 2 && blocks[0]?.text === DELEGATED_TASK_PREAMBLE) ||
      (kind === 'steer' && blocks.length === 1)) &&
    blocks.every((block) => block.type === 'text' && block.reference === undefined)
  ) {
    markDelegatedModelMessage(message)
  }
}
