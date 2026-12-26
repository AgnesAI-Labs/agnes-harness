import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import type { ModelSwitchRef } from '@agnes/protocol'
import type { Log } from './app.js'

export type RoleModelRecovery = {
  sessionId: string
  role: 'orchestrator' | 'worker'
  modelSwitch: ModelSwitchRef
}

export const ROLE_MODEL_RECOVERY_FILE = 'follow-role-model.json'

/** Read an explicit local operator instruction. Core verifies the receipt when the switch is written. */
export function readRoleModelRecovery(stateDir: string, log?: Log): RoleModelRecovery | undefined {
  let fd: number | undefined
  try {
    const path = join(stateDir, ROLE_MODEL_RECOVERY_FILE)
    const file = lstatSync(path)
    if (!file.isFile()) throw new Error('Expected a regular file')
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const opened = fstatSync(fd)
    if (!opened.isFile() || opened.dev !== file.dev || opened.ino !== file.ino)
      throw new Error('Recovery file changed while opening')
    const buffer = Buffer.alloc(4097)
    let length = 0
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null)
      if (count === 0) break
      length += count
    }
    if (length === buffer.length) throw new Error('File exceeds 4096 bytes')
    const request = JSON.parse(buffer.toString('utf8', 0, length)) as Partial<RoleModelRecovery>
    if (
      typeof request?.sessionId === 'string' &&
      request.sessionId.length > 0 &&
      (request.role === 'orchestrator' || request.role === 'worker') &&
      request.modelSwitch &&
      Number.isSafeInteger(request.modelSwitch.seq) &&
      request.modelSwitch.seq > 0 &&
      typeof request.modelSwitch.id === 'string' &&
      request.modelSwitch.id.length > 0
    )
      return {
        sessionId: request.sessionId,
        role: request.role,
        modelSwitch: { seq: request.modelSwitch.seq, id: request.modelSwitch.id },
      }
  } catch (error) {
    if (fd === undefined && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  log?.warn(`Ignoring invalid Superagent role model recovery file ${ROLE_MODEL_RECOVERY_FILE}`)
}
