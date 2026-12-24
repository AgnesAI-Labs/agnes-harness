import type { ComputerUseService, RuntimeFactory, RuntimePorts } from '@agnes/cua'
import type { LaunchSpec, Overlay, Registry } from '@agnes/cua-contract'

export * from './admission.js'
export * from './installer/index.js'
export * from './registry.js'

export function createComputerUseService(
  registry: Registry,
  runtime: RuntimeFactory,
  ports: RuntimePorts,
  target: LaunchSpec,
  overlay?: Overlay,
): ComputerUseService & { open(signal: AbortSignal): Promise<void> } {
  const provider = registry.resolve(target.platform)
  const spec = Object.freeze({ ...target })
  const life = new AbortController()
  let starting: Promise<ComputerUseService> | undefined
  let closing: Promise<void> | undefined
  function start() {
    life.signal.throwIfAborted()
    if (starting) return starting
    if (ports.actionCatalog) {
      starting = Promise.resolve(runtime(ports, () => provider.connect(spec, life.signal), overlay))
      return starting
    }
    const attempt = provider.connect(spec, life.signal).then(async (conn) => {
      try {
        life.signal.throwIfAborted()
        return runtime(ports, conn, overlay)
      } catch (error) {
        await conn.dispose()
        throw error
      }
    })
    // Drop a failed dial only if it is still the active attempt. A later
    // request may reconnect, but never retry a previously submitted write.
    starting = attempt
    void attempt.catch(() => {
      if (starting === attempt) starting = undefined
    })
    return attempt
  }
  function current() {
    life.signal.throwIfAborted()
    if (!starting) throw new Error('STALE_REVIEW')
    return starting
  }
  return {
    async open(signal) {
      signal.throwIfAborted()
      await start()
      signal.throwIfAborted()
      life.signal.throwIfAborted()
    },
    async prepare(call, input, signal) {
      signal.throwIfAborted()
      if (call.device !== spec.device || call.desktop !== spec.desktop)
        return { kind: 'deny', code: 'CONTROL_LOST' }
      return (await start()).prepare(call, input, signal)
    },
    async recheck(call, id, signal) {
      return (await current()).recheck(call, id, signal)
    },
    async invokeOnce(call, commit, signal) {
      return (await current()).invokeOnce(call, commit, signal)
    },
    async control(session, command, signal) {
      return (await start()).control(session, command, signal)
    },
    close() {
      life.abort()
      closing ??= starting
        ? starting.then(
            (service) => service.close(),
            () => undefined,
          )
        : Promise.resolve()
      return closing
    },
  }
}
