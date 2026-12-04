import { realpath } from 'node:fs/promises'
import type { ChannelConfiguration, ChannelRuntime, Logger } from '@agnes/extension-api'
import type {
  ChannelAuthManager,
  ChannelAuthProviderEntry,
} from '@agnes/host-extensions/profile/channel-auth'
import { configurationRevision, type ProfileServiceReceipt } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createChannelAuthBinding } from '../../src/runtime/assemble/channel-auth-binding.js'
import { createChannelAuthCompletion } from '../../src/runtime/assemble/channel-auth-complete.js'
import type { ProcessServices } from '../../src/runtime/assemble/process-services.js'
import type { SessionChannelControl } from '../../src/runtime/assemble/session-channels.js'

function setup(finish: Parameters<typeof createChannelAuthBinding>[0]['finish']) {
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
    })),
    cancel: vi.fn(async () => ({ cancelled: true })),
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

it.each([
  {
    label: 'failed provider with a matching unbound connection',
    match: true,
    refresh: true,
    code: 'channel-platform',
    binds: true,
  },
  {
    label: 'failed provider with a different account',
    match: false,
    refresh: false,
    code: 'channel-platform',
    binds: true,
  },
  {
    label: 'failed connection with saved bindings',
    match: true,
    refresh: false,
    code: 'channel-platform',
    binds: false,
  },
  {
    label: 'provider with unconfirmed shutdown',
    match: false,
    refresh: false,
    code: 'shutdown-unconfirmed',
    binds: false,
  },
])('uses confirmed QR credentials with $label', async ({ match, refresh, code, binds }) => {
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
  const configure = vi.fn(async (next: ChannelConfiguration, revision: string) => {
    expect(revision).toBe(configurationRevision(config))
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
    verifiedDirectTarget: async () => ({ targetId: 'a'.repeat(32), version: 0, state: 'available' }),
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
    { id: bind.sessionId, workspace: canonical },
    {
      attemptId: 'b'.repeat(32),
      credentialRefs: refs,
      accountMeta: { accountId: 'bot' },
    },
    new AbortController().signal,
    () => {},
  )
  if (binds) {
    expect(config.instances).toHaveLength(match ? 1 : 2)
    const replacement = config.instances.find((row) => row.credentialRefs.account === refs.account)
    expect(result).toEqual({ instanceId: replacement?.id })
    if (match) expect(replacement).toEqual({ ...original, credentialRefs: refs })
    else expect(config.instances[0]).toEqual(original)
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

it('waits for scoped native approval, then returns the bound receipt without exposing credentials', async () => {
  const finish = vi.fn<Parameters<typeof createChannelAuthBinding>[0]['finish']>(
    async (_entry, _session, _step, _signal, commit) => {
      commit()
      return { instanceId: 'qr-instance' }
    },
  )
  const f = setup(finish)
  try {
    const { attemptId } = await f.control.start({ extension: f.entry.extension, mode: 'qr', bind }, workspace)
    expect(await f.control.poll({ attemptId, bind }, workspace)).toMatchObject({ state: 'approval-required' })
    await expect(
      f.control.poll({ attemptId, bind: { sessionId: 'session-two' } }, workspace),
    ).rejects.toThrow()
    await expect(f.control.poll({ attemptId, bind }, '/other-workspace')).rejects.toThrow()
    expect(f.auth.start).not.toHaveBeenCalled()
    f.approve()
    expect(await f.control.poll({ attemptId, bind }, workspace)).toMatchObject({ state: 'qr', attemptId })
    const terminal = { state: 'bound', attemptId, instanceId: 'qr-instance' }
    expect(await f.control.poll({ attemptId, bind }, workspace)).toEqual(terminal)
    expect(await f.control.poll({ attemptId, bind }, workspace)).toEqual(terminal)
    expect(finish.mock.calls[0]?.slice(1, 3)).toEqual([
      { id: bind.sessionId, workspace },
      { state: 'completed', attemptId: 'a'.repeat(32), credentialRefs: f.credentialRefs },
    ])
    expect(finish).toHaveBeenCalledTimes(1)
  } finally {
    f.lifetime.abort()
  }
})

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
