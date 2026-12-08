import type { EventInput } from '@agnes/core-common/types'
import type { DecisionSnapshot } from '@agnes/extension-api'

/** Side records share the decision's transaction but do not update its register. */
export function decisionCheckpoints(
  event: EventInput,
  value: DecisionSnapshot,
  previous: DecisionSnapshot | undefined,
): EventInput[] {
  const { register: _register, ...base } = event
  const rows: EventInput[] = []
  if (value.result?.code === 'unattended-refused' && !previous?.result)
    rows.push({ ...base, type: 'x/core/unattended-refused', data: { handle: value.handle }, ignorable: true })
  if (value.consumption && !previous?.consumption)
    rows.push({
      ...base,
      type: 'x/core/decision-checkpoint',
      data: { handle: value.handle, operationId: value.request.operationId },
      ignorable: true,
    })
  return rows
}
