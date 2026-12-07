import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isHostRelay } from './zh-egress.js'

const sandbox = '/usr/bin/sandbox-exec'
const inspector = fileURLToPath(new URL('./darwin-owners.py', import.meta.url))

function names(owner: string) {
  return ['allow', 'deny'].map(
    (op) =>
      'org.agnes.eval.' +
      createHash('sha256')
        .update(owner + '/' + op)
        .digest('hex'),
  )
}
function rules(owner: string) {
  const [allowed, denied] = names(owner)
  return (
    '\n(allow mach-lookup (global-name "' + allowed + '"))\n(deny mach-lookup (global-name "' + denied + '"))'
  )
}

// Each native launch receives the same kernel-inherited marker. Compose with the Host's
// real profile, since applying a second full Seatbelt profile is unsupported.
export function tagLaunch(owner: string, file: string, args: string[]): [string, ...string[]] {
  if (file === sandbox) {
    const [mode, policy, program, ...rest] = args
    if (mode !== '-p' || !policy || !program || program.startsWith('-'))
      throw new Error('Cannot mark unsupported Seatbelt launch')
    return [sandbox, mode, policy + rules(owner), program, ...rest]
  }
  if (isHostRelay(file)) {
    const [cols, rows, program, ...params] = args
    if (!program || !/^\d+$/.test(cols ?? '') || !/^\d+$/.test(rows ?? ''))
      throw new Error('Cannot mark unsupported Host PTY launch')
    return [file, cols!, rows!, ...tagLaunch(owner, program, params)]
  }
  if (!file || file.startsWith('-')) throw new Error('Invalid native launch')
  return [sandbox, '-p', '(version 1)(allow default)' + rules(owner), file, ...args]
}

function inspect(owner: string, probe: boolean): number[] {
  // Only process IDs leave the inspector. An unavailable sandbox query is a teardown failure.
  const result = execFileSync(
    '/usr/bin/python3',
    ['-I', '-B', inspector, ...names(owner), ...(probe ? ['--probe'] : [])],
    {
      input: probe ? '(version 1)(allow default)' + rules(owner) : undefined,
      encoding: 'utf8',
      timeout: 15_000,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  return JSON.parse(result)
}

let verified = false
export function verifyKernelOwnership(owner: string) {
  if (!verified) {
    inspect(owner, true)
    verified = true
  }
}
export const kernelOwners = (owner: string) => inspect(owner, false)
