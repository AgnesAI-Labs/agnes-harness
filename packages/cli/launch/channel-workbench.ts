import { createHash, randomBytes } from 'node:crypto'
import {
  type ChannelManifest,
  configurationRevision,
  type InstalledChannelSummary,
  type JsonValue,
  type ProfileServiceReceipt,
  type SessionMeta,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk'
import { unifiedConnections, validateCredentialRefs } from './channel-connections.js'
import { dedicatedChannels } from './channel-dedicated.js'

export type Instance = {
  id: string
  label?: string
  mode?: 'shared' | 'dedicated'
  allowedWorkspaces?: string[]
  unboundPolicy?: 'guide' | 'auto-create' | 'silent'
  workspace?: string
  agent?: string
  credentialRefs: Record<string, string>
  allowFrom: string[]
  requireMention: boolean
  config?: JsonValue
}
type Provider = {
  extension: string
  manifest: ChannelManifest
  bindingAvailable: boolean
  [key: string]: unknown
}
export type Binding = {
  sessionId: string
  targetId: string
  label: string
  state: string
  mode?: 'sync' | 'notify-approve' | 'context-only'
  verbosity?: 'concise' | 'verbose'
  workspace?: string
}
type Pairing = {
  id: string
  label: string
  target: { owner: string; service: string; packageId: string }
  pairedAt: string
  running: boolean
}
export type Health = {
  id: string
  version: number
  connection: {
    channel: string
    daemon: string
    reasonCode?: string
    account?: { accountId?: string; displayName?: string }
  } | null
  targets?: {
    id: string
    label: string
    chatType?: 'dm' | 'group'
    confirmed: boolean
    unavailable: boolean
  }[]
  bindings?: Binding[]
  pairings?: Pairing[]
  recovery?: boolean
}
const revision = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const prefix = (extension: string, sessionId: string) => `s-${revision([extension, sessionId]).slice(0, 12)}`
function refuse(): never {
  throw new Error('Channel workbench request refused')
}

async function listOwnedSessions(client: Client): Promise<SessionMeta[]> {
  const items: SessionMeta[] = []
  let cursor: string | undefined
  const seen = new Set<string>()
  do {
    const page = await client.session.list({ limit: 100, ...(cursor ? { cursor } : {}) })
    items.push(...page.items)
    cursor = page.next
    if (cursor && seen.has(cursor)) refuse()
    if (cursor) seen.add(cursor)
  } while (cursor)
  return items.filter((item) => !item.archived)
}

function sessionChannelActions(client: Client) {
  return {
    sessionList: (params: Record<string, unknown>) =>
      client.call<{ channels: Array<{ extension: string; providerId: string; instances: JsonValue }> }>(
        '_agnes/v1/session.channels.list',
        params,
      ),
    sessionBind: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/session.channels.bind', params),
    sessionUpdate: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/session.channels.update', params),
    sessionUnbind: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/session.channels.unbind', params),
    authStart: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/channels.auth.start', params),
    authPoll: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/channels.auth.poll', params),
    authSubmitCode: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/channels.auth.submitCode', params),
    authCancel: (params: Record<string, unknown>) =>
      client.call<JsonValue>('_agnes/v1/channels.auth.cancel', params),
  }
}

/** Private loopback workbench contract. Session facts and configuration merges stay server-owned. */
export function channelWorkbench(client: Client, profile: string) {
  const catalogResponse = () =>
    client.call<{ providers: Provider[]; installedChannels?: InstalledChannelSummary[] }>(
      '_agnes/v1/channels.catalog',
      {},
    )
  const catalog = async () => (await catalogResponse()).providers
  const availability = async () => {
    const response = await catalogResponse()
    return {
      providers: response.providers,
      installedChannels: response.installedChannels ?? [],
    }
  }
  const scoped = async <T>(
    extension: string,
    service: string,
    input: unknown = {},
    operationId?: string,
    expectedConfigurationRevision?: string,
  ) =>
    client.call<T>('_agnes/v1/extension.callScoped', {
      extension,
      service: `channel.${service}`,
      input,
      ...(operationId ? { operationId } : {}),
      ...(expectedConfigurationRevision ? { expectedConfigurationRevision } : {}),
    })
  // A lost response must replay the same native receipt before checking today's configuration.
  const replay = async (extension: string, operationId: string) => {
    try {
      const receipt = await client.extensions.readOperation({
        extension,
        service: 'channel.configure',
        operationId,
      })
      return receipt.state === 'approval-required' ? undefined : receipt
    } catch (error) {
      if ((error as { data?: { code?: string } }).data?.code !== 'CAPABILITY_DENIED') throw error
      return undefined
    }
  }
  const sessions = () => listOwnedSessions(client)
  const context = async (extension: string, sessionId: string, existingId?: string) => {
    const [providers, owned, runtime] = await Promise.all([
      catalog(),
      sessions(),
      client.session.runtime(sessionId),
    ])
    if (!providers.some((provider) => provider.extension === extension && provider.bindingAvailable)) refuse()
    const session = owned.find((item) => item.sessionId === sessionId)
    if (!session?.cwd) refuse()
    const agents = (await client.packages.list({ profile })).packages.flatMap((item) => item.agents ?? [])
    const agent = runtime.preset?.bundles.find((ref) => agents.some((item) => item.ref === ref))
    const declaration = agents.find((item) => item.ref === agent)
    return {
      sessionId,
      title: session.title || sessionId,
      workspace: session.cwd,
      agent: agent ?? 'default',
      agentTitle:
        declaration?.launch.title ??
        (runtime.loop?.id === 'agnes.default'
          ? { en: 'General assistant', 'zh-CN': '通用助手' }
          : { en: 'Current session assistant', 'zh-CN': '当前会话智能体' }),
      instanceId: existingId?.startsWith(`${prefix(extension, sessionId)}-`)
        ? existingId
        : `${prefix(extension, sessionId)}-${randomBytes(3).toString('hex')}`,
    }
  }
  const overview = async () => {
    const [providers, owned] = await Promise.all([catalog(), sessions()])
    const ownedById = new Map(owned.map((session) => [session.sessionId, session]))
    const channels = await Promise.all(
      providers.map(async (provider) => {
        try {
          const [configuration, check] = await Promise.all([
            scoped<{ output: { instances: Instance[] } }>(provider.extension, 'configuration'),
            scoped<{ output: { instances: Health[] } }>(provider.extension, 'check').catch(() => undefined),
          ])
          return {
            provider,
            configurationRevision: configurationRevision(configuration.output),
            instances: configuration.output.instances.map((instance) => {
              const health = check?.output.instances.find((row) => row.id === instance.id)
              const bindings = health?.bindings ?? []
              const foreignTargets = new Set(
                bindings
                  .filter((binding) => !ownedById.has(binding.sessionId))
                  .map((binding) => binding.targetId),
              )
              return {
                ...instance,
                connection: health?.connection ?? null,
                version: health?.version ?? 0,
                ...(health?.targets
                  ? { targets: health.targets.filter((target) => !foreignTargets.has(target.id)) }
                  : {}),
                bindings: bindings
                  .filter((binding) => ownedById.has(binding.sessionId))
                  .map((binding) => ({
                    ...binding,
                    sessionTitle: ownedById.get(binding.sessionId)?.title || binding.sessionId,
                  })),
                pairings: health?.pairings ?? [],
                unavailable: bindings.some((binding) => !ownedById.has(binding.sessionId)),
                statusUnavailable: !health,
                recovery: health?.recovery === true,
                intendedSession: owned.find((session) =>
                  instance.id.startsWith(`${prefix(provider.extension, session.sessionId)}-`),
                ),
              }
            }),
          }
        } catch {
          return { provider, instances: [], error: true }
        }
      }),
    )
    return { channels, sessions: owned }
  }
  const configure = async (params: Record<string, unknown>) => {
    const extension = String(params.extension),
      sessionId = String(params.sessionId),
      operationId = String(params.operationId)
    const identity = await context(extension, sessionId, String(params.instanceId))
    if (
      identity.instanceId !== params.instanceId ||
      !/^s-[a-f0-9]{12}-[a-f0-9]{6}$/.test(identity.instanceId)
    )
      refuse()
    const replayed = await replay(extension, operationId)
    if (replayed) return { receipt: replayed, instanceId: identity.instanceId }
    const configuration = await scoped<{ output: { instances: Instance[] } }>(extension, 'configuration')
    if (configurationRevision(configuration.output) !== params.configurationRevision)
      throw new Error('Channel configuration changed; refresh before saving')
    const replaceId =
      params.replaceId === undefined
        ? undefined
        : typeof params.replaceId === 'string' && params.replaceId.length > 0
          ? params.replaceId
          : refuse()
    if (replaceId) {
      const old = configuration.output.instances.find((instance) => instance.id === replaceId)
      if (!old) refuse()
      const [check, ownedSessions] = await Promise.all([
        scoped<{ output: { instances: Health[] } }>(extension, 'check'),
        sessions(),
      ])
      const owned = new Set(ownedSessions.map((item) => item.sessionId))
      const health = check.output.instances.find((item) => item.id === replaceId)
      if (
        !health ||
        !Array.isArray(health.bindings) ||
        health.bindings.some((binding) => !owned.has(binding.sessionId))
      )
        refuse()
    }
    if (
      configuration.output.instances.some(
        (instance) => instance.id === identity.instanceId && instance.id !== replaceId,
      )
    )
      refuse()
    const provider = (await catalog()).find((item) => item.extension === extension)
    if (!provider) refuse()
    const credentialRefs = validateCredentialRefs(provider.manifest.credentials, params.credentialRefs)
    const next: Instance = {
      id: identity.instanceId,
      workspace: identity.workspace,
      agent: identity.agent,
      credentialRefs,
      config: (params.config ?? {}) as JsonValue,
      allowFrom: (params.allowFrom ?? []) as string[],
      requireMention: params.requireMention !== false,
    }
    const instances = configuration.output.instances.filter((instance) => instance.id !== replaceId)
    instances.push(next)
    const receipt = await scoped<ProfileServiceReceipt>(extension, 'configure', { instances }, operationId)
    return { receipt, instanceId: identity.instanceId }
  }
  const remove = async (params: Record<string, unknown>) => {
    const extension = String(params.extension),
      instanceId = String(params.instanceId),
      operationId = String(params.operationId)
    if (!(await catalog()).some((provider) => provider.extension === extension)) refuse()
    // Reconcile the original native operation even if the instance is already gone.
    const replayed = await replay(extension, operationId)
    if (replayed) return { receipt: replayed, instanceId }
    const configuration = await scoped<{ output: { instances: Instance[] } }>(extension, 'configuration')
    if (configurationRevision(configuration.output) !== params.configurationRevision)
      throw new Error('Channel configuration changed; refresh before deleting')
    if (!configuration.output.instances.some((instance) => instance.id === instanceId)) refuse()
    const check = await scoped<{ output: { instances: Health[] } }>(extension, 'check')
    const health = check.output.instances.find((instance) => instance.id === instanceId)
    const owned = new Set((await sessions()).map((session) => session.sessionId))
    if (
      !health ||
      health.version !== params.expectedVersion ||
      !Array.isArray(health.bindings) ||
      health.bindings.some((binding) => !owned.has(binding.sessionId))
    )
      refuse()
    const receipt = await scoped<ProfileServiceReceipt>(
      extension,
      'configure',
      {
        instances: configuration.output.instances.filter((instance) => instance.id !== instanceId),
      },
      operationId,
    )
    return { receipt, instanceId }
  }
  // Pairing decisions stay in the Host; this only forwards the fixed controls.
  const pairing = async (params: Record<string, unknown>) =>
    client.call<Record<string, unknown>>('_agnes/v1/channels.pairing', params)
  return {
    availability,
    overview,
    context,
    configure,
    remove,
    pairing,
    ...dedicatedChannels({ client, catalog, scoped, replay }),
    ...unifiedConnections({ client, profile, catalog, sessions, scoped, replay }),
    ...sessionChannelActions(client),
  }
}
