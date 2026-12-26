import { closeSync, constants, openSync, readFileSync } from 'node:fs'
import { ownerFile } from './desktop-files.js'

// This is a Desktop IPC identifier. Candidate selection, preview and history
// all rely on the same owner protocol and the same verified local address.
export const ownerEndpoint = 'macos-unix'
export const windowsEndpoint = 'windows-pipe'

export function isOwnerEndpoint(kind: string) {
  return kind === ownerEndpoint || kind === windowsEndpoint
}

export function readDesktopOwner(path: string) {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const fd = openSync(path, flags)
  try {
    if (ownerFile(fd, 'INVALID_DESKTOP').size > 1024) throw Error('INVALID_DESKTOP')
    const { endpoint, token, mode, protocol } = JSON.parse(readFileSync(fd, 'utf8'))
    if (protocol !== 4) throw Error('DESKTOP_UPDATE_REQUIRED')
    const socket = endpoint?.address
    const mac =
      endpoint?.kind === ownerEndpoint &&
      typeof socket === 'string' &&
      /^\/tmp\/agh-control-[a-zA-Z0-9]{6}\/owner\.sock$/.test(socket)
    const windows =
      endpoint?.kind === windowsEndpoint &&
      typeof socket === 'string' &&
      /^\\\\\.\\pipe\\agh-control-[a-zA-Z0-9]{6,64}$/.test(socket)
    if (
      (!mac && !windows) ||
      typeof token !== 'string' ||
      !/^[0-9a-f]{64}$/.test(token) ||
      (mode !== 'app' && mode !== 'step')
    )
      throw Error('INVALID_DESKTOP')
    return { endpoint, socket, token, mode }
  } finally {
    closeSync(fd)
  }
}
