import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createPublicKey, verify } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

export const releaseId = 'ai.agnes.computer-use'

function externalFile(path, label) {
  assert(path && isAbsolute(path) && lstatSync(path).isFile(), `Expected an absolute file for ${label}`)
  return path
}

// Build-runner inputs only. Never obtain either trust anchor from staged files.
export function releaseTrust(env = process.env) {
  const teamId = env.AGH_CU_TEAM_ID
  assert(teamId && /^[A-Z0-9]{10}$/u.test(teamId), 'Expected AGH_CU_TEAM_ID')
  const sequence = env.AGH_CU_RELEASE_SEQUENCE
  assert(sequence && /^[1-9][0-9]{0,8}$/u.test(sequence), 'Expected AGH_CU_RELEASE_SEQUENCE')
  const pem = readFileSync(externalFile(env.AGH_CU_PUBLIC_KEY, 'AGH_CU_PUBLIC_KEY'), 'utf8')
  const publicKey = createPublicKey(pem)
  assert(
    publicKey.asymmetricKeyType === 'ed25519' && publicKey.export({ type: 'spki', format: 'pem' }) === pem,
    'Expected canonical Ed25519 SPKI PEM',
  )
  return {
    identity: { kind: 'apple', id: releaseId, publisher: teamId },
    keyId: 'release-1',
    releaseSequence: Number(sequence),
    publicKey,
  }
}

export function signingInputs(env = process.env, helper = true) {
  const trust = releaseTrust(env)
  const identity = env.AGH_CU_DEVELOPER_ID
  assert(
    identity &&
      /^Developer ID Application: [^\r\n]+ \([A-Z0-9]{10}\)$/u.test(identity) &&
      identity.endsWith(`(${trust.identity.publisher})`),
    'Expected matching AGH_CU_DEVELOPER_ID',
  )
  const profile = env.AGH_CU_NOTARY_PROFILE
  assert(profile?.trim() && !profile.startsWith('-'), 'Expected AGH_CU_NOTARY_PROFILE')
  const signer = helper ? externalFile(env.AGH_CU_MANIFEST_SIGNER, 'AGH_CU_MANIFEST_SIGNER') : undefined
  return { trust, identity, profile, signer }
}

export function verifySignature(bytes, signature, trust) {
  assert(
    signature.length === 64 && verify(null, bytes, trust.publicKey, signature),
    'Invalid release signature',
  )
}

export function signManifest(bytes, { signer, trust }) {
  // The private key stays with the external signing agent. Its only output is raw signature bytes.
  const signature = execFileSync(signer, [trust.keyId], {
    input: bytes,
    timeout: 120_000,
    maxBuffer: 4096,
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  verifySignature(bytes, signature, trust)
  return signature
}

export function verifyDeveloperId(app, id, team, stapled = true) {
  assert(/^[A-Z0-9]{10}$/u.test(team))
  const requirement = [
    `=anchor apple generic and identifier "${id}"`,
    'certificate 1[field.1.2.840.113635.100.6.2.6] exists',
    'certificate leaf[field.1.2.840.113635.100.6.1.13] exists',
    `certificate leaf[subject.OU] = "${team}"`,
  ].join(' and ')
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R', requirement, app])
  const details = spawnSync('/usr/bin/codesign', ['--display', '--verbose=4', app], { encoding: 'utf8' })
  assert(
    details.status === 0 &&
      /^CodeDirectory .*flags=.*\bruntime\b/mu.test(details.stderr) &&
      /^Timestamp=.+$/mu.test(details.stderr),
    'Missing hardened runtime or secure timestamp',
  )
  if (stapled) {
    execFileSync('/usr/bin/xcrun', ['stapler', 'validate', app])
    execFileSync('/usr/sbin/spctl', ['--assess', '--type', 'execute', app])
  }
}

export function notarize(app, work, id, { trust, profile }) {
  const team = trust.identity.publisher
  verifyDeveloperId(app, id, team, false)
  const submission = join(work, 'submission.zip')
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, submission])
  const result = execFileSync(
    '/usr/bin/xcrun',
    ['notarytool', 'submit', submission, '--keychain-profile', profile, '--wait', '--output-format', 'json'],
    { encoding: 'utf8', timeout: 30 * 60_000 },
  )
  assert(JSON.parse(result).status === 'Accepted', 'Notarization was not accepted')
  execFileSync('/usr/bin/xcrun', ['stapler', 'staple', app])
  verifyDeveloperId(app, id, team)
}
