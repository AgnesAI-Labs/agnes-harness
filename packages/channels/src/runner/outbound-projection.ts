import { AGNES_ERRORS, JSONRPC_ERRORS, type UITimeline } from '@agnes/protocol'
import { JsonRpcError, ProtocolViolation, type Session } from '@agnes/sdk'

export type OutboundProjectionCut = Pick<UITimeline, 'generation' | 'upto'> & {
  totalNodes: number
}

export async function checkOutboundProjection(
  session: Pick<Session, 'id'> & Partial<Pick<Session, 'projectUIPatch'>>,
  cut: OutboundProjectionCut,
): Promise<'unchanged' | 'full' | 'unsupported'> {
  if (!session.projectUIPatch) return 'unsupported'
  try {
    const update = await session.projectUIPatch(cut.upto, undefined, { surface: 'channel' })
    const patch = update?.kind === 'patch' ? update.patch : undefined
    return patch?.sessionId === session.id &&
      patch.generation === cut.generation &&
      patch.from === cut.upto &&
      patch.upto === cut.upto &&
      patch.totalNodes === cut.totalNodes &&
      Array.isArray(patch.changes) &&
      patch.changes.length === 0 &&
      Array.isArray(patch.turnChanges) &&
      patch.turnChanges.length === 0
      ? 'unchanged'
      : 'full'
  } catch (error) {
    if (error instanceof JsonRpcError) {
      if (error.code === JSONRPC_ERRORS.METHOD_NOT_FOUND) return 'unsupported'
      if (
        error.code === AGNES_ERRORS.CURSOR_OUT_OF_RANGE ||
        error.code === AGNES_ERRORS.GENERATION_STALE ||
        (error.code === JSONRPC_ERRORS.INTERNAL_ERROR && error.data?.code === 'UI_PROJECTION_RESYNC_REQUIRED')
      )
        return 'full'
    }
    if (error instanceof ProtocolViolation && error.violationKind === 'schema') return 'full'
    throw error
  }
}
