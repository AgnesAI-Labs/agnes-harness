import { execFileSync } from 'node:child_process'

export interface DesktopStamp {
  readonly instance: string
  readonly controlEpoch: number
}

// Only called with the executable of an already verified installation.
// No execution lease, permission probe, model call or renderer IPC.
function read(bin: string, command: '--control-epoch' | '--stop-all') {
  const result = JSON.parse(
    execFileSync(bin, [command], {
      env: {},
      timeout: 3000,
      maxBuffer: 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString(),
  )
  if (!Number.isSafeInteger(result?.controlEpoch) || result.controlEpoch < 0)
    throw Error('DESKTOP_UNAVAILABLE')
  return result
}

export function macControlStamp(bin: string): DesktopStamp {
  const { instance, controlEpoch } = read(bin, '--control-epoch')
  if (typeof instance !== 'string' || !/^-?\d+\.\d+\.\d+\.\d+$/.test(instance))
    throw Error('DESKTOP_UNAVAILABLE')
  return { instance, controlEpoch }
}

export function stopMacDesktop(bin: string) {
  const { stopped, controlEpoch, cleanup, isolated, outcome, inFlight } = read(bin, '--stop-all')
  if (
    stopped !== true ||
    controlEpoch < 1 ||
    inFlight !== 'unknown' ||
    outcome !== 'unknown' ||
    !['clear', 'unknown'].includes(cleanup) ||
    isolated !== (cleanup === 'unknown')
  )
    throw Error('DESKTOP_UNAVAILABLE')
  return { stopped, controlEpoch, cleanup, isolated, outcome, inFlight }
}
