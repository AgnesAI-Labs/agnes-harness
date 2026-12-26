import { generateKeyPairSync, sign } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_KEY_ID,
  DESKTOP_UPDATE_PUBLIC_KEYS,
  PRODUCTION_FEED_URL,
  resolvePublicKey,
  resolveUpdateConfig,
} from '../src/updater/keys.mjs'
import { verifyAndParseManifest } from '../src/updater/manifest.mjs'

function makeTestKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' })
  const raw32Base64 = Buffer.from(spkiDer).subarray(-32).toString('base64')
  return { publicKey, privateKey, publicPem, raw32Base64 }
}

function makePayload(overrides: Record<string, unknown> = {}) {
  const version = (overrides.version as string) ?? '0.1.2'
  const tag = (overrides.tag as string) ?? `desktop-v${version}`
  return {
    schemaVersion: 1,
    channel: 'latest',
    version,
    tag,
    commit: 'a'.repeat(40),
    publishedAt: '2026-12-24T10:00:00.000Z',
    minSupportedVersion: '0.1.1',
    releaseUrl: `https://github.com/AgnesAI-Labs/agnes-harness/releases/tag/${tag}`,
    notes: {
      en: ['Improve updater reliability'],
      'zh-CN': ['提升更新器可靠性'],
    },
    assets: {
      'darwin-arm64': {
        filename: 'Agnes-Harness-macos-arm64.dmg',
        url: `https://github.com/AgnesAI-Labs/agnes-harness/releases/download/${tag}/Agnes-Harness-macos-arm64.dmg`,
        sha256: 'b'.repeat(64),
        size: 12_345_678,
        format: 'dmg',
      },
      'win32-x64': {
        filename: 'Agnes-Harness-windows-x64-setup.exe',
        url: `https://github.com/AgnesAI-Labs/agnes-harness/releases/download/${tag}/Agnes-Harness-windows-x64-setup.exe`,
        sha256: 'c'.repeat(64),
        size: 23_456_789,
        format: 'inno-setup',
      },
    },
    ...overrides,
  }
}

function signEnvelope(
  payloadObject: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  keyId = DEFAULT_KEY_ID,
) {
  const payload = JSON.stringify(payloadObject)
  const signature = sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64')
  return JSON.stringify({ schemaVersion: 1, keyId, payload, signature })
}

describe('desktop update manifest verification and key boundaries', () => {
  it('verifies a validly signed production manifest with Ed25519', () => {
    const keys = makeTestKeypair()
    const raw = signEnvelope(makePayload(), keys.privateKey)
    const result = verifyAndParseManifest(raw, {
      publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      mode: 'production',
    })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error('expected valid manifest')
    expect(result.keyId).toBe(DEFAULT_KEY_ID)
    expect(result.payload.version).toBe('0.1.2')
    expect(result.payload.tag).toBe('desktop-v0.1.2')
    expect(result.payload.assets['darwin-arm64']?.format).toBe('dmg')
  })

  it('rejects 1-byte payload tampering and 1-byte signature tampering', () => {
    const keys = makeTestKeypair()
    const envelope = JSON.parse(signEnvelope(makePayload(), keys.privateKey))

    const tamperedPayload = {
      ...envelope,
      payload: envelope.payload.replace('Improve', 'Rmprove'),
    }
    expect(
      verifyAndParseManifest(JSON.stringify(tamperedPayload), {
        publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-signature' })

    const sigBytes = Buffer.from(envelope.signature, 'base64')
    sigBytes[0] ^= 0x01
    const tamperedSig = { ...envelope, signature: sigBytes.toString('base64') }
    expect(
      verifyAndParseManifest(JSON.stringify(tamperedSig), {
        publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      }),
    ).toMatchObject({ ok: false, code: 'invalid-signature' })
  })

  it('fails closed on unknown keyId and unconfigured signing key', () => {
    const keys = makeTestKeypair()
    const unknownRaw = signEnvelope(makePayload(), keys.privateKey, 'unknown-key-id')
    expect(
      verifyAndParseManifest(unknownRaw, {
        publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
      }),
    ).toMatchObject({ ok: false, code: 'unknown-signing-key' })

    const defaultRaw = signEnvelope(makePayload(), keys.privateKey, DEFAULT_KEY_ID)
    expect(
      verifyAndParseManifest(defaultRaw, {
        publicKeys: { [DEFAULT_KEY_ID]: null },
      }),
    ).toMatchObject({ ok: false, code: 'signing-key-unconfigured' })
  })

  it('rejects non-HTTPS, wrong-host, latest-redirect, mismatched-tag, and traversal URLs', () => {
    const keys = makeTestKeypair()
    const cases = [
      makePayload({
        assets: {
          'darwin-arm64': {
            filename: 'Agnes-Harness-macos-arm64.dmg',
            url: 'http://github.com/AgnesAI-Labs/agnes-harness/releases/download/desktop-v0.1.2/Agnes-Harness-macos-arm64.dmg',
            sha256: 'b'.repeat(64),
            size: 1000,
            format: 'dmg',
          },
        },
      }),
      makePayload({
        assets: {
          'darwin-arm64': {
            filename: 'Agnes-Harness-macos-arm64.dmg',
            url: 'https://evil.example/Agnes-Harness-macos-arm64.dmg',
            sha256: 'b'.repeat(64),
            size: 1000,
            format: 'dmg',
          },
        },
      }),
      makePayload({
        assets: {
          'darwin-arm64': {
            filename: 'Agnes-Harness-macos-arm64.dmg',
            url: 'https://github.com/AgnesAI-Labs/agnes-harness/releases/latest/download/Agnes-Harness-macos-arm64.dmg',
            sha256: 'b'.repeat(64),
            size: 1000,
            format: 'dmg',
          },
        },
      }),
      makePayload({
        tag: 'desktop-v0.1.9',
      }),
      makePayload({
        assets: {
          'darwin-arm64': {
            filename: '../escape.dmg',
            url: 'https://github.com/AgnesAI-Labs/agnes-harness/releases/download/desktop-v0.1.2/../escape.dmg',
            sha256: 'b'.repeat(64),
            size: 1000,
            format: 'dmg',
          },
        },
      }),
    ]
    for (const payload of cases) {
      const raw = signEnvelope(payload, keys.privateKey)
      expect(
        verifyAndParseManifest(raw, {
          publicKeys: { [DEFAULT_KEY_ID]: keys.publicPem },
          mode: 'production',
        }),
      ).toMatchObject({ ok: false, code: 'invalid-payload' })
    }
  })

  it('enforces loopback-only feed and public-key overrides', () => {
    const builtinKey = resolvePublicKey(DEFAULT_KEY_ID)
    expect(builtinKey.ok).toBe(true)
    if (!builtinKey.ok) throw new Error('expected built-in production public key')
    expect(builtinKey.key.type).toBe('public')
    expect(builtinKey.key.asymmetricKeyType).toBe('ed25519')

    const keys = makeTestKeypair()

    const prodWithKeyOverride = resolveUpdateConfig({
      AGH_DESKTOP_UPDATE_PUBLIC_KEY: keys.publicPem,
    })
    expect(prodWithKeyOverride).toMatchObject({
      ok: true,
      mode: 'production',
      feedUrl: PRODUCTION_FEED_URL,
      publicKeys: DESKTOP_UPDATE_PUBLIC_KEYS,
    })

    for (const badFeed of [
      'https://evil.example/desktop-update.json',
      'http://localhost:8080/desktop-update.json',
      'http://127.0.0.1/desktop-update.json',
      'https://127.0.0.1:8080/desktop-update.json',
      'http://user:pass@127.0.0.1:8080/desktop-update.json',
    ]) {
      expect(resolveUpdateConfig({ AGH_DESKTOP_UPDATE_FEED_URL: badFeed })).toMatchObject({
        ok: false,
        code: 'invalid-feed-override',
      })
    }

    const loopbackConfig = resolveUpdateConfig({
      AGH_DESKTOP_UPDATE_FEED_URL: 'http://127.0.0.1:45678/desktop-update.json',
      AGH_DESKTOP_UPDATE_PUBLIC_KEY: keys.raw32Base64,
    })
    expect(loopbackConfig.ok).toBe(true)
    if (!loopbackConfig.ok) throw new Error('expected loopback config')
    expect(loopbackConfig.mode).toBe('loopback')
    expect(loopbackConfig.loopbackOrigin).toBe('http://127.0.0.1:45678')

    const loopbackPayload = makePayload({
      releaseUrl: 'http://127.0.0.1:45678/releases/desktop-v0.1.2',
      assets: {
        'darwin-arm64': {
          filename: 'Agnes-Harness-macos-arm64.dmg',
          url: 'http://127.0.0.1:45678/assets/Agnes-Harness-macos-arm64.dmg',
          sha256: 'b'.repeat(64),
          size: 2048,
          format: 'dmg',
        },
      },
    })
    const verified = verifyAndParseManifest(signEnvelope(loopbackPayload, keys.privateKey), {
      publicKeys: loopbackConfig.publicKeys,
      mode: loopbackConfig.mode,
      loopbackOrigin: loopbackConfig.loopbackOrigin,
    })
    expect(verified.ok).toBe(true)
  })
})
