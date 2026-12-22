import type { Kernel, SeamImplementations } from '@agnes/core'
import {
  type ChannelAttachmentCapabilities,
  type ChannelAttachmentMode,
  type ChannelAttachmentVerbosity,
  type ChannelAuthFirstMessage,
  type ChannelRuntime,
  channelServiceCapabilities,
  type ExtensionManifest,
  type Logger,
} from '@agnes/extension-api'
import type { ServiceRegistration } from '@agnes/host-extensions/ext-host/services'
import {
  type Actor,
  type AppServerMethods,
  configurationRevision,
  inspectJsonData,
  type JsonValue,
  jcs,
  rpcError,
  validateAgainst,
  validateMethod,
} from '@agnes/protocol'
import { Actor as ActorSchema } from '@agnes/protocol/gen/authz'
import { detachLiveChannelResource, detachPersistedSessionChannels } from './channel-state.js'
import type { ProcessServices } from './process-services.js'

const MAX_IDEMPOTENCY_ENTRIES = 1024
const MAX_FOLLOWUP_LIVE_PASSES = 2
const LEGACY_CHANNEL_CAPABILITIES = new Map(
  channelServiceCapabilities().map((capability) => [capability.name, Object.freeze(capability)]),
)
const VALID_MODES = new Set<ChannelAttachmentMode>(['sync', 'notify-approve', 'context-only'])
const VALID_VERBOSITIES = new Set<ChannelAttachmentVerbosity>(['concise', 'verbose'])
const TARGET_ID_PATTERN = /^[a-f0-9]{32}$/

export type SessionChannelSession = Readonly<{
  workspace: string
  actor?: Pick<Actor, 'id' | 'org'>
  requireReady?: true
  firstMessage?: ChannelAuthFirstMessage
}>

export type SessionChannelControl = Readonly<{
  list(
    params: AppServerMethods['_agnes/v1/session.channels.list']['params'],
    credential: unknown,
    session?: SessionChannelSession,
  ): Promise<AppServerMethods['_agnes/v1/session.channels.list']['result']>
  bind(
    params: AppServerMethods['_agnes/v1/session.channels.bind']['params'],
    credential: unknown,
    session?: SessionChannelSession,
  ): Promise<JsonValue>
  update(
    params: AppServerMethods['_agnes/v1/session.channels.update']['params'],
    credential: unknown,
    session?: SessionChannelSession,
  ): Promise<JsonValue>
  unbind(
    params: AppServerMethods['_agnes/v1/session.channels.unbind']['params'],
    credential: unknown,
    session?: SessionChannelSession,
  ): Promise<JsonValue>
}>

function validLegacyChannelInput(name: string, value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (name === 'channel.session') return keys.length === 0
  const allowed =
    name === 'channel.bind'
      ? ['instanceId', 'targetId', 'expectedVersion', 'mode', 'verbosity']
      : ['instanceId', 'targetId', 'expectedVersion']
  if (keys.some((key) => !allowed.includes(key))) return false
  if (typeof record.instanceId !== 'string' || record.instanceId.length > 48) return false
  if (!Number.isSafeInteger(record.expectedVersion) || Number(record.expectedVersion) < 0) return false
  if (name === 'channel.bind') {
    if (typeof record.targetId !== 'string' || !TARGET_ID_PATTERN.test(record.targetId)) return false
    if (record.mode !== undefined && !VALID_MODES.has(record.mode as ChannelAttachmentMode)) return false
    if (
      record.verbosity !== undefined &&
      !VALID_VERBOSITIES.has(record.verbosity as ChannelAttachmentVerbosity)
    )
      return false
  } else if (
    record.targetId !== undefined &&
    (typeof record.targetId !== 'string' || !TARGET_ID_PATTERN.test(record.targetId))
  ) {
    return false
  }
  return true
}

/**
 * Backward-compatible service lookup for legacy `_agnes/v1/extension.call` requests to
 * `channel.session` / `channel.bind` / `channel.unbind` across pinned session generations,
 * backed directly by profile-scoped `ProfileManagedResources` rather than a process-global Map.
 */
export function resolveLegacyChannelService(
  proc: ProcessServices,
  owner: string,
  name: string,
): ServiceRegistration | undefined {
  const capability = LEGACY_CHANNEL_CAPABILITIES.get(name)
  if (!capability) return undefined
  const active = proc.profileManaged.activeResource<ChannelRuntime>(owner, 'channel')
  if (!active || !active.legacyChannelServices) return undefined
  const manifest = Object.freeze({
    id: active.owner,
    version: '1.0.0',
    apiRange: '*',
    entry: './index.js',
    capabilities: Object.freeze({ services: Object.freeze([capability]) }),
  }) as ExtensionManifest
  return Object.freeze({
    owner: active.owner,
    packageId: active.packageId,
    integrity: active.integrity,
    activationRevision: active.revision,
    version: '1.0.0',
    capability,
    manifest,
    input: (value: unknown) => validLegacyChannelInput(name, value),
    output: () => true,
    assertAlive: () => active.assertCurrent(),
    assertRunning: () => active.assertCurrent(),
    consume: () => {},
    signal: active.signal,
    async handler(input, context) {
      active.assertCurrent()
      if (!context.session || context.actor.role === 'agent' || context.actor.role === 'extension')
        throw rpcError('CAPABILITY_DENIED')
      const runtime = await active.get()
      const session = { id: context.session.key, workspace: context.session.workspaceRoot }
      if (name === 'channel.session') {
        if (!runtime.session) throw rpcError('CAPABILITY_DENIED')
        return runtime.session(session)
      }
      if (!runtime.binding) throw rpcError('CAPABILITY_DENIED')
      return runtime.binding(
        name === 'channel.bind' ? 'bind' : 'unbind',
        input as Parameters<NonNullable<ChannelRuntime['binding']>>[1],
        session,
      )
    },
  })
}

function isRpcLikeError(error: unknown): boolean {
  return (
    !!error &&
    typeof error === 'object' &&
    typeof (error as { code?: unknown }).code === 'number' &&
    'data' in error
  )
}

export async function resolveCallerActor(seams: SeamImplementations, credential: unknown): Promise<Actor> {
  let raw: Actor
  try {
    raw = await seams.principals.resolve(credential, 'service')
  } catch {
    throw rpcError('CAPABILITY_DENIED')
  }
  const checked = inspectJsonData(raw)
  if (!checked.ok || !validateAgainst(ActorSchema, checked.value).ok) throw rpcError('CAPABILITY_DENIED')
  const actor = checked.value as Actor
  if (actor.role === 'agent' || actor.role === 'extension') throw rpcError('CAPABILITY_DENIED')
  return actor
}

export async function authorizeChannelAction(
  seams: SeamImplementations,
  actor: Actor,
  extension: string,
  action: string,
): Promise<void> {
  let decision: Awaited<ReturnType<SeamImplementations['principals']['authorize']>>
  try {
    decision = await seams.principals.authorize(actor, 'execute', {
      kind: 'datasource',
      id: `${extension}/channel.${action}`,
    })
  } catch {
    throw rpcError('CAPABILITY_DENIED')
  }
  if (decision.effect !== 'allow') throw rpcError('CAPABILITY_DENIED')
}

function resolveSessionBinding(
  kernel: Kernel,
  sessionId: string,
  actor: Actor,
  explicit?: SessionChannelSession,
): { id: string; workspace: string } {
  const live = kernel.get(sessionId)
  if (explicit) {
    const owner = explicit.actor ?? (live && !live.closingOrClosed ? live.d.actor : undefined)
    if (owner && (owner.id !== actor.id || owner.org !== actor.org)) throw rpcError('CAPABILITY_DENIED')
    return { id: sessionId, workspace: explicit.workspace }
  }
  if (!live || live.closingOrClosed) throw rpcError('SESSION_NOT_FOUND', { sessionId })
  if (live.d.actor.id !== actor.id || live.d.actor.org !== actor.org) throw rpcError('CAPABILITY_DENIED')
  return { id: sessionId, workspace: live.workspaceRoot }
}

async function detachAllSessionChannels(
  proc: ProcessServices,
  kernel: Kernel,
  log: Logger,
  profile: string,
  sessionId: string,
  explicitWorkspace?: string,
): Promise<void> {
  await proc.profileManaged.settle().catch(() => undefined)
  const fallbackWorkspace = kernel.get(sessionId)?.workspaceRoot ?? explicitWorkspace ?? ''
  let firstError: unknown
  const recordError = (error: unknown) => {
    if (firstError === undefined) firstError = error
  }
  // These IDs are assigned by the QR flow to dedicated conversations and bot instances.
  const removeBot = async (
    extension: string,
    instanceId: string,
    reconfiguring: boolean,
  ): Promise<boolean> => {
    if (!/^channel:[a-f0-9]{32}$/.test(sessionId) || !/^qr-[a-f0-9]{32}$/.test(instanceId)) return false
    const binding = proc.channelAuthProviders.get(extension)?.().sessionBinding
    if (!binding?.canRemoveInstance?.(instanceId)) return false
    const current = binding.configuration()
    const instance = current.instances.find((row) => row.id === instanceId)
    if (instance?.unboundPolicy !== 'silent') return false
    if (reconfiguring) throw new Error('Channel runtime is reconfiguring')
    await binding.configure(
      { instances: current.instances.filter((row) => row.id !== instanceId) },
      configurationRevision(current),
    )
    return true
  }
  const inspectedLiveOwners = new Set<string>()
  for (const [extension, read] of proc.channelDirectory) {
    try {
      read()
    } catch (error) {
      recordError(error)
      log.warn('Failed to read channel directory entry on session archive', {
        sessionId,
        extension,
        error: String(error),
      })
      continue
    }
    const active = proc.profileManaged.activeResource<ChannelRuntime>(extension, 'channel')
    if (!active) continue
    inspectedLiveOwners.add(active.owner ?? extension)
    await detachLiveChannelResource(
      extension,
      active,
      sessionId,
      fallbackWorkspace,
      log,
      recordError,
      removeBot,
    )
  }
  for (let pass = 0; pass < MAX_FOLLOWUP_LIVE_PASSES; pass++) {
    const uninspected = (proc.profileManaged.activeResources?.<ChannelRuntime>('channel') ?? []).filter(
      (active) => !inspectedLiveOwners.has(active.owner),
    )
    if (uninspected.length === 0) break
    for (const active of uninspected) {
      inspectedLiveOwners.add(active.owner)
      await detachLiveChannelResource(
        active.owner,
        active,
        sessionId,
        fallbackWorkspace,
        log,
        recordError,
        removeBot,
      )
    }
  }
  const liveOwners = new Set<string>()
  for (const active of proc.profileManaged.activeResources?.<ChannelRuntime>('channel') ?? []) {
    liveOwners.add(active.owner)
    if (!inspectedLiveOwners.has(active.owner)) {
      recordError(new Error('Uninspected live channel resource remained during detach'))
    }
  }
  try {
    detachPersistedSessionChannels(proc.adapters.storage.metadata, profile, sessionId, {
      excludeOwners: liveOwners,
    })
  } catch (error) {
    recordError(error)
    log.warn('Failed to scrub persisted channel bindings on session archive', {
      sessionId,
      error: String(error),
    })
  }
  if (firstError !== undefined) throw firstError
}

/** Host-native session channel control plane backed by live profile-managed ChannelRuntimes. */
export function createSessionChannels(input: {
  proc: ProcessServices
  kernel: Kernel
  seams: SeamImplementations
  log: Logger
  profile: string
}): {
  sessionChannels: SessionChannelControl
  detachSessionChannels(sessionId: string, workspace?: string): Promise<void>
} {
  const { proc, kernel, seams, log, profile } = input
  const completed = new Map<string, { fingerprint: string; result: JsonValue }>()
  const inflight = new Map<string, { fingerprint: string; promise: Promise<JsonValue> }>()

  const rememberCompleted = (key: string, fingerprint: string, result: JsonValue) => {
    completed.delete(key)
    completed.set(key, { fingerprint, result: structuredClone(result) })
    while (completed.size > MAX_IDEMPOTENCY_ENTRIES) {
      const oldest = completed.keys().next().value
      if (oldest === undefined) break
      completed.delete(oldest)
    }
  }

  const list: SessionChannelControl['list'] = async (params, credential, explicit) => {
    if (!validateMethod('_agnes/v1/session.channels.list', 'params', params).ok)
      throw rpcError('INVALID_PARAMS')
    const actor = await resolveCallerActor(seams, credential)
    const session = resolveSessionBinding(kernel, params.sessionId, actor, explicit)
    await proc.profileManaged.settle().catch(() => undefined)
    const channels: AppServerMethods['_agnes/v1/session.channels.list']['result']['channels'] = []
    for (const [extension, read] of proc.channelDirectory) {
      let providerId = ''
      try {
        const descriptor = read() as { manifest?: { id?: unknown } }
        if (typeof descriptor?.manifest?.id === 'string') providerId = descriptor.manifest.id
      } catch {
        continue
      }
      if (!providerId) continue
      try {
        await authorizeChannelAction(seams, actor, extension, 'session')
      } catch {
        continue
      }
      const active = proc.profileManaged.activeResource<ChannelRuntime>(extension, 'channel')
      if (!active) continue
      try {
        const runtime = await active.get()
        if (!runtime.session) continue
        const view = await runtime.session(session)
        const checked = inspectJsonData(view)
        if (!checked.ok) continue
        const instances =
          checked.value &&
          typeof checked.value === 'object' &&
          !Array.isArray(checked.value) &&
          'instances' in checked.value
            ? ((checked.value as Record<string, JsonValue>).instances ?? null)
            : checked.value
        channels.push({ extension, providerId, instances })
      } catch (error) {
        log.warn('Session channel runtime skipped during list', {
          sessionId: params.sessionId,
          extension,
          error: String(error),
        })
      }
    }
    return { channels }
  }

  const mutate = async (
    action: 'bind' | 'update' | 'unbind',
    params: {
      sessionId: string
      extension: string
      instanceId: string
      targetId?: string
      mode?: ChannelAttachmentMode
      verbosity?: ChannelAttachmentVerbosity
      capabilities?: ChannelAttachmentCapabilities
      expectedVersion: number
      commandId: string
    },
    credential: unknown,
    explicit?: SessionChannelSession,
  ): Promise<JsonValue> => {
    const method = `_agnes/v1/session.channels.${action}` as const
    if (!validateMethod(method, 'params', params).ok) throw rpcError('INVALID_PARAMS')
    const actor = await resolveCallerActor(seams, credential)
    await authorizeChannelAction(seams, actor, params.extension, action)
    const session = resolveSessionBinding(kernel, params.sessionId, actor, explicit)
    await proc.profileManaged.settle().catch(() => undefined)
    const read = proc.channelDirectory.get(params.extension)
    if (!read) throw rpcError('CAPABILITY_DENIED')
    try {
      read()
    } catch {
      throw rpcError('CAPABILITY_DENIED')
    }
    const active = proc.profileManaged.activeResource<ChannelRuntime>(params.extension, 'channel')
    if (!active) throw rpcError('CAPABILITY_DENIED')

    const key = `${actor.org}\0${actor.id}\0${params.sessionId}\0${action}\0${params.commandId}`
    const fingerprint = jcs({
      extension: params.extension,
      instanceId: params.instanceId,
      ...(params.targetId !== undefined ? { targetId: params.targetId } : {}),
      ...(params.mode !== undefined ? { mode: params.mode } : {}),
      ...(params.verbosity !== undefined ? { verbosity: params.verbosity } : {}),
      ...(params.capabilities !== undefined ? { capabilities: params.capabilities } : {}),
      expectedVersion: params.expectedVersion,
      ...(explicit?.requireReady ? { requireReady: true } : {}),
      ...(explicit?.firstMessage ? { firstMessage: configurationRevision(explicit.firstMessage) } : {}),
    })
    const prev = completed.get(key)
    if (prev) {
      if (prev.fingerprint !== fingerprint) throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
      return structuredClone(prev.result)
    }
    const running = inflight.get(key)
    if (running) {
      if (running.fingerprint !== fingerprint) throw rpcError('SEMANTIC_REJECTED', { code: 'ID_CONFLICT' })
      return structuredClone(await running.promise)
    }

    const work = (async (): Promise<JsonValue> => {
      const runtime = await active.get()
      if (!runtime.binding) throw rpcError('CAPABILITY_DENIED')
      let raw: JsonValue
      try {
        raw = await runtime.binding(
          action,
          {
            instanceId: params.instanceId,
            ...(params.targetId !== undefined ? { targetId: params.targetId } : {}),
            ...(params.mode !== undefined ? { mode: params.mode } : {}),
            ...(params.verbosity !== undefined ? { verbosity: params.verbosity } : {}),
            ...(params.capabilities !== undefined ? { capabilities: params.capabilities } : {}),
            expectedVersion: params.expectedVersion,
            ...(explicit?.requireReady ? { requireReady: true } : {}),
            ...(explicit?.firstMessage ? { firstMessage: explicit.firstMessage } : {}),
          },
          session,
        )
      } catch (error) {
        if (isRpcLikeError(error)) throw error
        throw rpcError('SEMANTIC_REJECTED', {
          reason: error instanceof Error ? error.message : String(error),
        })
      }
      const checked = inspectJsonData(raw)
      if (!checked.ok) throw rpcError('INTERNAL_ERROR')
      rememberCompleted(key, fingerprint, checked.value)
      return checked.value
    })()

    inflight.set(key, { fingerprint, promise: work })
    try {
      return await work
    } finally {
      if (inflight.get(key)?.promise === work) inflight.delete(key)
    }
  }

  return {
    sessionChannels: Object.freeze({
      list,
      bind: (params, credential, session) => mutate('bind', params, credential, session),
      update: (params, credential, session) => mutate('update', params, credential, session),
      unbind: (params, credential, session) => mutate('unbind', params, credential, session),
    }),
    detachSessionChannels: (sessionId, workspace) =>
      detachAllSessionChannels(proc, kernel, log, profile, sessionId, workspace),
  }
}
