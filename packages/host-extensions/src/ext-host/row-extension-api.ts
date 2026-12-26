import { hostPortRequest } from '@agnes/core'
import {
  checkToolDef,
  type Disposer,
  type ExtensionContext,
  ExtensionError,
  extEventType,
  HOOK_TABLE,
  type HookEvent,
  type HookHandler,
  type HookRegisterOptions,
  type OwnedStore,
  type ToolDef,
} from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { inspectJsonData, isHookEvent, type PluginCapabilities } from '@agnes/protocol'
import { observePluginCapabilities } from '../plugin-capability-observer.js'
import { mcpManageRefusal } from '../resources/management-refusal.js'
import { hookTimeout } from './hook-options.js'
import type { Lease } from './lease.js'
import { pluginManageForCall } from './plugin-manage-binding.js'
import type { KernelPorts, RegMeta } from './ports.js'
import { projectionReader } from './projection-reader.js'
import { modelWriteHook, sessionModelInvocation } from './session-model-control.js'
import { sideModelsPort } from './side-models.js'
import { invalidToolMessage } from './tool-def-message.js'

const SAFE_REPLAY_NEEDS_READ_ONLY = 'meta.replay: safe requires isReadOnly'

/**
 * Recovery reruns a `safe` call without asking. For an installed plugin that is only sound when
 * the call is read-only, statically and for each classified call.
 */
function readOnlyReplay(classify: NonNullable<ToolDef['classify']>): NonNullable<ToolDef['classify']> {
  return (args) => {
    const policy = classify(args)
    if (policy?.replay === 'safe' && policy.isReadOnly !== true)
      throw new TypeError('classify: replay safe requires isReadOnly')
    return policy
  }
}

/** Observe-category events used by the synthetic status manifest. registerHook also accepts transform/intercept events. */
export const OBSERVE_HOOK_EVENTS: readonly HookEvent[] = Object.freeze(
  (Object.keys(HOOK_TABLE) as HookEvent[]).filter((event) => HOOK_TABLE[event].category === 'observe'),
)

export type RowExtensionApiInput = {
  assertCurrent?: () => void
  rowId?: string
  /** Names currently registered by this exact live RowOrigin; supplied only by Host. */
  projectionNames?: () => readonly string[]
  nativeReview?: () => RegMeta['actionReview']
  hostGrants?: () => import('@agnes/package-manager').HostCapabilityGrant
  sessionWorkDeclared?: boolean
  sessionWorkAuthority?: () => import('./ports.js').SessionWorkAuthority & { dispose(): void }
  sideCallDeclared?: boolean
  sideCallAuthority?: () => NonNullable<import('@agnes/core').ToolSource['sideCallAuthority']> & {
    dispose(): void
  }
  sideModels?: () => readonly import('@agnes/extension-api').SideModelEntry[]
  subscribeSideModels?: (listener: () => void) => () => void
  store?: (assertInvocation?: () => void) => OwnedStore
  bindWake?: (
    session: import('@agnes/extension-api').ToolContext['session'],
  ) => Promise<import('@agnes/extension-api').WakeTarget>
  mcpManage?: (
    invocation: Pick<
      import('../resources/mcp-manage-port.js').McpManageInvocation,
      'input' | 'toolUseId' | 'sessionKey'
    >,
    signal: AbortSignal,
  ) => Promise<unknown>
  pluginManage?: (
    invocation: Pick<
      import('../resources/plugin-manage-port.js').PluginManageInvocation,
      'input' | 'toolUseId' | 'sessionKey' | 'turn'
    >,
    signal: AbortSignal,
  ) => Promise<unknown>
  skillInstall?: (
    invocation: Pick<
      import('../resources/skill-install-port.js').SkillInstallInvocation,
      'input' | 'toolUseId' | 'sessionKey'
    >,
    signal: AbortSignal,
  ) => Promise<import('@agnes/extension-api').SkillInstallResult>
  /** Host-stamped `plugin/<hash>` owner id; never chosen by the plugin. */
  declaredCapabilities?: PluginCapabilities
  source: string
  version: string
  packageIdentity: string
  packageVersion: string
  executionBinding?: RegMeta['executionBinding']
  lease: Lease
  signal: AbortSignal
  /** Set only when this row claims a builtin extension's own row id (third-party-transform-directive
   *  -hooks design §3 point 3); an ordinary third-party row never receives one. Gives every hook this
   *  row registers the replaced builtin's fixed dispatch rank, so it keeps running ahead of the
   *  third-party layer instead of being pushed behind it. */
  hookRank?: number
  /** Runs `create` against the kernel now, or once the kernel is bound. The disposer cancels either. */
  attach(kind: 'tool' | 'hook' | 'provider', name: string, create: (ports: KernelPorts) => Disposer): Disposer
  /** The kernel ports, or undefined while the Host is still assembling. */
  ports(): KernelPorts | undefined
  /** The reserving builtin owner, or a boolean from older hosts. */
  reservedTool(name: string): boolean | string
  info: ExtensionContext['info']
  /** Plugin package's private directory, created on first read of `info.stateDir`. */
  stateDir?: () => string
  /** Read on every access: the facts only exist once the Host has assembled its platform. */
  platform(): ExtensionContext['platform']
  log: ExtensionContext['log']
}

/**
 * The backend behind an installed plugin row's `tools`, `hooks`, `eventLog` and `self` facets. There is no manifest for a
 * plugin row, so nothing here reads one. Declared capabilities support review and diagnostics, not hook-registration
 * enforcement. Plugins are fully trusted code running with the user's rights; leases own resource lifetime.
 */
export type RowExtensionApi = Readonly<{
  ctx: ExtensionContext
  tools: import('@agnes/extension-api').ToolRegistrationPort
  registerHook: ExtensionAPI['registerHook']
  events: ExtensionAPI['events']
  sessionWork: import('@agnes/extension-api').PluginSessionWorkPort
}>

export function reservedToolError(name: string, source: string, owner: string | true): ExtensionError {
  const retained = typeof owner === 'string' ? owner : 'a builtin extension'
  return new ExtensionError(
    'E_CAPABILITY_UNDECLARED',
    `Tool ${name} from ${source} rejected; the name is reserved for ${retained}.`,
    { extId: source },
  )
}

export function buildRowExtensionAPI(input: RowExtensionApiInput): RowExtensionApi {
  const { source, lease, signal } = input
  const grant = input.hostGrants?.()
  // A grant that follows the owner's trust is worth nothing without the check of that trust.
  const sideCallAuthority =
    input.sideCallDeclared && grant?.sideCallByTrust ? input.sideCallAuthority?.() : undefined
  const sideCall = input.sideCallDeclared && grant?.sideCall && (!grant.sideCallByTrust || sideCallAuthority)
  if (sideCallAuthority) signal.addEventListener('abort', () => sideCallAuthority.dispose(), { once: true })
  const sideCallMeta = {
    ...(sideCall ? { sideCall: true as const } : {}),
    ...(sideCallAuthority ? { sideCallAuthority } : {}),
  }
  const meta: RegMeta = Object.freeze({
    source,
    trust: 'trusted',
    ...(input.rowId ? { pluginRowId: input.rowId } : {}),
    ...sideCallMeta,
    ...(input.hookRank === undefined ? {} : { hookRank: input.hookRank }),
  })
  const toolMeta: RegMeta = Object.freeze({
    source,
    trust: 'trusted',
    ...(input.rowId ? { pluginRowId: input.rowId } : {}),
    ...sideCallMeta,
    packageIdentity: input.packageIdentity,
    packageVersion: input.packageVersion,
    ...(input.executionBinding ? { executionBinding: input.executionBinding } : {}),
  })
  const log = Object.freeze({
    debug: input.log.debug.bind(input.log),
    info: input.log.info.bind(input.log),
    warn: input.log.warn.bind(input.log),
    error: input.log.error.bind(input.log),
  })
  const refuse = (message: string): never => {
    throw new ExtensionError('E_CAPABILITY_UNDECLARED', message, { extId: source })
  }
  const alive = () => {
    input.assertCurrent?.()
    lease.assertAlive('execute')
    if (signal.aborted) throw new ExtensionError('E_LEASE_EXPIRED', 'extension is closed', { extId: source })
  }
  // Registration is open for as long as the row is mounted: a Cordis restart re-runs apply without
  // any lifecycle state that marks the window, and everything registered dies with the row anyway.
  const registering = alive
  const currentModelControl = (ports: KernelPorts, writable: boolean) =>
    grant?.sessionModelControl === true
      ? sessionModelInvocation(
          ports.sessionModel,
          source,
          () => {
            input.assertCurrent?.()
            lease.assertInvocationAlive()
          },
          () => input.hostGrants?.().sessionModelControl === true,
          writable,
        )
      : undefined
  const sideModels = sideModelsPort(
    () => input.hostGrants?.(),
    input.sideCallDeclared,
    input.sideModels,
    alive,
    input.subscribeSideModels,
    signal,
  )
  const ctx: ExtensionContext = Object.freeze({
    ...(sideModels ? { sideModels } : {}),
    extId: source,
    version: input.version,
    trust: 'trusted',
    get lease() {
      return lease.view()
    },
    info: rowInfo(input.info, input.stateDir),
    get platform() {
      return input.platform()
    },
    log,
    signal,
  })
  const api = {
    ctx,
    sessionWork: {
      register(registration: import('@agnes/extension-api').SessionWorkRegistration) {
        const check = () => {
          alive()
          if (!input.rowId || !input.sessionWorkDeclared || !input.hostGrants?.().sessionWork)
            refuse('session work not granted')
        }
        check()
        if (
          !/^[a-z][a-z0-9._-]{0,63}$/.test(registration.name) ||
          typeof registration.observe !== 'function' ||
          typeof registration.run !== 'function'
        )
          return refuse('invalid session work registration')
        const observe = registration.observe.bind(registration)
        const run = registration.run.bind(registration)
        return input.attach('hook', `session-work:${registration.name}`, (ports) => {
          if (!ports.sessionWork || !input.sessionWorkAuthority) return refuse('session work not granted')
          const authority = input.sessionWorkAuthority()
          const current = () => {
            check()
            if (!authority.check())
              throw new ExtensionError('E_LEASE_EXPIRED', 'background authority revoked', { extId: source })
          }
          try {
            const projections = projectionReader(
              ports.projections,
              meta,
              lease,
              current,
              input.projectionNames ?? [],
            )
            const off = ports.sessionWork.register(
              {
                name: registration.name,
                observe(event) {
                  current()
                  observe(event)
                },
                async run(context) {
                  current()
                  const signal = AbortSignal.any([context.signal, input.signal, authority.signal])
                  await run({ ...context, projections, signal })
                },
              },
              {
                ...meta,
                authority,
                ...(input.hostGrants?.().autoTitle && input.declaredCapabilities?.autoTitle
                  ? { autoTitle: true as const }
                  : {}),
              },
            )
            return () => {
              try {
                off()
              } finally {
                authority.dispose()
              }
            }
          } catch (error) {
            authority.dispose()
            throw error
          }
        })
      },
    },
    tools: {
      register(def: ToolDef) {
        registering()
        let copy: ToolDef
        try {
          const modelParameters = def.modelParameters
          copy = {
            name: def.name,
            description: def.description,
            parameters: def.parameters,
            ...(modelParameters === undefined ? {} : { modelParameters }),
            // An installed plugin's tool is not replayed after a crash unless it says it may be.
            meta: { ...structuredClone(def.meta), replay: def.meta?.replay ?? 'never' },
            ...(def.policyVersion === undefined ? {} : { policyVersion: def.policyVersion }),
            ...(def.classify === undefined ? {} : { classify: readOnlyReplay(def.classify) }),
            execute: def.execute,
          }
        } catch {
          throw new ExtensionError('E_TOOLDEF_META', 'invalid tool definition', { extId: source })
        }
        const checked = checkToolDef(copy, { prefix: '' })
        if (!checked.ok)
          throw new ExtensionError('E_TOOLDEF_META', invalidToolMessage(copy.name, checked.problems), {
            extId: source,
          })
        if (copy.meta.replay === 'safe' && !copy.meta.isReadOnly)
          throw new ExtensionError(
            'E_TOOLDEF_META',
            invalidToolMessage(copy.name, [SAFE_REPLAY_NEEDS_READ_ONLY]),
            { extId: source },
          )
        const owner = input.reservedTool(copy.name)
        if (owner) throw reservedToolError(copy.name, source, owner)
        if (!lease.allows('toolPrefix', copy.name)) refuse('tool outside lease scope')
        const execute = copy.execute.bind(copy)
        return input.attach('tool', copy.name, (ports) => {
          const native = input.hostGrants?.().nativeAction === true
          const actionReview = native ? input.nativeReview?.() : undefined
          if (
            native
              ? copy.name !== 'computer_use' || !actionReview
              : copy.name.toLowerCase().replace(/^_+|_+$/g, '') === 'computer_use'
          )
            refuse('native tool requires authenticated release and active review')
          // Disclosure and each approval stage must resolve the same service
          // the Host authenticated for this registration, including after awaits.
          const actionReviewCurrent = () => {
            try {
              input.assertCurrent?.()
              lease.assertInvocationAlive()
              return (
                !signal.aborted &&
                input.hostGrants?.().nativeAction === true &&
                input.nativeReview?.() === actionReview
              )
            } catch {
              return false
            }
          }
          const projections = projectionReader(
            ports.projections,
            meta,
            lease,
            alive,
            input.projectionNames ?? [],
          )
          const wrapped: ToolDef = {
            ...copy,
            execute: async (args, tctx) => {
              alive()
              lease.consume()
              let finished = false
              const lifetime = new AbortController()
              const callSignal = AbortSignal.any([tctx.signal, signal, lifetime.signal])
              const skillInstall = input.skillInstall
              const mcpManage = input.mcpManage
              const pluginManage = input.pluginManage
              const bindWake = input.bindWake
              const sessionModel = currentModelControl(ports, true)?.port
              try {
                const context: typeof tctx = {
                  ...observePluginCapabilities(tctx, input.declaredCapabilities, log),
                  projections,
                  ...(sessionModel ? { sessionModel } : {}),
                  ...(input.store && input.declaredCapabilities?.store === true
                    ? { store: input.store() }
                    : {}),
                  ...(bindWake && input.declaredCapabilities?.wake === true
                    ? {
                        wake: Object.freeze({
                          bind: async () => {
                            lease.assertInvocationAlive()
                            if (finished || callSignal.aborted)
                              throw new Error('Wake binding invocation expired')
                            const target = await bindWake(tctx.session)
                            lease.assertInvocationAlive()
                            if (finished || callSignal.aborted)
                              throw new Error('Wake binding invocation expired')
                            return target
                          },
                        }),
                      }
                    : {}),
                  ...(mcpManage
                    ? {
                        mcpManage: Object.freeze({
                          request: async (request: unknown) => {
                            const assertLive = () => {
                              lease.assertInvocationAlive()
                              if (finished || callSignal.aborted)
                                throw new Error('MCP management invocation expired')
                              if (tctx.session.depth !== 0) throw new Error('Subagents cannot manage MCP')
                            }
                            assertLive()
                            const result = await hostPortRequest(
                              tctx,
                              () =>
                                mcpManage(
                                  {
                                    input: structuredClone(request),
                                    toolUseId: tctx.session.toolUseId,
                                    sessionKey: tctx.session.key,
                                  },
                                  callSignal,
                                ),
                              mcpManageRefusal,
                            )
                            assertLive()
                            return result
                          },
                        }),
                      }
                    : {}),
                  ...(pluginManage
                    ? {
                        pluginManage: pluginManageForCall(
                          pluginManage,
                          tctx,
                          lease,
                          callSignal,
                          () => finished,
                        ),
                      }
                    : {}),
                  ...(skillInstall
                    ? {
                        skillInstall: Object.freeze({
                          request: async (request: import('@agnes/extension-api').SkillInstallRequest) => {
                            lease.assertInvocationAlive()
                            if (finished || callSignal.aborted)
                              throw new Error('Skill installation invocation expired')
                            if (tctx.session.depth !== 0)
                              throw new Error('Subagents cannot request Skill installation')
                            const result = await skillInstall(
                              {
                                input: structuredClone(request),
                                toolUseId: tctx.session.toolUseId,
                                sessionKey: tctx.session.key,
                              },
                              callSignal,
                            )
                            lease.assertInvocationAlive()
                            if (finished || callSignal.aborted)
                              throw new Error('Skill installation invocation expired')
                            return result
                          },
                        }),
                      }
                    : {}),
                }
                if (actionReview) {
                  const invocation = tctx.nativeActionInvocation
                  if (!invocation) throw new Error('Native action review expired')
                  const assertReviewed = () => {
                    if (!actionReviewCurrent()) throw new Error('Native action review expired')
                  }
                  assertReviewed()
                  Object.defineProperty(context, 'nativeActionInvocation', {
                    value: Object.freeze({
                      invoke(id: string, value: import('@agnes/protocol').JsonValue, requested: AbortSignal) {
                        const combined = AbortSignal.any([callSignal, requested])
                        combined.throwIfAborted()
                        assertReviewed()
                        return invocation.invoke(id, value, combined)
                      },
                    }),
                  })
                }
                return await execute(args, context)
              } finally {
                finished = true
                lifetime.abort()
              }
            },
          }
          return ports.tools.add(
            wrapped,
            actionReview
              ? { ...toolMeta, executionDomain: 'host-native-action', actionReview, actionReviewCurrent }
              : toolMeta,
          )
        })
      },
    },
    events: Object.freeze({
      append(name: string, value: Parameters<ExtensionAPI['events']['append']>[1]) {
        alive()
        if (!lease.allows('event', name)) refuse('events not granted')
        const ports = input.ports()
        if (!ports) throw new ExtensionError('E_EVENT_NAMESPACE', 'extension event has no active session')
        const type = extEventType(source, name)
        const data = inspectJsonData(value)
        if (!data.ok)
          throw new ExtensionError('E_EVENT_NAMESPACE', 'invalid event JSON payload', { extId: source })
        return ports.extEvents.append(type, data.value, meta)
      },
    }),
    registerHook<E extends HookEvent>(
      event: E,
      handler: NoInfer<HookHandler<E>>,
      options?: HookRegisterOptions,
    ) {
      registering()
      if (typeof handler !== 'function' || !isHookEvent(event)) return refuse('invalid hook registration')
      const timeoutMs = hookTimeout(event, options, input.hostGrants?.(), log)
      return input.attach('hook', event, (ports) => {
        const projections = projectionReader(
          ports.projections,
          meta,
          lease,
          alive,
          input.projectionNames ?? [],
        )
        // Unlike `on` above, the handler's real return value reaches the kernel: this is what lets a
        // transform/intercept-category event actually chain or short-circuit, not just observe.
        const wrapped = (payload: Parameters<HookHandler<E>>[0], hctx: Parameters<HookHandler<E>>[1]) => {
          if (event !== 'shutdown') alive()
          const model = currentModelControl(ports, modelWriteHook(event))
          const context = {
            ...hctx,
            projections,
            lease: lease.view(),
            log,
            signal: event === 'shutdown' ? hctx.signal : AbortSignal.any([hctx.signal, signal]),
            ...(model ? { sessionModel: model.port } : {}),
          }
          const store = input.store
          if (model && event === 'session_start' && store && input.declaredCapabilities?.store === true) {
            let owned: OwnedStore | undefined
            Object.defineProperty(context, 'store', {
              enumerable: true,
              get() {
                model.assertActive()
                owned ??= store(model.assertActive)
                return owned
              },
            })
          }
          return handler(payload, Object.freeze(context))
        }
        return ports.hooks.on(
          event,
          wrapped as unknown as HookHandler<E>,
          timeoutMs === undefined ? meta : { ...meta, hookTimeoutMs: timeoutMs },
        )
      })
    },
  }
  return Object.freeze(api) as RowExtensionApi
}

function rowInfo(
  info: ExtensionContext['info'],
  stateDir: (() => string) | undefined,
): ExtensionContext['info'] {
  const copy = { ...info }
  // Not enumerable: spreading, cloning or serialising `info` must not create the directory (or
  // throw); only an explicit read of `info.stateDir` does.
  if (stateDir) Object.defineProperty(copy, 'stateDir', { get: stateDir, enumerable: false })
  return Object.freeze(copy)
}
