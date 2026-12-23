import type { Client } from './client.js'
import { type Disposer, notifyListeners } from './events.js'
import type { Session } from './session.js'

const connections = new WeakMap<Client, symbol>()
const scopes = new WeakMap<Session, WorkspaceReadScope>()

/** Snapshot for reuse of an already-read workspace file within the current SDK binding. */
export function workspaceReadScope(session: Session): symbol | undefined {
  return scopes.get(session)?.snapshot()
}

/** Observe scope changes without starting a read or a connection. */
export function subscribeWorkspaceReadScope(session: Session, listener: () => void): () => void {
  return scopes.get(session)?.subscribe(listener) ?? (() => {})
}

export function beginWorkspaceReadConnection(client: Client): void {
  connections.set(client, Symbol())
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
  private readonly listeners = new Set<() => void>()
  private offConnection: Disposer | undefined

  constructor(
    private readonly session: Session,
    private readonly isRestoring: () => boolean,
  ) {
    scopes.set(session, this)
  }

  snapshot(): symbol | undefined {
    const { client, closed, attached, cwd, generation } = this.session
    const connection = connections.get(client)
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

  confirmAttachment(rebound: boolean): void {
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
