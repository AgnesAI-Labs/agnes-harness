import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

export function windowsTrust() {
  const publisher = process.env.AGH_CU_WINDOWS_IDENTITY
  const sequence = process.env.AGH_CU_RELEASE_SEQUENCE
  const path = process.env.AGH_CU_PUBLIC_KEY
  assert(/^[A-F0-9]{40}$/.test(publisher ?? ''), 'Missing Windows signing identity')
  assert(/^[1-9][0-9]{0,8}$/.test(sequence ?? ''), 'Invalid release sequence')
  assert(path && isAbsolute(path))
  const pem = readFileSync(path, 'utf8')
  const publicKey = createPublicKey(pem)
  assert.equal(publicKey.asymmetricKeyType, 'ed25519')
  assert.equal(publicKey.export({ type: 'spki', format: 'pem' }), pem)
  return { publisher, releaseSequence: Number(sequence), publicKey }
}

export function windowsMetadata(directory) {
  const trust = windowsTrust()
  const base = join(directory, 'bundled-plugins/computer-use/native/agh-cu')
  assert.deepEqual(readdirSync(base), ['win32-x64'])
  const path = join(base, 'win32-x64')
  assert.deepEqual(readdirSync(path).sort(), ['helper.zip', 'manifest.json', 'manifest.sig'])
  const read = (name) => readFileSync(join(path, name))
  const bytes = read('manifest.json')
  assert(verify(null, bytes, trust.publicKey, read('manifest.sig')), 'Untrusted Windows helper')
  const pin = JSON.parse(bytes)
  assert.equal(pin.triple, 'win32-x64')
  assert.equal(pin.provider, '@agnes/cua-windows')
  assert.equal(pin.channel, 'release')
  assert.equal(pin.keyId, 'release-1')
  assert.equal(pin.capabilitySet, 'windows-uia-v1')
  assert.equal(pin.releaseSequence, trust.releaseSequence)
  assert.deepEqual(pin.identity, { kind: 'authenticode', id: 'AGH Computer Use', publisher: trust.publisher })
  assert(pin.helperBuild.endsWith('+release'))
  assert.equal(sha(read('helper.zip')), pin.sha256)
  return {
    channel: pin.channel,
    keyId: pin.keyId,
    publisher: trust.publisher,
    helperBuild: pin.helperBuild,
    releaseSequence: trust.releaseSequence,
    manifestSha256: sha(bytes),
  }
}
