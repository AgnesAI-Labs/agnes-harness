import { act as reactAct } from 'react'

export async function act<T>(callback: () => Promise<T>) {
  const key = 'IS_REACT_ACT_ENVIRONMENT'
  const previous = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value: true, writable: true, configurable: true })
  try {
    return await reactAct(callback)
  } finally {
    if (previous) Object.defineProperty(globalThis, key, previous)
    else Reflect.deleteProperty(globalThis, key)
  }
}
