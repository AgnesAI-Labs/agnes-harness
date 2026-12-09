import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostToolDispatchPort } from '@agnes/core'

type Authorize = () => Promise<() => void>
type Scope = {
  authorize: Authorize
  signal: AbortSignal
  verify?: () => void
  active: boolean
  sent: boolean
  denied: boolean
}
const invocation = new AsyncLocalStorage<Scope>()

const preparation = new AsyncLocalStorage<AbortSignal>()

export function withDriverPreparation<T>(signal: AbortSignal, work: () => T) {
  return preparation.run(signal, work)
}

export function checkDriverPreparation(signal?: AbortSignal) {
  preparation.getStore()?.throwIfAborted()
  signal?.throwIfAborted()
  const scope = invocation.getStore()
  if (scope) {
    try {
      if (scope.denied || !scope.active) throw new Error('Computer Use invocation revoked')
      scope.signal?.throwIfAborted()
      scope.verify?.()
    } catch (error) {
      scope.denied = true
      throw error
    }
  }
}

/** Runs the final synchronous check and launch together, including injected platform runners. */
export async function authorizedDriverCommand<T>(launch: () => T) {
  const check = await driverAuthorization(false)
  preparation.getStore()?.throwIfAborted()
  check?.()
  return launch()
}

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
    if (scope.denied) throw new Error('Computer Use invocation revoked')
    const verify = await scope.authorize()
    scope.verify = verify
    return () => {
      try {
        if (!scope.active || scope.denied) throw new Error('Computer Use invocation closed')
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
    } catch (error) {
      if (!scope.denied && !scope.signal?.aborted) throw error
      return { phase: scope.sent ? 'may_have_sent' : 'not_sent', error }
    } finally {
      scope.active = false
    }
  }
}
