import type { ProfileActivations } from '@agnes/host-extensions/profile/activation'
import { packageStillTrusted } from '../packages-authority.js'

/** Current profile authority is independent of a session's retained executable generation. */
export function createSessionWorkAuthority(input: {
  activations: ProfileActivations
  owner: string
  packageId: string
  integrity: string
  mountIdentity: string
  profileDir: string
  profile: string
  agnesVersion: string
}) {
  const controller = new AbortController()
  let epoch: string | undefined
  const current = () => {
    if (controller.signal.aborted) return false
    try {
      if (!packageStillTrusted(input)) return false
      epoch = input.activations.require(
        `session-work:${input.owner}`,
        input.integrity,
        epoch,
        input.mountIdentity,
      )
      return true
    } catch {
      return false
    }
  }
  const check = () => {
    const allowed = current()
    if (!allowed) controller.abort()
    return allowed
  }
  // Candidate rows register before publication. Bind their epoch only once that exact code is current.
  current()
  const off = input.activations.subscribe(() => {
    if (epoch === undefined) current()
    else check()
  })
  return {
    check,
    signal: controller.signal,
    dispose() {
      off()
      controller.abort()
    },
  }
}
