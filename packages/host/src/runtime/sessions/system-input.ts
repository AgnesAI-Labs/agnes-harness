import type { EnqueueMsg } from '@agnes/core'
import type { Actor, SystemInput } from '@agnes/protocol'

export const HANDOFF_SESSION_PREFIX = 'handoff:'

/** All platform notification producers share atomic historical command deduplication. */
export async function enqueueSystemInput(
  session: {
    enqueue(
      target: 'next-turn' | 'next-step',
      message: EnqueueMsg,
      options?: { dedupeByCommandId?: boolean; requireFirst?: boolean },
    ): Promise<number>
  },
  key: string,
  system: SystemInput,
  actor: Actor,
  signal: AbortSignal,
  target: 'next-turn' | 'next-step' = 'next-turn',
  requireFirst = false,
): Promise<number> {
  signal.throwIfAborted()
  return session.enqueue(
    target,
    {
      content: [{ type: 'text', text: system.summary }],
      system,
      actor,
      commandId: key,
      kind: 'follow_up',
      trust: 'untrusted',
      origin: 'system',
    },
    requireFirst ? { requireFirst: true } : { dedupeByCommandId: true },
  )
}
