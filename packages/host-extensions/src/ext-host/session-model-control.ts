import { CoreError, type SessionImpl } from '@agnes/core'
import {
  type AvailableSessionModel,
  ExtensionError,
  type HookEvent,
  type PrimaryModelSnapshot,
  type SessionModelControlPort,
} from '@agnes/extension-api'
import type { ExtensionInvocation } from './invocation.js'

type PrimarySelection = Parameters<SessionModelControlPort['setPrimary']>[0]

export type SessionModelBackend = Readonly<{
  catalog(): readonly AvailableSessionModel[]
  validatePrimary(selection: PrimarySelection): void
}>

export type SessionModelInvocation = SessionModelBackend & {
  bindSession(owner: string): () => SessionImpl
}

const unsupported = (message: string) => new CoreError('E_UNSUPPORTED', message)

function currentPrimary(session: SessionImpl): PrimaryModelSnapshot {
  const view = session.preset.model
  const route = view.route.primary
  const model = view.id.primary
  if (!route || !model) throw unsupported('session has no resolved primary model')
  const thinking = view.thinking.primary
  return Object.freeze({ route, model, ...(thinking === undefined ? {} : { thinking }) })
}

function assertModelGrant(granted: () => boolean): void {
  if (!granted()) throw new ExtensionError('E_LEASE_EXPIRED', 'session model control grant revoked')
}

export function modelWriteHook(event: HookEvent): boolean {
  return event === 'session_start' || event === 'before_step' || event === 'turn_stopping'
}

export function bindSessionModelBackend(
  backend: SessionModelBackend,
  invocation: ExtensionInvocation,
): SessionModelInvocation {
  return {
    ...backend,
    bindSession(owner) {
      const token = invocation.admission()?.token
      return () => {
        const call = invocation.admission()
        if (
          !call?.active ||
          call.token !== token ||
          call.owner !== owner ||
          call.signal.aborted ||
          call.session.closingOrClosed
        )
          throw new ExtensionError('E_LEASE_EXPIRED', 'session model invocation expired', { extId: owner })
        return call.session
      }
    },
  }
}

/** A captured port cannot be reused by another callback, even of the same extension and session. */
export function sessionModelInvocation(
  backend: SessionModelInvocation | undefined,
  owner: string,
  alive: () => void,
  granted: () => boolean,
  writable: boolean,
): { port: SessionModelControlPort; assertActive(): void } | undefined {
  if (!backend) return undefined
  const resolve = backend.bindSession(owner)
  const activeSession = () => {
    const session = resolve()
    alive()
    assertModelGrant(granted)
    return session
  }
  return {
    assertActive: activeSession,
    port: Object.freeze<SessionModelControlPort>({
      current: () => currentPrimary(activeSession()),
      catalog() {
        activeSession()
        return backend.catalog()
      },
      async setPrimary(input) {
        const session = activeSession()
        if (!writable) throw unsupported('session model changes are not allowed at this invocation boundary')
        const start = session.state.session
        if (
          session.d.roleDelegation ||
          session.d.delegation ||
          start?.delegation ||
          start?.imported ||
          (start as { fork?: unknown } | undefined)?.fork
        )
          throw unsupported('only a top-level session can change its primary model')
        if ((session.d.log.parent || start?.parent) && session.state.humanFork !== true)
          throw unsupported('only a top-level session can change its primary model')
        const { route, model, thinking } = input
        const selection = { route, model, ...(thinking === undefined ? {} : { thinking }) }
        backend.validatePrimary(selection)
        await session.setModel({ slot: 'primary', ...selection })
        return currentPrimary(session)
      },
    }),
  }
}

export function profileSessionModels(
  catalog: SessionModelBackend['catalog'],
  alive: () => void,
  granted: () => boolean,
): SessionModelControlPort {
  return Object.freeze<SessionModelControlPort>({
    current() {
      throw unsupported('profile services do not have a session model')
    },
    catalog() {
      alive()
      assertModelGrant(granted)
      return catalog()
    },
    async setPrimary() {
      throw unsupported('profile services cannot change a session model')
    },
  })
}
