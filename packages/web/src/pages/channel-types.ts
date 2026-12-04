import type { ChannelManifest, InstalledChannelSummary, JsonValue, SessionMeta } from '@agnes/protocol'

export type Provider = {
  extension: string
  packageId: string
  rowId: string
  revision?: string
  manifest: ChannelManifest
  configSchema: Record<string, unknown>
  bindingAvailable: boolean
}
export function supportsWeChatSession(provider: Provider): boolean {
  const auth = provider.manifest.auth
  return (
    provider.bindingAvailable &&
    provider.manifest.id === 'wechat' &&
    auth?.sessionBinding === true &&
    auth.modes?.includes('qr') === true
  )
}

export type ChannelAvailability = {
  providers: Provider[]
  installedChannels: InstalledChannelSummary[]
}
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
export type ConnectionStatus = {
  channel: string
  daemon: string
  reasonCode?: string
  account?: { accountId?: string; displayName?: string }
}
export type SessionInstance = {
  id: string
  label?: string
  mode?: 'shared' | 'dedicated'
  unboundPolicy?: 'guide' | 'auto-create' | 'silent'
  version: number
  connection: ConnectionStatus | null
  recovery?: boolean
  targets: {
    id: string
    label: string
    chatType?: 'dm' | 'group'
    confirmed: boolean
    unavailable: boolean
  }[]
  bindings: {
    targetId: string
    label: string
    state: string
    mode?: 'sync' | 'notify-approve' | 'context-only'
    verbosity?: 'concise' | 'verbose'
    workspace?: string
  }[]
}
export type ManagedInstance = Instance & {
  connection: SessionInstance['connection']
  version: number
  targets?: SessionInstance['targets']
  bindings: (SessionInstance['bindings'][number] & { sessionId: string; sessionTitle: string })[]
  unavailable: boolean
  statusUnavailable?: boolean
  recovery?: boolean
  intendedSession?: SessionMeta
  pairings?: ChannelPairing[]
}
export type ChannelPairing = {
  id: string
  label: string
  target: { owner: string; service: string; packageId: string }
  pairedAt: string
  running: boolean
}
export type ChannelPairingTarget = {
  owner: string
  service: string
  packageId: string
  label: string
  paired: boolean
}
export type ChannelGroup = {
  provider: Provider
  configurationRevision?: string
  instances: ManagedInstance[]
  error?: boolean
}
export type ChannelOverview = {
  channels: ChannelGroup[]
  sessions: SessionMeta[]
  installedChannels?: InstalledChannelSummary[]
}
export type ChannelContext = {
  sessionId: string
  title: string
  workspace: string
  agent: string
  agentTitle: { en: string; 'zh-CN': string }
  instanceId: string
}
export type DedicatedContext = {
  instanceId: string
  agent: string
  agentTitle: { en: string; 'zh-CN': string }
  workspaces: { workspaceId: string; name: string; path: string }[]
}
