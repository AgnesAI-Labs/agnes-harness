import type { ChannelAuthFlow, ChannelAuthStartInput, ChannelAuthStep } from '@agnes/extension-api'
import type { ChannelManifest, PluginCapabilities } from '@agnes/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  CHANNEL_AUTH_MAX_CONCURRENT,
  CHANNEL_AUTH_TTL_MS,
  type ChannelAuthCredentialStages,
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
  credentialStages?: ChannelAuthCredentialStages
  sessionBinding?: ChannelAuthProviderEntry['sessionBinding']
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
    ...(opts.sessionBinding ? { sessionBinding: opts.sessionBinding } : {}),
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
    ...(opts.credentialStages ? { credentialStages: opts.credentialStages } : {}),
  })
  return { manager, stored, writeSecret, removeSecret, entry }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createChannelAuthManager', () => {
  it.each([undefined, true] as const)(
    'validates and persists credentials through scoped=%s login steps',
    async (scoped) => {
      const botCanary = ['canary', 'wechat', 'bot', '99142'].join('-')
      const refreshCanary = ['canary', 'wechat', 'ref', '77321'].join('-')
      const firstMessage = {
        messageId: 'first',
        chatId: 'direct-chat',
        userId: 'owner',
        content: [{ type: 'text' as const, text: 'First private message' }],
      }
      const capture = vi.fn()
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
            firstMessage,
          }
        },
        cancel: vi.fn(async () => {}),
      }
      const stages = { reserve: vi.fn(), finish: vi.fn(), reap: vi.fn(async () => {}) }
      const { manager, stored, writeSecret } = makeFixture({
        startAuth: async () => flow,
        credentialStages: stages,
      })

      const first = await manager.start(
        { extension: 'plugin/wechat', mode: 'qr', config: { region: 'cn' } },
        scoped,
        { firstMessage: capture },
      )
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
      expect(done.credentialRefs.botToken).toMatch(
        /^secret:\/\/wechat\/ch-wechat-[a-f0-9]+-bottoken-[a-f0-9]{8}$/,
      )
      expect(done.credentialRefs.refreshToken).toMatch(
        /^secret:\/\/wechat\/ch-wechat-[a-f0-9]+-refreshtoken-[a-f0-9]{8}$/,
      )
      expect(writeSecret).toHaveBeenCalledTimes(2)
      expect(stored.get(done.credentialRefs.botToken!)).toBe(botCanary)
      expect(stored.get(done.credentialRefs.refreshToken!)).toBe(refreshCanary)
      if (scoped) {
        expect(capture).toHaveBeenCalledExactlyOnceWith(firstMessage)
        expect(stages.reserve).toHaveBeenCalledExactlyOnceWith({
          attemptId: first.attemptId,
          extension: 'plugin/wechat',
          packageId: '@acme/wechat',
          expiresAt: expect.any(Number),
          refs: [done.credentialRefs.botToken, done.credentialRefs.refreshToken],
        })
        expect(stages.reserve).toHaveBeenCalledBefore(vi.mocked(writeSecret))
        expect(stages.reap).toHaveBeenCalled()
      } else {
        expect(capture).not.toHaveBeenCalled()
        expect(stages.reserve).not.toHaveBeenCalled()
        expect(stages.reap).not.toHaveBeenCalled()
      }

      // Zero plaintext credential values may appear anywhere in the returned RPC payload.
      const serialized = JSON.stringify(done)
      expect(serialized).not.toContain(botCanary)
      expect(serialized).not.toContain(refreshCanary)
      expect(serialized).not.toContain(firstMessage.content[0]!.text)
      expect('credentials' in done).toBe(false)

      // Completed attempt is cleaned up immediately.
      await expect(manager.poll({ attemptId: first.attemptId })).rejects.toMatchObject({
        data: { code: 'SEMANTIC_REJECTED' },
      })
    },
  )

  it.each([
    { provider: 'wechat', scoped: true, automatic: true, enabled: false },
    { provider: 'feishu', scoped: undefined, automatic: true, enabled: false },
    { provider: 'feishu', scoped: true, automatic: false, enabled: false },
    { provider: 'feishu', scoped: true, automatic: true, enabled: true },
  ] as const)(
    'limits private-message wait to eligible Feishu QR ($provider, $scoped, $automatic)',
    async ({ provider, scoped, automatic, enabled }) => {
      vi.useFakeTimers()
      let wait: ChannelAuthStartInput['beginPrivateMessageWait']
      const cancel = vi.fn(async () => {})
      const { manager } = makeFixture({
        manifest: makeManifest({
          id: provider,
          auth: { modes: ['qr'], default: 'qr', credentialKeys: ['botToken'], sessionBinding: true },
        }),
        ...(automatic
          ? {
              sessionBinding: {
                accountKey: () => undefined,
                configuration: () => ({ instances: [] }),
                status: () => ({ state: 'active' }),
                configure: async () => {},
              },
            }
          : {}),
        async startAuth(input) {
          wait = input.beginPrivateMessageWait
          return {
            async next() {
              return { state: 'qr', qrPayload: 'test', expiresAt: EXPIRES_AT }
            },
            cancel,
          }
        },
      })
      const first = await manager.start({ extension: 'plugin/wechat', mode: 'qr' }, scoped)
      if (enabled) {
        expect(wait?.()).toBe(Date.now() + CHANNEL_AUTH_TTL_MS)
        await manager.cancel({ attemptId: first.attemptId })
        expect(() => wait?.()).toThrow()
      } else {
        expect(wait).toBeUndefined()
        await vi.advanceTimersByTimeAsync(CHANNEL_AUTH_TTL_MS)
      }
      expect(cancel).toHaveBeenCalledOnce()
    },
  )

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
      ['https://auth.example.com:8443/phish', 'CAPABILITY_DENIED'],
      ['https://login.example.com:9443/device', 'CAPABILITY_DENIED'],
      ['https://login.example.com/device', 'CAPABILITY_DENIED'],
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

    // Allowlisted https hosts (default port 443 and explicit port) succeed.
    for (const verificationUrl of [
      'https://auth.example.com/login',
      'https://auth.example.com:443/login',
      'https://login.example.com:8443/device',
    ]) {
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
        }),
      })
      const ok = await manager.start({ extension: 'plugin/wechat', mode: 'device-code' })
      expect(ok).toMatchObject({
        state: 'device-code',
        userCode: 'ABCD-1234',
        verificationUrl: new URL(verificationUrl).href,
      })
    }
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

  it('rolls back partial and post-loop secret writes if attempt is cancelled or unloaded mid-persist', async () => {
    let cancelMidWrite!: () => Promise<void>
    const stored = new Map<string, string>()
    const writeOrder: string[] = []
    let releaseFirstWrite!: () => void
    const firstWriteStarted = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve
    })
    let allowFirstWrite!: () => void
    const firstWriteGate = new Promise<void>((resolve) => {
      allowFirstWrite = resolve
    })
    let writeCount = 0
    const writeSecret = vi.fn(async (ref: string, value: string) => {
      writeCount++
      writeOrder.push(ref)
      stored.set(ref, value)
      if (writeCount === 1) {
        releaseFirstWrite()
        await firstWriteGate
      }
    })
    const removeSecret = vi.fn(async (ref: string) => {
      stored.delete(ref)
    })

    let stepIdx = 0
    const { manager } = makeFixture({
      writeSecret,
      removeSecret,
      startAuth: async () => ({
        async next() {
          stepIdx++
          if (stepIdx === 1)
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          return {
            state: 'completed',
            credentials: { botToken: 'secret-one-9999', refreshToken: 'secret-two-8888' },
          }
        },
        cancel: async () => {},
      }),
    })
    const started = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    cancelMidWrite = async () => {
      await manager.cancel({ attemptId: started.attemptId })
    }
    const pollPromise = manager.poll({ attemptId: started.attemptId })
    await firstWriteStarted
    await cancelMidWrite()
    allowFirstWrite()

    await expect(pollPromise).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(writeOrder).toHaveLength(1)
    expect(removeSecret).toHaveBeenCalledWith(writeOrder[0])
    expect(stored.size).toBe(0)

    // Also verify rollback when cancelled/unloaded right after the final write completes.
    let loaded = true
    const stored2 = new Map<string, string>()
    const written2: string[] = []
    const { manager: manager2 } = makeFixture({
      assertCurrent: () => {
        if (!loaded) throw new Error('unloaded')
      },
      writeSecret: async (ref, value) => {
        written2.push(ref)
        stored2.set(ref, value)
        // Extension unloads during the final write before persistCompletedStep returns.
        if (written2.length === 2) loaded = false
      },
      removeSecret: async (ref) => {
        stored2.delete(ref)
      },
      startAuth: async () => ({
        async next() {
          return {
            state: 'completed',
            credentials: { botToken: 'secret-a', refreshToken: 'secret-b' },
          }
        },
      }),
    })
    await expect(manager2.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
      data: { code: 'CAPABILITY_DENIED' },
    })
    expect(written2).toHaveLength(2)
    expect(stored2.size).toBe(0)
  })

  it('aborts in-flight startAuth on cancelExtension/close and prevents hung plugins from leaking concurrency slots', async () => {
    vi.useFakeTimers()
    const observedSignals: AbortSignal[] = []
    const cancelSpy = vi.fn(async () => {})
    const providers = new Map<string, () => ChannelAuthProviderEntry>()
    const entry: ChannelAuthProviderEntry = {
      extension: 'plugin/wechat',
      packageId: '@acme/wechat',
      manifest: makeManifest(),
      capabilities: { network: ['auth.example.com'], secrets: ['secret://wechat/*'] },
      assertCurrent: () => {},
      startAuth: async ({ signal }) => {
        observedSignals.push(signal)
        // Deliberately ignore AbortSignal and hang forever!
        return new Promise<ChannelAuthFlow>(() => {})
      },
    }
    providers.set(entry.extension, () => entry)
    const manager = createChannelAuthManager({
      providers,
      maxConcurrent: 2,
      stepTimeoutMs: 1_000,
    })

    // 1. cancelExtension aborts in-flight startAuth immediately and releases its slot.
    const inflight = manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    const inflightHandled = inflight.catch((error) => error)
    await Promise.resolve()
    expect(observedSignals[0]?.aborted).toBe(false)
    await manager.cancelExtension('plugin/wechat')
    expect(observedSignals[0]?.aborted).toBe(true)
    expect(await inflightHandled).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })

    // 2. Hung startAuth that ignores AbortSignal times out and releases its concurrency slot.
    const hung1 = manager.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((error) => error)
    const hung2 = manager.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((error) => error)
    await expect(manager.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
      data: { code: 'OVERLOADED', reason: 'CHANNEL_AUTH_LIMIT' },
    })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await hung1).toMatchObject({ data: { code: 'REQUEST_TIMEOUT' } })
    expect(await hung2).toMatchObject({ data: { code: 'REQUEST_TIMEOUT' } })

    // 3. Slots are completely freed — a healthy flow can start, and a hung flow.next() times out without sticking busy.
    let hangNext = false
    const healthyEntry: ChannelAuthProviderEntry = {
      ...entry,
      startAuth: async () => ({
        async next() {
          if (hangNext) return new Promise<ChannelAuthStep>(() => {})
          return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
        },
        cancel: cancelSpy,
      }),
    }
    providers.set(entry.extension, () => healthyEntry)
    const ok = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(ok.state).toBe('qr')
    hangNext = true
    const hungPoll = manager.poll({ attemptId: ok.attemptId }).catch((error) => error)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await hungPoll).toMatchObject({ data: { code: 'REQUEST_TIMEOUT' } })
    expect(cancelSpy).toHaveBeenCalledTimes(1)

    // 4. close() aborts in-flight startAuth too.
    providers.set(entry.extension, () => entry)
    const closingStart = manager.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((error) => error)
    await Promise.resolve()
    await manager.close()
    expect(observedSignals.at(-1)?.aborted).toBe(true)
    expect(await closingStart).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
  })

  it('produces distinct secret refs for case-colliding and long shared-prefix credential keys', async () => {
    const longPrefix = 'very_long_shared_credential_prefix_0123456789'
    const keyA = `${longPrefix}_alpha`
    const keyB = `${longPrefix}_beta`
    const manifest = makeManifest({
      credentials: { required: ['appSecret'], optional: ['appsecret', keyA, keyB], exposes: [] },
      auth: {
        modes: ['qr'],
        default: 'qr',
        credentialKeys: ['appSecret', 'appsecret', keyA, keyB],
      },
    })
    const { manager, stored } = makeFixture({
      manifest,
      startAuth: async () => ({
        async next() {
          return {
            state: 'completed',
            credentials: {
              appSecret: 'val-upper',
              appsecret: 'val-lower',
              [keyA]: 'val-alpha',
              [keyB]: 'val-beta',
            },
          }
        },
      }),
    })
    const done = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(done.state).toBe('completed')
    if (done.state !== 'completed') throw new Error('expected completed')
    const refs = Object.values(done.credentialRefs)
    expect(new Set(refs).size).toBe(4)
    expect(stored.size).toBe(4)
    expect(stored.get(done.credentialRefs.appSecret!)).toBe('val-upper')
    expect(stored.get(done.credentialRefs.appsecret!)).toBe('val-lower')
    expect(stored.get(done.credentialRefs[keyA]!)).toBe('val-alpha')
    expect(stored.get(done.credentialRefs[keyB]!)).toBe('val-beta')
  })

  it('redacts secret-like plugin strings in hint, prompt, and message fields of auth step results', async () => {
    const rawBearer = ['Bearer ', 'tok_', 'superSecretValue9876543210'].join('')
    const rawApiKey = ['sk-', 'liveSecretKey1234567890abcdef'].join('')
    const steps: ChannelAuthStep[] = [
      {
        state: 'qr',
        qrPayload: 'https://auth.example.com/qr',
        expiresAt: EXPIRES_AT,
        hint: `Scan using ${rawBearer}`,
      },
      {
        state: 'verify-code',
        prompt: `Enter code for ${rawApiKey}`,
        minLength: 4,
        maxLength: 8,
      },
      {
        state: 'failed',
        message: `Auth rejected: token=${rawApiKey}`,
      },
    ]
    let idx = 0
    const { manager } = makeFixture({
      startAuth: async () => ({
        async next() {
          return steps[idx++]!
        },
      }),
    })
    const r1 = await manager.start({ extension: 'plugin/wechat', mode: 'qr' })
    expect(r1.state).toBe('qr')
    if (r1.state === 'qr') {
      expect(r1.hint).not.toContain('superSecretValue9876543210')
      expect(r1.hint).toContain('[REDACTED]')
    }
    const r2 = await manager.poll({ attemptId: r1.attemptId })
    expect(r2.state).toBe('verify-code')
    if (r2.state === 'verify-code') {
      expect(r2.prompt).not.toContain('liveSecretKey1234567890abcdef')
    }
    const r3 = await manager.poll({ attemptId: r1.attemptId })
    expect(r3.state).toBe('failed')
    if (r3.state === 'failed') {
      expect(r3.message).not.toContain('liveSecretKey1234567890abcdef')
    }
  })

  it('cancels flow once when assertCurrent throws after startAuth resolves and handles sync-throwing/void/hung cancel cleanly', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      // 1. entry.assertCurrent() throws immediately after startAuth resolves -> flow.cancel called once, returns CAPABILITY_DENIED
      let loaded = true
      const cancelAfterResolve = vi.fn(async () => {})
      const { manager: m1 } = makeFixture({
        assertCurrent: () => {
          if (!loaded) throw new Error('extension unloaded')
        },
        startAuth: async () => {
          loaded = false
          return {
            async next() {
              return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
            },
            cancel: cancelAfterResolve,
          }
        },
      })
      await expect(m1.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
        data: { code: 'CAPABILITY_DENIED' },
      })
      expect(cancelAfterResolve).toHaveBeenCalledTimes(1)

      // 2. Sync-throwing cancel() and void-returning cancel() during abort/close -> no TypeError, no unhandled rejection, CAPABILITY_DENIED
      for (const cancelImpl of [
        () => {
          throw new Error('sync cancel explosion')
        },
        () => undefined as unknown as Promise<void>,
      ]) {
        // 2a. Directly inside start() catch path when assertCurrent() fails right after startAuth resolves
        let stayLoaded = true
        const syncCancelSpy = vi.fn(cancelImpl)
        const { manager: mSync } = makeFixture({
          assertCurrent: () => {
            if (!stayLoaded) throw new Error('unloaded')
          },
          startAuth: async () => {
            stayLoaded = false
            return {
              async next() {
                return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
              },
              cancel: syncCancelSpy,
            }
          },
        })
        await expect(mSync.start({ extension: 'plugin/wechat', mode: 'qr' })).rejects.toMatchObject({
          data: { code: 'CAPABILITY_DENIED' },
        })
        expect(syncCancelSpy).toHaveBeenCalledTimes(1)

        // 2b. Late settlement on startPromise.then after mgr.close()
        const cancelSpy = vi.fn(cancelImpl)
        let resolveStart!: (flow: ChannelAuthFlow) => void
        const providers = new Map<string, () => ChannelAuthProviderEntry>()
        const entry: ChannelAuthProviderEntry = {
          extension: 'plugin/wechat',
          packageId: '@acme/wechat',
          manifest: makeManifest(),
          capabilities: { network: ['auth.example.com'], secrets: ['secret://wechat/*'] },
          assertCurrent: () => {},
          startAuth: () =>
            new Promise<ChannelAuthFlow>((resolve) => {
              resolveStart = resolve
            }),
        }
        providers.set(entry.extension, () => entry)
        const mgr = createChannelAuthManager({ providers, stepTimeoutMs: 500 })
        const pending = mgr.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((err) => err)
        await Promise.resolve()
        resolveStart({
          async next() {
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          },
          cancel: cancelSpy,
        })
        await mgr.close()
        expect(await pending).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
        await vi.waitFor(() => expect(cancelSpy).toHaveBeenCalledTimes(1))
      }

      // 3. Never-settling cancel() during abort/close -> bounded by cancel timeout and releases pendingStarts slot
      vi.useFakeTimers()
      const hungCancelSpy = vi.fn(() => new Promise<void>(() => {}))
      let allowHungStart = true
      const hungProviders = new Map<string, () => ChannelAuthProviderEntry>()
      const hungEntry: ChannelAuthProviderEntry = {
        extension: 'plugin/wechat',
        packageId: '@acme/wechat',
        manifest: makeManifest(),
        capabilities: { network: ['auth.example.com'], secrets: ['secret://wechat/*'] },
        assertCurrent: () => {
          if (!allowHungStart) throw new Error('unloaded')
        },
        startAuth: async () => {
          allowHungStart = false
          return {
            async next() {
              return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
            },
            cancel: hungCancelSpy,
          }
        },
      }
      hungProviders.set(hungEntry.extension, () => hungEntry)
      const hungManager = createChannelAuthManager({
        providers: hungProviders,
        maxConcurrent: 1,
        stepTimeoutMs: 1_000,
      })
      const hungStart = hungManager.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((err) => err)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await hungStart).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      expect(hungCancelSpy).toHaveBeenCalledTimes(1)
      // Concurrency slot is freed (maxConcurrent=1) -> healthy start succeeds immediately
      allowHungStart = true
      hungProviders.set(hungEntry.extension, () => ({
        ...hungEntry,
        assertCurrent: () => {},
        startAuth: async () => ({
          async next() {
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          },
        }),
      }))
      const recovered = await hungManager.start({ extension: 'plugin/wechat', mode: 'qr' })
      expect(recovered.state).toBe('qr')
      await hungManager.close()
      vi.useRealTimers()

      // 4. Concurrent abort + startPromise settlement -> flow.cancel() called at most once (no double-cancel)
      const onceCancel = vi.fn(async () => {})
      let resolveRace!: (flow: ChannelAuthFlow) => void
      const raceProviders = new Map<string, () => ChannelAuthProviderEntry>()
      const raceEntry: ChannelAuthProviderEntry = {
        extension: 'plugin/wechat',
        packageId: '@acme/wechat',
        manifest: makeManifest(),
        capabilities: { network: ['auth.example.com'], secrets: ['secret://wechat/*'] },
        assertCurrent: () => {},
        startAuth: () =>
          new Promise<ChannelAuthFlow>((resolve) => {
            resolveRace = resolve
          }),
      }
      raceProviders.set(raceEntry.extension, () => raceEntry)
      const raceManager = createChannelAuthManager({ providers: raceProviders, stepTimeoutMs: 1_000 })
      const raceStart = raceManager.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((err) => err)
      await Promise.resolve()
      resolveRace({
        async next() {
          return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
        },
        cancel: onceCancel,
      })
      const cancelExtPromise = raceManager.cancelExtension('plugin/wechat')
      await Promise.all([raceStart, cancelExtPromise])
      await Promise.resolve()
      expect(await raceStart).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
      expect(onceCancel).toHaveBeenCalledTimes(1)
      await raceManager.close()

      // 5. Extension unload during poll() and submitCode() (runFlowCall) -> CAPABILITY_DENIED (not INTERNAL_ERROR/REQUEST_TIMEOUT)
      // 5a: cancelExtension() aborts in-flight poll()
      let step = 0
      const { manager: mPollAbort } = makeFixture({
        startAuth: async () => ({
          async next() {
            step++
            if (step === 1)
              return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
            return new Promise<ChannelAuthStep>(() => {})
          },
          cancel: async () => {},
        }),
      })
      const startedPoll = await mPollAbort.start({ extension: 'plugin/wechat', mode: 'qr' })
      const inflightPoll = mPollAbort.poll({ attemptId: startedPoll.attemptId }).catch((err) => err)
      await Promise.resolve()
      await mPollAbort.cancelExtension('plugin/wechat')
      expect(await inflightPoll).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })

      // 5b: assertCurrent() throws immediately after submitCode() resolves
      let stillLoaded = true
      let step2 = 0
      const { manager: mSubmitUnload } = makeFixture({
        assertCurrent: () => {
          if (!stillLoaded) throw new Error('unloaded during submitCode')
        },
        startAuth: async () => ({
          async next() {
            step2++
            if (step2 === 1) return { state: 'verify-code', prompt: 'Enter code', minLength: 4, maxLength: 8 }
            return { state: 'scanned' }
          },
          async submitCode() {
            stillLoaded = false
            return { state: 'scanned' }
          },
          cancel: async () => {},
        }),
      })
      const startedVerify = await mSubmitUnload.start({ extension: 'plugin/wechat', mode: 'qr' })
      await expect(
        mSubmitUnload.submitCode({ attemptId: startedVerify.attemptId, code: '123456' }),
      ).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })

      // Flush microtasks and confirm zero unhandled rejections escaped
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('rejects untrusted plugin rpcError spoofing without leaking secrets and enforces post-await closed/aborted check in runFlowCall', async () => {
    const spoofedLeak = () => ({
      code: -32603,
      message: ['Bearer ', 'secret-leak-token-99999'].join(''),
      data: { code: 'CUSTOM', rawSecret: ['sk-', 'leak-99999'].join('') },
    })

    // 1a. Spoofed RPC error thrown from startAuth() -> sanitized INTERNAL_ERROR with zero leak
    const { manager: mStartSpoof } = makeFixture({
      startAuth: async () => {
        throw spoofedLeak()
      },
    })
    const startErr = await mStartSpoof.start({ extension: 'plugin/wechat', mode: 'qr' }).catch((err) => err)
    expect(startErr).toMatchObject({ data: { code: 'INTERNAL_ERROR' } })
    expect(JSON.stringify(startErr)).not.toContain('secret-leak-token-99999')
    expect(JSON.stringify(startErr)).not.toContain('sk-leak-99999')
    expect(JSON.stringify(startErr)).not.toContain('CUSTOM')

    // 1b. Spoofed RPC error thrown from flow.next() during unload -> CAPABILITY_DENIED with zero leak
    let loaded = true
    let nextCall = 0
    const { manager: mUnloadSpoof } = makeFixture({
      assertCurrent: () => {
        if (!loaded) throw new Error('unloaded')
      },
      startAuth: async () => ({
        async next() {
          nextCall++
          if (nextCall === 1)
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          loaded = false
          throw spoofedLeak()
        },
      }),
    })
    const startedUnload = await mUnloadSpoof.start({ extension: 'plugin/wechat', mode: 'qr' })
    const unloadErr = await mUnloadSpoof.poll({ attemptId: startedUnload.attemptId }).catch((err) => err)
    expect(unloadErr).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(JSON.stringify(unloadErr)).not.toContain('secret-leak-token-99999')
    expect(JSON.stringify(unloadErr)).not.toContain('CUSTOM')

    // 1c. Spoofed RPC error thrown from flow.next() while loaded -> sanitized INTERNAL_ERROR with zero leak
    let pollCall = 0
    const { manager: mPollSpoof } = makeFixture({
      startAuth: async () => ({
        async next() {
          pollCall++
          if (pollCall === 1)
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          throw spoofedLeak()
        },
      }),
    })
    const startedPollSpoof = await mPollSpoof.start({ extension: 'plugin/wechat', mode: 'qr' })
    const pollSpoofErr = await mPollSpoof.poll({ attemptId: startedPollSpoof.attemptId }).catch((err) => err)
    expect(pollSpoofErr).toMatchObject({ data: { code: 'INTERNAL_ERROR' } })
    expect(JSON.stringify(pollSpoofErr)).not.toContain('secret-leak-token-99999')
    expect(JSON.stringify(pollSpoofErr)).not.toContain('CUSTOM')

    // 2a. manager.close() occurring in the microtask right AFTER raceWithSignal resolves with verify-code ->
    //     hits post-await closed/aborted check in runFlowCall, throws CAPABILITY_DENIED, and does NOT return a live step
    let resolveCloseRace!: (step: ChannelAuthStep) => void
    let closeStepIdx = 0
    let closeAssertCalls = 0
    const { manager: mCloseRace } = makeFixture({
      assertCurrent: () => {
        closeAssertCalls++
      },
      startAuth: async () => ({
        async next() {
          closeStepIdx++
          if (closeStepIdx === 1)
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          return new Promise<ChannelAuthStep>((resolve) => {
            resolveCloseRace = resolve
          })
        },
        cancel: async () => {},
      }),
    })
    const sClose = await mCloseRace.start({ extension: 'plugin/wechat', mode: 'qr' })
    const closeRacePoll = mCloseRace.poll({ attemptId: sClose.attemptId }).catch((err) => err)
    await Promise.resolve()
    const assertsBeforeResolve = closeAssertCalls
    // Resolve next() and flush the 2 microtasks so raceWithSignal resolves with the step, then close() before runFlowCall resumes!
    resolveCloseRace({ state: 'verify-code', prompt: 'Code', minLength: 8, maxLength: 8 })
    await Promise.resolve()
    await Promise.resolve()
    const closeDone = mCloseRace.close()
    const [closeRaceErr] = await Promise.all([closeRacePoll, closeDone])
    expect(closeRaceErr).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(closeAssertCalls).toBeGreaterThan(assertsBeforeResolve)

    // 2b. manager.cancel() occurring right after raceWithSignal resolves with completed ->
    //     hits post-await closed/aborted check in runFlowCall, throws CAPABILITY_DENIED, and NEVER calls validateAndProcessStep/writeSecret!
    let resolveCancelRace!: (step: ChannelAuthStep) => void
    let cancelStepIdx = 0
    const { manager: mCancelRace, writeSecret: cancelWriteSecret } = makeFixture({
      startAuth: async () => ({
        async next() {
          cancelStepIdx++
          if (cancelStepIdx === 1)
            return { state: 'qr', qrPayload: 'https://auth.example.com/qr', expiresAt: EXPIRES_AT }
          return new Promise<ChannelAuthStep>((resolve) => {
            resolveCancelRace = resolve
          })
        },
        cancel: async () => {},
      }),
    })
    const sCancel = await mCancelRace.start({ extension: 'plugin/wechat', mode: 'qr' })
    const cancelRacePoll = mCancelRace.poll({ attemptId: sCancel.attemptId }).catch((err) => err)
    await Promise.resolve()
    resolveCancelRace({
      state: 'completed',
      credentials: { botToken: 'secret-must-not-write' },
    })
    await Promise.resolve()
    await Promise.resolve()
    const cancelDone = mCancelRace.cancel({ attemptId: sCancel.attemptId })
    const [cancelRaceErr] = await Promise.all([cancelRacePoll, cancelDone])
    expect(cancelRaceErr).toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    expect(cancelWriteSecret).not.toHaveBeenCalled()
  })
})
