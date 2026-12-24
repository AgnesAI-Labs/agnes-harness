import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import type { AttachmentRootSnapshot, Logger } from '@agnes/extension-api'
import {
  type ComputerUseArtifactGcRuntime,
  createComputerUseArtifactGcRuntime,
} from '@agnes/host-artifacts/computer-use-artifact-gc'
import { createStoredObjectGc } from '@agnes/host-artifacts/object-gc'
import { createPrivateArtifactStore } from '@agnes/host-artifacts/private-artifact-store'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import type { SeamInitContext } from '@agnes/host-extensions/assemble/packages'
import type { HostCapabilityGrant } from '@agnes/package-manager'
import { privateArtifactDeleteAvailable } from '@agnes/system-node'

type ComputerUsePlatform = 'darwin' | 'win32' | 'linux'

type HostPlatform = Readonly<{ os: string; snapshot(): { arch: string } }>

/** Where Computer Use leaves private screenshot artifacts, and whether they still need collecting. */
export type ComputerUseArtifactRetention = Readonly<{
  contextFor(
    grant: HostCapabilityGrant,
  ): Pick<SeamInitContext, 'privateArtifactStore'> | Record<string, never>
  /** Starts the screenshot collector on a platform whose private artifact delete is enforced. */
  startCollector(
    pendingAttachments?: () => Promise<AttachmentRootSnapshot>,
  ): ComputerUseArtifactGcRuntime | undefined
}>

const retentionPlatform = (
  platform: HostPlatform,
  nativePlatform: string,
): ComputerUsePlatform | undefined =>
  (platform.os === 'win32' || platform.os === 'darwin' || platform.os === 'linux') &&
  platform.os === nativePlatform &&
  privateArtifactDeleteAvailable()
    ? platform.os
    : undefined

/** Private CAS publication and collection share one lock, including installations without Computer Use. */
export function inspectComputerUseArtifacts(input: {
  profile: Pick<ResolvedProfile, 'computerUse'>
  dataDir: string
  platform: HostPlatform
  nativePlatform: string
  clock: () => number
  log: Logger
}): ComputerUseArtifactRetention & { metadataPresent: boolean } {
  const { profile, dataDir, platform, nativePlatform } = input
  let metadataPresent = false
  try {
    lstatSync(join(dataDir, 'artifacts', 'computer-use-meta'))
    metadataPresent = true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  let collector: ComputerUseArtifactGcRuntime | undefined
  return {
    metadataPresent,
    contextFor: (grant) => {
      const os = retentionPlatform(platform, nativePlatform)
      return grant.privateArtifactStore && os
        ? { privateArtifactStore: createPrivateArtifactStore(dataDir, os) }
        : {}
    },
    startCollector: (pendingAttachments) => {
      if (!collector && retentionPlatform(platform, nativePlatform)) {
        const objectGc = createStoredObjectGc({
          dataDir,
          ...(pendingAttachments ? { pendingRoots: pendingAttachments } : {}),
          onError: (error) =>
            input.log.error('Artifact object GC failed closed', {
              message: error instanceof Error ? error.message : String(error),
            }),
        })
        const computerUseGc = createComputerUseArtifactGcRuntime({
          dataDir,
          retention: profile.computerUse.retention,
          ...(pendingAttachments ? { pendingAttachments } : {}),
          clock: input.clock,
          onError: (error) =>
            input.log.error('Computer Use artifact GC failed closed', {
              message: error instanceof Error ? error.message : String(error),
            }),
          onPressure: (pressure) =>
            input.log.warn('Computer Use artifact storage is above its cap', pressure),
        })
        collector = {
          trigger: async () => {
            await objectGc.trigger()
            return computerUseGc.trigger()
          },
          close: async () => {
            await objectGc.close()
            await computerUseGc.close()
          },
        }
      }
      return collector
    },
  }
}
