import { CommandError } from '../errors.js'
import { FUSION_X_PRESET } from '../new-session-args.js'
import type { Booted, ModelSel } from '../types.js'

/**
 * Fusion pins both primary-role choices when the session starts. A resumed session does not carry
 * `--preset fusion-x` on argv, so its actual runtime composition is checked only for a primary override.
 */
export async function refuseFusionPrimaryModelChange(
  client: Booted['client'],
  sessionId: string,
  model: ModelSel | undefined,
): Promise<void> {
  if (model?.slot !== 'primary') return
  const runtime = await client.session.runtime(sessionId)
  if (runtime.preset?.name === FUSION_X_PRESET)
    throw new CommandError('--model cannot change the primary model of a Fusion session')
}
