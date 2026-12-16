import { checkToolResultDelivery } from '@agnes/core/delivery'
import {
  type BoundHistoryView,
  ExtensionError,
  type ExtensionManifest,
  type ToolContext,
} from '@agnes/extension-api'

function refuse(extId: string, capability: string): never {
  throw new ExtensionError('E_CAPABILITY_UNDECLARED', `${capability} is not declared`, {
    extId,
    detail: { capability },
  })
}

function hostAllowed(url: string, declarations: readonly string[]): boolean {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return false
  }
  const hostname = target.hostname.toLowerCase()
  const effectivePort =
    target.port || (target.protocol === 'https:' ? '443' : target.protocol === 'http:' ? '80' : '')
  return declarations.some((declaration) => {
    const split = declaration.lastIndexOf(':')
    const hasPort = split > 0
    const declaredHost = (hasPort ? declaration.slice(0, split) : declaration).toLowerCase()
    const declaredPort = hasPort ? declaration.slice(split + 1) : undefined
    return hostname === declaredHost && (declaredPort === undefined || effectivePort === declaredPort)
  })
}

/** A plugin may retain a context between calls or unload while a read is in flight. */
function historyCapabilities(
  context: ToolContext,
  refReader: ToolContext['refReader'],
  authorizeHistory: ToolContext['authorizeHistory'],
): Pick<ToolContext, 'refReader' | 'authorizeHistory'> {
  const combined = (call?: AbortSignal) => (call ? AbortSignal.any([context.signal, call]) : context.signal)
  async function live<T>(signal: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const result = await operation(signal)
    signal.throwIfAborted()
    return result
  }
  // Project each view separately. A peer cannot forward the grant or expose
  // extra Host-only readers, and its lifetime cannot exceed the caller's.
  function scoped(v: BoundHistoryView, signal: AbortSignal, caller?: BoundHistoryView): BoundHistoryView {
    const { session, incarnation, lane, cut, workspace, principal, authEpoch, digest, purpose } = v
    const current = () => !signal.aborted && (!caller || caller.current()) && v.current()
    return {
      session,
      incarnation,
      lane,
      cut,
      workspace,
      principal,
      authEpoch,
      digest,
      purpose,
      current,
      authorize: (...args) => current() && v.authorize(...args),
      authorizeEvent: (...args) => current() && v.authorizeEvent(...args),
      verifyDelivery: async () => current() && (await v.verifyDelivery()) && current(),
      projectAuthorized: (project) =>
        live(signal, async () => {
          if (!current()) throw new Error('history authority unavailable')
          const hashes = await v.projectAuthorized((event) => {
            signal.throwIfAborted()
            if (!current()) throw new Error('history authority unavailable')
            return project(event)
          })
          if (!current()) throw new Error('history authority unavailable')
          return hashes
        }),
    }
  }
  return {
    ...(refReader
      ? {
          refReader: {
            first: (ref, mode, bytes, call) =>
              live(combined(call), (signal) => refReader.first(ref, mode, bytes, signal)),
            next: (cursor, bytes, call) =>
              live(combined(call), (signal) => refReader.next(cursor, bytes, signal)),
          },
        }
      : {}),
    ...(authorizeHistory
      ? {
          async authorizeHistory(call) {
            const signal = combined(call)
            const v = await live(signal, authorizeHistory)
            const view = scoped(v, signal)
            if (v.independent && v.purpose === 'search') {
              view.independent = (session, incarnation, cut) =>
                live(signal, async () => {
                  if (!view.current()) return
                  const peer = await v.independent?.(session, incarnation, cut)
                  if (peer && view.current() && peer.current()) return scoped(peer, signal, v)
                })
            }
            return view
          },
        }
      : {}),
  }
}

/** Projects the ambient core ToolContext down to the package manifest's runtime capabilities. */
export function capabilityToolContext(
  manifest: ExtensionManifest,
  context: ToolContext,
  historyTool = false,
): ToolContext {
  const { capabilities: caps, id } = manifest
  const hosts = [...(caps.network ?? [])]
  const { refReader, authorizeHistory, ...ordinary } = context
  const projected: ToolContext = {
    ...ordinary,
    ...(historyTool ? historyCapabilities(context, refReader, authorizeHistory) : {}),
    net: Object.freeze({
      fetchPublic(url: string, options?: { responseType: 'zip' }) {
        if (caps['network.publicRead'] !== true) refuse(id, 'network.publicRead')
        if (!context.net.fetchPublic)
          throw Object.assign(new Error('Public web retrieval is unavailable'), {
            code: 'WEB_FETCH_UNAVAILABLE',
          })
        return options ? context.net.fetchPublic(url, options) : context.net.fetchPublic(url)
      },
      fetch(url, init) {
        if (!hostAllowed(url, hosts)) refuse(id, 'network')
        return context.net.fetch(url, init)
      },
    }),
    tools: Object.freeze({
      list: () => context.tools.list(),
      ...(context.tools?.availability
        ? { availability: (name: string) => context.tools.availability!(name) }
        : {}),
      ...(context.tools?.disclose ? { disclose: (name: string) => context.tools.disclose!(name) } : {}),
      // Core hands out this port only for the attested built-in discovery tool.
      ...(context.tools?.admitMcpCatalog
        ? { admitMcpCatalog: (serverId: string) => context.tools.admitMcpCatalog!(serverId) }
        : {}),
      ...(context.tools?.authorizeMcpCatalog
        ? {
            authorizeMcpCatalog: (serverId: string, name?: string) =>
              context.tools.authorizeMcpCatalog!(serverId, name),
          }
        : {}),
      ...(context.tools?.watchMcpCatalog
        ? {
            watchMcpCatalog: (serverId: string, onWithdrawn: () => void) =>
              context.tools.watchMcpCatalog!(serverId, onWithdrawn),
          }
        : {}),
      invoke(name, args, opts) {
        if (caps['tools.invoke'] !== true) refuse(id, 'tools.invoke')
        return context.tools.invoke(name, args, opts).then((result) => {
          checkToolResultDelivery(result)
          return result
        })
      },
    }),
    artifacts: Object.freeze({
      put(bytes, meta) {
        if (caps.artifacts !== true) refuse(id, 'artifacts')
        return context.artifacts.put(bytes, meta)
      },
      get(ref) {
        if (caps.artifacts !== true) refuse(id, 'artifacts')
        return context.artifacts.get(ref)
      },
      submitJob(spec) {
        if (caps.artifacts !== true) refuse(id, 'artifacts')
        return context.artifacts.submitJob(spec)
      },
      poll(jobId) {
        if (caps.artifacts !== true) refuse(id, 'artifacts')
        return context.artifacts.poll(jobId)
      },
      cancel(jobId) {
        if (caps.artifacts !== true) refuse(id, 'artifacts')
        return context.artifacts.cancel(jobId)
      },
    }),
    subagent: Object.freeze({
      fork(question, opts) {
        if (caps.subagent !== true) refuse(id, 'subagent')
        return context.subagent.fork(question, opts)
      },
      spawn(task, opts) {
        if (caps.subagent !== true) refuse(id, 'subagent')
        return context.subagent.spawn(task, opts)
      },
      collect(childKey, opts) {
        if (caps.subagent !== true) refuse(id, 'subagent')
        return context.subagent.collect(childKey, opts)
      },
      cancel(childKey) {
        if (caps.subagent !== true) refuse(id, 'subagent')
        return context.subagent.cancel(childKey)
      },
      resume(childKey) {
        if (caps.subagent !== true) refuse(id, 'subagent')
        return context.subagent.resume(childKey)
      },
      // Optional controls must advertise the extension’s grant, so callers can skip child syncing.
      ...(caps.subagent === true && context.subagent?.list
        ? {
            list: () => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.list!()
            },
          }
        : {}),
      ...(caps.subagent === true && context.subagent?.models
        ? {
            models: () => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.models!()
            },
          }
        : {}),
      ...(caps.subagent === true && context.subagent?.sendMessage
        ? {
            sendMessage: (childKey: string, text: string, signal?: AbortSignal) => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.sendMessage!(childKey, text, signal)
            },
          }
        : {}),
      ...(caps.subagent === true && context.subagent?.interrupt
        ? {
            interrupt: (childKey: string) => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.interrupt!(childKey)
            },
          }
        : {}),
      ...(caps.subagent === true && context.subagent?.pause
        ? {
            pause: (childKey: string, opts?: { reason?: 'user_pause' | 'parent_pause' | 'budget_pause' }) => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.pause!(childKey, opts)
            },
          }
        : {}),
      ...(caps.subagent === true && context.subagent?.close
        ? {
            close: (childKey: string) => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.close!(childKey)
            },
          }
        : {}),
      ...(caps.subagent === true && context.subagent?.recap
        ? {
            recap: (opts?: { childKey?: string }) => {
              if (caps.subagent !== true) refuse(id, 'subagent')
              return context.subagent.recap!(opts)
            },
          }
        : {}),
    }),
  }
  return Object.freeze(projected)
}
