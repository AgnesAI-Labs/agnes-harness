export async function withReactActEnvironment(runTest: () => Promise<void>) {
  const key = 'IS_REACT_ACT_ENVIRONMENT'
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { configurable: true, value: true })

  try {
    await runTest()
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  }
}
