import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { replaceFileAtomicSync } from '@agnes/system-node'
import { BootError } from '../errors.js'

/** Bind the daemon generation to the exact desktop runtime that started it. */
export function verifyDesktopDaemon(
  daemonDir: string,
  owner: { pid: number; generation: string },
  runtimeKey: string,
  startedPid?: number,
): void {
  const path = join(daemonDir, 'desktop-runtime.json')
  const binding = JSON.stringify({ generation: owner.generation, runtimeKey })
  if (startedPid === owner.pid) {
    replaceFileAtomicSync(path, binding)
    return
  }
  try {
    if (readFileSync(path, 'utf8') === binding) return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  throw new BootError('the running desktop daemon was started by another runtime', {
    code: 'E_DESKTOP_RUNTIME_MISMATCH',
  })
}
