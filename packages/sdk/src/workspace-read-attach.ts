import type { SessionAttachParams, SessionAttachResult } from '@agnes/protocol'
import type { Client } from './client.js'
import type { CallOptions, InitializeInfo } from './client-types.js'
import { ProtocolViolation } from './errors.js'
import type { WorkspaceReadScope } from './workspace-read-scope-state.js'

const attach = '_agnes/v1/session.attach'
const detach = '_agnes/v1/session.detach'
const workspaceAttach = Symbol('workspaceReadOnAttach')
type Offer = NonNullable<SessionAttachResult['workspaceReadOnAttach']>

export type WorkspaceAttachGrant = { offer: Readonly<Offer>; isValid(): boolean }

type AttachRequest = {
  scope: WorkspaceReadScope
  canRequest(): boolean
  grant?: WorkspaceAttachGrant
  connectionCurrent?: () => boolean
}

type AttachCallOptions = CallOptions & { [workspaceAttach]?: AttachRequest }
type ConnectionOffer = {
  info: InitializeInfo
  used: boolean
  pending: Map<string, number>
  candidate?: { sessionId: string; scope: WorkspaceReadScope }
}

const handshakeOffers = new WeakSet<InitializeInfo>()
const connections = new WeakMap<Client, ConnectionOffer>()

export function recordWorkspaceAttachOffer(info: InitializeInfo): void {
  handshakeOffers.add(info)
}

export function beginWorkspaceAttachConnection(client: Client, info: InitializeInfo): void {
  if (handshakeOffers.has(info)) connections.set(client, { info, used: false, pending: new Map() })
  else connections.delete(client)
}

export function workspaceAttachOptions(
  scope: WorkspaceReadScope,
  current: () => boolean,
  checkCapabilities: () => void,
) {
  const request: AttachRequest = { scope, canRequest: current }
  const options: AttachCallOptions = { checkCapabilities, [workspaceAttach]: request }
  return {
    options,
    connectionCurrent: () => request.connectionCurrent?.() ?? true,
    grant: () => (request.canRequest() ? request.grant : undefined),
  }
}

/** Observe attachment mutations at wire dispatch, including raw calls and a second handle. */
export function beginWorkspaceAttach(
  client: Client,
  method: string,
  params: unknown,
  options: CallOptions,
  info: InitializeInfo | undefined,
  isCurrent: () => boolean,
) {
  if (method !== attach && method !== detach) return
  const request = method === attach ? (options as AttachCallOptions)[workspaceAttach] : undefined
  const connection = connections.get(client)
  const offer = connection?.info === info ? connection : undefined
  if (!offer && !request) return
  if (request) request.connectionCurrent = isCurrent

  const input = params as SessionAttachParams
  const { sessionId } = input
  const previous = offer?.candidate
  if (previous?.sessionId === sessionId && offer) {
    delete offer.candidate
    // Notify after dispatch so a scope listener cannot reenter before the mutation is sent.
    queueMicrotask(() => previous.scope.update())
  }
  const pending = offer?.pending
  const count = pending?.get(sessionId) ?? 0
  pending?.set(sessionId, count + 1)
  const candidate =
    !count &&
    offer &&
    !offer.used &&
    request?.scope.owns(client.sessions.get(sessionId)) &&
    request.canRequest()
      ? { sessionId, scope: request.scope }
      : undefined
  if (candidate && offer) {
    offer.used = true
    offer.candidate = candidate
  }
  return {
    params: candidate ? { ...input, workspaceReadOnAttach: true } : input,
    finish() {
      if (!pending) return
      const remaining = (pending.get(sessionId) ?? 1) - 1
      if (remaining === 0) pending.delete(sessionId)
      else pending.set(sessionId, remaining)
    },
    complete(result: unknown) {
      if (!request) return
      const granted = (result as SessionAttachResult).workspaceReadOnAttach
      if (granted === undefined) return
      if (!candidate)
        throw new ProtocolViolation('session.attach returned an unsolicited workspace read grant')
      const isValid = () => isCurrent() && offer?.candidate === candidate
      if (isValid() && request.canRequest()) request.grant = { offer: { ...granted }, isValid }
    },
  }
}
