import { CoreError, type Disposer } from '@agnes/core-common/types'
import type { WorkspaceHookSandbox } from '@agnes/core-effects/workspace/runtime'
import type {
  HookContext,
  HookEvent,
  HookHandler,
  HookInvocationSnapshot,
  HookPayloadMap,
  HookReturnMap,
  PlatformFacts,
} from '@agnes/extension-api'
import { unavailableProjections } from '@agnes/extension-api'
import { canDescribeMcp } from '../execution/turn/mcp-catalog.js'
import { bindDelivery } from '../loop/delivery.js'
import { hookSideCallFactory } from '../loop/scoped-side-call.js'
import { HookRegistry, type HookSnapshot } from '../registry/hooks.js'
import type { ToolSource } from '../registry/tools.js'
import type { SessionImpl } from '../step/session.js'
import { type DispatchOutcome, HookDispatch } from './dispatch.js'
import { authorHookReturn } from './returns.js'

/** Host-private, non-wire capability read only by the bundled hooks runner adapter. */
export const WORKSPACE_HOOK_SANDBOX: unique symbol = Symbol('agnes.workspace-hook-sandbox')
/**
 * Sentinel for a pre-registered adapter with no participant this invocation. A registry symbol:
 * the source-mode package loader evaluates @agnes/base against its own copy of this module, and a
 * module-local symbol from that copy would read as an invalid return. Returning it only opts out.
 */
export const HOOK_UNHANDLED: unique symbol = Symbol.for('agnes.hook-unhandled')

// The engine fills platform itself (assembly-time facts handed in at construction), so a dispatch
// caller never supplies it - one source, one snapshot, identical for every hook of the kernel.
export type DispatchContext = Omit<HookContext, 'lease' | 'projections' | 'platform' | 'sideCall'> & {
  lease?: HookContext['lease']
  workspaceHooks?: HookInvocationSnapshot
  workspaceSandbox?: WorkspaceHookSandbox
}
type EngineOptions = ConstructorParameters<typeof HookDispatch>[0] & {
  leaseFor?: (source: string) => HookContext['lease'] | undefined
  /** Host-owned capability check. No structural or frozen-object guess may preserve identity. */
  retainSessionRefIdentity?: (session: HookContext['session']) => boolean
  /** Read-only facts every hook context carries (spec 2026-09-15 §4 row 9). Required: no default platform. */
  platform: PlatformFacts
  sideCallFor?: ReturnType<typeof import('../loop/scoped-side-call.js').hookSideCallFactory>
  canDescribeMcp?: HookContext['canDescribeMcp']
  /** Text budget a `tool_result` return is cut to before it is validated or cloned. */
  toolResultMaxBytes?: number
}

export function sessionHookPorts(session?: SessionImpl) {
  return session
    ? {
        sideCallFor: hookSideCallFactory(session),
        canDescribeMcp: (serverId: string, name?: string) => canDescribeMcp(session, serverId, name),
      }
    : {}
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child)
    Object.freeze(value)
  }
  return value
}

/** Reject accessors before structuredClone can invoke them while reading an author-supplied value. */
function assertCloneableData(value: unknown, seen = new WeakSet<object>()): void {
  if (value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  let descriptors: PropertyDescriptorMap
  try {
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch (cause) {
    throw new CoreError('E_ENVELOPE', 'invalid hook session identity', { cause })
  }
  for (const descriptor of Object.values(descriptors)) {
    if (!('value' in descriptor))
      throw new CoreError('E_ENVELOPE', 'hook session identity cannot contain accessors')
    assertCloneableData(descriptor.value, seen)
  }
}

/** Whether the owner took this plugin's model access away. An unreadable answer counts as no. */
function withdrawn(authority: ToolSource['sideCallAuthority']): boolean {
  try {
    return authority !== undefined && !authority.check()
  } catch {
    return false
  }
}

function snapshotSession(
  session: HookContext['session'],
  retainIdentity?: (session: HookContext['session']) => boolean,
): HookContext['session'] {
  // Only an exact capability already registered by the Host may cross by identity. WeakMap-backed
  // predicates do not inspect proxies or execute getters; all ordinary caller values stay isolated.
  if (retainIdentity?.(session) === true) return session
  assertCloneableData(session)
  try {
    return freeze(structuredClone(session))
  } catch (cause) {
    throw new CoreError('E_ENVELOPE', 'invalid hook session identity', { cause })
  }
}

/** Snapshot data for each invocation; the only callable payload field is the lazy surface reader. */
function payloadSnapshot<E extends HookEvent>(payload: HookPayloadMap[E]): HookPayloadMap[E] {
  const { getSurface, ...data } = payload as HookPayloadMap[E] & { getSurface?: () => unknown }
  const snapshot = structuredClone(data)
  return freeze({
    ...snapshot,
    ...(getSurface ? { getSurface: () => freeze(structuredClone(getSurface())) } : {}),
  }) as HookPayloadMap[E]
}

/** Typed registration and invocation. Event adapters own rebuilding input after a validated return. */
export class HookEngine {
  private readonly dispatcher: HookDispatch

  constructor(
    private readonly options: EngineOptions,
    private readonly registry = new HookRegistry(),
  ) {
    this.dispatcher = new HookDispatch(options)
  }

  on<E extends HookEvent>(event: E, handler: NoInfer<HookHandler<E>>, meta: ToolSource): Disposer {
    return this.registry.on(event, handler, meta)
  }

  snapshot(source?: string): HookSnapshot {
    return this.registry.snapshot(source)
  }

  resetTurn(): void {
    this.dispatcher.resetTurn()
  }

  /**
   * readPayload supplies the current event-specific input, including prior accepted transformations.
   * accept is called only after author schema validation and timeout arbitration have succeeded.
   */
  async dispatch<E extends HookEvent>(
    event: E,
    readPayload: () => HookPayloadMap[E],
    context: DispatchContext,
    options: {
      resultOwner?: object
      checkDelivery?: () => void
      snapshot?: HookSnapshot
      accept?: (value: HookReturnMap[E], source: string, pluginRowId?: string) => void
      terminal?: (value: HookReturnMap[E]) => boolean
    } = {},
  ): Promise<DispatchOutcome<HookReturnMap[E]>> {
    const entries = (options.snapshot ?? this.snapshot()).entries(event)
    const session = snapshotSession(context.session, this.options.retainSessionRefIdentity)
    const identity = Object.freeze({ session })
    const legacyLease = context.lease && freeze(structuredClone(context.lease))
    const log = Object.freeze({
      debug: context.log.debug.bind(context.log),
      info: context.log.info.bind(context.log),
      warn: context.log.warn.bind(context.log),
      error: context.log.error.bind(context.log),
    })
    return this.dispatcher.run(
      event,
      entries.map((registration) => {
        let sideCall: import('../loop/scoped-side-call.js').ScopedSideCallPort | undefined
        return {
          source: registration.meta.source,
          ...(registration.meta.pluginRowId ? { pluginRowId: registration.meta.pluginRowId } : {}),
          ...(registration.meta.hookTimeoutMs === undefined
            ? {}
            : { timeoutMs: registration.meta.hookTimeoutMs }),
          contextBlocking:
            registration.meta.trust === 'builtin' && registration.meta.contextBlocking === true,
          invoke: async ({ signal, replayed }) => {
            const lease = this.options.leaseFor
              ? this.options.leaseFor(registration.meta.source)
              : legacyLease
            if (!lease) throw new CoreError('E_ENVELOPE', 'hook source lease unavailable')
            const payload = bindDelivery(payloadSnapshot(readPayload()), options.checkDelivery)
            if (registration.meta.sideCall && registration.meta.pluginRowId)
              sideCall = this.options.sideCallFor?.(
                registration.meta.pluginRowId,
                registration.meta.sideCallAuthority,
              )
            const handlerContext: HookContext = Object.freeze({
              ...identity,
              ...(event === 'context' &&
              registration.meta.trust === 'builtin' &&
              registration.meta.source === 'agnes/mcp-search' &&
              this.options.canDescribeMcp
                ? { canDescribeMcp: this.options.canDescribeMcp }
                : {}),
              ...(sideCall ? { sideCall } : {}),
              projections: unavailableProjections,
              platform: this.options.platform,
              lease: freeze(structuredClone(lease)),
              log,
              signal,
              replayed,
              ...(context.unattended ? { unattended: true } : {}),
              ...(context.offersTool ? { offersTool: context.offersTool } : {}),
              ...(context.workspaceHooks
                ? { workspaceHooks: freeze(structuredClone(context.workspaceHooks)) }
                : {}),
              ...(context.workspaceSandbox ? { [WORKSPACE_HOOK_SANDBOX]: context.workspaceSandbox } : {}),
            })
            const handler = registration.handler as HookHandler<E>
            const invoke = async () => {
              options.checkDelivery?.()
              const value = await handler(payload, handlerContext)
              signal.throwIfAborted()
              return value === (HOOK_UNHANDLED as unknown)
                ? (value as never)
                : authorHookReturn(event, value, this.options.toolResultMaxBytes, options.resultOwner)
            }
            // Emit dispatches and timeout arbitration may stop awaiting a handler before its raw
            // promise settles. When a Host-fitted workspace sandbox is present, register that raw
            // promise with the invocation scope so its lease cannot be released underneath it.
            return context.workspaceSandbox?.track ? context.workspaceSandbox.track(() => invoke()) : invoke()
          },
          withdrawn: () => withdrawn(registration.meta.sideCallAuthority),
          close: () => sideCall?.close(),
        }
      }),
      context.signal,
      {
        replayed: context.replayed,
        ...(options.accept ? { commit: options.accept } : {}),
        ...(options.terminal ? { terminal: options.terminal } : {}),
      },
    )
  }
}
