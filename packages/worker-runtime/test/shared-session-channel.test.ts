import { describe, expect, it } from 'vitest'
import { autoTitlePolicy } from '../src/auto-title-policy.js'
import type { SessionReplyFrame } from '../src/frames.js'
import { SharedSessionChannel } from '../src/shared-session-channel.js'
import { descriptor } from './fixtures/observer-otlp.js'

describe('SharedSessionChannel', () => {
  it.each(['abort', 'close', 'closeAll'])('cancels a pending install prompt on %s', async (way) => {
    const sent: any[] = []
    const channel = new SharedSessionChannel((frame) => sent.push(frame))
    const controller = new AbortController()
    const request = channel.run('owner', () => channel.request('skill-install', {}, controller.signal))
    const rejected = expect(request).rejects.toBeDefined()
    if (way === 'abort') controller.abort()
    else if (way === 'close') channel.closeSession('owner')
    else channel.closeAll()
    await rejected
    expect(sent[1]).toMatchObject({
      sessionKey: 'owner',
      method: 'skill-install-abort',
      params: { requestId: sent[0].requestId },
    })
    expect(
      channel.settle({ kind: 'reply', sessionKey: 'owner', requestId: sent[0].requestId, result: {} }),
    ).toBe(false)
  })
  it.each(['abort', 'close', 'closeAll'])('cancels a pending plugin prompt on %s', async (way) => {
    const sent: any[] = []
    const channel = new SharedSessionChannel((frame) => sent.push(frame))
    const controller = new AbortController()
    const request = channel.run('owner', () => channel.request('plugin-manage', {}, controller.signal))
    const rejected = expect(request).rejects.toBeDefined()
    if (way === 'abort') controller.abort()
    else if (way === 'close') channel.closeSession('owner')
    else channel.closeAll()
    await rejected
    expect(sent[1]).toMatchObject({
      sessionKey: 'owner',
      method: 'plugin-manage-abort',
      params: { requestId: sent[0].requestId },
    })
    expect(
      channel.settle({ kind: 'reply', sessionKey: 'owner', requestId: sent[0].requestId, result: {} }),
    ).toBe(false)
  })
  it.each(['abort', 'deadline', 'close', 'closeAll'])(
    'withdraws a permission offer on %s and ignores late allow',
    async (way) => {
      const sent: any[] = []
      const channel = new SharedSessionChannel((frame) => sent.push(frame))
      const controller = new AbortController()
      const pending = channel.run('owner', () => channel.ask({} as never, { signal: controller.signal }))
      const result =
        way === 'abort'
          ? expect(pending).resolves.toEqual({ verdict: 'cancelled', reason: 'stopped' })
          : way === 'deadline'
            ? expect(pending).resolves.toEqual({ verdict: 'unavailable', reason: 'deadline' })
            : expect(pending).rejects.toBeDefined()
      if (way === 'abort') controller.abort()
      else if (way === 'deadline') controller.abort('deadline')
      else if (way === 'close') channel.closeSession('owner')
      else channel.closeAll()
      await result
      expect(sent[1]).toMatchObject({
        sessionKey: 'owner',
        method: 'permission-abort',
        params: { requestId: sent[0].requestId, reason: way === 'deadline' ? 'deadline' : 'stopped' },
      })
      expect(
        channel.settle({
          kind: 'reply',
          sessionKey: 'owner',
          requestId: sent[0].requestId,
          result: 'allowed-once',
        }),
      ).toBe(false)
    },
  )
  it('routes screenshot reads to their owning session and rejects a different session reply', async () => {
    const sent: Array<{ requestId: string; sessionKey: string; method: string }> = []
    const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
    const read = channel.run('image-owner', () =>
      channel.request(
        'artifact-media-read',
        { lane: 'main', nodeSeq: 21, sha256: 'a'.repeat(64) },
        new AbortController().signal,
      ),
    )
    expect(sent[0]).toMatchObject({ sessionKey: 'image-owner', method: 'artifact-media-read' })
    const requestId = sent[0]?.requestId ?? ''
    expect(() => channel.settle({ kind: 'reply', requestId, sessionKey: 'other', result: {} })).toThrow(
      'session mismatch',
    )
    channel.settle({ kind: 'reply', requestId, sessionKey: 'image-owner', result: { ok: true } })
    await expect(read).resolves.toEqual({ ok: true })
  })
  it('attributes overlapping approval requests and rejects a cross-session reply', async () => {
    const sent: Array<{ requestId: string; sessionKey: string }> = []
    const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
    const signal = new AbortController().signal
    const request = {} as never
    const a = channel.run('a', () => channel.ask(request, { signal }))
    const b = channel.run('b', () => channel.ask(request, { signal }))
    expect(sent.map(({ sessionKey }) => sessionKey)).toEqual(['a', 'b'])

    expect(() =>
      channel.settle({
        kind: 'reply',
        requestId: sent[0]?.requestId ?? '',
        sessionKey: 'b',
        result: 'allowed-once',
      } satisfies SessionReplyFrame),
    ).toThrow('session mismatch')
    channel.settle({
      kind: 'reply',
      requestId: sent[0]?.requestId ?? '',
      sessionKey: 'a',
      result: 'allowed-once',
    })
    channel.settle({
      kind: 'reply',
      requestId: sent[1]?.requestId ?? '',
      sessionKey: 'b',
      result: 'rejected',
    })
    await expect(a).resolves.toBe('allowed-once')
    await expect(b).resolves.toBe('rejected')
  })

  it('fails closed when a Host callback has no session context', () => {
    const channel = new SharedSessionChannel(() => undefined)
    expect(() => channel.currentSessionKey()).toThrow('no session context')
  })

  it('owns approval and notice requests in one session-scoped registry', async () => {
    const sent: Array<{ requestId: string; sessionKey: string; method: string }> = []
    const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
    const signal = new AbortController().signal
    const approval = channel.run('a', () => channel.ask({} as never, { signal }))
    const notice = channel.run('a', () => channel.request('notice', { message: 'a' }, signal))
    const other = channel.run('b', () => channel.request('notice', { message: 'b' }, signal))

    expect(sent.map(({ sessionKey, method }) => ({ sessionKey, method }))).toEqual([
      { sessionKey: 'a', method: 'permission' },
      { sessionKey: 'a', method: 'notice' },
      { sessionKey: 'b', method: 'notice' },
    ])
    channel.closeSession('a')
    await expect(approval).rejects.toThrow('session closed')
    await expect(notice).rejects.toThrow('session closed')

    const otherFrame = sent[2]
    expect(
      channel.settle({
        kind: 'reply',
        requestId: otherFrame?.requestId ?? '',
        sessionKey: 'b',
        result: 'ok',
      }),
    ).toBe(true)
    await expect(other).resolves.toBe('ok')
  })
})

it('stamps session policy outside tool params and persists automatic decision evidence before returning', async () => {
  const sent: unknown[] = []
  const evidence: unknown[] = []
  const context = {
    sessionKey: 's',
    sessionId: 'fixture-backend',
    epoch: 0,
    policy: 'full-access',
    actor: { id: 'owner', org: 'local', role: 'owner', deptPath: [], attrs: {} },
  }
  const channel = new SharedSessionChannel((frame) => sent.push(frame), {
    context: () => context,
    record: async (_key, rows) => {
      evidence.push(...rows)
    },
  })
  const waiting = channel.run('s', () =>
    channel.request(
      'plugin-manage',
      { permissionContext: { policy: 'forged' } },
      new AbortController().signal,
    ),
  )
  expect(sent[0]).toMatchObject({
    permissionContext: context,
    params: { permissionContext: { policy: 'forged' } },
  })
  channel.settle({
    kind: 'reply',
    sessionKey: 's',
    requestId: 'w1',
    result: {
      value: 'published',
      __aghPermissionEvidence: [{ reason: 'full-access' }],
    },
  })
  expect(await waiting).toBe('published')
  expect(evidence).toEqual([{ reason: 'full-access' }])
  const failed = channel.run('s', () => channel.request('plugin-manage', {}, new AbortController().signal))
  channel.settle({
    kind: 'reply',
    sessionKey: 's',
    requestId: 'w2',
    error: { code: 'E_REQUEST', message: 'fixture' },
    permissionEvidence: [{ reason: 'full-access', failed: true }],
  })
  await expect(failed).rejects.toMatchObject({ code: 'E_REQUEST' })
  expect(evidence).toContainEqual({ reason: 'full-access', failed: true })
})

it('retains the revocation handshake after a background submission settles, until the session releases', async () => {
  const context = {
    sessionKey: 'owner',
    sessionId: 'instance',
    epoch: 0,
    policy: 'full-access',
    actor: { id: 'local', org: 'local', role: 'owner', deptPath: [], attrs: {} },
  }
  let revoke: (() => Promise<void>) | undefined
  const sent: Array<{ method: string; requestId: string }> = []
  const channel = new SharedSessionChannel(
    (raw) => {
      const frame = raw as { method: string; requestId: string }
      sent.push(frame)
      if (frame.method === 'permission-revoke')
        queueMicrotask(() =>
          channel.settle({ kind: 'reply', sessionKey: 'owner', requestId: frame.requestId, result: null }),
        )
    },
    {
      context: () => context,
      record: async () => undefined,
      beforeChange: (_key, listener) => {
        revoke = listener
        return () => {
          revoke = undefined
        }
      },
    },
  )
  const submitted = channel.run('owner', () =>
    channel.request('skill-install', {}, new AbortController().signal),
  )
  channel.settle({
    kind: 'reply',
    sessionKey: 'owner',
    requestId: sent[0]!.requestId,
    result: { state: 'submitted' },
  })
  expect(await submitted).toEqual({ state: 'submitted' })
  expect(channel.hasPending('owner')).toBe(false)
  if (!revoke) throw new Error('Missing revocation subscription')
  await revoke()
  expect(sent.at(-1)).toMatchObject({
    method: 'permission-revoke',
    params: { sessionId: 'instance', epoch: 0 },
  })
  channel.releaseSession('owner')
  expect(revoke).toBeUndefined()
  channel.closeAll()
})

it('rejects new authority requests immediately after worker transport closure', async () => {
  const channel = new SharedSessionChannel(() => {
    throw new Error('must not send')
  })
  channel.closeAll()
  await expect(
    channel.run('closed', () => channel.request('permission-revoke', {}, new AbortController().signal)),
  ).rejects.toThrow('worker channel closed')
})

it.each(['reply', 'remote-error', 'abort', 'close', 'closeAll', 'send-error'])(
  'joins only the authenticated original readonly OTLP authorization on %s',
  async (way) => {
    const sent: Array<{ requestId: string; sessionKey: string; method: string; params: unknown }> = []
    const channel = new SharedSessionChannel((frame) => {
      sent.push(frame as (typeof sent)[number])
      if (way === 'send-error') throw Error('transport lost')
    })
    const abort = new AbortController()
    const execution = channel.run('root', () =>
      channel.observerAuthorization({ descriptor, scopeId: '4'.repeat(64) }, abort.signal),
    )
    let drained = false
    void execution.drained.then(() => {
      drained = true
    })
    expect(sent[0]).toMatchObject({
      method: 'observer',
      params: { operation: 'otlp.authorize', input: { descriptor } },
    })
    const reply = {
      kind: 'reply' as const,
      sessionKey: 'root',
      requestId: sent[0]!.requestId,
      ...(way === 'remote-error'
        ? { error: { code: 'E_AUTH', message: 'denied' } }
        : { result: 'credential' }),
    }
    expect(() => channel.settle({ ...reply, sessionKey: 'foreign' })).toThrow('session mismatch')
    if (way === 'abort') abort.abort(Error('cancelled'))
    else if (way === 'close') channel.closeSession('root')
    else if (way === 'closeAll') channel.closeAll()
    else if (way === 'reply' || way === 'remote-error') channel.settle(reply)
    if (way === 'reply') await expect(execution.result).resolves.toBe('credential')
    else await expect(execution.result).rejects.toBeDefined()
    await Promise.resolve()
    expect(drained).toBe(way === 'reply' || way === 'remote-error')
    if (way === 'abort' || way === 'send-error') {
      expect(channel.hasPending('root')).toBe(true)
      expect(channel.settle(reply)).toBe(true)
      await execution.drained
      expect(drained).toBe(true)
    } else if (way === 'close' || way === 'closeAll') {
      expect(channel.settle(reply)).toBe(false)
      expect(drained).toBe(false)
    }
  },
)

it('refuses malformed authorization input and retains bounded unknown records without retry credit', async () => {
  const sent: Array<{ requestId: string }> = []
  const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
  const input = { descriptor, scopeId: '4'.repeat(64) },
    signal = new AbortController().signal
  expect(() =>
    channel.run('root', () =>
      channel.observerAuthorization({ ...input, operation: 'other' } as never, signal),
    ),
  ).toThrow()
  expect(() => channel.run('foreign', () => channel.observerAuthorization(input, signal))).toThrow()
  const held: Array<{ result: Promise<unknown>; drained: Promise<void> }> = []
  for (let count = 0; count < 512; count++) {
    try {
      held.push(channel.run('root', () => channel.observerAuthorization(input, signal)))
    } catch {
      break
    }
  }
  expect(held.length).toBeGreaterThan(0)
  expect(held.length).toBeLessThanOrEqual(512)
  channel.closeSession('root')
  await Promise.all(held.map((item) => item.result.catch(() => undefined)))
  expect(() => channel.run('root', () => channel.observerAuthorization(input, signal))).toThrow('Retained')
  for (const frame of sent)
    expect(
      channel.settle({ kind: 'reply', sessionKey: 'root', requestId: frame.requestId, result: null }),
    ).toBe(false)
})

it.each(['reply', 'reply-v2', 'reply-v2-legacy', 'reply-v2-extra', 'abort', 'send-error', 'close'] as const)(
  'joins only the original private recovery callback on %s',
  async (way) => {
    const sent: Array<{ requestId: string; sessionKey: string; method: string; params: unknown }> = []
    const channel = new SharedSessionChannel((frame) => {
      sent.push(frame as (typeof sent)[number])
      if (way === 'send-error') throw Error('lost recovery reply')
    })
    const abort = new AbortController()
    const request = way.startsWith('reply-v2') ? { version: 2 as const } : {}
    const execution = channel.run('root', () => channel.observerRecovery('anchor', request, abort.signal))
    const anchor = {
      ...(way.startsWith('reply-v2') && way !== 'reply-v2-legacy'
        ? {
            version: 2,
            bindingDigest: 'a'.repeat(64),
            originSeal: null,
            ...(way === 'reply-v2-extra' ? { extra: true } : {}),
          }
        : { version: 1 }),
      continuityId: '00000000-0000-0000-0000-000000000000',
      streamId: 'local',
      seq: 1,
      policyRevision: 0,
      integrityDigest: 'a'.repeat(64),
      preparedDigest: 'b'.repeat(64),
      anchorDigest: 'c'.repeat(64),
    }
    const first = sent[0]
    if (!first) throw Error('expected private callback')
    expect(first).toMatchObject({
      method: 'observer',
      params: { operation: 'continuity.anchor', input: request },
    })
    const reply = { kind: 'reply' as const, sessionKey: 'root', requestId: first.requestId, result: anchor }
    let drained = false
    void execution.drained.then(() => {
      drained = true
    })
    expect(() => channel.settle({ ...reply, sessionKey: 'foreign' })).toThrow('session mismatch')
    if (way === 'abort') abort.abort(Error('cancel recovery'))
    else if (way === 'close') channel.closeSession('root')
    else if (way.startsWith('reply')) channel.settle(reply)
    if (way === 'reply' || way === 'reply-v2') await expect(execution.result).resolves.toEqual(anchor)
    else await expect(execution.result).rejects.toBeDefined()
    await Promise.resolve()
    expect(drained).toBe(way.startsWith('reply'))
    if (way === 'abort' || way === 'send-error') {
      expect(() =>
        channel.run('root', () => channel.observerRecovery('anchor', {}, new AbortController().signal)),
      ).toThrow('Retained')
      expect(channel.hasPending('root')).toBe(true)
      channel.settle(reply)
      await execution.drained
      expect(drained).toBe(true)
    } else if (way === 'close') {
      expect(channel.settle(reply)).toBe(false)
      expect(drained).toBe(false)
    }
  },
)

it('charges nonempty recovery input before dispatch alongside retained authorization work', async () => {
  const sent: Array<{ requestId: string; sessionKey: string; params: { operation: string } }> = []
  const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
  const signal = new AbortController().signal
  const held: Array<{ result: Promise<unknown>; drained: Promise<void> }> = []
  // Each valid authorization costs70286; thirteen leave134858 of the shared1MiB.
  // Fixed recovery overhead134144 fits, but the actual V2 input below does not.
  const input = { descriptor: { ...descriptor, logicalTurnId: 't'.repeat(512) }, scopeId: '4'.repeat(64) }
  const witness = {
    version: 2,
    seq: 1,
    policyRevision: 0,
    integrityDigest: 'a'.repeat(64),
    anchorDigest: 'b'.repeat(64),
    originSeal: {
      version: 1,
      producerIncarnation: 'a'.repeat(64),
      sessionId: 'r'.repeat(512),
      lane: 'main',
      streamId: 's'.repeat(128),
      continuityId: '00000000-0000-0000-0000-000000000000',
      bindingDigest: 'b'.repeat(64),
      coveredSeq: 1,
      integrityDigest: 'c'.repeat(64),
      policyRevision: 0,
      mac: 'd'.repeat(64),
    },
  }
  try {
    for (let index = 0; index < 13; index++)
      held.push(channel.run('root', () => channel.observerAuthorization(input, signal)))
    expect(sent).toHaveLength(13)
    expect(() => channel.run('recovery', () => channel.observerRecovery('witness', witness, signal))).toThrow(
      'Retained',
    )
    expect(sent).toHaveLength(13) // No dispatch or retained frame was admitted before charging input.
    const first = sent[0]
    if (!first) throw Error('missing original authorization')
    channel.settle({ kind: 'reply', sessionKey: first.sessionKey, requestId: first.requestId, result: null })
    await held[0]?.drained
    const abort = new AbortController()
    const recovery = channel.run('recovery', () => channel.observerRecovery('witness', witness, abort.signal))
    held.push(recovery)
    const rejected = expect(recovery.result).rejects.toThrow('cancel original recovery')
    abort.abort(Error('cancel original recovery'))
    await rejected
    let drained = false
    void recovery.drained.then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    expect(() => channel.run('recovery', () => channel.observerRecovery('witness', witness, signal))).toThrow(
      'Retained',
    )
  } finally {
    for (const frame of sent)
      channel.settle({
        kind: 'reply',
        sessionKey: frame.sessionKey,
        requestId: frame.requestId,
        result: frame.params.operation === 'continuity.repair-witness' ? undefined : null,
      })
    await Promise.all(
      held.map(async (execution) => {
        await execution.result.catch(() => undefined)
        await execution.drained
      }),
    )
  }
})

it('reads automatic-title eligibility in the bound session after foreground context has gone', async () => {
  const sent: Array<{ sessionKey: string; requestId: string; method: string; params: unknown }> = []
  const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
  const policy = autoTitlePolicy(channel, (key) => key === 'title-owner').autoTitleEligible
  if (!policy) throw new Error('automatic-title policy unavailable')
  await expect(policy('missing')).resolves.toBe(false)
  expect(sent).toHaveLength(0)
  const pending = channel.run('different-foreground', () => policy('title-owner'))
  expect(sent[0]).toMatchObject({ sessionKey: 'title-owner', method: 'auto-title-eligible', params: {} })
  const requestId = sent[0]?.requestId ?? ''
  expect(() => channel.settle({ kind: 'reply', requestId, sessionKey: 'other', result: true })).toThrow(
    'session mismatch',
  )
  channel.settle({ kind: 'reply', requestId, sessionKey: 'title-owner', result: true })
  await expect(pending).resolves.toBe(true)
  channel.closeAll()
  await expect(policy('title-owner')).resolves.toBe(false)
})

it.each([false, 'true', {}, null])('denies title updates for a non-true owner result %j', async (result) => {
  const sent: Array<{ sessionKey: string; requestId: string }> = []
  const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
  const policy = autoTitlePolicy(channel, () => true).autoTitleEligible
  if (!policy) throw new Error('automatic-title policy unavailable')
  const pending = policy('title-owner')
  channel.settle({ kind: 'reply', sessionKey: 'title-owner', requestId: sent[0]?.requestId ?? '', result })
  await expect(pending).resolves.toBe(false)
  channel.closeAll()
})

it('withdraws a pending title-policy read on real lifecycle cancellation', async () => {
  const sent: Array<{ sessionKey: string; requestId: string }> = []
  const channel = new SharedSessionChannel((frame) => sent.push(frame as (typeof sent)[number]))
  const policy = autoTitlePolicy(channel, () => true).autoTitleEligible
  if (!policy) throw new Error('automatic-title policy unavailable')
  const controller = new AbortController()
  const pending = policy('title-owner', controller.signal)
  controller.abort()
  await expect(pending).resolves.toBe(false)
  expect(
    channel.settle({
      kind: 'reply',
      sessionKey: 'title-owner',
      requestId: sent[0]?.requestId ?? '',
      result: true,
    }),
  ).toBe(false)
  channel.closeAll()
})
