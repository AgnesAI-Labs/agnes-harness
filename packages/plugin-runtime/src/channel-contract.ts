export type {
  ChannelAttachmentMode,
  ChannelAttachmentVerbosity,
  ChannelConfiguration,
  ChannelInstance,
  ChannelProvider,
  ChannelRuntime,
  ChannelUnboundPolicy,
} from '@agnes/extension-api'
export { CHANNEL_CONFIG_SCHEMA, channelKind, channelServiceCapabilities } from '@agnes/extension-api'
export * from '@agnes/extension-api/channel-contract'
export { safeFetchPublicMedia } from './channel-helpers.js'
