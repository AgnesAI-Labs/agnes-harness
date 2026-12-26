import { existsSync } from 'node:fs'
import { capabilityHash, lockPath, readLock } from '@agnes/package-manager'

/**
 * Whether the profile's lock still enables and trusts exactly this package version with the
 * capabilities that were reviewed. A profile without a lock has no installed packages to refuse.
 */
export function packageStillTrusted(input: {
  packageId: string
  integrity: string
  profileDir: string
  profile: string
  agnesVersion: string
}): boolean {
  if (!existsSync(lockPath(input.profileDir))) return true
  const entry = readLock(input.profileDir, { profile: input.profile, agnesVersion: input.agnesVersion })
    .packages[input.packageId]
  return (
    entry?.state.enabled === true &&
    entry.state.trusted !== null &&
    entry.integrity === input.integrity &&
    entry.trustDecision?.integrity === entry.integrity &&
    entry.trustDecision.capabilityHash === capabilityHash(entry)
  )
}
