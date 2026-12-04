import { MemoryStorage } from '@agnes/core'
import { fakeSeams } from '@agnes/core/testkit'
import type { PersistenceMetadataNamespace } from '@agnes/extension-api'
import type { Actor, DecisionHandle } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { ServiceRegistry } from '../../src/ext-host/services.js'
import { ProfileActivations } from '../../src/profile/activation.js'
import { CHANNEL_BIND_OWNER, createChannelBindApprovals } from '../../src/profile/channel-bind-approval.js'
import { createProfileServiceRuntime } from '../../src/profile/runtime.js'

const actor: Actor = { id: 'operator', org: 'local', role: 'user', deptPath: [], attrs: {} }
const input = {
  attemptId: 'first-attempt',
  extension: '@sample/wechat',
  providerName: 'WeChat',
  sessionId: 'session-id',
  workspace: '/workspaces/example',
}

function fixture(storage = new MemoryStorage()) {
  const map = new Map<string, unknown>()
  const namespace: PersistenceMetadataNamespace = {
    get: (key) => map.get(key),
    set: (key, value) => void map.set(key, value),
    delete: (key) => void map.delete(key),
    entries: () => [...map].map(([key, value]) => ({ key, value })),
    transaction: (work) => work(),
  }
  const approvals = createChannelBindApprovals({
    decisions: () => runtime.hostDecisions('human'),
    clock: Date.now,
  })
  const runtime: ReturnType<typeof createProfileServiceRuntime> = createProfileServiceRuntime({
    profileId: 'default',
    hostOwners: new Map([[CHANNEL_BIND_OWNER, approvals.owner]]),
    registry: new ServiceRegistry(),
    activations: new ProfileActivations(namespace),
    storage,
    metadata: { namespace: () => namespace },
    log: { debug() {}, info() {}, warn() {}, error() {} },
    seams: fakeSeams({
      principals: {
        resolve: async () => actor,
        authorize: async () => ({ effect: 'allow', decisionId: 'permit', reason: 'fixture' }),
      },
    }),
    clock: Date.now,
    signal: new AbortController().signal,
    networkAllow: [],
    audit: () => undefined,
  })
  const answer = async (option: string) => {
    const [pending] = await runtime.listDecisions('human')
    if (!pending) throw new Error('Expected a pending binding approval')
    await runtime.answerDecision(
      {
        handle: pending.handle,
        revision: pending.revision,
        commandId: 'answer',
        response: { option, value: null },
      },
      'human',
    )
    return pending.handle
  }
  const decision = async (handle: DecisionHandle) => {
    const { journal } = await runtime.hostDecisions('human')
    return journal.decisions(actor).get(handle)
  }
  return { approvals, runtime, answer, decision }
}

describe('shared session binding approval', () => {
  it('displays the original robot and session when requesting re-authorization', async () => {
    const f = fixture()
    const abort = new AbortController()
    const reauth = { ...input, instanceId: 'original-bot' }
    try {
      await f.approvals.request(reauth, abort.signal)
      const [pending] = await f.runtime.listDecisions('human')
      expect(pending?.request.spec).toMatchObject({
        subject: reauth,
        presentation: {
          'zh-CN': {
            title: '重新授权此机器人',
            fields: expect.arrayContaining([
              { label: '机器人连接', value: reauth.instanceId },
              { label: '会话 ID', value: reauth.sessionId },
            ]),
          },
        },
      })
      await expect(
        f.approvals.request({ ...reauth, instanceId: 'other-bot' }, abort.signal),
      ).rejects.toMatchObject({ data: { code: 'ID_CONFLICT' } })
    } finally {
      abort.abort()
      await f.runtime.close()
    }
  })

  it('asks for the exact session and consumes the approval before a poll authorizes authentication', async () => {
    const f = fixture()
    const abort = new AbortController()
    try {
      const receipts = await Promise.all([
        f.approvals.request(input, abort.signal),
        f.approvals.request(input, abort.signal),
      ])
      expect(receipts[0]).toMatchObject({ state: 'approval-required', decision: { id: expect.any(String) } })
      expect(receipts[1]).toEqual(receipts[0])
      const listed = await f.runtime.listDecisions('human')
      expect(listed).toHaveLength(1)
      expect(listed[0]?.request.spec).toMatchObject({
        purpose: 'channel.bind',
        subject: input,
        options: ['allowed-once', 'rejected'],
        presentation: {
          'zh-CN': {
            fields: expect.arrayContaining([
              { label: '会话 ID', value: input.sessionId },
              { label: '授权范围', value: expect.stringContaining('同步消息') },
            ]),
          },
        },
      })
      expect(await f.approvals.poll(input.attemptId)).toEqual(receipts[0])
      await expect(f.approvals.request({ ...input, sessionId: 'other' }, abort.signal)).rejects.toMatchObject(
        {
          data: { code: 'ID_CONFLICT' },
        },
      )

      const decision = await f.answer('allowed-once')
      expect((await f.decision(decision)).consumption).toBeNull()
      const polled = await Promise.all([f.approvals.poll(input.attemptId), f.approvals.poll(input.attemptId)])
      expect(polled).toEqual([
        { state: 'completed', operationId: input.attemptId },
        { state: 'completed', operationId: input.attemptId },
      ])
      expect((await f.decision(decision)).consumption).toMatchObject({ effectId: input.attemptId })
      expect(await f.runtime.listDecisions('human')).toEqual([])
    } finally {
      abort.abort()
      await f.runtime.close()
    }
  })

  it('refuses a rejection and withdraws an approval when its attempt is cancelled', async () => {
    const f = fixture()
    const denied = new AbortController()
    const cancelled = new AbortController()
    try {
      await f.approvals.request(input, denied.signal)
      await f.answer('rejected')
      expect(await f.approvals.poll(input.attemptId)).toMatchObject({
        state: 'refused',
        code: 'APPROVAL_REFUSED',
      })

      const attemptId = 'cancelled'
      await f.approvals.request({ ...input, attemptId }, cancelled.signal)
      const decision = await f.answer('allowed-once')
      cancelled.abort()
      expect(await f.approvals.poll(attemptId)).toMatchObject({
        state: 'refused',
        code: 'APPROVAL_WITHDRAWN',
      })
      await vi.waitFor(async () => {
        expect(await f.decision(decision)).toMatchObject({
          consumption: null,
          invalidation: { code: 'withdrawn' },
        })
      })
    } finally {
      denied.abort()
      cancelled.abort()
      await f.runtime.close()
    }
  })

  it('cannot use an unconsumed approval after its Host restarts', async () => {
    const storage = new MemoryStorage()
    const before = fixture(storage)
    const original = new AbortController()
    const replay = new AbortController()
    await before.approvals.request(input, original.signal)
    const decision = await before.answer('allowed-once')
    expect((await before.decision(decision)).consumption).toBeNull()
    await before.runtime.close()
    const after = fixture(storage)
    try {
      expect(await after.approvals.poll(input.attemptId)).toMatchObject({ state: 'refused' })
      expect(await after.approvals.request(input, replay.signal)).toMatchObject({
        state: 'refused',
        code: 'APPROVAL_WITHDRAWN',
      })
      expect(await after.runtime.listDecisions('human')).toEqual([])
      expect(await after.decision(decision)).toMatchObject({
        consumption: null,
        invalidation: { code: 'withdrawn' },
      })
    } finally {
      original.abort()
      replay.abort()
      await after.runtime.close()
    }
  })
})
