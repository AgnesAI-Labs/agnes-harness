import type {
  SessionCreator,
  SessionPrincipalOwnership,
} from '@agnes/daemon-foundation/storage/session-ownership'
import type { WorkspaceBindingEnvelope, WorkspaceCatalog } from '@agnes/daemon-foundation/storage/workspaces'
import type { Host, WorkspaceBinding } from '@agnes/host'
import type { LocalContext } from './methods/acp.js'

export class SessionAdmissionDenied extends Error {
  readonly reason = 'session owner unavailable' as const
  constructor(readonly sessionId: string) {
    super('session owner unavailable')
    this.name = 'SessionAdmissionDenied'
  }
}

export type SessionAdmissionPort = {
  reserve(sessionKey: string, cwd: string): Promise<{ binding: WorkspaceBinding; reservedNew: boolean }>
  activate(sessionKey: string, reservedNew: boolean): void
}

/** Ownership may be active before the worker has written the ledger. Only a confirmed empty
 * ledger and the original principal's new-session reservation permit replaying creation. */
export async function unfinishedNewSession(
  cx: Pick<LocalContext, 'hasSessionLedger' | 'registry' | 'sessionOwnership'>,
  key: string,
  principalId: string,
): Promise<boolean> {
  try {
    if (cx.registry.get(key) || !cx.sessionOwnership?.ownsNewReservation(key, principalId)) return false
    return (await cx.hasSessionLedger?.(key)) === false && cx.registry.get(key) === undefined
  } catch {
    return false
  }
}

/**
 * The durable half of session/new: claim the key for this principal and bind the workspace.
 * Opening the ledger and activateNew stay with the caller, because import must not activate until
 * the body has landed (and the import path has rolled back a failed body).
 */
export async function reserveOwnedSession(input: {
  ownership: SessionPrincipalOwnership
  workspaces: WorkspaceCatalog
  principalId: string
  sessionKey: string
  canonicalRoot: string
  extraRoots?: readonly string[]
  hasSessionFact: boolean
  /** Recorded only by a first reservation; a replay keeps the creator, or the absence of one, it began with. */
  creator?: SessionCreator
}): Promise<{ envelope: WorkspaceBindingEnvelope; reservedNew: boolean }> {
  if (
    input.creator === 'handoff' &&
    (input.hasSessionFact || input.ownership.ownsNewReservation(input.sessionKey, input.principalId)) &&
    input.ownership.creator(input.sessionKey) !== 'handoff'
  )
    throw new SessionAdmissionDenied(input.sessionKey)
  let reservedNew = false
  if (input.hasSessionFact) {
    try {
      const active = input.ownership.resolve(input.sessionKey)
      if (active?.principalId === input.principalId) {
        // An already active session is idempotent for its authenticated owner.
      } else if (input.ownership.ownsNewReservation(input.sessionKey, input.principalId)) {
        reservedNew = true
      } else throw new SessionAdmissionDenied(input.sessionKey)
    } catch (error) {
      if (error instanceof SessionAdmissionDenied) throw error
      throw new SessionAdmissionDenied(input.sessionKey)
    }
  } else {
    try {
      if (!input.ownership.bindNew(input.sessionKey, input.principalId, input.creator))
        throw new SessionAdmissionDenied(input.sessionKey)
      reservedNew = true
    } catch (error) {
      if (error instanceof SessionAdmissionDenied) throw error
      throw new SessionAdmissionDenied(input.sessionKey)
    }
  }
  const envelope = await input.workspaces.authorizeAndBind(
    input.sessionKey,
    input.canonicalRoot,
    input.extraRoots,
  )
  return { envelope, reservedNew }
}

export function createSessionAdmissionPort(input: {
  ownership: SessionPrincipalOwnership
  workspaces: WorkspaceCatalog
  host: {
    acceptWorkspaceBinding: Host['acceptWorkspaceBinding']
    kernel: Pick<Host['kernel'], 'get'>
    sessionGeneration?: Host['sessionGeneration']
  }
  principalId: string
}): SessionAdmissionPort {
  return {
    async reserve(sessionKey, cwd) {
      const directory = await input.workspaces.validate(cwd)
      const hasSessionFact =
        input.workspaces.sessionPath(sessionKey) !== undefined ||
        input.host.kernel.get(sessionKey) !== undefined ||
        input.host.sessionGeneration?.(sessionKey) !== undefined
      const { envelope, reservedNew } = await reserveOwnedSession({
        ownership: input.ownership,
        workspaces: input.workspaces,
        principalId: input.principalId,
        sessionKey,
        canonicalRoot: directory.path,
        hasSessionFact,
      })
      return {
        binding: input.host.acceptWorkspaceBinding(envelope, sessionKey),
        reservedNew,
      }
    },
    activate(sessionKey, reservedNew) {
      if (reservedNew && !input.ownership.activateNew(sessionKey, input.principalId))
        throw new SessionAdmissionDenied(sessionKey)
    },
  }
}
