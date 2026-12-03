import { defineAgnesPlugin, type PluginContextFacets } from '@agnes/plugin-runtime'
import type { ChannelConfiguration } from '@agnes/plugin-runtime/channel-contract'
import { createChannelProvider } from './adapter.js'

export { createChannelAdapter, createChannelProvider, downloadAttachmentBytes } from './adapter.js'

export const provider = createChannelProvider()

/**
 * Registers the channel provider and its profile-managed resource with AGH.
 * Session channel attachment (`_agnes/v1/session.channels.*`) is handled natively by the Host,
 * so no per-plugin session service boilerplate is required.
 */
export const main = defineAgnesPlugin({
  apply(ctx: Pick<PluginContextFacets, 'profileRuntime'>, config: Partial<ChannelConfiguration> = {}) {
    if (!ctx.profileRuntime.registerChannel) {
      throw new Error('Channel bridge unavailable in this AGH build')
    }
    ctx.profileRuntime.registerChannel(provider, { instances: config.instances ?? [] })
  },
})
