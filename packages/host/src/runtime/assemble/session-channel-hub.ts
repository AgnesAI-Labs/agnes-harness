import { createHash } from 'node:crypto'
import type { ChannelRuntime } from '@agnes/extension-api'
import { extractChannelErrorCode } from '@agnes/host-extensions/profile/channel-read-helpers'
import type { ProfileManagedResources } from '@agnes/host-extensions/profile/managed'
import {
  markPreSendUnavailable,
  type SessionChannelAttachmentRecord,
  SessionChannelHub,
} from '@agnes/host-extensions/profile/session-channel-hub'
import { rpcError } from '@agnes/protocol'

function assertAttachmentCurrent(active: { assertCurrent(): void }): void {
  try {
    active.assertCurrent()
  } catch {
    throw markPreSendUnavailable(rpcError('SEMANTIC_REJECTED', { code: 'CHANNEL_UNAVAILABLE' }))
  }
}

function isBridgePreSendUnavailable(error: unknown): boolean {
  try {
    return (
      Boolean(error && typeof error === 'object') &&
      extractChannelErrorCode(error, '') === 'CHANNEL_UNAVAILABLE'
    )
  } catch {
    return false
  }
}

function sessionAttachmentId(
  extension: string,
  instanceId: string,
  targetId: string,
  chatId: string,
): string {
  const digest = createHash('sha256')
    .update(`${extension}\0${instanceId}\0${targetId}\0${chatId}`)
    .digest('hex')
    .slice(0, 16)
  return `${extension}:${instanceId}:${targetId}:${digest}`
}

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
          attachmentId: sessionAttachmentId(extension, item.instanceId, item.targetId, item.chatId),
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
            assertAttachmentCurrent(active)
            try {
              return await item.post(text, deliveryKey)
            } catch (error) {
              if (isBridgePreSendUnavailable(error)) {
                throw markPreSendUnavailable(error as object)
              }
              throw error
            }
          },
        })
      }
    }
    return out
  })
}
