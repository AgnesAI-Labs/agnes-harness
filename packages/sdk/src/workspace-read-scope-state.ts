import type { Client } from './client.js'
import type { InitializeInfo } from './client-types.js'
import { type Disposer, notifyListeners } from './events.js'
import type { Session } from './session.js'
import type { SessionReadBinding } from './session-read-cancellation.js'
import { beginWorkspaceAttachConnection, type WorkspaceAttachGrant } from './workspace-read-attach.js'

const connections = new WeakMap<Client, symbol>()
const scopes = new WeakMap<Session, WorkspaceReadScope>()
const ordinaryReads = new WeakSet<Session>()

export function withOrdinaryWorkspaceReads<T>(session: Session, run: () => T): T {
  if (ordinaryReads.has(session)) return run()
  ordinaryReads.add(session)
  try {
    return run()
  } finally {
    ordinaryReads.delete(session)
  }
}

export function trackPermissionWorkspaceReads(session: Session, active: () => boolean): void {
  const scope = scopes.get(session)
  if (scope) scope.permissionActive = active
}

export function attachedWorkspaceReadBinding(session: Session): SessionReadBinding | undefined {
  const attachment = scopes.get(session)?.attachment()
  if (attachment) return { ...attachment, initializing: session.client.initialize() }
}

/** Snapshot for reuse of an already-read workspace file within the current SDK binding. */
export function workspaceReadScope(session: Session): symbol | undefined {
  return scopes.get(session)?.snapshot()
}

/** Observe scope changes without starting a read or a connection. */
export function subscribeWorkspaceReadScope(session: Session, listener: () => void): () => void {
  return scopes.get(session)?.subscribe(listener) ?? (() => {})
}

export function beginWorkspaceReadConnection(client: Client, info: InitializeInfo): void {
  connections.set(client, Symbol())
  beginWorkspaceAttachConnection(client, info)
}

export function beginWorkspaceReadOpen(session: Session): (opened: boolean) => void {
  return scopes.get(session)?.beginOpen() ?? (() => {})
}

type Binding = { connection: symbol; generation: number; cwd: string | undefined; scope: symbol }

export class WorkspaceReadScope {
  private binding: Binding | undefined
  private attachedConnection: symbol | undefined
  private suspended = false
  private invalidations = 0
  private opening = 0
  private grant: { generation: number; value: WorkspaceAttachGrant } | undefined
  permissionActive?: () => boolean
  private readonly listeners = new Set<() => void>()
  private offConnection: Disposer | undefined

  constructor(
    private readonly session: Session,
    private readonly isRestoring: () => boolean,
  ) {
    scopes.set(session, this)
  }

  owns(session: Session | undefined): boolean {
    return this.session === session
  }

  readLifetime(): () => boolean {
    const { cwd } = this.session
    const invalidations = this.invalidations
    const permissionActive = this.permissionActive?.()
    return () =>
      this.invalidations === invalidations &&
      this.session.cwd === cwd &&
      this.permissionActive?.() === permissionActive
  }

  allowsReadFallback(): boolean {
    return !ordinaryReads.has(this.session) && !this.permissionActive?.()
  }

  attachmentEligibility(): () => boolean {
    const allowed = !ordinaryReads.has(this.session)
    const invalidations = this.invalidations
    return () =>
      allowed && this.invalidations === invalidations && this.opening === 0 && !this.permissionActive?.()
  }

  attachment(): Omit<SessionReadBinding, 'initializing'> | undefined {
    if (ordinaryReads.has(this.session) || this.permissionActive?.()) return
    const scope = this.snapshot()
    const workspaceAttachment = this.grant?.value
    if (scope && workspaceAttachment)
      return { sessionId: this.session.id, workspaceAttachment, isCurrent: () => this.snapshot() === scope }
  }

  retireGrant(): boolean {
    if (!this.grant) return false
    this.grant = undefined
    this.binding = undefined
    return true
  }

  snapshot(): symbol | undefined {
    const { client, closed, attached, cwd, generation } = this.session
    const connection = connections.get(client)
    if (this.grant) {
      const valid = this.grant.value.isValid()
      if (!valid) this.attachedConnection = undefined
      if (!valid || !attached || this.grant.generation !== generation) this.retireGrant()
    }
    if (
      !connection ||
      this.attachedConnection !== connection ||
      client.connectionState !== 'connected' ||
      client.isClosed ||
      closed ||
      !attached ||
      this.opening !== 0 ||
      this.suspended ||
      this.isRestoring()
    ) {
      this.binding = undefined
      return undefined
    }
    const binding = this.binding
    if (binding?.connection === connection && binding.generation === generation && binding.cwd === cwd)
      return binding.scope
    const scope = Symbol()
    this.binding = { connection, generation, cwd, scope }
    return scope
  }

  invalidateAttachment(): void {
    // A load can renew the scope of a confirmed attachment, but only attach can confirm it again.
    this.attachedConnection = undefined
    this.invalidate()
  }

  private invalidate(): void {
    this.invalidations++
    this.retireGrant()
    this.suspended = true
    this.update()
  }

  // An explicit load may reopen a reclaimed worker without changing the cursor or workspace.
  beginOpen(): (opened: boolean) => void {
    const { client } = this.session
    const connection = connections.get(client)
    const invalidation = this.invalidations + 1
    this.opening++
    this.invalidate()
    return (opened) => {
      this.opening--
      if (this.invalidations === invalidation && connections.get(client) === connection)
        this.suspended = !opened
      this.update()
    }
  }

  confirmAttachment(rebound: boolean, grant?: WorkspaceAttachGrant): void {
    this.retireGrant()
    if (grant?.isValid()) {
      this.binding = undefined
      this.grant = { generation: this.session.generation, value: grant }
    }
    this.attachedConnection = connections.get(this.session.client)
    this.update(rebound)
  }

  update(rebound = false): void {
    if (rebound) this.suspended = false
    this.snapshot()
    notifyListeners(this.listeners, 'workspace read scope')
    if (!this.session.closed && !this.session.client.isClosed) return
    this.listeners.clear()
    this.offConnection?.()
    this.offConnection = undefined
  }

  subscribe(listener: () => void): Disposer {
    const { client, closed } = this.session
    if (closed || client.isClosed) return () => {}
    let previous = this.snapshot()
    // Each registration has its own lifetime, even for repeated callbacks.
    const notify = () => {
      if (!this.listeners.has(notify)) return
      const next = this.snapshot()
      if (next === previous) return
      previous = next
      listener()
    }
    this.listeners.add(notify)
    this.offConnection ??= client.on('connectionStateChanged', () => this.update())
    return () => {
      if (!this.listeners.delete(notify) || this.listeners.size !== 0) return
      this.offConnection?.()
      this.offConnection = undefined
    }
  }
}
