import type { ApprovalView } from '@agnes/web-units/shell'

// Only a presence marker crosses from the isolated Desktop approval.
export const computerApprovalPending = Object.freeze({ kind: 'computer-access' } as const)
type ApprovalState = ApprovalView | typeof computerApprovalPending | undefined
let current: ApprovalState
const listeners = new Set<() => void>()
/** Same host actions and lifecycle as the conversation card; no independent decision path. */
export const workbenchApproval = {
  getSnapshot: () => current,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
  set(value: ApprovalState) {
    current = value
    for (const listener of listeners) listener()
  },
}
