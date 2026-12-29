#!/usr/bin/env node
import { createPrivateKey, sign } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const EXPECTED_KEY_ID = 'release-1'

export function loadReleaseManifestKey(keyPath, platform) {
  const host = platform ?? process.platform // guards-allow-platform: POSIX key mode check.
  if (typeof keyPath !== 'string' || keyPath.trim().length === 0) {
    throw new Error('Missing AGH_CU_RELEASE_MANIFEST_KEY.')
  }
  if (!isAbsolute(keyPath)) {
    throw new Error('AGH_CU_RELEASE_MANIFEST_KEY must be an absolute path.')
  }
  const stat = lstatSync(keyPath)
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error('AGH_CU_RELEASE_MANIFEST_KEY must be a non-symlink regular file.')
  }
  if (host !== 'win32' && (stat.mode & 0o077) !== 0) {
    throw new Error('AGH_CU_RELEASE_MANIFEST_KEY must not have group or world permissions (expected 0600).')
  }
  const privateKey = createPrivateKey({ key: readFileSync(keyPath, 'utf8'), format: 'pem' })
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('AGH_CU_RELEASE_MANIFEST_KEY must be an Ed25519 private key.')
  }
  return privateKey
}

export function signReleaseManifestBytes(keyId, inputBytes, { env = process.env, platform } = {}) {
  const host = platform ?? process.platform // guards-allow-platform: POSIX key mode check.
  if (keyId !== EXPECTED_KEY_ID) {
    throw new Error(`Unsupported release manifest keyId "${String(keyId)}". Expected "${EXPECTED_KEY_ID}".`)
  }
  const privateKey = loadReleaseManifestKey(env.AGH_CU_RELEASE_MANIFEST_KEY, host)
  const signature = sign(null, inputBytes, privateKey)
  if (signature.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${signature.length}.`)
  }
  return signature
}

async function readStdinBytes() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks)
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectEntry) {
  try {
    const keyId = process.argv[2]
    const inputBytes = await readStdinBytes()
    const signature = signReleaseManifestBytes(keyId, inputBytes)
    process.stdout.write(signature)
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  }
}
