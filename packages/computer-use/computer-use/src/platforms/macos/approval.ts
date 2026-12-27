import { lstatSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { ownerRef } from '@agnes/cua/owner'
import type { ActionReviewCall } from '@agnes/extension-api/action-review'
import type { Candidate } from '../../runtime/catalog.js'
import { desktopApproval } from '../../runtime/desktop-approval.js'
import { readDesktopOwner } from '../../runtime/desktop-owner.js'

// The private Desktop route is local to one AGH home. If Desktop is offline
// or revokes access, never reconnect a pending operation to a different UI.
export function macApproval(
  home: string,
  id: ActionReviewCall,
  query: string,
  integrity: string,
  stop: () => void,
  profile?: string,
  candidate?: Candidate,
  ensureRunning?: boolean,
) {
  const locator = desktopLocator(home)
  if (!locator) return
  const { endpoint, socket, token, mode } = locator
  return {
    desktopSocket: socket,
    ...desktopApproval(id, query, integrity, stop, {
      ...(profile ? { historyOwner: ownerRef({ home, profile }) } : {}),
      ...(candidate
        ? {
            lane: id.lane,
            candidate,
            ensureRunning: ensureRunning === true,
            toolUseId: id.toolUseId,
            expiresAt: id.approvalExpiresAt,
          }
        : {}),
      endpoint,
      mode,
      token,
      connect: () => createConnection({ path: socket }),
      nativeAddress: () => ({ socket }),
    }),
  }
}

export function desktopLocator(home: string) {
  const path = join(home, 'desktop-access.json')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) {
    if (
      process.env.AGH_DESKTOP_CHILD === '1' ||
      lstatSync(join(home, 'desktop-access.bin'), { throwIfNoEntry: false })
    )
      throw Error('DESKTOP_UNAVAILABLE')
    return
  }
  if (!file.isFile()) throw Error('INVALID_DESKTOP')
  return readDesktopOwner(path)
}
