import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostToolDispatchPort } from '@agnes/core'

type Authorize = () => Promise<() => void>
type Scope = { authorize: Authorize; active: boolean; sent: boolean; denied: boolean }
const invocation = new AsyncLocalStorage<Scope>()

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
  return async (input: Parameters<HostToolDispatchPort['dispatch']>[0], authorize: Authorize) => {
    const scope = { authorize, active: true, denied: false, sent: false }
    try {
      const check = await authorize()
      check()
    } catch {
      return { phase: 'not_sent', error: new Error('Computer Use authorization changed') }
    }
    try {
      const observation = await invocation.run(scope, () => port.dispatch(input))
      return scope.denied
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
