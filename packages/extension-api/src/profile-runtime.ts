import type { JsonValue, RequestBody, ToolCall } from '@agnes/protocol'
import type { BundledAppGrant } from './bundled-app.js'
import type { ManagedChannelTargets } from './channel-targets.js'
import type { ManagedSessions } from './managed-sessions.js'
import type { ProfileModelsPort } from './profile-models.js'
import type { BoundWakes, OwnedStore } from './profile-services.js'
import type { AvailableSessionModel } from './session-model.js'
import type { PluginStreamsPort, StreamContext } from './streams.js'

/** Profile-owned multimodal inference. The companion receives neither credentials nor a session. */
export interface CompanionModels {
  catalog(): readonly Pick<AvailableSessionModel, 'route' | 'id' | 'name' | 'thinkingLevels'>[]
  /** Empty thinking uses the model default. Collect tool calls until the stream completes successfully.
   * A truncated or cancelled response throws. The Host never runs these tools. */
  infer(
    input: Pick<RequestBody, 'route' | 'model' | 'system' | 'messages' | 'tools'> & { thinking: string },
    signal: AbortSignal,
  ): AsyncIterable<
    | { type: 'text_delta'; delta: string }
    | { type: 'toolcall_end'; call: Pick<ToolCall, 'name' | 'args' | 'toolUseId' | 'ordinal'> }
  >
}

/** A trusted backend resource in the current profile worker. It is never session-owned. */
export interface ProfileManagedInit {
  /** Current release-pinned row only. No installer or OS input port is exposed. */
  readonly nativeActionLifecycle?: {
    open(signal: AbortSignal): Promise<void>
    snapshot(): JsonValue
    close(reason: 'disable' | 'upgrade' | 'exit'): Promise<{ state: 'settled' | 'unknown' }>
  }
  readonly signal: AbortSignal
  readonly store: OwnedStore
  readonly wakes: BoundWakes
  /** Refuses every call unless the reviewed declaration sets `sessions: true`. */
  readonly sessions: ManagedSessions
  /** Refuses every call unless the reviewed declaration sets `channelTargets: true`. Added in 5.12. */
  readonly channels: ManagedChannelTargets
  /** Refuses every call unless the reviewed declaration sets `model: true`. Added in 5.33. */
  readonly models: ProfileModelsPort
  /** Present only for a release-whitelisted bundled package whose payload matches the shipped
   * digest. Release assembly decides this; plugins cannot request it. Added in 5.22. */
  readonly bundledApp?: BundledAppGrant
  /** Only the reviewed desktop companion service receives this profile's private directory.
   * Check assertCurrent() before new work and release the instance in onShutdown. Added in 5.35. */
  readonly companion?: {
    readonly stateDirectory: string
    readonly models: CompanionModels
    /** Check the live instance and activation on each frame without rereading the release tree. */
    assertActive(): void
  }
  readonly config: JsonValue
  readonly listeners: Readonly<Record<string, { host: '127.0.0.1'; port: number }>>
  assertCurrent(): void
  ready(): void
  onShutdown(
    handler: (reason: 'disable' | 'upgrade' | 'exit') => Promise<{ state: 'settled' | 'unknown' }>,
  ): void
}
export interface ProfileManagedDefinition<T> {
  id: string
  configSchema: import('./services.js').ServiceDef['inputSchema']
  checkSchema?: import('./services.js').ServiceDef['inputSchema']
  defaultConfig: JsonValue
  start(init: ProfileManagedInit): Promise<T>
  reconfigure?(instance: T, config: JsonValue, signal: AbortSignal): Promise<void>
  check?(value: T, input: JsonValue, signal: AbortSignal): Promise<JsonValue>
}
export interface ProfileManagedHandle<T> {
  /** Resolves only the current, ready resource. Old pinned code cannot revive it. */
  get(): Promise<T>
}
export interface PluginProfileRuntimePort {
  /** Register a platform with the backend-owned channel resource. Added in 5.11. */
  registerChannel?(
    provider: import('./channel.js').ChannelProvider,
    config?: import('./channel.js').ChannelConfiguration,
  ): ProfileManagedHandle<import('./channel.js').ChannelRuntime>
  /** The reviewed managedServices declaration owns listeners and deadlines.
   * Registers generic `<id>.status`, `.retry`, `.reconcile`, `.configure` and `.check` profile services.
   * Configuration/retry retain native effect admission; status never returns private credentials. */
  register<T>(definition: ProfileManagedDefinition<T>): ProfileManagedHandle<T>
  /** Forward an own authenticated producer stream to an explicitly reviewed managed `requires` grant.
   * Both activations remain current on every frame; this never grants motion authority. */
  connectProducer(
    target: { extension: string; name: string },
    input: JsonValue,
    context: StreamContext,
  ): Promise<void>
  readonly streams: PluginStreamsPort
}

/** Static declarations for the Host-provided managed facade, for package capability review. */
export function managedServiceCapabilities(
  id: string,
  configSchema: import('./services.js').ServiceDef['inputSchema'],
  checkSchema?: import('./services.js').ServiceDef['inputSchema'],
): import('./services.js').ServiceCapability[] {
  const empty = { type: 'object', properties: {}, additionalProperties: false } as const
  return (['status', 'configuration', 'check', 'retry', 'reconcile', 'configure'] as const).map((method) => {
    const common = {
      name: `${id}.${method}`,
      scope: 'profile' as const,
      inputSchema:
        method === 'configure' ? configSchema : method === 'check' ? (checkSchema ?? empty) : empty,
      outputSchema: {},
      timeoutMs: 30000,
      maxResultBytes: 65536,
    }
    return method === 'retry' || method === 'reconcile' || method === 'configure'
      ? {
          ...common,
          kind: 'effect' as const,
          effectPolicy: {
            isDestructive: true,
            isOpenWorld: true,
            replay: 'never' as const,
            requiresApproval: 'always' as const,
            approvalScopes: [],
          },
        }
      : { ...common, kind: 'query' as const }
  })
}
