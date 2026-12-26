import type { AttachedFeed } from '@agnes/daemon-foundation/local/attached'
import { type AttachPrefs, type CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { hasPermissionTurn } from '@agnes/daemon-foundation/registry'
import { isResponse, type JsonRpcMessage } from '@agnes/daemon-foundation/rpc'
import { type SessionAttachResult, validateMethod } from '@agnes/protocol'
import type { SessionEntry } from './sessions.js'
import {
  stageAttachedWorkspaceReads,
  type WorkspaceReadCancellationSource,
} from './workspace-read-cancellation.js'

type PreparedReply = {
  fallback: object
  pending?: { valid(): boolean; commit(): void; verified?: boolean }
}
type WorkspaceReadOffer = NonNullable<SessionAttachResult['workspaceReadOnAttach']>

/** The default supervisor uses the existing synchronous transport handoff for optional attach grants. */
export class WorkspaceReadAttachEndpoint extends LocalEndpoint {
  private readonly prepared = new WeakMap<object, PreparedReply>()
  private eligible = false
  private stopping = false

  canOfferWorkspaceReadOnAttach(cx: WorkspaceReadCancellationSource): boolean {
    return (
      this.conn.authKind === 'local' &&
      this.conn.credentialKind === 'local' &&
      !this.conn.bundledApp &&
      cx.sessionReadCancellationWorker !== undefined &&
      cx.sessionReadCancellationWorker() === undefined
    )
  }

  offerWorkspaceReadOnAttach(result: object, fallback: object): void {
    this.prepared.set(result, {
      fallback,
      pending: {
        valid: () => this.conn.initialized,
        commit: () => {
          this.eligible = true
        },
      },
    })
  }

  takeWorkspaceReadOnAttach(call: CallContext): boolean {
    if (!this.eligible || !this.isCurrent(call)) return false
    this.eligible = false
    return true
  }

  isCurrent(call: CallContext): boolean {
    return !this.stopping && !call.signal.aborted && this.conn === call.conn && this.conn.initialized
  }

  prepareAttachReply(
    fallback: SessionAttachResult,
    workspaceReadOnAttach: WorkspaceReadOffer,
    valid: () => boolean,
    commit: () => void,
  ): SessionAttachResult {
    const result = { ...fallback, workspaceReadOnAttach }
    if (!validateMethod('_agnes/v1/session.attach', 'result', result).ok) return fallback
    this.prepared.set(result, { fallback, pending: { valid, commit } })
    return result
  }

  private replyFor(message: JsonRpcMessage): PreparedReply | undefined {
    if (isResponse(message) && message.result && typeof message.result === 'object')
      return this.prepared.get(message.result)
  }

  override beforeSend(message: JsonRpcMessage): JsonRpcMessage {
    const checked = super.beforeSend(message)
    const reply = this.replyFor(checked)
    if (!reply) return checked
    const pending = reply.pending
    if (pending) pending.verified = false
    try {
      if (!this.stopping && pending?.valid()) {
        pending.verified = true
        return checked
      }
    } catch {
      // The optional offer must never change the ordinary reply or subscription.
    }
    // The transport may have encoded checked already. A different object forces re-encoding.
    return { ...checked, result: reply.fallback }
  }

  override finishSend(message: JsonRpcMessage, sent: boolean): void {
    super.finishSend(message, sent)
    const reply = this.replyFor(message)
    if (!reply) return
    const pending = reply.pending
    // Keep the ordinary result for any repeated handoff, without retaining live attachment state.
    delete reply.pending
    if (sent && !this.stopping && pending?.verified) pending.commit()
  }

  override async handle(message: JsonRpcMessage): Promise<JsonRpcMessage | undefined> {
    const response = await super.handle(message)
    if (!response || !this.replyFor(response)) return response
    const checked = this.beforeSend(response)
    this.finishSend(response, checked === response)
    return checked
  }

  override stopIntake(): void {
    this.stopping = true
    super.stopIntake()
  }

  override close(): Promise<void> {
    this.stopping = true
    return super.close()
  }
}

type AttachSource = WorkspaceReadCancellationSource & {
  readOwnerStamp?: () => symbol | undefined
  registry: {
    readonly permissionScope?: object
    get(sessionId: string): SessionEntry | undefined
  }
}

export function prepareWorkspaceReadOnAttach(
  ep: LocalEndpoint,
  cx: AttachSource,
  attached: ReadonlyMap<string, AttachedFeed>,
  input: {
    call: CallContext
    prefs: AttachPrefs
    entry: SessionEntry
    feed: AttachedFeed
    sessionId: string
    requireOwner(sessionId: string): void
  },
): ((ordinary: SessionAttachResult) => SessionAttachResult) | undefined {
  const { call, prefs, entry, feed, sessionId, requireOwner } = input
  const permissionScoped = () => hasPermissionTurn(sessionId, cx.registry.permissionScope ?? cx.registry)
  if (!(ep instanceof WorkspaceReadAttachEndpoint)) return undefined

  try {
    if (permissionScoped() || !ep.takeWorkspaceReadOnAttach(call)) return undefined
    const principal = call.conn.principalId
    const generation = entry.generation
    const admission = entry.ac
    const ownerStamp = cx.readOwnerStamp?.()
    const valid = () => {
      if (
        !ep.isCurrent(call) ||
        call.conn.principalId !== principal ||
        permissionScoped() ||
        attached.get(sessionId) !== feed ||
        call.conn.attached.get(sessionId) !== prefs ||
        admission.signal.aborted
      )
        return false
      const current = cx.registry.get(sessionId)
      if (
        !current ||
        current.fenced ||
        current.session !== entry.session ||
        current.ac !== admission ||
        current.generation !== generation ||
        !(entry.sameEntry?.(current) ?? entry === current)
      )
        return false
      requireOwner(sessionId)
      return true
    }
    const grant = stageAttachedWorkspaceReads(cx, call.conn, sessionId, entry.session, valid)
    if (!grant) return undefined
    const verifyHandoff = () => cx.readOwnerStamp?.() === ownerStamp && grant.valid()
    return (ordinary) =>
      grant.valid() ? ep.prepareAttachReply(ordinary, grant.offer, verifyHandoff, grant.commit) : ordinary
  } catch {
    return undefined
  }
}
