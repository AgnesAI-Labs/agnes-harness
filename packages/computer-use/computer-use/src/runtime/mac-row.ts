import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { macActionCatalog } from '@agnes/cua-macos'
import type { HandoffViewer } from './handoff-control.js'
import { afterHandoff } from './mac-handoff.js'
import type { MacPayload } from './mac-install.js'
import { connectLocal } from './mac-local.js'
import { acquireMacPlatform } from './mac-platform.js'
import { createDesktopMount } from './session.js'

export function macNativeAction(
  payload: MacPayload,
  profile: string,
  home: string,
  viewer?: HandoffViewer | 'session',
) {
  return createDesktopMount(profile, {
    platform: 'darwin',
    actionCatalog: macActionCatalog,
    afterHandoff: (profile, id, seq) => afterHandoff(home, profile, id, seq),
    acquire: (scope, signal) => acquireMacPlatform(payload, home, viewer, scope, signal),
    ...(payload.channel !== 'release' && {
      diagnostics: {
        select: () => ({
          local: process.env.AGH_DESKTOP_CHILD !== '1' && !existsSync(join(home, 'desktop-access.json')),
          sample: 'AGH Computer Use',
        }),
        open: ({ profile, identity, id, op, current, stop }, signal) =>
          connectLocal(payload, profile, home, identity.integrity, id, op, current, stop, signal),
      },
    }),
  })
}
