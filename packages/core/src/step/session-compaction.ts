import { newOpState, withPhase } from '@agnes/core-common/step/op-state'
import { CoreError, type Seq } from '@agnes/core-common/types'
import type { Actor } from '@agnes/protocol'
import type { SessionImpl } from './session.js'
import { linkedTurnStart } from './trace-sources.js'

export async function openCompactionTurn(
  s: SessionImpl,
  input: { actor: Actor; admissionId: string; instructions?: string },
): Promise<Seq> {
  const turn = s.lastTurnNumber() + 1
  const command = input.instructions ? `/compact ${input.instructions}` : '/compact'
  const seqs = await s.transition(
    [
      s.ev(
        'user/message',
        { content: [{ type: 'text', text: command }], kind: 'steer' },
        { origin: 'principal', trust: 'trusted', actor: input.actor },
      ),
      await linkedTurnStart(s, { turn, trigger: 'steer' }),
      s.ev(
        'x/core/manual-compaction',
        {
          admissionId: input.admissionId,
          ...(input.instructions ? { instructions: input.instructions } : {}),
        },
        { ignorable: true },
      ),
    ],
    (cur, nextSeq) => {
      if (cur || turn !== s.lastTurnNumber() + 1)
        throw new CoreError('E_LANE_BUSY', 'another turn won manual compaction admission')
      const checkpoint = {
        kind: 'checkpoint' as const,
        continuation: 'may_finish' as const,
        triggerSeq: nextSeq,
      }
      return withPhase(
        newOpState(
          {
            turn,
            lane: s.lane,
            acceptedAt: new Date(s.d.clock()).toISOString(),
            triggerSeq: nextSeq,
            presetName: s.preset.name,
            profileHash: s.d.resolvedProfileHash,
            depthLimit: s.preset.depthLimit,
          },
          nextSeq,
        ),
        {
          kind: 'compaction',
          reason: 'requested',
          resumeAfter: checkpoint,
          ...(input.instructions ? { plan: { customInstructions: input.instructions } } : {}),
        },
      )
    },
  )
  s.hooks.resetTurn?.()
  s.turn = s.freshTurn()
  return seqs[2] as Seq
}
