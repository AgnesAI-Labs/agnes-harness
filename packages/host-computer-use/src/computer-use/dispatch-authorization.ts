import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostToolDispatchPort } from '@agnes/core'

type Authorize = () => Promise<() => void>
type Scope = { authorize: Authorize; signal: AbortSignal; active: boolean; sent: boolean; denied: boolean }
const invocation = new AsyncLocalStorage<Scope>()

export function driverStartupSignal(lifetime: AbortSignal) {
  const signal = invocation.getStore()?.signal
  return signal ? AbortSignal.any([signal, lifetime]) : lifetime
}

export function driverCleanup<T>(cleanup: () => T): T {
  return invocation.exit(cleanup)
}

export function driverAuthorization(toolCall: boolean) {
  const scope = invocation.getStore()
  return scope && prepareDriverSend(scope, toolCall)
}

async function prepareDriverSend(scope: Scope, toolCall: boolean) {
  try {
    const verify = await scope.authorize()
    return () => {
      try {
        if (!scope.active) throw new Error('Computer Use invocation closed')
        scope.signal?.throwIfAborted()
        verify()
        scope.sent ||= toolCall
      } catch (error) {
        scope.denied = true
        throw error
      }
    }
  } catch (error) {
    scope.denied = true
    throw error
  }
}

export function authorizedComputerUseDispatch(port: HostToolDispatchPort) {
  return async (
    input: Parameters<HostToolDispatchPort['dispatch']>[0],
    authorize: Authorize,
    preInvokeDenied?: () => boolean,
  ) => {
    const scope = { authorize, signal: input.context.signal, active: true, denied: false, sent: false }
    try {
      const check = await prepareDriverSend(scope, false)
      check()
    } catch {
      return { phase: 'not_sent', error: new Error('Computer Use authorization changed') }
    }
    try {
      const observation = await invocation.run(scope, () => port.dispatch(input))
      return scope.denied || preInvokeDenied?.() || scope.signal?.aborted
        ? {
            phase: scope.sent ? 'may_have_sent' : 'not_sent',
            error: new Error('Computer Use authorization changed'),
          }
        : observation
    } finally {
      scope.active = false
    }
  }
}
