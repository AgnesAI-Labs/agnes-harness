import type { HandoffControl } from '../../runtime/handoff-control.js'
import { handoffRecheck, requireHandoffView } from './handoff-recheck.js'

export function createMacHandoffControl(
  scope: Parameters<typeof handoffRecheck>[0] & Pick<HandoffControl, 'choose'>,
): HandoffControl {
  return {
    choose: scope.choose,
    recheck: handoffRecheck(scope),
    requireView: (signal) => requireHandoffView(scope, signal),
  }
}
