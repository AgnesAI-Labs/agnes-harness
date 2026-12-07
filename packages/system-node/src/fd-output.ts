import { nativeLoadError } from './native-error.js'
import { linux } from './native-platform.js'

type FdOutput = {
  tryWriteSocketNonBlocking(fd: number, bytes: Uint8Array, offset: number, length: number): number
  tryWritePipeNonBlocking: FdOutput['tryWriteSocketNonBlocking']
  getPipeQueuedBytes(fd: number): number | null
  getFdBlocking(fd: number): boolean
  setFdBlocking(fd: number, blocking: boolean): void
}

export type NativeFdOutput = Partial<FdOutput> & { fdOutputPipeVersion?: number }

// Windows and older native artifacts do not implement these POSIX operations.
export function fdOutputMethods(
  load: () => NativeFdOutput,
): FdOutput & { linuxPipeOutputSupport(): boolean | undefined } {
  function method<K extends keyof FdOutput>(name: K): FdOutput[K] {
    const methods: Partial<FdOutput> = load()
    const fn = methods[name]
    if (!fn) throw nativeLoadError(undefined)
    return fn
  }
  return {
    linuxPipeOutputSupport() {
      if (!linux) return undefined
      try {
        const addon = load()
        return (
          Number.isInteger(addon.fdOutputPipeVersion) &&
          (addon.fdOutputPipeVersion ?? 0) >= 2 &&
          typeof addon.tryWritePipeNonBlocking === 'function' &&
          typeof addon.getPipeQueuedBytes === 'function'
        )
      } catch {
        return false
      }
    },
    tryWriteSocketNonBlocking: (fd, bytes, at, len) =>
      method('tryWriteSocketNonBlocking')(fd, bytes, at, len),
    tryWritePipeNonBlocking: (fd, bytes, at, len) => method('tryWritePipeNonBlocking')(fd, bytes, at, len),
    getPipeQueuedBytes(fd) {
      try {
        return load().getPipeQueuedBytes?.(fd) ?? null
      } catch {
        return null // Optional evidence of consumption when the native addon is unavailable.
      }
    },
    getFdBlocking: (fd) => method('getFdBlocking')(fd),
    setFdBlocking: (fd, blocking) => method('setFdBlocking')(fd, blocking),
  }
}
