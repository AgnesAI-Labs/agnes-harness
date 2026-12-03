import { channelName } from '../pages/channel-name.js'
import type { ChannelOverview, Provider } from '../pages/channel-types.js'

export type AttachmentMode = 'sync' | 'notify-approve' | 'context-only'
export type AttachmentVerbosity = 'concise' | 'verbose'

export type SessionChannelCapabilities = {
  readHistory: boolean
  postMessage: boolean
}

export type SessionChannelAdapterCapabilities = {
  read?: {
    messages?: boolean
    threads?: boolean
    history?: boolean
    chats?: boolean
    members?: boolean
  }
  send?: boolean
}

export type SessionChannelTarget = {
  id: string
  label: string
  chatType?: 'dm' | 'group'
  confirmed: boolean
  unavailable: boolean
}

export type SessionChannelBinding = {
  extension: string
  providerId: string
  providerName: string
  instanceId: string
  instanceLabel: string
  version: number
  targetId: string
  label: string
  mode: AttachmentMode
  verbosity: AttachmentVerbosity
  capabilities: SessionChannelCapabilities
  adapterSupportsRead: boolean
  state: string
}

export type SessionChannelInstance = {
  extension: string
  providerId: string
  providerName: string
  id: string
  label: string
  version: number
  connection: { channel: string; daemon: string } | null
  adapterCapabilities?: SessionChannelAdapterCapabilities
  adapterSupportsRead: boolean
  recovery: boolean
  targets: SessionChannelTarget[]
  bindings: SessionChannelBinding[]
}

export type SessionChannelsListResponse = {
  channels?: Array<{
    extension: string
    providerId: string
    displayName?: string
    instances: unknown
  }>
}

export function normalizeMode(raw: unknown): AttachmentMode {
  return raw === 'notify-approve' || raw === 'context-only' ? raw : 'sync'
}

export function normalizeVerbosity(raw: unknown): AttachmentVerbosity {
  return raw === 'verbose' ? 'verbose' : 'concise'
}

export function modeStatusKey(mode: AttachmentMode): string {
  if (mode === 'notify-approve') return 'channel.capsule.status.notify'
  if (mode === 'context-only') return 'channel.capsule.status.context'
  return 'channel.capsule.status.sync'
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseConnection(raw: unknown): { channel: string; daemon: string } | null {
  const record = asRecord(raw)
  if (!record || typeof record.channel !== 'string' || typeof record.daemon !== 'string') return null
  return { channel: record.channel, daemon: record.daemon }
}

function parseCapabilities(raw: unknown): SessionChannelCapabilities {
  const record = asRecord(raw)
  return {
    readHistory: record?.readHistory === true,
    postMessage: record?.postMessage === true,
  }
}

function parseAdapterCapabilities(raw: unknown): {
  adapterCapabilities?: SessionChannelAdapterCapabilities
  adapterSupportsRead: boolean
} {
  const record = asRecord(raw)
  if (!record) return { adapterSupportsRead: false }
  const read = asRecord(record.read)
  const parsedRead = read
    ? {
        messages: read.messages === true,
        threads: read.threads === true || read.thread === true,
        history: read.history === true,
        chats: read.chats === true,
        members: read.members === true,
      }
    : undefined
  const adapterSupportsRead = Boolean(
    parsedRead && (parsedRead.history || parsedRead.messages || parsedRead.threads || parsedRead.members),
  )
  return {
    adapterCapabilities: {
      ...(parsedRead ? { read: parsedRead } : {}),
      ...(typeof record.send === 'boolean' ? { send: record.send } : {}),
    },
    adapterSupportsRead,
  }
}

function parseTargets(raw: unknown): SessionChannelTarget[] {
  if (!Array.isArray(raw)) return []
  const items: SessionChannelTarget[] = []
  for (const entry of raw) {
    const record = asRecord(entry)
    if (!record || typeof record.id !== 'string') continue
    items.push({
      id: record.id,
      label: typeof record.label === 'string' && record.label ? record.label : record.id,
      ...(record.chatType === 'dm' || record.chatType === 'group' ? { chatType: record.chatType } : {}),
      confirmed: record.confirmed !== false,
      unavailable: record.unavailable === true,
    })
  }
  return items
}

function providerDisplayName(
  extension: string,
  providerId: string,
  explicitDisplayName: string | undefined,
  providers: readonly Provider[],
  zh: boolean,
): string {
  const found = providers.find((item) => item.extension === extension)
  if (found) return channelName(found.manifest, zh)
  return explicitDisplayName || providerId || extension
}

export function normalizeSessionChannels(
  response: SessionChannelsListResponse | undefined,
  providers: readonly Provider[],
  zh: boolean,
): SessionChannelInstance[] {
  const out: SessionChannelInstance[] = []
  for (const group of response?.channels ?? []) {
    const providerName = providerDisplayName(
      group.extension,
      group.providerId,
      group.displayName,
      providers,
      zh,
    )
    const rawInstances = Array.isArray(group.instances) ? group.instances : []
    for (const raw of rawInstances) {
      const record = asRecord(raw)
      if (!record || typeof record.id !== 'string') continue
      const instanceLabel = typeof record.label === 'string' && record.label.trim() ? record.label : record.id
      const version =
        typeof record.version === 'number' && Number.isSafeInteger(record.version) ? record.version : 0
      const { adapterCapabilities, adapterSupportsRead } = parseAdapterCapabilities(
        record.adapterCapabilities,
      )
      const rawBindings = Array.isArray(record.bindings) ? record.bindings : []
      const bindings: SessionChannelBinding[] = []
      for (const item of rawBindings) {
        const b = asRecord(item)
        if (!b || typeof b.targetId !== 'string') continue
        bindings.push({
          extension: group.extension,
          providerId: group.providerId,
          providerName,
          instanceId: record.id,
          instanceLabel,
          version,
          targetId: b.targetId,
          label: typeof b.label === 'string' && b.label ? b.label : b.targetId,
          mode: normalizeMode(b.mode),
          verbosity: normalizeVerbosity(b.verbosity),
          capabilities: parseCapabilities(b.capabilities),
          adapterSupportsRead,
          state: typeof b.state === 'string' ? b.state : 'active',
        })
      }
      out.push({
        extension: group.extension,
        providerId: group.providerId,
        providerName,
        id: record.id,
        label: instanceLabel,
        version,
        connection: parseConnection(record.connection),
        ...(adapterCapabilities ? { adapterCapabilities } : {}),
        adapterSupportsRead,
        recovery: record.recovery === true,
        targets: parseTargets(record.targets),
        bindings,
      })
    }
  }
  return out
}

function workspaceMatches(allowed: readonly string[] | undefined, workspace: string | undefined): boolean {
  if (!allowed?.length || !workspace) return true
  return allowed.includes(workspace)
}

export function normalizeDraftInstances(
  overview: ChannelOverview | undefined,
  workspace: string | undefined,
  zh: boolean,
): SessionChannelInstance[] {
  const out: SessionChannelInstance[] = []
  for (const group of overview?.channels ?? []) {
    if (group.error) continue
    const providerName = channelName(group.provider.manifest, zh)
    for (const instance of group.instances) {
      if (instance.recovery || instance.statusUnavailable) continue
      if (!workspaceMatches(instance.allowedWorkspaces, workspace)) continue
      const label = instance.label?.trim() || instance.id
      out.push({
        extension: group.provider.extension,
        providerId: group.provider.manifest.id,
        providerName,
        id: instance.id,
        label,
        version: instance.version ?? 0,
        connection: instance.connection,
        adapterSupportsRead: false,
        recovery: false,
        targets: parseTargets(instance.targets),
        bindings: [],
      })
    }
  }
  return out
}

export function flattenBindings(instances: readonly SessionChannelInstance[]): SessionChannelBinding[] {
  return instances.flatMap((instance) => instance.bindings)
}

export function instanceKey(extension: string, instanceId: string): string {
  return `${extension}\0${instanceId}`
}
