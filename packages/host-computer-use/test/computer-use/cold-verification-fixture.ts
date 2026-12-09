import { authorizedComputerUseDispatch } from '../../src/computer-use/dispatch-authorization.js'
import { createComputerUseHostDispatchPort } from '../../src/computer-use/host-dispatch.js'
import { createLazyComputerUseRuntime } from '../../src/computer-use/lazy-runtime.js'

export async function coldVerification(verify: (revoke: () => void) => Promise<unknown>) {
  let authorized = true
  const runtime = createLazyComputerUseRuntime({
    async initialize() {
      await verify(() => {
        authorized = false
      })
      throw new Error('Unexpected driver startup')
    },
  })
  const signal = new AbortController().signal
  try {
    return await authorizedComputerUseDispatch(createComputerUseHostDispatchPort())(
      {
        name: 'computer_use',
        args: { action: 'capture' },
        attempt: 1,
        context: { signal } as never,
        async invoke() {
          await runtime.backend.acquire({ key: 'cold', lane: 'main' }, signal)
          return { content: [] }
        },
      },
      async () => () => {
        if (!authorized) throw new Error('Invocation revoked')
      },
    )
  } finally {
    await runtime.dispose()
  }
}
