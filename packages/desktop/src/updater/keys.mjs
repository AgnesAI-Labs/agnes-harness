import { createPublicKey, KeyObject } from 'node:crypto'

export const DEFAULT_KEY_ID = 'agh-desktop-ed25519-2026-01'

export const PRODUCTION_FEED_URL =
  'https://github.com/AgnesAI-Labs/agnes-harness/releases/latest/download/desktop-update.json'

/**
 * Ed25519 SPKI PEM public keys indexed by keyId.
 * A `null` entry fails closed with `signing-key-unconfigured` until a release public key is configured.
 */
export const DESKTOP_UPDATE_PUBLIC_KEYS = Object.freeze({
  [DEFAULT_KEY_ID]: null,
})

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export function isLoopbackFeedUrl(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    return null
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port === '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null
  }
  const port = Number(parsed.port)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return null
  return parsed
}

export function parseEd25519PublicKey(input) {
  if (input === null || input === undefined) return null
  if (input instanceof KeyObject) {
    if (input.type !== 'public' || input.asymmetricKeyType !== 'ed25519') {
      throw new Error('Expected an Ed25519 public key')
    }
    return input
  }
  if (typeof input !== 'string' || input.trim().length === 0) {
    throw new Error('Expected a non-empty Ed25519 public key')
  }
  const trimmed = input.trim()
  let key
  if (trimmed.startsWith('-----BEGIN PUBLIC KEY-----')) {
    key = createPublicKey({ key: trimmed, format: 'pem', type: 'spki' })
  } else {
    const decoded = Buffer.from(trimmed, 'base64')
    if (decoded.length === 32) {
      key = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, decoded]),
        format: 'der',
        type: 'spki',
      })
    } else {
      key = createPublicKey({ key: decoded, format: 'der', type: 'spki' })
    }
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Signing key is not an Ed25519 public key')
  }
  return key
}

export function resolvePublicKey(keyId, publicKeys = DESKTOP_UPDATE_PUBLIC_KEYS) {
  if (typeof keyId !== 'string' || keyId.length === 0 || !publicKeys || typeof publicKeys !== 'object') {
    return { ok: false, code: 'unknown-signing-key', message: 'Manifest signing key identifier is invalid.' }
  }
  if (!Object.hasOwn(publicKeys, keyId)) {
    return {
      ok: false,
      code: 'unknown-signing-key',
      message: `Manifest signing key "${keyId}" is not trusted by this version.`,
    }
  }
  const rawKey = publicKeys[keyId]
  if (rawKey === null || rawKey === undefined) {
    return {
      ok: false,
      code: 'signing-key-unconfigured',
      message: `Manifest signing key "${keyId}" is not configured in this build.`,
    }
  }
  try {
    return { ok: true, key: parseEd25519PublicKey(rawKey) }
  } catch (error) {
    return {
      ok: false,
      code: 'invalid-signing-key',
      message: error instanceof Error ? error.message : 'Configured signing key is invalid.',
    }
  }
}

export function resolveUpdateConfig(env = process.env, builtinKeys = DESKTOP_UPDATE_PUBLIC_KEYS) {
  const rawFeed = env?.AGH_DESKTOP_UPDATE_FEED_URL?.trim()
  if (!rawFeed) {
    return {
      ok: true,
      mode: 'production',
      feedUrl: PRODUCTION_FEED_URL,
      loopbackOrigin: null,
      publicKeys: builtinKeys,
    }
  }
  const loopbackUrl = isLoopbackFeedUrl(rawFeed)
  if (!loopbackUrl) {
    return {
      ok: false,
      code: 'invalid-feed-override',
      message: 'AGH_DESKTOP_UPDATE_FEED_URL must be an exact http://127.0.0.1:<port>/... URL.',
    }
  }
  const overrideKeyRaw = env?.AGH_DESKTOP_UPDATE_PUBLIC_KEY?.trim()
  if (!overrideKeyRaw) {
    return {
      ok: true,
      mode: 'loopback',
      feedUrl: loopbackUrl.href,
      loopbackOrigin: loopbackUrl.origin,
      publicKeys: builtinKeys,
    }
  }
  const keyId = env?.AGH_DESKTOP_UPDATE_KEY_ID?.trim() || DEFAULT_KEY_ID
  try {
    const parsedKey = parseEd25519PublicKey(overrideKeyRaw)
    return {
      ok: true,
      mode: 'loopback',
      feedUrl: loopbackUrl.href,
      loopbackOrigin: loopbackUrl.origin,
      publicKeys: Object.freeze({ ...builtinKeys, [keyId]: parsedKey }),
    }
  } catch (error) {
    return {
      ok: false,
      code: 'invalid-signing-key',
      message: error instanceof Error ? error.message : 'AGH_DESKTOP_UPDATE_PUBLIC_KEY is invalid.',
    }
  }
}
