import type { EventInput } from '@agnes/core-common/types'
import { processReceipt } from '@agnes/core-effects/effects/tool-dispatch'
import type { ToolResult } from '@agnes/extension-api'
import type { DispatchPhase } from '@agnes/protocol'
import type { SessionImpl } from '../../step/session.js'

/** Keep dispatch evidence outside the client-visible result and in its same ledger transaction. */
export function toolResultRecords(
  session: Pick<SessionImpl, 'ev'>,
  input: Record<string, unknown> & { toolUseId: string; dispatchPhase?: DispatchPhase | undefined },
  extra: Partial<EventInput>,
): EventInput[] {
  const { dispatchPhase, ...result } = input
  const rows: EventInput[] = []
  if (dispatchPhase)
    rows.push(
      session.ev(
        'x/core/tool-dispatch',
        { version: 1, toolUseId: result.toolUseId, phase: dispatchPhase },
        { ignorable: true, ...(extra.sourceEventSeqs ? { sourceEventSeqs: extra.sourceEventSeqs } : {}) },
      ),
    )
  // The fact precedes the result, including results arriving after turn/end.
  rows.push(session.ev('tool/result', result, extra))
  return rows
}

export function resultMetadata(result: ToolResult) {
  const refs = result.content.flatMap((b) => (b.type === 'text' ? [] : [b.ref]))
  return {
    ...processReceipt(result),
    ...(result.structured === undefined ? {} : { structured: result.structured }),
    ...(refs.length ? { artifactRefs: refs.slice(0, 64) } : {}),
    ...(refs.length > 64 ? { artifactRefsTruncated: true as const } : {}),
  }
}
