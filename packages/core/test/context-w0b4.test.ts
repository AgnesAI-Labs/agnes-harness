import type { VerifiedAuthSnapshot } from '@agnes/core-common/context-pipeline'
import type { Provider, RequestBody } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { bindChildLifecycle, revokeChildLifecycle } from '../src/child/lifecycle.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import { bindWire, invalidateContext } from '../src/request/context-send.js'
import { contextConfigHash } from '../src/step/context-writer.js'
import { FailureReceipts } from '../src/step/run-failure.js'
import type { SessionImpl } from '../src/step/session.js'
import { fakeProvider } from './helpers/fake-provider.js'
import { openSession } from './helpers/open-session.js'

const sessions: SessionImpl[] = []
afterEach(async () => {
  for (const s of sessions.splice(0).reverse()) await s.close()
})
it('counts the branded wire on its selected route only while the send authorization remains current', async () => {
  let epoch = 'a',
    allowed = true,
    describe = 'first'
  const received: RequestBody[] = []
  const transport: Provider = {
    ...fakeProvider([]),
    describeRoute: () => ({
      adapter: { id: 'test', version: null },
      api: 'test',
      endpointHost: 'test',
      routeDigest: describe,
    }),
    count: async (wire) => {
      received.push(wire)
      return wire.route === 'other'
        ? { source: 'unsupported' }
        : { source: 'provider', tokens: 7, boundHash: wire.derivedHash }
    },
  }
  let onSnapshot: (() => void) | undefined
  const { session: s } = await openSession({
    provider: transport,
    historyAuthorizer: { authorize: () => (allowed ? { allow: true, authEpoch: epoch } : { allow: false }) },
    resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => {
      onSnapshot?.()
      return {
        ctx: {
          principal: 'p',
          workspace: 'w',
          workspaceBindingHash: 'binding',
          viewSession: session,
          viewIncarnation: incarnation,
          lane,
          purpose,
        },
        snapshot: {} as VerifiedAuthSnapshot,
        current: () => true,
        deps: [],
      }
    },
  })
  sessions.push(s)
  const body: RequestBody = {
    kind: 'inference',
    sessionKey: s.key,
    slot: 'primary',
    route: 'actual',
    model: 'm',
    contractId: null,
    derivedHash: 'd'.repeat(64),
    system: 'approved bytes',
    messages: [],
    tools: [],
  }
  const options = { signal: new AbortController().signal }
  const count = s.d.provider.count!
  async function bind(wire = body) {
    bindWire(wire, await freezeContextHistory(s))
    return wire
  }
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  await expect(count(await bind(), options)).resolves.toMatchObject({
    tokens: 7,
    boundHash: body.derivedHash,
  })
  expect(received).toEqual([body])
  await expect(count(await bind({ ...body, route: 'other' }), options)).resolves.toEqual({
    source: 'unsupported',
  })
  describe = 'changed'
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  await bind()
  body.route = 'substituted'
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  body.route = 'actual'
  allowed = false
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  allowed = true
  await bind()
  onSnapshot = () => {
    epoch = 'next'
  }
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  onSnapshot = undefined
  await bind()
  invalidateContext(s.envelopeCache)
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  expect(received).toHaveLength(2)
  let observe!: (signal: AbortSignal) => void
  let finish!: () => void
  const started = new Promise<AbortSignal>((resolve) => {
    observe = resolve
  })
  const release = new Promise<void>((resolve) => {
    finish = resolve
  })
  transport.count = async (_wire, { signal }) => {
    observe(signal)
    await release
    return { source: 'provider', tokens: 1, boundHash: body.derivedHash }
  }
  const inFlight = count(await bind(), options)
  const counting = await started
  invalidateContext(s.envelopeCache)
  expect(counting.aborted).toBe(true)
  finish()
  await expect(inFlight).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  delete transport.count
  await expect(count(await bind(), options)).resolves.toEqual({ source: 'unsupported' })
})

it.each(['failure', 'parent'] as const)(
  'revokes a live writer and wakes waiters synchronously on %s abort',
  async (path) => {
    const provider = fakeProvider([])
    const { session: parent, storage } = await openSession({ provider, key: 'parent' })
    sessions.push(parent)
    let target = parent
    if (path === 'parent') {
      await storage.ensureRootScope('parent', 10000n)
      const admitted = await storage.createDelegatedChild({
        childKey: 'child',
        parentKey: 'parent',
        boundarySeq: 0,
        creationId: 'c',
        kind: 'spawn',
        rootTaskId: 'parent',
        runtimeOwnerSessionKey: 'parent',
        generationDepth: 1,
        generationLimit: 2,
        maxFanOut: 4,
        inputHash: 'f'.repeat(64),
        inputText: 'work',
        cwd: '/w',
        actorId: 'test',
        isolation: 'shared',
        workspaceId: 'w',
        treeCapMicro: 10000n,
        childCapMicro: null,
        writerRunId: 'child-run',
        fresh: true,
      })
      expect(admitted.status).toBe('created')
      target = (await openSession({ provider, storage, key: 'child', writerRunId: 'child-run' })).session
      sessions.push(target)
      await bindChildLifecycle(target, parent)
    }
    const s = target,
      revision = s.contextAbortRevision
    s.contextWriter.observeAuthority('epoch', () => true)
    const { ticket } = s.contextWriter.issue(
      { mode: 'async', language: 'en', required: [], maxSummaryTokens: 3 },
      {
        session: s.key,
        incarnation: '',
        lane: s.lane,
        baseUpto: s.lastSeq,
        range: { startSeq: 1, endSeq: 1 },
        baseGeneration: s.d.surface.replaceGeneration,
        writerEpoch: s.contextWriter.writerEpoch,
        sourceHash: 'hash',
        authEpoch: 'epoch',
        configHash: contextConfigHash(s),
        abortRevision: revision,
        admittedInputStamp: s.admittedInputStamp,
      },
      'job',
    )
    s.contextWriter.assertCurrent(ticket)
    const order: string[] = []
    const detach = s.onCancelled(() => {
      order.push('cancelled-' + s.contextAbortRevision)
      try {
        s.contextWriter.assertCurrent(ticket)
      } catch {
        order.push('revoked')
      }
    })
    s.ac.signal.addEventListener('abort', () => order.push('signal'))
    const drained =
      path === 'failure' ? new FailureReceipts().drain(s, false) : revokeChildLifecycle(parent, 'closed')
    expect(order).toEqual(['cancelled-' + (revision + 1), 'revoked', 'signal'])
    if (path === 'parent') expect(s.ac.signal.reason).toBe('closed')
    detach()
    await drained
  },
)
