import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

export const helperEntitlements = fileURLToPath(new URL('../native/Automation.entitlements', import.meta.url))
export const debugId = 'ai.agnes.computer-use.debug'

// codesign treats a full certificate hash as an exact identity selector. A
// private keychain need not be on the search list or trusted for distribution.
export function debugInputs(env = process.env) {
  const identity = env.AGH_CU_DEBUG_IDENTITY
  const keychain = env.AGH_CU_DEBUG_KEYCHAIN
  const sequence = env.AGH_CU_DEBUG_SEQUENCE ?? '1'
  if (identity === undefined) {
    assert(
      keychain === undefined && env.AGH_CU_DEBUG_SEQUENCE === undefined,
      'Expected AGH_CU_DEBUG_IDENTITY',
    )
    return { identity: 'adhoc', sequence: 1 }
  }
  assert(/^[a-fA-F0-9]{40}$/u.test(identity), 'Expected full AGH_CU_DEBUG_IDENTITY certificate fingerprint')
  assert(keychain === undefined || isAbsolute(keychain), 'Expected absolute AGH_CU_DEBUG_KEYCHAIN')
  assert(/^[1-9][0-9]{0,8}$/u.test(sequence), 'Expected positive AGH_CU_DEBUG_SEQUENCE')
  return { identity: identity.toUpperCase(), sequence: Number(sequence), keychain }
}

export function verifyDebugApp(app, { identity }) {
  const requirement =
    `=identifier "${debugId}"` + (identity === 'adhoc' ? '' : ` and certificate leaf = H"${identity}"`)
  const verified = spawnSync(
    '/usr/bin/codesign',
    ['--verify', '--strict', '--deep', '-R', requirement, app],
    {
      timeout: 10000,
      stdio: 'ignore',
    },
  )
  assert(verified.status === 0, 'Debug helper signature or identity mismatch')
  if (identity === 'adhoc') {
    const result = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', app], {
      encoding: 'utf8',
      timeout: 10000,
    })
    assert(result.status === 0 && /^Signature=adhoc$/mu.test(result.stderr), 'Expected ad hoc signature')
  }
}

export function signDebug(app, debug) {
  const { identity, keychain } = debug
  const adhoc = identity === 'adhoc'
  if (adhoc)
    console.warn(
      'Ad hoc debug signing. Rebuilding may invalidate Accessibility and Screen Recording permissions. Reuse the verified build or set AGH_CU_DEBUG_IDENTITY.',
    )
  const args = [
    '--force',
    '--sign',
    adhoc ? '-' : identity,
    '--options',
    'runtime',
    '--entitlements',
    helperEntitlements,
  ]
  if (keychain) args.push('--keychain', keychain)
  const result = spawnSync('/usr/bin/codesign', [...args, app], { timeout: 60000, stdio: 'ignore' })
  assert(
    result.status === 0,
    adhoc
      ? 'Ad hoc signing failed'
      : 'Debug signing failed. Check AGH_CU_DEBUG_IDENTITY, keychain access and private key.',
  )
  verifyDebugApp(app, debug)
}
