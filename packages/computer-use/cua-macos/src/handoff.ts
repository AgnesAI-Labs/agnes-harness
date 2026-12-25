import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Handoff } from '@agnes/cua-contract'
import { executable } from './files.js'

// inspect re-verifies the entire installed bundle. Only a fixed verb crosses
// the private pipe, never an account, credential or a model-provided string.
export async function chooseHandoff(
  app: string,
  inspect: () => { locked: boolean },
  h: Handoff,
  signal: AbortSignal,
): Promise<'cancel' | 'extend' | 'pause' | 'continue' | 'recheck'> {
  if (inspect().locked) throw Error('CONTROL_LOST')
  signal.throwIfAborted()
  const verb = h.state === 'paused' ? '--handoff-paused' : '--handoff'
  const { stdout } = await promisify(execFile)(join(app, executable), [verb], {
    signal,
    env: {},
    maxBuffer: 4096,
    encoding: 'utf8',
  })
  const choice = stdout.trim()
  if (
    choice === 'cancel' ||
    choice === 'extend' ||
    choice === 'pause' ||
    choice === 'continue' ||
    choice === 'recheck'
  )
    return choice
  throw Error('CONTROL_LOST')
}
