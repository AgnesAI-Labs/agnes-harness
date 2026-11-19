import type { ExtensionActivationBarrier } from '@agnes/host-extensions/ext-host/activation-barrier'
import type { HostSession } from './host-session.js'

/**
 * Admits every run of a Host session through the extension activation barrier as one turn. The
 * returned binder supplies the title promotion once the session's background has started: a cold
 * Observer command opens a session without running it, so its title model work waits for a real run.
 */
export function admitSessionTurns(session: HostSession, barrier: ExtensionActivationBarrier) {
  let promoteTitle: (() => void) | undefined
  const run = session.run.bind(session)
  ;(session as HostSession & { run: HostSession['run'] }).run = (options) => {
    const invocation = barrier.admit('turn')
    return invocation.run(() => {
      promoteTitle?.()
      return run(options)
    }) as ReturnType<HostSession['run']>
  }
  return (promote: () => void): void => {
    promoteTitle = promote
  }
}
