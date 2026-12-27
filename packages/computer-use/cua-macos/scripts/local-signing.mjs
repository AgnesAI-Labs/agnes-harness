import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export const localId = 'ai.agnes.computer-use.local'

export function localTrust() {
  const publisher = process.env.AGH_CU_LOCAL_IDENTITY
  const sequence = process.env.AGH_CU_RELEASE_SEQUENCE
  assert(/^[A-F0-9]{40}$/u.test(publisher ?? ''), 'Expected AGH_CU_LOCAL_IDENTITY')
  assert(/^[1-9][0-9]{0,8}$/u.test(sequence ?? ''), 'Expected AGH_CU_RELEASE_SEQUENCE')
  const publicKey = createPublicKey(readFileSync(keyFile('AGH_CU_PUBLIC_KEY')))
  assert.equal(publicKey.asymmetricKeyType, 'ed25519')
  return {
    identity: { kind: 'apple', id: localId, publisher },
    keyId: 'local-1',
    releaseSequence: Number(sequence),
    publicKey,
  }
}

function keyFile(name) {
  const path = process.env[name]
  assert(path && isAbsolute(path) && lstatSync(path).isFile(), 'Expected absolute file for ' + name)
  return path
}

export function signLocalManifest(bytes) {
  const path = keyFile('AGH_CU_LOCAL_MANIFEST_KEY')
  assert.equal(lstatSync(path).mode & 0o077, 0, 'Manifest private key must be owner-only')
  const key = createPrivateKey(readFileSync(path))
  assert.equal(key.asymmetricKeyType, 'ed25519')
  return sign(null, bytes, key)
}

export function signLocalCode(path, options = []) {
  const { publisher } = localTrust().identity
  execFileSync(
    '/usr/bin/codesign',
    [
      '--force',
      '--sign',
      publisher,
      ...(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted'
        ? []
        : ['--keychain', keyFile('AGH_CU_LOCAL_KEYCHAIN')]),
      '--timestamp=none',
      ...options,
      path,
    ],
    { stdio: 'inherit' },
  )
}

export function verifyLocalCode(path, id, publisher) {
  assert(/^[A-F0-9]{40}$/u.test(publisher))
  const requirement = '=identifier "' + id + '" and certificate leaf = H"' + publisher + '"'
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R', requirement, path])
}
