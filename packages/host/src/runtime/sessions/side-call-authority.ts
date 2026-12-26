import type { ToolSource } from '@agnes/core'
import type { ProfileActivations } from '@agnes/host-extensions/profile/activation'
import { packageStillTrusted } from '../packages-authority.js'

/**
 * Whether the tools and hooks of one installed package version may still call models: exactly while
 * the owner has that version enabled and trusted.
 *
 * Unlike session work, it does not follow the profile's activation epochs. Those exist only for rows
 * the default composition enables, and a session can get the row from a bundle or a preset instead.
 */
export function createSideCallAuthority(input: {
  activations: Pick<ProfileActivations, 'subscribe'>
  packageId: string
  integrity: string
  profileDir: string
  profile: string
  agnesVersion: string
}): NonNullable<ToolSource['sideCallAuthority']> & { dispose(): void } {
  let controller = new AbortController()
  let disposed = false
  const check = () => {
    if (disposed) return false
    // A lock that cannot be read right now decides nothing: this throws, and running calls go on.
    const allowed = packageStillTrusted(input)
    if (!allowed) controller.abort()
    else if (controller.signal.aborted) controller = new AbortController()
    return allowed
  }
  const off = input.activations.subscribe(() => {
    try {
      check()
    } catch {
      // The next call asks again.
    }
  })
  return {
    check,
    get signal() {
      return controller.signal
    },
    dispose() {
      disposed = true
      off()
      controller.abort()
    },
  }
}
