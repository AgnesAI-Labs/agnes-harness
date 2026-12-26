import { hasPermission } from '@agnes/web-ui'
import type { AdminPageState } from '../types.js'

/**
 * Whether a form that only prepares an effect may open. A refresh revokes effects until it ends,
 * not the form: submitting it waits for the finished inventory.
 */
export function mayPrepare(state: AdminPageState, permission: string): boolean {
  const { context, connection } = state
  return (
    !!context &&
    !context.readOnly &&
    connection === 'connected' &&
    hasPermission(context.permissions, permission)
  )
}

/** Whether an effect may start: it is decided on a finished, verified inventory. */
export function mayEffect(state: AdminPageState, permission: string): boolean {
  return mayPrepare(state, permission) && state.inventoryAuthoritative && !state.loading
}
