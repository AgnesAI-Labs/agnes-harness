import { AsyncLocalStorage } from 'node:async_hooks'
import type { HostToolDispatchInput, HostToolDispatchPort } from '@agnes/core'

// A native provider can await user interaction between Host admission and the device write.
// Its live grant check must also see the invoking worker's workspace/history authority.
const dispatch = new AsyncLocalStorage<{ check?: () => void }>()

export function nativeDispatchCurrent(): boolean {
  const scope = dispatch.getStore()
  if (!scope) return true
  if (!scope.check) return false
  try {
    scope.check()
    return true
  } catch {
    delete scope.check
    return false
  }
}

export function authorizedNativeDispatch(port: HostToolDispatchPort) {
  return async (
    input: HostToolDispatchInput,
    authorize: () => Promise<() => void>,
    preInvokeDenied?: () => boolean,
  ) => {
    const { signal, nativeActionInvocation } = input.context
    const refused = { phase: 'not_sent', error: new Error('Native action authorization changed') }
    if (input.attempt !== 1 || !nativeActionInvocation || signal.aborted) return refused
    const scope: { check?: () => void } = {}
    try {
      const verify = await authorize()
      scope.check = () => {
        signal.throwIfAborted()
        verify()
      }
      scope.check()
    } catch {
      return refused
    }
    try {
      const observation = await dispatch.run(scope, () => port.dispatch(input))
      // Only Core can attest that its final check refused entry to the tool. Once entered,
      // cancellation or loss of authority cannot prove that the device received nothing.
      if (preInvokeDenied?.()) return refused
      if (!scope.check || signal.aborted) return { phase: 'may_have_sent', error: refused.error }
      return observation
    } finally {
      delete scope.check
    }
  }
}
