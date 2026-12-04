import {
  type ChannelManifest,
  configurationRevision,
  type InstalledChannelSummary,
  type ProfileServiceReceipt,
  type SessionMeta,
} from '@agnes/protocol'
import type { Client } from '@agnes/sdk'

type Instance = { id: string; label?: string }
type Provider = {
  extension: string
  manifest: ChannelManifest
  bindingAvailable: boolean
  [key: string]: unknown
}
type Health = {
  id: string
  version: number
  connection: { channel: string; daemon: string } | null
  bindings?: { sessionId: string; label: string; state: string }[]
  recovery?: boolean
}

function refuse(): never {
  throw new Error('Channel workbench request refused')
}

export class ChannelRemovalConflict extends Error {}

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

/** Private loopback workbench contract. Session facts and configuration merges stay server-owned. */
export function channelWorkbench(client: Client) {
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
              const connection = health?.connection
              return {
                id: instance.id,
                label: instance.label,
                connection: connection ? { channel: connection.channel, daemon: connection.daemon } : null,
                version: health?.version ?? 0,
                bindings: bindings
                  .filter((binding) => ownedById.has(binding.sessionId))
                  .map(({ sessionId, label, state }) => ({
                    sessionId,
                    label,
                    state,
                    sessionTitle: ownedById.get(sessionId)?.title || sessionId,
                  })),
                unavailable: bindings.some((binding) => !ownedById.has(binding.sessionId)),
                statusUnavailable: !health,
                recovery: health?.recovery === true,
              }
            }),
          }
        } catch {
          return { provider, instances: [], error: true }
        }
      }),
    )
    return { channels }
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
    const revision = configurationRevision(configuration.output)
    if (revision !== params.configurationRevision)
      throw new ChannelRemovalConflict('Channel configuration changed')
    if (!configuration.output.instances.some((instance) => instance.id === instanceId)) refuse()
    const check = await scoped<{ output: { instances: Health[] } }>(extension, 'check')
    const health = check.output.instances.find((instance) => instance.id === instanceId)
    const owned = new Set((await sessions()).map((session) => session.sessionId))
    if (
      !health ||
      !Array.isArray(health.bindings) ||
      health.bindings.some((binding) => !owned.has(binding.sessionId))
    )
      refuse()
    if (health.version !== params.expectedVersion) throw new ChannelRemovalConflict('Channel binding changed')
    const receipt = await scoped<ProfileServiceReceipt>(
      extension,
      'configure',
      {
        instances: configuration.output.instances.filter((instance) => instance.id !== instanceId),
      },
      operationId,
      revision,
    )
    return { receipt, instanceId }
  }
  return { availability, overview, remove }
}
