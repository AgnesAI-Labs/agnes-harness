import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HistoryReadAuthorizer, VerifiedAuthSnapshot } from '@agnes/core-common/context-pipeline'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { type Provider, type RequestBody, sha256Hex } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { bindChildLifecycle, revokeChildLifecycle } from '../src/child/lifecycle.js'
import { prepareInferenceRequest } from '../src/execution/turn/inference.js'
import { type ContextPorts, freezeContextHistory } from '../src/request/context-history.js'
import { bindPreparedWire, bindWire, invalidateContext } from '../src/request/context-send.js'
import { toProviderRequest } from '../src/request/to-provider.js'
import { calibrationFingerprint } from '../src/step/calibrate.js'
import { contextConfigHash } from '../src/step/context-writer.js'
import { FailureReceipts } from '../src/step/run-failure.js'
import type { SessionImpl } from '../src/step/session.js'
import { fakeProvider, offlinePricing, textTurn } from './helpers/fake-provider.js'
import { actor, openSession } from './helpers/open-session.js'

const sessions: SessionImpl[] = []
const stores: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const s of sessions.splice(0).reverse()) await s.close()
  for (const close of stores.splice(0)) await close()
})
const resolveSnapshot: NonNullable<ContextPorts['resolveAuthSnapshot']> = async ({
  session,
  incarnation,
  lane,
  purpose,
}) => ({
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
})

async function countedSession(
  authorize: HistoryReadAuthorizer['authorize'] = () => ({ allow: true, authEpoch: 'allowed' }),
  tree = false,
) {
  const dir = mkdtempSync(join(tmpdir(), 'agh-v2-count-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  stores.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const fake = fakeProvider([textTurn('done')])
  const counted: RequestBody[] = []
  const provider: Provider = {
    models: () => [
      {
        id: 'm',
        route: 'default',
        name: 'offline',
        api: 'openai-completions',
        baseUrl: 'https://test.invalid',
        input: ['text', 'image'],
        reasoning: false,
        contextWindow: 8192,
        maxTokens: 128,
        cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
        toolCallFormats: ['native'],
        thinkingReplay: 'native',
        contract_id: null,
      },
    ],
    localBounds: (wire) => ({
      inputTokens: Infinity,
      requestBytes: Infinity,
      outputTokens: wire.sampling?.maxTokens ?? null,
    }),
    physicalSendGate: true,
    async *infer(wire, options) {
      const check = await options.beforePhysicalSend!({
        attemptId: 'offline',
        pricing: provider.catalogPricing!(wire.route, wire.model)!,
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
        outputTokens: wire.sampling?.maxTokens ?? null,
      })
      check?.()
      options.onPhysicalDispatch?.()
      yield* fake.infer(wire, options)
    },
    async count(wire) {
      counted.push(wire)
      return { source: 'provider', tokens: 17, boundHash: wire.derivedHash }
    },
  }
  provider.catalogPricing = offlinePricing(provider)
  const contextPipeline = {
    assembly: 'layered',
    results: 'typed',
    summary: 'structured-sync',
    refs: 'scoped-v1',
  } as const
  const preset = presetDefaults()
  preset.budget = { ...preset.budget, preflight: 'count' }
  preset.model = { ...preset.model, id: { primary: 'm' } }
  if (tree) preset.treeBudgetCredits = 100
  const open = async () => {
    const { session } = await openSession({
      provider,
      preset,
      clock: Date.now,
      historyAuthorizer: { authorize },
      resolveAuthSnapshot: resolveSnapshot,
      tracked: {
        storage,
        contextPipeline,
        contextStart: [
          {
            type: 'session/start',
            actor,
            origin: 'system',
            trust: 'trusted',
            data: {
              key: 'k',
              contextPipeline,
              agnesVersion: 'test',
              resolvedProfileHash: null,
              preset: null,
            },
          },
        ],
      },
    })
    sessions.push(session)
    return session
  }
  return { s: await open(), open, counted, fake }
}

it.each(['text', 'image', 'tree'])(
  'persists the count of the admitted v2 %s request across reopen',
  async (kind) => {
    const { s, open, counted, fake } = await countedSession(undefined, kind === 'tree')
    await s.enqueue('next-turn', {
      actor,
      content:
        kind === 'image'
          ? [
              {
                type: 'image',
                mimeType: 'image/png',
                data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAADUlEQVR4nGNgGAXIAAABEAABoJMRpQAAAABJRU5ErkJggg==',
              },
            ]
          : [{ type: 'text', text: 'hello' }],
    })
    const turn = await s.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(counted).toHaveLength(1)
    expect(turn.reason).toBe('completed')
    expect(fake.requests).toEqual(counted)
    const [wire] = counted
    if (kind === 'image') expect(JSON.stringify(wire!.messages)).toContain('image/png')
    if (kind === 'tree') expect(wire!.sampling?.maxTokens).toBe(128)
    const anchor = {
      lastPreflight: { source: 'count', tokens: 17, boundHash: calibrationFingerprint(s, wire!) },
    }
    expect(s.latest('budget.state')).toMatchObject(anchor)
    await s.close()
    expect((await open()).latest('budget.state')).toMatchObject(anchor)
  },
)

it.each(['approval', 'retention'])(
  'checks visible receipt %s dependencies at prepare, count and physical send',
  async (source) => {
    let revoked = false
    const restricted = {
      origin: { session: 'restricted', incarnation: 'external', lane: 'main' },
      requiredSeq: 3,
    }
    const { s, counted, fake } = await countedSession((_ctx, deps) =>
      revoked && deps.some((dep) => dep.origin.session === restricted.origin.session)
        ? { allow: false }
        : { allow: true, authEpoch: 'frozen' },
    )
    const receipt = s.ev(
      'tool/result',
      {
        toolUseId: 'call',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        authz: { decisionId: 'ok' },
        enforcement: { level: 'full', scope: [] },
      },
      { id: s.d.ids.ulid() },
    )
    const span = {
      block: 0,
      byteBounds: [0, 2] as const,
      spanSha: sha256Hex('ok'),
      deps: source === 'approval' ? [restricted] : [],
    }
    const retention = s.ev(
      'x/core/tool-retention',
      {
        sourceEventId: receipt.id,
        sourceOffset: -1,
        decision: 'inline',
        archiveState: 'absent',
        archiveEvidenceIndex: null,
        viewComplete: true,
        spanComplete: true,
        captureComplete: true,
        stamp: {
          policy: { volatility: 'immutable', rereadCost: 'cheap' },
          observedAt: new Date().toISOString(),
          sourceVersion: null,
          sourceKey: null,
          refresh: null,
          archive: null,
          evidence: [{ block: 0, bytes: [0, 2], spanSha: span.spanSha }],
          deps: [restricted],
        },
      },
      { ignorable: true },
    )
    const cut = s.lastSeq
    const log = s.d.log
    await log.append(
      [
        s.ev('turn/start', { turn: 1, trigger: 'prompt' }),
        s.ev('step/start', { turn: 1, step: 1 }),
        s.ev('assistant/message', { content: [], stopReason: 'tool_use' }, { origin: 'model' }),
        s.ev('tool/call', { toolUseId: 'call', name: 'read', args: {}, ordinal: 0 }),
        receipt,
        ...(source === 'retention' ? [retention] : []),
        s.ev('step/end', { turn: 1, step: 1 }),
        s.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
      ],
      {
        contextAuthority: createContextAppendAuthority(
          log,
          new Map([[receipt.id!, { effectId: 'effect', evidence: [span] }]]),
        ),
      },
    )
    expect(s.surface().some((n) => n.event.id === receipt.id)).toBe(true)
    expect((await freezeContextHistory(s, cut))!.deps).not.toContainEqual(restricted)
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'continue' }] })
    await s.step()
    const history = (await freezeContextHistory(s))!
    expect(history.deps).toContainEqual(restricted)
    const prepared = await prepareInferenceRequest(s)
    if ('phase' in prepared) throw new Error('primary request preparation failed')
    const wire = toProviderRequest(prepared.request, {
      sessionKey: s.key,
      derivedHash: prepared.header.derived_hash,
    })
    expect(wire.messages.some((m) => m.role === 'tool_result')).toBe(true)
    let refused = 0
    for (const i of [1, 2])
      bindPreparedWire(wire, prepared, () => {
        if (refused === i) throw new Error('refused by binding ' + i)
      })
    for (refused of [1, 2]) {
      const stream = s.d.provider.infer(wire, { signal: new AbortController().signal, toolNames: [] })
      await expect(stream[Symbol.asyncIterator]().next()).rejects.toThrow('refused by binding ' + refused)
    }
    refused = 0
    const attempt = { attemptId: 'one', route: wire.route, model: wire.model, sentHash: wire.derivedHash }
    const dispatch = await history.beforeSend(attempt)
    revoked = true
    await expect(s.d.provider.count!(wire, { signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'E_ENVELOPE',
    })
    expect(() => dispatch?.()).toThrow()
    await expect(history.beforeSend({ ...attempt, attemptId: 'retry' })).rejects.toMatchObject({
      code: 'E_ENVELOPE',
    })
    await expect(freezeContextHistory(s)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
    expect((await s.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe('error')
    expect(fake.calls).toBe(0)
    expect(counted).toHaveLength(0)
  },
)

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
    resolveAuthSnapshot: async (scope) => {
      onSnapshot?.()
      return resolveSnapshot(scope)
    },
  })
  sessions.push(s)
  let body: RequestBody = {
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
  body = { ...body }
  await bind()
  body.route = 'substituted'
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  body.route = 'actual'
  allowed = false
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  allowed = true
  body = { ...body }
  await bind()
  onSnapshot = () => {
    epoch = 'next'
  }
  await expect(count(body, options)).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  onSnapshot = undefined
  body = { ...body }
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
  body = { ...body }
  const inFlight = count(await bind(), options)
  const counting = await started
  invalidateContext(s.envelopeCache)
  expect(counting.aborted).toBe(true)
  finish()
  await expect(inFlight).rejects.toMatchObject({ code: 'E_ENVELOPE' })
  delete transport.count
  body = { ...body }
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
