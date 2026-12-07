import { realpath } from 'node:fs/promises'
import type {
  ChannelAuthStartInput,
  ChannelConfiguration,
  ChannelRuntime,
  Logger,
} from '@agnes/extension-api'
import {
  CHANNEL_AUTH_TTL_MS,
  type ChannelAuthManager,
  type ChannelAuthProviderEntry,
  createChannelAuthManager,
} from '@agnes/host-extensions/profile/channel-auth'
import { configurationRevision, type ProfileServiceReceipt } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createChannelAuthBinding } from '../../src/runtime/assemble/channel-auth-binding.js'
import { createChannelAuthCompletion } from '../../src/runtime/assemble/channel-auth-complete.js'
import type { ProcessServices } from '../../src/runtime/assemble/process-services.js'
import type { SessionChannelControl } from '../../src/runtime/assemble/session-channels.js'

function setup(finish: Parameters<typeof createChannelAuthBinding>[0]['finish'], accountId?: string) {
  const lifetime = new AbortController()
  const credentialRefs = { account: 'secret://wechat/qr-account' }
  const entry = {
    extension: 'plugin/wechat',
    manifest: { id: 'wechat', auth: { sessionBinding: true } },
    sessionBinding: {},
    assertCurrent() {},
  } as ChannelAuthProviderEntry
  const auth = {
    start: vi.fn(async () => ({
      state: 'qr' as const,
      attemptId: 'a'.repeat(32),
      qrPayload: 'test-payload',
      expiresAt: '2030-01-01T00:00:00Z',
    })),
    poll: vi.fn(async () => ({
      state: 'completed' as const,
      attemptId: 'a'.repeat(32),
      credentialRefs,
      ...(accountId ? { accountMeta: { accountId } } : {}),
    })),
    cancel: vi.fn(async () => ({ cancelled: true })),
    finishCredentialStage: vi.fn(),
  }
  let approved = false
  const receipt = (operationId: string): ProfileServiceReceipt => ({
    state: approved ? 'completed' : 'approval-required',
    operationId,
  })
  const control = createChannelAuthBinding({
    auth: auth as unknown as ChannelAuthManager,
    approvals: {
      request: async ({ attemptId }) => receipt(attemptId),
      poll: async (attemptId) => receipt(attemptId),
    },
    provider: () => entry,
    authorize: async () => {},
    finish,
    signal: lifetime.signal,
  })
  return {
    auth,
    control,
    lifetime,
    entry,
    credentialRefs,
    approve: () => {
      approved = true
    },
  }
}

const bind = { sessionId: 'session-one' }
const workspace = '/workspace'

it.each([undefined, 'qr-feishu'])(
  'keeps the Feishu private-message wait alive through both original QR deadlines (instanceId=%s)',
  async (instanceId) => {
    vi.useFakeTimers()
    const lifetime = new AbortController()
    let beginPrivateMessageWait: ChannelAuthStartInput['beginPrivateMessageWait']
    let showingQr = true
    const entry = {
      extension: 'plugin/feishu',
      packageId: '@fixture/feishu',
      manifest: {
        id: 'feishu',
        auth: { modes: ['qr'], sessionBinding: true },
      } as ChannelAuthProviderEntry['manifest'],
      sessionBinding: {
        accountKey: () => undefined,
        configuration: () => ({ instances: [] }),
        status: () => ({ state: 'active' }),
        configure: async () => {},
      },
      assertCurrent() {},
      async startAuth(input) {
        beginPrivateMessageWait = input.beginPrivateMessageWait
        return {
          async next() {
            if (!showingQr) return { state: 'scanned', hint: 'Send a private message' }
            showingQr = false
            return {
              state: 'qr',
              qrPayload: 'synthetic-qr',
              expiresAt: new Date(Date.now() + CHANNEL_AUTH_TTL_MS).toISOString(),
            }
          },
        }
      },
    } satisfies ChannelAuthProviderEntry
    const auth = createChannelAuthManager({ providers: new Map([[entry.extension, () => entry]]) })
    const control = createChannelAuthBinding({
      auth,
      approvals: {
        request: async ({ attemptId }) => ({ state: 'approval-required', operationId: attemptId }),
        poll: async (operationId) => ({ state: 'completed', operationId }),
      },
      provider: () => entry,
      authorize: async () => {},
      finish: async () => ({ instanceId: 'qr-feishu' }),
      signal: lifetime.signal,
    })
    try {
      const scope = { ...bind, ...(instanceId ? { instanceId } : {}) }
      const initial = await control.start(
        { extension: entry.extension, mode: 'qr', bind: scope },
        workspace,
        instanceId ? undefined : 'b'.repeat(32),
      )
      const request = { attemptId: initial.attemptId, bind: scope }
      await vi.advanceTimersByTimeAsync(1_000)
      expect(await control.poll(request, workspace)).toMatchObject({ state: 'qr' })
      await vi.advanceTimersByTimeAsync(CHANNEL_AUTH_TTL_MS - 2_000)
      expect(beginPrivateMessageWait?.()).toBe(Date.now() + CHANNEL_AUTH_TTL_MS)
      const deadline = beginPrivateMessageWait?.()
      await vi.advanceTimersByTimeAsync(2_001)
      expect(await control.poll(request, workspace)).toMatchObject({ state: 'scanned' })
      expect(beginPrivateMessageWait?.()).toBe(deadline)
      await vi.advanceTimersByTimeAsync(CHANNEL_AUTH_TTL_MS - 2_001)
      await expect(control.poll(request, workspace)).rejects.toMatchObject({
        data: { reason: 'CHANNEL_AUTH_NOT_FOUND' },
      })
      expect(() => beginPrivateMessageWait?.()).toThrow()
    } finally {
      lifetime.abort()
      await auth.close()
      vi.useRealTimers()
    }
  },
)

it.each([
  {
    label: 'failed provider with a matching unbound connection',
    match: true,
    refresh: true,
    rotation: false,
    code: 'channel-platform',
    binds: true,
  },
  {
    label: 'failed provider with a different account',
    match: false,
    refresh: false,
    rotation: false,
    code: 'channel-platform',
    binds: true,
  },
  {
    label: 'failed connection with saved bindings',
    match: true,
    refresh: false,
    rotation: false,
    code: 'channel-platform',
    binds: false,
  },
  {
    label: 'owned connection with saved bindings and scoped rotation',
    match: true,
    refresh: false,
    rotation: true,
    code: 'channel-platform',
    binds: true,
  },
  {
    label: 'provider with unconfirmed shutdown',
    match: false,
    refresh: false,
    rotation: false,
    code: 'shutdown-unconfirmed',
    binds: false,
  },
])('uses confirmed QR credentials with $label', async ({ match, refresh, rotation, code, binds }) => {
  const canonical = await realpath(process.cwd())
  const original = {
    id: 'wechat-existing',
    label: 'Existing connection',
    mode: 'shared' as const,
    allowedWorkspaces: [canonical],
    credentialRefs: { account: 'secret://wechat/old' },
    allowFrom: [],
    requireMention: false,
  }
  let config: ChannelConfiguration = { instances: [original] }
  const refs = { account: 'secret://wechat/new' }
  let committed = false
  const configure = vi.fn(async (next: ChannelConfiguration, revision: string) => {
    expect(revision).toBe(configurationRevision(config))
    if (rotation) expect(committed).toBe(true)
    config = next
  })
  const runtime: ChannelRuntime = {
    status: () => ({
      instances: config.instances.map((row) => ({
        id: row.id,
        version: 0,
        connection: { channel: 'connected' },
        bindings: [],
      })),
    }),
    verifiedDirectTarget: async () => ({
      targetId: 'a'.repeat(32),
      version: 0,
      state: rotation ? 'bound' : 'available',
    }),
    verifiedDirectBinding: async () => rotation,
  }
  const proc = {
    profileManaged: {
      settle: async () => {},
      activeResource: () => (configure.mock.calls.length ? { get: async () => runtime } : undefined),
    },
    channelAuth: { discardCredentials: vi.fn(async () => {}) },
  }
  const entry: ChannelAuthProviderEntry = {
    ...setup(async () => ({ code: 'unused' })).entry,
    sessionBinding: {
      accountKey: (input) =>
        input.account === original.credentialRefs.account && !match ? 'different' : 'same',
      configuration: () => config,
      status: () => ({ state: 'failed', code }),
      canRefreshCredentials: () => refresh,
      prepareCredentialRotation: () => rotation,
      configure,
    },
  }
  const channels = { bind: vi.fn(async () => ({})) }
  const finish = createChannelAuthCompletion(
    proc as unknown as ProcessServices,
    channels as unknown as SessionChannelControl,
    { warn: vi.fn() } as unknown as Logger,
  )
  const result = await finish(
    entry,
    { id: bind.sessionId, workspace: canonical, ...(rotation ? { instanceId: original.id } : {}) },
    {
      attemptId: 'b'.repeat(32),
      credentialRefs: refs,
      accountMeta: { accountId: 'bot' },
    },
    new AbortController().signal,
    () => {
      committed = true
    },
  )
  if (binds) {
    expect(config.instances).toHaveLength(match ? 1 : 2)
    const replacement = config.instances.find((row) => row.credentialRefs.account === refs.account)
    expect(result).toEqual({ instanceId: replacement?.id })
    if (match) expect(replacement).toEqual({ ...original, credentialRefs: refs })
    else expect(config.instances[0]).toEqual(original)
    if (rotation) expect(channels.bind).not.toHaveBeenCalled()
    else
      expect(channels.bind).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: bind.sessionId }),
        { kind: 'local' },
        { workspace: canonical },
      )
    expect(proc.channelAuth.discardCredentials).not.toHaveBeenCalled()
  } else {
    expect(result).toEqual({ code: 'binding-unavailable' })
    expect(configure).not.toHaveBeenCalled()
    expect(channels.bind).not.toHaveBeenCalled()
    expect(proc.channelAuth.discardCredentials).toHaveBeenCalledWith([refs.account])
  }
})

it.each(['commit', 'cancel', 'changed-target'] as const)(
  'keeps a new-session QR binding dormant until daemon commit and handles %s',
  async (action) => {
    const canonical = await realpath(process.cwd())
    let configuration: ChannelConfiguration = { instances: [] }
    let targetVersion = 1
    const targetId = 'b'.repeat(32)
    const runtime: ChannelRuntime = {
      status: () => ({
        instances: configuration.instances.map(({ id }) => ({
          id,
          version: targetVersion,
          connection: { channel: 'connected' },
          bindings: [],
        })),
      }),
      verifiedDirectTarget: async () => ({ targetId, version: targetVersion, state: 'available' }),
    }
    const proc = {
      profileManaged: {
        settle: async () => {},
        activeResource: () => ({ get: async () => runtime }),
      },
      channelAuth: { discardCredentials: vi.fn(async () => {}) },
    }
    const channels = { bind: vi.fn(async () => ({})) }
    const finish = createChannelAuthCompletion(
      proc as unknown as ProcessServices,
      channels as unknown as SessionChannelControl,
      { warn: vi.fn() } as unknown as Logger,
    )
    const f = setup(
      (entry, ...input) =>
        finish(
          {
            ...entry,
            sessionBinding: {
              accountKey: () => 'test-account',
              configuration: () => configuration,
              status: () => ({ state: 'running' }),
              configure: async (next, revision) => {
                expect(revision).toBe(configurationRevision(configuration))
                configuration = next
              },
            },
          },
          ...input,
        ),
      'verified-account',
    )
    const attemptId = 'c'.repeat(32)
    const input = { extension: f.entry.extension, mode: 'qr' as const, bind }
    const request = { attemptId, bind }
    const commit = { attemptId, sessionId: bind.sessionId, workspace: canonical }
    try {
      const initial = await f.control.start(input, canonical, attemptId)
      expect(await f.control.start(input, canonical, attemptId)).toEqual(initial)
      await expect(f.control.commitNew(commit)).rejects.toThrow()
      f.approve()
      await expect(f.control.poll(request, canonical)).resolves.toMatchObject({ state: 'qr' })
      const prepared = await f.control.poll(request, canonical)
      const instanceId = configuration.instances[0]?.id
      expect(prepared).toEqual({ state: 'prepared', attemptId, instanceId, targetId })
      expect(await f.control.poll(request, canonical)).toEqual(prepared)
      expect(channels.bind).not.toHaveBeenCalled()
      await expect(f.control.commitNew({ ...commit, workspace: '/elsewhere' })).rejects.toThrow()
      if (action === 'commit') {
        const expected = { state: 'bound', attemptId, instanceId, sessionId: bind.sessionId }
        expect(await Promise.all([f.control.commitNew(commit), f.control.commitNew(commit)])).toEqual([
          expected,
          expected,
        ])
        expect(channels.bind).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionId: bind.sessionId, expectedVersion: targetVersion, targetId }),
          { kind: 'local' },
          { workspace: canonical, requireReady: true },
        )
        expect(await f.control.cancel(request)).toEqual({ cancelled: false })
        expect(proc.channelAuth.discardCredentials).not.toHaveBeenCalled()
      } else {
        if (action === 'cancel') {
          expect(await f.control.cancel(request)).toEqual({ cancelled: true })
          await expect(f.control.commitNew(commit)).rejects.toThrow()
        } else {
          targetVersion++
          expect(await f.control.commitNew(commit)).toMatchObject({ state: 'failed' })
        }
        expect(channels.bind).not.toHaveBeenCalled()
        expect(configuration.instances).toEqual([])
        expect(proc.channelAuth.discardCredentials).toHaveBeenCalledWith(Object.values(f.credentialRefs))
      }
    } finally {
      f.lifetime.abort()
    }
  },
)

it.each([undefined, 'qr-instance'])(
  'scopes native approval and the bound receipt to instance %s',
  async (instanceId) => {
    const finish = vi.fn<Parameters<typeof createChannelAuthBinding>[0]['finish']>(
      async (_entry, _session, _step, _signal, commit) => {
        commit()
        return { instanceId: 'qr-instance' }
      },
    )
    const f = setup(finish)
    const scope = { ...bind, ...(instanceId ? { instanceId } : {}) }
    try {
      const { attemptId } = await f.control.start(
        { extension: f.entry.extension, mode: 'qr', bind: scope },
        workspace,
      )
      expect(await f.control.poll({ attemptId, bind: scope }, workspace)).toMatchObject({
        state: 'approval-required',
      })
      await expect(
        f.control.poll({ attemptId, bind: { ...scope, sessionId: 'session-two' } }, workspace),
      ).rejects.toThrow()
      await expect(f.control.poll({ attemptId, bind: scope }, '/other-workspace')).rejects.toThrow()
      const otherInstance = { ...scope, instanceId: 'other-instance' }
      await expect(f.control.poll({ attemptId, bind: otherInstance }, workspace)).rejects.toThrow()
      await expect(
        f.control.submitCode({ attemptId, bind: otherInstance, code: '1234' }, workspace),
      ).rejects.toThrow()
      await expect(f.control.cancel({ attemptId, bind: otherInstance })).rejects.toThrow()
      expect(f.auth.start).not.toHaveBeenCalled()
      f.approve()
      expect(await f.control.poll({ attemptId, bind: scope }, workspace)).toMatchObject({
        state: 'qr',
        attemptId,
      })
      const terminal = { state: 'bound', attemptId, instanceId: 'qr-instance' }
      expect(await f.control.poll({ attemptId, bind: scope }, workspace)).toEqual(terminal)
      expect(await f.control.poll({ attemptId, bind: scope }, workspace)).toEqual(terminal)
      expect(finish.mock.calls[0]?.slice(1, 3)).toEqual([
        { id: scope.sessionId, workspace, ...(instanceId ? { instanceId } : {}) },
        { state: 'completed', attemptId: 'a'.repeat(32), credentialRefs: f.credentialRefs },
      ])
      expect(finish).toHaveBeenCalledTimes(1)
    } finally {
      f.lifetime.abort()
    }
  },
)

it('refuses cancellation after the verified binding begins to commit', async () => {
  let enter!: () => void
  let settle!: () => void
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  const f = setup(async (_entry, _session, _step, _signal, commit) => {
    commit()
    enter()
    await settled
    return { instanceId: 'qr-instance' }
  })
  try {
    const { attemptId } = await f.control.start({ extension: f.entry.extension, mode: 'qr', bind }, workspace)
    f.approve()
    await f.control.poll({ attemptId, bind }, workspace)
    const finishing = f.control.poll({ attemptId, bind }, workspace)
    await entered
    expect(await f.control.cancel({ attemptId, bind })).toEqual({ cancelled: false })
    settle()
    expect(await finishing).toMatchObject({ state: 'bound' })
  } finally {
    settle()
    f.lifetime.abort()
  }
})
