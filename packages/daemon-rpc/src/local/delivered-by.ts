import { BUNDLED_APP_CLIENT_PREFIX } from '@agnes/daemon-foundation/local/bundled-app'
import { type ConnectionState, connActor } from '@agnes/daemon-foundation/local/endpoint'
import type { SessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import { rpcError } from '@agnes/protocol'
import type { SessionEntry } from './sessions.js'

type Message = Parameters<SessionEntry['session']['enqueue']>[1]

// Transport authentication identifies the app. Only a separate human admission can grant human authority.
export function inputAuthor(
  conn: Pick<ConnectionState, 'bundledApp'>,
  actor: Message['actor'],
): Message['actor'] {
  return conn.bundledApp ? { ...actor, attrs: { ...actor.attrs, inputAuthor: 'application' } } : actor
}

/**
 * The input with the display-only fact that the bundled application delivered it, when, and only when, all three hold
 * at delivery: the connection is the bundled application's (the proof the auth gate verified for its client id), its
 * principal actively owns the session, and the session's first reservation recorded the bundled application as its
 * creator. Anything else, including an unreadable ownership record, a session reserved before creators were kept, and a
 * person pasting the very same text, is returned as it came. The content never decides: only those server facts do.
 *
 * The fact only lets a reader tell an app's delivery from a person's message. The input keeps its trust, its place in
 * the queue and what the model reads, and its command, admission and receipt are the caller's, unchanged.
 */
export function withDeliveredBy(
  ownership: Pick<SessionPrincipalOwnership, 'resolve' | 'creator'> | undefined,
  conn: Pick<ConnectionState, 'bundledApp' | 'principalId' | 'clientId'>,
  sessionId: string,
  message: Message,
): Message {
  if (conn.bundledApp !== true || !ownership || !conn.clientId.startsWith(BUNDLED_APP_CLIENT_PREFIX))
    return message
  const appId = conn.clientId.slice(BUNDLED_APP_CLIENT_PREFIX.length)
  if (!appId || appId.length > 256) return message
  try {
    if (ownership.resolve(sessionId)?.principalId !== conn.principalId) return message
    if (ownership.creator(sessionId) !== 'bundled-app') return message
  } catch {
    return message
  }
  return { ...message, deliveredBy: { kind: 'bundled-app', appId } }
}

/**
 * The actor of an input whose client says nobody attends it (`agh -p`, `agh run`, an application such as Superagent).
 * The turn the input opens offers no tool that waits on a person, and a decision nobody answers there is refused back
 * to the model unless the preset parks for approval. Declared per input, because the same session may be attended
 * again later. `approval` is a prompt's own policy for approvals in that turn.
 */
export function unattendedActor(actor: Message['actor'], approval?: 'notify' | 'refuse'): Message['actor'] {
  return {
    ...actor,
    attrs: {
      ...actor.attrs,
      interaction: 'unattended',
      ...(approval ? { unattendedApproval: approval } : {}),
    },
  }
}

/**
 * Resolve the local listener's bootstrap identity; keep specific subjects already minted by the endpoint. An input that
 * says nobody attends it (`unattended: true`) gets `unattendedActor`; a flag that is present but not a boolean is refused.
 */
export async function authenticatedInputActor(
  conn: ConnectionState,
  sessionKey: string,
  resolve?: (credential: unknown, surface: 'session', key: string) => Promise<Message['actor']>,
  unattended?: unknown,
) {
  if (unattended !== undefined && typeof unattended !== 'boolean')
    throw rpcError('INVALID_PARAMS', { reason: 'invalid unattended flag' })
  const actor =
    conn.principalId === 'local' && conn.authKind === 'local' && conn.credentialKind === 'local' && resolve
      ? await resolve(conn.credential, 'session', sessionKey)
      : connActor(conn)
  return unattended ? unattendedActor(inputAuthor(conn, actor)) : inputAuthor(conn, actor)
}
