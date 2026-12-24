import { lstatSync, readFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { ActionReviewCall } from '@agnes/extension-api/action-review'
import { desktopApproval } from './desktop-approval.js'
import type { Candidate } from './mac-catalog.js'
import { ownerRef } from './mac-registry.js'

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
  if (!file.isFile() || file.uid !== process.getuid?.() || file.mode & 0o077 || file.size > 1024)
    throw Error('INVALID_DESKTOP')
  const { endpoint, token, mode, protocol } = JSON.parse(readFileSync(path, 'utf8'))
  const socket = endpoint?.address
  if (protocol !== 4) throw Error('DESKTOP_UPDATE_REQUIRED')
  if (
    endpoint?.kind !== 'macos-unix' ||
    typeof socket !== 'string' ||
    !/^\/tmp\/agh-control-[a-zA-Z0-9]{6}\/owner\.sock$/.test(socket) ||
    !/^[0-9a-f]{64}$/.test(token) ||
    (mode !== 'app' && mode !== 'step')
  )
    throw Error('INVALID_DESKTOP')
  return { endpoint, socket, token, mode }
}
