import type {
  ChannelAuthManager,
  ChannelAuthProviderEntry,
} from '@agnes/host-extensions/profile/channel-auth'
import type { ProfileServiceReceipt } from '@agnes/protocol'
import { expect, it, vi } from 'vitest'
import { createChannelAuthBinding } from '../../src/runtime/assemble/channel-auth-binding.js'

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
