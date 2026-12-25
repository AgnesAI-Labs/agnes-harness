import { isDeepStrictEqual } from 'node:util'
import type { EvidenceStore, Principal, Shot, Way } from '@agnes/cua-contract'
import { validateAgainst } from '@agnes/protocol'
import { ToolCardInlinePayload } from '@agnes/protocol/gen/slots'

export type DesktopRecord = Readonly<{
  ref: string
  revision: number
  toolUseId: string
  callSeq: number
  operationId: string
  actionId?: string
  title: string
  way: Way
  dispatched?: boolean
}>

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('EVIDENCE_UNAVAILABLE')
}

// Resolve from the authenticated Host ledger. The projected card has no read
// authority. Neither the resolver nor the read closure belongs in a slot fill.
export async function projectDesktopRecord(
  history: EvidenceStore & { deliver?: import('./evidence.js').DesktopStore['deliver'] },
  owner: Principal,
  toolUseId: string,
  resolve: (owner: Principal, toolUseId: string) => DesktopRecord | undefined,
) {
  const { actor, profile, session, lane, generation } = owner
  const scope = Object.freeze({ actor, profile, session, lane, generation })
  const record = structuredClone(resolve(scope, toolUseId))
  check(
    record &&
      record.toolUseId === toolUseId &&
      record.operationId &&
      (record.dispatched === undefined || (record.actionId && typeof record.dispatched === 'boolean')) &&
      (record.actionId === undefined || !!record.actionId) &&
      Number.isSafeInteger(record.callSeq) &&
      record.callSeq > 0,
  )
  const { title, ref, revision, callSeq, way, dispatched } = record
  const payload = { title, desktopRecord: { v: 1, ref, revision } } as const
  check(validateAgainst(ToolCardInlinePayload, payload).ok)
  const current = () => check(isDeepStrictEqual(resolve(scope, toolUseId), record))
  const shots = await history.list(scope, toolUseId)
  current()
  const phases = new Map<Shot['phase'], Shot>()
  for (const shot of shots) {
    check(
      shot.session === session &&
        shot.toolUseId === toolUseId &&
        (shot.phase === 'observation') === (record.actionId === undefined) &&
        shot.actionId === record.actionId &&
        shot.operationId === record.operationId &&
        !phases.has(shot.phase),
    )
    phases.set(shot.phase, shot)
  }
  return {
    fill: { slot: 'tool.card.inline', extId: 'ext:agnes.computer-use/main', payload } as const,
    snapshot: {
      session,
      toolUseId,
      callSeq,
      ref,
      revision,
      way,
      ...(dispatched !== undefined && { dispatched }),
      markers: shots.some((s) => 'marked' in s && s.marked === true),
      shots: shots.map(({ phase, state, expiresAt }) => ({ phase, state, expiresAt })),
    },
    async read(
      selection: { phase: Shot['phase']; variant: 'thumb' | 'detail'; markers: boolean },
      signal: AbortSignal,
    ) {
      signal.throwIfAborted()
      current()
      const shot = phases.get(selection.phase)
      check(shot?.state === 'available')
      const delivery = history.deliver?.(scope, shot.id, selection.variant, signal)
      const bytes = delivery?.bytes ?? (await history.fetch(scope, shot.id, selection.variant, signal))
      try {
        signal.throwIfAborted()
        current()
        return {
          bytes,
          markers: selection.markers ? delivery?.markers : undefined,
          mime: 'image/png' as const,
          expiresAt: shot.expiresAt,
        }
      } catch (error) {
        bytes.fill(0)
        throw error
      }
    },
  }
}
