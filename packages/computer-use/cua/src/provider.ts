import { isDeepStrictEqual as equal } from 'node:util'
import type {
  ActionBinding,
  Connection,
  ConnectionPeer,
  DeviceCapabilities,
  DeviceInspection,
  DeviceSource,
  LaunchSpec,
  Lease,
  Provider,
} from '@agnes/cua-contract'
import { nativeProtocol } from '@agnes/cua-contract/manifest'
import type { NativeDial } from './native-client.js'
import type { CuaMethod, CuaParameters, CuaResult } from './protocol.js'

import { actionMethods, actionRoute, type RoutedMethod } from './tool/actions.js'

// Schema lookup runs locally but requires a provider-owned action catalog.
type LocalMethod = RoutedMethod<'summary' | 'catalog' | 'handoff'>
export const localMethods = Object.freeze(
  actionMethods.filter((method): method is LocalMethod => {
    const route = actionRoute(method)
    return route === 'summary' || route === 'catalog' || route === 'handoff'
  }),
)
export type DeviceMethod = Exclude<CuaMethod, (typeof localMethods)[number]>
export type SystemInputMethod = {
  [M in DeviceMethod]: 'useSystemInput' extends keyof CuaParameters<M> ? M : never
}[DeviceMethod]
export type ProviderCapabilities = DeviceCapabilities<DeviceMethod> & {
  readonly systemInput: readonly SystemInputMethod[]
}
/** Supplied by the trusted provider package, independent of a live desktop. */
export interface ActionCatalog {
  readonly platform: LaunchSpec['platform']
  readonly providerBuild: string
  readonly ruleVersion: string
  lookup(action: string): CuaResult<'getActionSchema'> | undefined
  /** Separate a registered operation from an unclassified native name with the same schema. */
  route?(action: string): 'known' | 'attribute' | 'native' | undefined
  /** Required to execute a parameterized action. The native side still checks the live value range. */
  acceptsArgument?(action: string, value: unknown): boolean
  /** Registered equivalent method for review. A schema alone never establishes this effect. */
  effect?(action: string, argument?: unknown): DeviceMethod | undefined
}

export function trustedRules(
  catalog: ActionCatalog | undefined,
  platform: LaunchSpec['platform'],
): catalog is ActionCatalog {
  return (
    catalog?.platform === platform &&
    !!catalog.providerBuild?.trim() &&
    !!catalog.ruleVersion?.trim() &&
    typeof catalog.lookup === 'function'
  )
}

// Local evidence from the paired platform, never a method parameter or a grant.
// The three digests identify the installation, version and process generation.
export type NativeActionScope = Readonly<{
  installation: string
  version: string
  process: string
  allowedEffect: string
}>

export interface CuaProvider extends Provider, DeviceSource<DeviceMethod> {
  actionCatalog?(providerBuild: string): ActionCatalog
  /** Independently verify containment for this live target. Never infer it from an AX name or label. */
  nativeActionScope?(
    binding: ActionBinding,
    lease: Lease,
    grantRevision: number,
    params: Readonly<CuaParameters<'performAction'>>,
  ): NativeActionScope | undefined
  readonly capabilities: ProviderCapabilities
}
export type ProviderProbe = CuaProvider['inspect']

export function bindDevice(
  transport: Connection,
  peer: ConnectionPeer,
  device: DeviceSource,
  onDispose?: () => void,
): Connection {
  return {
    peer,
    device,
    open: (...args) => transport.open(...args),
    operate: (...args) => transport.operate(...args),
    interrupt: (...args) => transport.interrupt(...args),
    close: (...args) => transport.close(...args),
    ...(transport.feedback && { feedback: transport.feedback.bind(transport) }),
    ...(transport.onVisual && { onVisual: transport.onVisual.bind(transport) }),
    async dispose() {
      onDispose?.()
      await transport.dispose()
    },
  }
}

const fields = ['platform', 'arch', 'device', 'desktop', 'helperBuild', 'manifestDigest', 'protocol'] as const
function validRef(value: unknown): boolean {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:+@-]{0,255}$/.test(value)
}

export function validateLaunchSpec(input: LaunchSpec, platform: LaunchSpec['platform']): LaunchSpec {
  if (
    !input ||
    Object.getPrototypeOf(input) !== Object.prototype ||
    Reflect.ownKeys(input).length !== fields.length ||
    fields.some((key) => {
      const field = Object.getOwnPropertyDescriptor(input, key)
      return !field?.enumerable || !Object.hasOwn(field, 'value')
    })
  )
    throw Error('INVALID_LAUNCH_SPEC')
  const spec = Object.freeze({ ...input })
  const supported = platform === 'darwin' ? ['arm64', 'x64'] : platform === 'win32' ? ['x64'] : []
  if (spec.platform !== platform || !supported.includes(spec.arch)) throw Error('UNSUPPORTED_PLATFORM')
  if (
    spec.protocol !== nativeProtocol ||
    !validRef(spec.device) ||
    !validRef(spec.desktop) ||
    !validRef(spec.helperBuild) ||
    typeof spec.manifestDigest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(spec.manifestDigest)
  )
    throw Error('INVALID_LAUNCH_SPEC')
  return spec
}

export function declareCapabilities(input: ProviderCapabilities): ProviderCapabilities {
  return Object.freeze({
    ...input,
    methods: Object.freeze([...input.methods]),
    keyboard: Object.freeze([...input.keyboard]),
    systemInput: Object.freeze([...input.systemInput]),
    features: Object.freeze([...input.features]),
  })
}

// A live probe can narrow a declaration. Never let a broader native reply
// add a method, keyboard target, or interaction mode to the plugin surface.
export function intersectCapabilities<M extends string>(
  declared: DeviceCapabilities<M>,
  live: DeviceCapabilities,
): DeviceCapabilities<M> {
  if (live.capabilitySet !== declared.capabilitySet) throw Error('UNVERIFIED_HELPER')
  function common<T extends string>(a: readonly T[], b: readonly string[]) {
    if (!Array.isArray(a) || !Array.isArray(b)) throw Error('UNVERIFIED_HELPER')
    return a.filter((key) => b.includes(key))
  }
  const methods = common(declared.methods, live.methods)
  return {
    capabilitySet: declared.capabilitySet,
    methods,
    keyboard: common(declared.keyboard, live.keyboard),
    directedScroll: declared.directedScroll === true && live.directedScroll === true,
    features: common(declared.features, live.features),
    systemInput: common(declared.systemInput, live.systemInput).filter((method) => methods.includes(method)),
    appLevelAccessibility: declared.appLevelAccessibility === true && live.appLevelAccessibility === true,
  }
}

export function verifyInspection(
  platform: LaunchSpec['platform'],
  declared: DeviceCapabilities,
  status: DeviceInspection,
  peer?: ConnectionPeer,
) {
  if (status.kind === 'diagnostics') {
    if (status.platform !== platform || status.capabilitySet !== declared.capabilitySet)
      throw Error('UNVERIFIED_HELPER')
    return
  }
  const known = (value: unknown) => value === null || typeof value === 'boolean'
  if (
    status.kind !== 'execution' ||
    declared.capabilitySet === 'diagnostics-v1' ||
    !validRef(declared.capabilitySet) ||
    status.capabilities?.capabilitySet !== declared.capabilitySet ||
    !Number.isSafeInteger(status.capabilityRevision) ||
    status.capabilityRevision < 1 ||
    (status.nonPixelRevision !== undefined &&
      (!Number.isSafeInteger(status.nonPixelRevision) ||
        status.nonPixelRevision < 1 ||
        status.nonPixelRevision > status.capabilityRevision)) ||
    !known(status.permissions?.accessibility) ||
    !known(status.permissions?.screenRecording) ||
    !known(status.sessionLocked) ||
    !known(status.inputIsolated) ||
    !Array.isArray(status.capabilities.methods) ||
    !Array.isArray(status.capabilities.systemInput) ||
    typeof status.capabilities.directedScroll !== 'boolean' ||
    !Array.isArray(status.capabilities.keyboard) ||
    !Array.isArray(status.capabilities.features) ||
    typeof status.capabilities.appLevelAccessibility !== 'boolean' ||
    !validRef(status.connection) ||
    !peer ||
    peer.closed.aborted ||
    peer.connection !== status.connection ||
    !equal(validateLaunchSpec(status.spec, platform), peer.spec)
  )
    throw Error('UNVERIFIED_HELPER')
}

// One probe belongs to one authenticated connection generation. A completed
// result must never stand in for the fresh pre-dispatch permission check.
function inspectionGroup(read: ProviderProbe, peer: ConnectionPeer, source?: DeviceSource) {
  const lifetime = new AbortController()
  const closed = AbortSignal.any([peer.closed, lifetime.signal])
  function start() {
    const owner = new AbortController()
    const invalidated = source?.invalidated
    const isolation = peer.inputIsolation
    const stop = AbortSignal.any([
      owner.signal,
      closed,
      ...(invalidated ? [invalidated] : []),
      ...(isolation && !isolation.aborted ? [isolation] : []),
    ])
    if (stop.aborted) throw Error('CONTROL_LOST')
    const result = read(stop).finally(() => {
      if (inFlight?.owner === owner) inFlight = undefined
    })
    return { result, owner, stop, waiters: 0 }
  }
  let inFlight: ReturnType<typeof start> | undefined
  return {
    close: () => lifetime.abort(),
    async inspect(signal: AbortSignal) {
      signal.throwIfAborted()
      if (closed.aborted) throw Error('CONTROL_LOST')
      if (!inFlight || inFlight.stop.aborted) inFlight = start()
      const group = inFlight
      group.waiters++
      const waiting = AbortSignal.any([signal, group.stop])
      let reject!: (reason: unknown) => void
      const cancelled = new Promise<never>((_, fail) => {
        reject = fail
      })
      function cancel() {
        reject(signal.aborted ? signal.reason : Error('CONTROL_LOST'))
        if (group.waiters === 1 && !group.stop.aborted) group.owner.abort()
      }
      waiting.addEventListener('abort', cancel, { once: true })
      if (waiting.aborted) cancel()
      try {
        const status = await Promise.race([group.result, cancelled])
        signal.throwIfAborted()
        if (group.stop.aborted) throw Error('CONTROL_LOST')
        return structuredClone(status)
      } finally {
        waiting.removeEventListener('abort', cancel)
        if (--group.waiters === 0 && inFlight === group) group.owner.abort()
      }
    },
  }
}

// Dial belongs to the verified installation. No endpoint, executable or permission
// is inferred from the caller's launch spec. A probe never opens an execution lease.
export function createNativeProvider(
  platform: 'darwin' | 'win32',
  declaration: ProviderCapabilities,
  dial?: NativeDial,
  probe?: ProviderProbe,
): CuaProvider {
  const capabilities = declareCapabilities(declaration)
  let current: ReturnType<typeof inspectionGroup> | undefined
  let generation = 0
  async function inspect(signal: AbortSignal): Promise<DeviceInspection<DeviceMethod>> {
    signal.throwIfAborted()
    if (capabilities.capabilitySet === 'diagnostics-v1' || !current)
      return { kind: 'diagnostics', platform, capabilitySet: capabilities.capabilitySet }
    return current.inspect(signal)
  }
  return Object.freeze<CuaProvider>({
    platform,
    capabilities,
    inspect,
    async connect(input, signal) {
      signal.throwIfAborted()
      const spec = validateLaunchSpec(input, platform)
      if (typeof dial !== 'function') throw Error('UNVERIFIED_HELPER')
      // Retire the previous inspection scope before awaiting a replacement.
      // A slow handshake cannot reclaim a newer desktop, even if that dial fails.
      const attempt = ++generation
      const previous = current
      current = undefined
      previous?.close()
      const conn = await dial(spec, signal)
      try {
        signal.throwIfAborted()
        if (attempt !== generation) throw Error('CONTROL_LOST')
        // Diagnostics can release a transport handle, never open a lease or operate.
        if (
          capabilities.capabilitySet === 'diagnostics-v1' &&
          (conn.peer || 'open' in conn || 'operate' in conn)
        )
          throw Error('UNSUPPORTED')
        if (!conn.peer && !conn.device && !probe) return conn
        if (!conn.peer || !equal(conn.peer.spec, spec) || conn.peer.closed.aborted)
          throw Error('UNVERIFIED_HELPER')
        const peer = conn.peer
        const read = probe ?? conn.device?.inspect.bind(conn.device)
        if (!read) throw Error('UNVERIFIED_HELPER')
        const group = inspectionGroup(
          async (stop) => {
            const status = structuredClone(await read(stop))
            if (stop.aborted) throw Error('CONTROL_LOST')
            verifyInspection(platform, capabilities, status, peer)
            if (status.kind === 'diagnostics') return status
            return { ...status, capabilities: intersectCapabilities(capabilities, status.capabilities) }
          },
          peer,
          conn.device,
        )
        current = group
        const device = Object.freeze({
          capabilities,
          inspect: group.inspect,
        })
        return bindDevice(conn, peer, device, () => {
          group.close()
          if (current === group) current = undefined
        })
      } catch (error) {
        await conn.dispose()
        throw error
      }
    },
  })
}
