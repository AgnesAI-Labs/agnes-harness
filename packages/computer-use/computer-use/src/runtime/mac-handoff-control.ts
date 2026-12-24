import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Handoff } from '@agnes/cua-contract'
import type { HandoffChoice, HandoffControl } from './handoff-control.js'
import { executable } from './mac-files.js'
import { handoffRecheck, requireHandoffView } from './mac-handoff-recheck.js'

// inspect re-verifies the entire installed bundle. Only a fixed verb crosses
// the private pipe, never an account, credential or a model-provided string.
export async function chooseHandoff(
  app: string,
  inspect: () => { locked: boolean },
  h: Handoff,
  signal: AbortSignal,
): Promise<HandoffChoice> {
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

export function createMacHandoffControl(
  scope: Parameters<typeof handoffRecheck>[0] & Pick<HandoffControl, 'choose'>,
): HandoffControl {
  return {
    choose: scope.choose,
    recheck: handoffRecheck(scope),
    requireView: (signal) => requireHandoffView(scope, signal),
  }
}
