import type { CallContext } from '@agnes/daemon-foundation/local/endpoint'

/** The owner method (and channel, for activate/revoke/configure) bound into one admin operation's guard. */
export type ObserverGuardScope = Readonly<{ method: string; channel?: 'otlp' | 'usage' | 'trajectory' }>
export type ObserverAdminAuthorize = (
  context: unknown,
  write: boolean,
  sessionId?: string,
  scope?: ObserverGuardScope,
) => Promise<{ readOnly: boolean }>

/**
 * The Observer admin endpoint guard: local admin authority, then the session owner. For an id with no
 * ordinary row, the child branch may admit the active owner of a live child's parent, only for the
 * operation's bound OTLP cases (A3); every other case keeps the ordinary owner refusal.
 */
export function observerAdminGuard(input: {
  local(caller: CallContext, write: boolean): void
  owner(sessionId: string, caller: CallContext): void
  child?(sessionId: string, caller: CallContext, scope?: ObserverGuardScope): Promise<boolean>
  readOnly(caller: CallContext): Promise<boolean>
}): ObserverAdminAuthorize {
  return async (raw, write, sessionId, scope) => {
    const caller = raw as CallContext
    caller.signal.throwIfAborted()
    input.local(caller, write)
    if (sessionId !== undefined && !(await input.child?.(sessionId, caller, scope)))
      input.owner(sessionId, caller)
    return { readOnly: await input.readOnly(caller) }
  }
}
