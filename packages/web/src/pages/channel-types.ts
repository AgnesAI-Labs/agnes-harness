import type { ChannelManifest, InstalledChannelSummary, SessionMeta } from '@agnes/protocol'

export type Provider = {
  extension: string
  packageId: string
  rowId: string
  revision?: string
  manifest: ChannelManifest
}

export function supportsBotBinding(provider: Provider): boolean {
  return provider.manifest.auth?.sessionBinding === true && provider.manifest.auth.modes.includes('qr')
}

export type ChannelAvailability = {
  providers: Provider[]
  installedChannels: InstalledChannelSummary[]
}

export type ManagedInstance = {
  id: string
  label?: string
  connection: { channel: string; daemon: string } | null
  version: number
  bindings: { sessionId: string; sessionTitle: string; label: string; state: string; session?: SessionMeta }[]
  unavailable: boolean
  statusUnavailable?: boolean
  recovery?: boolean
}

export type ChannelGroup = {
  provider: Provider
  configurationRevision?: string
  instances: ManagedInstance[]
  error?: boolean
}

export type ChannelOverview = {
  channels: ChannelGroup[]
  installedChannels?: InstalledChannelSummary[]
}
