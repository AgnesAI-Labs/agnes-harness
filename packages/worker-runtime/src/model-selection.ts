import type { Host, HostSession } from '@agnes/host'
import { rpcError } from '@agnes/protocol'

/** A running worker may predate a newly published provider-owned model. Refresh, then validate. */
export async function selectSessionModel(
  host: Pick<Host, 'provider' | 'refreshModelCatalog' | 'validateModelSwitch'>,
  session: HostSession,
  method: 'setModel' | 'setModelIfCurrent',
  input: unknown,
) {
  const selection = input as Parameters<HostSession['setModel']>[0]
  const conditional = method === 'setModelIfCurrent'
  if (conditional !== (selection?.ifModelSwitch !== undefined)) throw rpcError('INVALID_PARAMS')
  if (
    host.provider &&
    !host.provider.models().some((model) => model.route === selection.route && model.id === selection.model)
  )
    await host.refreshModelCatalog?.()
  host.validateModelSwitch(selection, session.key)
  try {
    return { effectiveFromSeq: await session.setModel(selection) }
  } catch (error) {
    const failure = error as { code?: string; detail?: { reason?: string } }
    if (conditional && failure?.code === 'E_CAS' && failure.detail?.reason === 'model-switch-conflict')
      throw rpcError('SEMANTIC_REJECTED', { code: 'MODEL_SWITCH_CONFLICT' })
    throw error
  }
}
