import type { ChannelRuntime } from '@agnes/extension-api'
import type { ProfileManagedResources } from '@agnes/host-extensions/profile/managed'
import {
  type SessionChannelAttachmentRecord,
  SessionChannelHub,
} from '@agnes/host-extensions/profile/session-channel-hub'

/** Live profile-scoped SessionChannelHub backed directly by active ready ChannelRuntimes. */
export function createProcessSessionChannelHub(profileManaged: ProfileManagedResources): SessionChannelHub {
  return new SessionChannelHub((sessionId) => {
    const out: SessionChannelAttachmentRecord[] = []
    for (const active of profileManaged.activeResources<ChannelRuntime>('channel')) {
      const runtime = active.current()
      if (!runtime?.sessionAttachments) continue
      const extension = active.owner
      const providerId = active.channelMeta?.providerId ?? extension
      const platformName = active.channelMeta?.platformName ?? providerId
      let items: ReturnType<NonNullable<ChannelRuntime['sessionAttachments']>>
      try {
        items = runtime.sessionAttachments(sessionId)
      } catch {
        continue
      }
      for (const item of items) {
        out.push({
          ...item,
          attachmentId: `${extension}:${item.instanceId}:${item.targetId}`,
          extension,
          providerId,
          platformName,
          connected: () => {
            try {
              active.assertCurrent()
              return item.connected()
            } catch {
              return false
            }
          },
          reads: () => {
            try {
              active.assertCurrent()
              return item.reads()
            } catch {
              return {}
            }
          },
          post: async (text, deliveryKey) => {
            active.assertCurrent()
            return await item.post(text, deliveryKey)
          },
        })
      }
    }
    return out
  })
}
