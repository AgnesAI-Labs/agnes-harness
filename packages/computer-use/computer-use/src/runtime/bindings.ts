import { digest, type RuntimePorts, type TargetFacts } from '@agnes/cua'
import type { CuaOperation } from '@agnes/cua/protocol'
import type { Call } from '@agnes/cua-contract'

type Authority = {
  current(call: Call): boolean
  revision(identity: string): number
  resolve(call: Call, op: CuaOperation, signal: AbortSignal): Promise<TargetFacts>
}

// A method may rely on an implicit selection. Its owner must resolve it again at
// every boundary. An AX ID or a title never authorizes the target by itself.
export function createDesktopBindings(options: Authority) {
  const bindings = new Map<string, { identity: string; revision: number; target: string }>()
  const resolveTarget: RuntimePorts['resolveTarget'] = async (call, op, signal) => {
    signal.throwIfAborted()
    if (!options.current(call)) throw Error('STALE_TARGET')
    const facts = structuredClone(await options.resolve(call, op, signal))
    signal.throwIfAborted()
    if (!options.current(call)) throw Error('STALE_TARGET')
    if (facts.identity) {
      const revision = options.revision(facts.identity)
      const key = digest({ call, op })
      const prior = bindings.get(key)
      if (
        prior &&
        (prior.identity !== facts.identity ||
          prior.revision !== revision ||
          prior.target !== facts.targetDigest)
      )
        throw Error('STALE_TARGET')
      if (!prior && bindings.size >= 4096) throw Error('RESOURCE_BUSY')
      if (revision > 0) bindings.set(key, { identity: facts.identity, revision, target: facts.targetDigest })
    }
    return facts
  }
  return {
    resolveTarget,
    clear() {
      bindings.clear()
    },
  }
}
