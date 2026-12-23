import { CoreError } from '@agnes/core'
import { runAnsweredParkedCall as runCore } from '@agnes/core/internal/answered-parked-run'
import type { ExtensionActivationBarrier } from '@agnes/host-extensions/ext-host/activation-barrier'
import { type ObservabilityProvider, withObservedSession } from '@agnes/observability'
import type { Host } from './host.js'
import type { HostSession } from './host-session.js'

const closed = () => new CoreError('E_CLOSED', 'Host session runner unavailable')

const bindings = new WeakMap<
  HostSession,
  {
    activation: ExtensionActivationBarrier
    observability: ObservabilityProvider | undefined
    closing: AbortController
    lifetime: AbortSignal
    published: boolean
  }
>()

/** A bound session can dispatch only after the outer Host has also completed publication. */
export function publishAnsweredParkedSessions(host: Host): Host {
  const create = host.createSession.bind(host)
  host.createSession = async (options) => {
    const session = await create(options)
    const binding = bindings.get(session)
    if (binding) binding.published = true
    return session
  }
  return host
}

export function createAnsweredParkedBindings(
  activation: ExtensionActivationBarrier,
  observability: ObservabilityProvider | undefined,
) {
  const hostClosing = new AbortController()
  return {
    bind(session: HostSession) {
      if (hostClosing.signal.aborted || session.closingOrClosed) return
      const closing = new AbortController()
      bindings.set(session, {
        activation,
        observability,
        closing,
        lifetime: AbortSignal.any([hostClosing.signal, closing.signal]),
        published: false,
      })
    },
    revoke(session: HostSession) {
      const binding = bindings.get(session)
      bindings.delete(session)
      binding?.closing.abort(closed())
    },
    close() {
      hostClosing.abort(closed())
    },
  }
}

export const runAnsweredParkedCall: typeof runCore = async (session, claim, observers) => {
  const binding = bindings.get(session)
  if (!binding?.published || binding.lifetime.aborted || session.closingOrClosed) throw closed()
  const signal = AbortSignal.any([claim.signal, binding.lifetime])
  return binding.activation
    .admit('turn')
    .run(() =>
      withObservedSession(binding.observability, session.key, () =>
        runCore(session, { ...claim, signal }, observers),
      ),
    )
}
