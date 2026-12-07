import type {
  ChannelAttachmentCapabilities,
  ChannelAttachmentMode,
  ChannelAttachmentVerbosity,
} from '@agnes/extension-api'

export const effectiveCapabilities = (binding: {
  capabilities?: ChannelAttachmentCapabilities
}): { readHistory: boolean; postMessage: boolean } => ({
  readHistory: binding.capabilities?.readHistory === true,
  postMessage: binding.capabilities?.postMessage === true,
})

export function parseCapabilities(value: unknown): ChannelAttachmentCapabilities | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid channel binding capabilities')
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'readHistory' && key !== 'postMessage')
      throw new Error('Invalid channel binding capabilities')
    if (record[key] !== undefined && typeof record[key] !== 'boolean')
      throw new Error('Invalid channel binding capabilities')
  }
  return {
    ...(record.readHistory !== undefined ? { readHistory: record.readHistory as boolean } : {}),
    ...(record.postMessage !== undefined ? { postMessage: record.postMessage as boolean } : {}),
  }
}

export const VALID_MODES = new Set<ChannelAttachmentMode>(['sync', 'notify-approve', 'context-only'])
export const VALID_VERBOSITIES = new Set<ChannelAttachmentVerbosity>(['concise', 'verbose'])
export const MODE_RANK: Record<ChannelAttachmentMode, number> = {
  'context-only': 0,
  'notify-approve': 1,
  sync: 2,
}

export type Binding = {
  sessionId: string
  targetId: string
  afterSeq: number
  state: 'active' | 'pending'
  mode?: ChannelAttachmentMode
  verbosity?: ChannelAttachmentVerbosity
  capabilities?: ChannelAttachmentCapabilities
  workspace?: string
  deliveryEpoch?: string
  firstMessage?: true
}

export const effectiveMode = (binding: Binding): ChannelAttachmentMode => binding.mode ?? 'sync'
export const effectiveVerbosity = (binding: Binding): ChannelAttachmentVerbosity =>
  binding.verbosity ?? 'verbose'
