import type { ChannelConfiguration, Logger, PersistenceMetadataPort } from '@agnes/extension-api'
import type {
  ChannelAuthCredentialStage,
  ChannelAuthCredentialStages,
  ChannelAuthProviderEntry,
} from '@agnes/host-extensions/profile/channel-auth'
import { type PermissionEffectAdmission, permissionEffectAdmission } from '@agnes/protocol'

const MAX_RECOVERY_STAGES = 8
const referencePattern = /^secret:\/\/[a-z0-9-]+\/([a-z0-9._-]+)$/

function references(config: ChannelConfiguration, ref: string): boolean {
  return config.instances.some((row) => Object.values(row.credentialRefs).includes(ref))
}

function referencesStoredChannel(metadata: PersistenceMetadataPort, profile: string, ref: string): boolean {
  const index = metadata.namespace('host:channels', `profile:${profile}`)
  const owners = new Set<string>()
  for (const { value } of index.entries()) {
    if (!Array.isArray(value)) throw new Error('Invalid channel reference index')
    for (const owner of value) {
      if (typeof owner !== 'string') throw new Error('Invalid channel reference index')
      owners.add(owner)
    }
  }
  for (const owner of owners) {
    const store = metadata.namespace(owner, `profile:${profile}:managed:channel`)
    const config = store.get('managed-config:channel') as ChannelConfiguration | undefined
    if (config !== undefined && references(config, ref)) return true
  }
  return false
}

function ownsStage(
  raw: unknown,
  key: string,
  entry: ChannelAuthProviderEntry,
  now: number,
): raw is ChannelAuthCredentialStage {
  const stage = raw as Partial<ChannelAuthCredentialStage> | undefined
  const prefix = `ch-${entry.manifest.id}-`
  return (
    !!stage &&
    /^[a-f0-9]{32}$/.test(key) &&
    stage.attemptId === key &&
    stage.extension === entry.extension &&
    stage.packageId === entry.packageId &&
    typeof stage.expiresAt === 'number' &&
    Number.isFinite(stage.expiresAt) &&
    stage.expiresAt <= now &&
    Array.isArray(stage.refs) &&
    stage.refs.length > 0 &&
    stage.refs.length <= 32 &&
    stage.refs.every((ref) => {
      const name = typeof ref === 'string' ? referencePattern.exec(ref)?.[1] : undefined
      return (
        name?.startsWith(prefix) && /^[a-f0-9]{16}-[a-z0-9._-]+-[a-f0-9]{8}$/.test(name.slice(prefix.length))
      )
    })
  )
}

/** Scoped login writes only host-generated references. A live or referenced credential is never reclaimed. */
export function channelAuthCredentialStages(deps: {
  metadata: PersistenceMetadataPort
  profile: string
  storeIdentity: string
  remove(ref: string, admission: PermissionEffectAdmission): Promise<void>
  log: Logger
  clock(): number
}): ChannelAuthCredentialStages {
  const live = new Set<string>()
  const recovering = new Set<string>()
  const metadata = deps.metadata.namespace(
    'host:channel-auth',
    `profile:${deps.profile}:credentials:${deps.storeIdentity}`,
  )
  return {
    reserve(stage) {
      metadata.set(stage.attemptId, stage)
      live.add(stage.attemptId)
    },
    finish(attemptId, committed) {
      if (!live.delete(attemptId) || !committed) return
      try {
        metadata.delete(attemptId)
      } catch {
        deps.log.warn('Could not settle channel credential recovery')
      }
    },
    async reap(entry, signal) {
      const channel = entry.sessionBinding
      if (!channel || recovering.has(entry.extension)) return
      recovering.add(entry.extension)
      const referenced = (ref: string) => {
        entry.assertCurrent()
        return (
          references(channel.configuration(), ref) ||
          referencesStoredChannel(deps.metadata, deps.profile, ref)
        )
      }
      try {
        let recovered = 0
        for (const { key, value } of metadata.entries()) {
          if (signal.aborted || recovered >= MAX_RECOVERY_STAGES) break
          if (live.has(key) || !ownsStage(value, key, entry, deps.clock())) continue
          recovered++
          try {
            for (const ref of value.refs) {
              if (referenced(ref)) continue
              const unavailable = () => new Error('Channel credential recovery is unavailable')
              const admission = permissionEffectAdmission({
                signals: [signal],
                assertBound() {
                  const current = metadata.get(key)
                  if (
                    live.has(key) ||
                    !ownsStage(current, key, entry, deps.clock()) ||
                    !current.refs.includes(ref) ||
                    referenced(ref)
                  )
                    throw unavailable()
                },
                unavailable,
              })
              await deps.remove(ref, admission)
            }
            signal.throwIfAborted()
            entry.assertCurrent()
            metadata.delete(key)
          } catch {
            deps.log.warn('Could not recover an incomplete channel credential write')
          }
        }
      } catch {
        deps.log.warn('Could not read pending channel credential recovery')
      } finally {
        recovering.delete(entry.extension)
      }
    },
  }
}
