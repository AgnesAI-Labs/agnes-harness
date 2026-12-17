import { requestModelInput } from '../../step/model-tools.js'
import type { SessionImpl } from '../../step/session.js'

export function freezeRequestModel(s: SessionImpl, target: { route: string; model: string }) {
  // Computer Use depends on the primary model seeing each returned screenshot itself. An
  // auxiliary image model cannot safely steer the primary model's next pointer/keyboard action,
  // so withhold the tool unless this exact primary model advertises native image input. Unknown,
  // duplicate, or malformed catalogue entries resolve to text-only and therefore fail closed.
  const input = requestModelInput(s.d.provider, target)
  // Freeze the selected model's contract before asynchronous contribution hooks can run.
  const contract = Object.freeze({ ...(s.d.contractForModel?.(target) ?? s.d.contract) })
  return { ...input, contract }
}
