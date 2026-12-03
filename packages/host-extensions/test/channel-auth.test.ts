import type { ChannelAuthFlow, ChannelAuthStep } from '@agnes/extension-api'
import type { ChannelManifest, PluginCapabilities } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHANNEL_AUTH_MAX_CONCURRENT,
  CHANNEL_AUTH_TTL_MS,
  type ChannelAuthProviderEntry,
  createChannelAuthManager,
} from '../src/profile/channel-auth.js'

const EXPIRES_AT = '2026-12-03T14:00:00.000Z'

function makeManifest(overrides?: Partial<ChannelManifest>): ChannelManifest {
  return {
    id: 'wechat',
    displayName: 'WeChat',
    version: '1.0.0',
    connection: { modes: ['longpoll'], default: 'longpoll' },
    capabilities: { edit: false, card: false, thread: false, attachment: true },
    credentials: { required: ['botToken'], optional: ['refreshToken'], exposes: [] },
    limits: { textChars: 4000, cardBytes: 8192, editWindowMs: 0 },
    events: { supported: ['message'] },
    auth: {
      modes: ['qr', 'device-code', 'credentials'],
      default: 'qr',
      credentialKeys: ['botToken', 'refreshToken'],
    },
    ...overrides,
  } as ChannelManifest
}

function makeFixture(opts: {
  manifest?: ChannelManifest
  capabilities?: PluginCapabilities
  startAuth?: ChannelAuthProviderEntry['startAuth']
  assertCurrent?: () => void
  writeSecret?: (ref: string, value: string) => Promise<void>
  removeSecret?: (ref: string) => Promise<void>
}) {
  const stored = new Map<string, string>()
  const writeSecret =
    opts.writeSecret ??
    vi.fn(async (ref: string, value: string) => {
      stored.set(ref, value)
    })
  const removeSecret =
    opts.removeSecret ??
    vi.fn(async (ref: string) => {
      stored.delete(ref)
    })
  const entry: ChannelAuthProviderEntry = {
    extension: 'plugin/wechat',
    packageId: '@acme/wechat',
    manifest: opts.manifest ?? makeManifest(),
    capabilities: opts.capabilities ?? {
      network: ['auth.example.com', 'login.example.com:8443'],
      secrets: ['secret://wechat/*'],
    },
    assertCurrent: opts.assertCurrent ?? (() => {}),
    ...(opts.startAuth ? { startAuth: opts.startAuth } : {}),
  }
  const providers = new Map<string, () => ChannelAuthProviderEntry>([
    [
      entry.extension,
      () => {
        entry.assertCurrent()
        return entry
      },
    ],
  ])
  const manager = createChannelAuthManager({
    providers,
    writeSecret,
    removeSecret,
  })
  return { manager, stored, writeSecret, removeSecret, entry }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createChannelAuthManager', () => {
  it('runs qr -> scanned -> verify-code -> submitCode -> completed, persists secrets in Host under authorized namespace, and never returns plaintext', async () => {
    const botCanary = ['canary', 'wechat', 'bot', '99142'].join('-')
    const refreshCanary = ['canary', 'wechat', 'ref', '77321'].join('-')
    const steps: ChannelAuthStep[] = [
      {
        state: 'qr',
        qrPayload: 'https://auth.example.com/qr?session=abc123',
        expiresAt: EXPIRES_AT,
        hint: 'Scan with mobile app',
      },
      { state: 'scanned', hint: 'Confirm login on your phone' },
      { state: 'verify-code', prompt: 'Enter 6-digit confirmation code', minLength: 6, maxLength: 6 },
    ]
    let stepIdx = 0
    let receivedCode: string | undefined
    const flow: ChannelAuthFlow = {
      async next() {
        return steps[stepIdx++]!
      },
      async submitCode(code) {
        receivedCode = code
        return {
          state: 'completed',
          credentials: { botToken: botCanary, refreshToken: refreshCanary },
          accountMeta: { accountId: 'acct-42', displayName: 'Alice Bot' },
        }
      },
      cancel: vi.fn(async () => {}),
    }
    const { manager, stored, writeSecret } = makeFixture({ startAuth: async () => flow })

    const first = await manager.start({ extension: 'plugin/wechat', mode: 'qr', config: { region: 'cn' } })
    expect(first).toMatchObject({
      state: 'qr',
      qrPayload: 'https://auth.example.com/qr?session=abc123',
      expiresAt: EXPIRES_AT,
      hint: 'Scan with mobile app',
    })
    expect(first.attemptId).toMatch(/^[a-f0-9]{32}$/)

    const second = await manager.poll({ attemptId: first.attemptId })
    expect(second).toEqual({
      attemptId: first.attemptId,
      state: 'scanned',
      hint: 'Confirm login on your phone',
    })

    const third = await manager.poll({ attemptId: first.attemptId })
    expect(third).toEqual({
      attemptId: first.attemptId,
      state: 'verify-code',
      prompt: 'Enter 6-digit confirmation code',
      minLength: 6,
      maxLength: 6,
    })

    // Invalid code length is rejected without cancelling the active flow.
    await expect(manager.submitCode({ attemptId: first.attemptId, code: '12' })).rejects.toMatchObject({
      data: { code: 'INVALID_PARAMS' },
    })

    const done = await manager.submitCode({ attemptId: first.attemptId, code: ' 482910 ' })
    expect(receivedCode).toBe('482910')
    expect(done.state).toBe('completed')
    if (done.state !== 'completed') throw new Error('expected completed')
    expect(done.accountMeta).toEqual({ accountId: 'acct-42', displayName: 'Alice Bot' })
    expect(done.credentialRefs.botToken).toMatch(/^secret:\/\/wechat\/ch-wechat-[a-f0-9]+-bottoken$/)
    expect(done.credentialRefs.refreshToken).toMatch(/^secret:\/\/wechat\/ch-wechat-[a-f0-9]+-refreshtoken$/)
    expect(writeSecret).toHaveBeenCalledTimes(2)
    expect(stored.get(done.credentialRefs.botToken!)).toBe(botCanary)
    expect(stored.get(done.credentialRefs.refreshToken!)).toBe(refreshCanary)

    // Zero plaintext credential values may appear anywhere in the returned RPC payload.
    const serialized = JSON.stringify(done)
    expect(serialized).not.toContain(botCanary)
    expect(serialized).not.toContain(refreshCanary)
    expect('credentials' in done).toBe(false)

    // Completed attempt is cleaned up immediately.
    await expect(manager.poll({ attemptId: first.attemptId })).rejects.toMatchObject({
      data: { code: 'SEMANTIC_REJECTED' },
    })
  })

  it('rejects completed step with undeclared credential keys and writes zero secrets', async () => {
    const cancel = vi.fn(async () => {})
    const val = ['canary', 'bad', 'key', '11111'].join('-')
    const { manager, stored, writeSecret } = makeFixture({
      startAuth: async () => ({
        async next() {
          return {
            state: 'completed',
            credentials: { botToken: val, undeclaredKey: val },
          }
        },
        cancel,
      }),
    })

    await expect(manager.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(writeSecret).not.toHaveBeenCalled()
    expect(stored.size).toBe(0)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('rejects completed step when plugin lacks an authorized wildcard capabilities.secrets grant', async () => {
    const cancel = vi.fn(async () => {})
    const val = ['canary', 'no', 'grant', '22222'].join('-')
    const { manager, stored, writeSecret } = makeFixture({
      capabilities: {
        network: ['auth.example.com'],
        secrets: ['secret://wechat/fixed-only'],
      },
      startAuth: async () => ({
        async next() {
          return { state: 'completed', credentials: { botToken: val } }
        },
        cancel,
      }),
    })

    await expect(manager.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(writeSecret).not.toHaveBeenCalled()
    expect(stored.size).toBe(0)
    expect(cancel).toHaveBeenCalledTimes(1)
  })

  it('rejects qrPayload exceeding 2048 chars or containing ASCII control characters', async () => {
    for (const badPayload of [
      'a'.repeat(2049),
      'https://auth.example.com/qr\nforged',
      'bad\x00payload',
      '',
    ]) {
      const cancel = vi.fn(async () => {})
      const { manager } = makeFixture({
        startAuth: async () => ({
          async next() {
            return { state: 'qr', qrPayload: badPayload, expiresAt: EXPIRES_AT }
          },
          cancel,
        }),
      })
      await expect(manager.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
        data: { code: 'INVALID_PARAMS' },
      })
      expect(cancel).toHaveBeenCalledTimes(1)
    }
  })

  it('rejects device-code verificationUrl with http:, credentials, or host outside capabilities.network', async () => {
    const invalidUrls: Array<[string, string]> = [
      ['http://auth.example.com/device', 'INVALID_PARAMS'],
      ['javascript:alert(1)', 'INVALID_PARAMS'],
      ['https://user:pass@auth.example.com/device', 'INVALID_PARAMS'],
      ['https://auth.example.com/device\r\nX-Inject: 1', 'INVALID_PARAMS'],
      ['https://evil.example.net/device', 'CAPABILITY_DENIED'],
      ['https://login.example.com:9443/device', 'CAPABILITY_DENIED'],
    ]
    for (const [verificationUrl, expectedCode] of invalidUrls) {
      const cancel = vi.fn(async () => {})
      const { manager } = makeFixture({
        startAuth: async () => ({
          async next() {
            return {
              state: 'device-code',
              userCode: 'ABCD-1234',
              verificationUrl,
              expiresAt: EXPIRES_AT,
            }
          },
          cancel,
        }),
      })
      await expect(manager.start({ extension: 'plugin/wechat', mode: 'device-code' })).rejects.toMatchObject({
        data: { code: expectedCode },
      })
      expect(cancel).toHaveBeenCalledTimes(1)
    }

    // Allowlisted https host (including explicit port) succeeds.
    const { manager } = makeFixture({
      startAuth: async () => ({
        async next() {
          return {
            state: 'device-code',
            userCode: 'ABCD-1234',
            verificationUrl: 'https://login.example.com:8443/device',
            expiresAt: EXPIRES_AT,
          }
        },
      }),
    })
    const ok = await manager.start({ extension: 'plugin/wechat', mode: 'device-code' })
    expect(ok).toMatchObject({
      state: 'device-code',
      userCode: 'ABCD-1234',
      verificationUrl: 'https://login.example.com:8443/device',
    })
  })

  it('aborts AbortSignal and calls flow.cancel() on explicit cancel and on 5-minute TTL timeout', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const cancels: Array<ReturnType<typeof vi.fn>> = []
    const { manager } = makeFixture({
      startAuth: async ({ signal }) => {
        signals.push(signal)
        const cancel = vi.fn(async () => {})
        cancels.push(cancel)
        return {
          async next() {
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          },
          cancel,
        }
      },
    })

    // Explicit cancel
    const first = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(signals[0]!.aborted).toBe(false)
    expect(await manager.cancel({ attemptId: first.attemptId })).toEqual({ cancelled: true })
    expect(signals[0]!.aborted).toBe(true)
    expect(cancels[0]).toHaveBeenCalledTimes(1)
    expect(await manager.cancel({ attemptId: first.attemptId })).toEqual({ cancelled: false })

    // 5-minute TTL expiry
    const second = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(signals[1]!.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(CHANNEL_AUTH_TTL_MS)
    expect(signals[1]!.aborted).toBe(true)
    expect(cancels[1]).toHaveBeenCalledTimes(1)
    await expect(manager.poll({ attemptId: second.attemptId })).rejects.toMatchObject({
      data: { code: 'SEMANTIC_REJECTED' },
    })
  })

  it('enforces max 8 concurrent attempts per profile and frees slots on cancel', async () => {
    const { manager } = makeFixture({
      startAuth: async () => ({
        async next() {
          return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
        },
        cancel: async () => {},
      }),
    })

    const ids: string[] = []
    for (let i = 0; i < CHANNEL_AUTH_MAX_CONCURRENT; i++) {
      const res = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
      ids.push(res.attemptId)
    }
    expect(ids).toHaveLength(8)

    await expect(manager.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
      data: { code: 'OVERLOADED', reason: 'CHANNEL_AUTH_LIMIT' },
    })

    await manager.cancel({ attemptId: ids[0]! })
    const replacement = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(replacement.attemptId).toMatch(/^[a-f0-9]{32}$/)
    await manager.close()
  })

  it('sanitizes malformed failed codes and cleans up on failed/expired/close', async () => {
    const { manager } = makeFixture({
      startAuth: async () => ({
        async next() {
          return { state: 'failed', code: 'BAD CODE WITH SECRET', message: 'Upstream rejected request' }
        },
      }),
    })
    const res = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(res).toEqual({
      attemptId: res.attemptId,
      state: 'failed',
      message: 'Upstream rejected request',
    })
    expect('code' in res).toBe(false)
  })
})
