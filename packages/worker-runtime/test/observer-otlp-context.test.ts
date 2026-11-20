import { expect, it } from 'vitest'
import { createWorkerOtlpContexts } from '../src/observer-otlp-context.js'

import { descriptor } from './fixtures/observer-otlp.js'

const hash = (digit: string) => digit.repeat(64)

function fixture(
  prepare: () => Promise<void> = async () => {},
  authorize: () => Promise<void> = async () => {},
) {
  let current = true,
    resolve!: () => void
  const drained = new Promise<void>((done) => {
    resolve = done
  })
  const host = {}
  const lane = createWorkerOtlpContexts({
    prepare: async () => {
      await prepare()
      return { current: () => true, signal: new AbortController().signal }
    },
    workerGeneration: 1,
    hostIncarnation: hash('3'),
    host: () => host,
    current: () => current,
    authorize,
    contentAllowed: () => Promise.resolve(true),
  })
  const frame = (sequence: number, operation = 'install', scopeId = hash('4')) => ({
    version: 1,
    ownerGeneration: 'owner-1',
    workerGeneration: 1,
    hostIncarnation: hash('3'),
    sequence,
    nonce: hash('5'),
    scopeId,
    operation,
    ...(operation === 'install' ? { descriptor } : {}),
  })
  return {
    lane,
    frame,
    drained,
    resolve,
    deny: () => {
      current = false
    },
  }
}
it.each(['before-retire', 'after-retire'] as const)(
  'installs one immutable local scope and joins original auth plus original seal drain arriving %s',
  async (arrival) => {
    const { setImmediate: yieldControl } = await import('node:timers/promises')
    let releaseAuth!: () => void, enteredAuth!: () => void
    const authEntered = new Promise<void>((resolve) => {
      enteredAuth = resolve
    })
    const originalAuth = new Promise<void>((resolve) => {
      releaseAuth = resolve
    })
    const t = fixture(undefined, () => {
        enteredAuth()
        return originalAuth
      }),
      install = t.frame(1)
    const ack = await t.lane.control(install)
    expect(await t.lane.control(install)).toEqual(ack)
    const first = t.lane.context(hash('4'), 'root')!
    expect(t.lane.context(hash('4'), 'root')!.scope).toBe(first.scope)
    expect(first.scope.beforeSend()).toBe(true)
    expect(first.scope.contentAllowed!()).toBe(false)
    const authorization = first.scope.authorizeSend(new AbortController().signal).then(
      () => 'authorized',
      () => 'refused',
    )
    await authEntered
    try {
      if (arrival === 'before-retire') t.lane.finish(first.scope, t.drained)
      await t.lane.control(t.frame(2, arrival === 'before-retire' ? 'seal' : 'fence'))
      expect(t.lane.context(hash('4'), 'root')).toBeUndefined()
      expect(first.scope.beforeSend()).toBe(arrival === 'before-retire')
      let retired = false
      const retiring = t.lane.control(t.frame(3, 'retire')).then(() => {
        retired = true
      })
      await yieldControl()
      expect(retired).toBe(false)
      expect(t.lane.health().records).toBe(1)
      if (arrival === 'after-retire') {
        t.lane.finish({ ...first.scope }, Promise.resolve())
        t.lane.finish(first.scope)
        await yieldControl()
        expect(retired).toBe(false)
        t.lane.finish(first.scope, t.drained)
        await yieldControl()
        expect(retired).toBe(false)
      }
      if (arrival === 'after-retire') {
        releaseAuth()
        await authorization
        await yieldControl()
        expect(retired).toBe(false)
        expect(t.lane.health().records).toBe(1)
      }
      t.resolve()
      await t.drained
      if (arrival === 'before-retire') {
        await yieldControl()
        expect(retired).toBe(false)
        expect(t.lane.health().records).toBe(1)
        releaseAuth()
        await authorization
      }
      expect(
        await Promise.race([retiring.then(() => 'retired'), yieldControl().then(() => 'retained')]),
      ).toBe('retired')
      expect(first.scope.beforeSend()).toBe(false)
      expect(t.lane.health().records).toBe(0)
      expect(t.lane.context(hash('4'), 'root')).toBeUndefined()
    } finally {
      t.resolve()
      releaseAuth()
      await authorization
    }
  },
)
it.each(['gap', 'conflict', 'host'] as const)(
  'fences old local closures on %s and never replays positive work',
  async (kind) => {
    const t = fixture()
    await t.lane.control(t.frame(1))
    const scope = t.lane.context(hash('4'), 'root')!.scope
    const bad =
      kind === 'gap'
        ? t.frame(3, 'seal')
        : kind === 'conflict'
          ? { ...t.frame(1), nonce: hash('6') }
          : { ...t.frame(2, 'seal'), hostIncarnation: hash('7') }
    await expect(t.lane.control(bad)).rejects.toThrow('observerOtlpControlRefused')
    expect(scope.beforeSend()).toBe(false)
    await expect(scope.authorizeSend(new AbortController().signal)).rejects.toThrow()
    expect(t.lane.health().records).toBe(1)
  },
)
it('retains missing drain capacity and permits a priority fence while retirement is held', async () => {
  const t = fixture()
  await t.lane.control(t.frame(1))
  const scope = t.lane.context(hash('4'), 'root')!.scope
  t.lane.finish(scope)
  await t.lane.control(t.frame(2, 'seal'))
  let retired = false
  void t.lane.control(t.frame(3, 'retire')).then(() => {
    retired = true
  })
  await t.lane.control(t.frame(4, 'fence'))
  expect(scope.signal.aborted).toBe(true)
  expect(retired).toBe(false)
  expect(t.lane.health().records).toBe(1)
})

it('admits exact authenticated job pages once, keeps the SAME scope, and refuses foreign or replayed cursors', async () => {
  const { createWorkerOtlpPages } = await import('../src/observer-otlp-pages.js')
  const t = fixture()
  await t.lane.control(t.frame(1))
  const job = {
    jobId: hash('6'),
    completion: 'revision' as const,
    scopeId: hash('4'),
    sourceCut: 20,
    sourceSeq: 20,
    projectionGeneration: 'projection-1',
    changeDigest: hash('7'),
    sourceProof: { throughSeq: 30, integrityDigest: hash('8') },
  }
  const page = {
    sourceSeq: 20,
    completion: 'revision' as const,
    cut: {
      streamId: descriptor.grant.streamId,
      turnId: descriptor.logicalTurnId,
      sourceCut: 20,
      turnStartSeq: 10,
      rulesDigest: descriptor.grant.rulesDigest,
    },
    projectionGeneration: 'projection-1',
    destinationId: descriptor.grant.destinationId,
    sourceProof: job.sourceProof,
    page: { entries: [] },
    revision: { sourceSeq: 20, changeDigest: job.changeDigest, mode: 'replacement' as const },
  }
  const lane = createWorkerOtlpPages(t.lane, async (_id, input) => {
    expect(input).toMatchObject({ scopeId: job.scopeId, jobId: job.jobId, ordinal: 0, sourceCut: 20 })
    return structuredClone(page)
  })
  expect(await lane.page('root', { sourceCut: 20, limit: 64 }, new AbortController().signal)).toBeUndefined()
  await lane.run('root', [job], async () => {
    const first = await lane.page('root', { sourceCut: 20, limit: 64 }, new AbortController().signal)
    expect(first?.context.scope).toBe(t.lane.context(hash('4'), 'root')!.scope)
    expect(first?.sourceProof.throughSeq).toBe(30)
    expect(
      await lane.page('other', { sourceCut: 20, limit: 64 }, new AbortController().signal),
    ).toBeUndefined()
    expect(
      await lane.page('root', { sourceCut: 20, limit: 64 }, new AbortController().signal),
    ).toBeUndefined()
  })
  await expect(lane.run('root', [job], async () => {})).rejects.toThrow('observerOtlpPageRefused')
})

it.each(['guard dead', 'guard dies mid-page', 'failed execution', 'live replay', 'never exposed'] as const)(
  'N-2 refuses a job of a scope that serves no further page with the one closed code and fences it (%s)',
  async (mode) => {
    const { setImmediate: yieldControl } = await import('node:timers/promises')
    const { createWorkerOtlpPages } = await import('../src/observer-otlp-pages.js')
    const t = fixture()
    await t.lane.control(t.frame(1))
    const job = (sourceSeq: number) => ({
      jobId: sourceSeq.toString(16).padStart(64, '0'),
      scopeId: hash('4'),
      sourceCut: sourceSeq,
      sourceSeq,
      projectionGeneration: 'projection-1',
      changeDigest: hash('7'),
      sourceProof: { throughSeq: 30, integrityDigest: hash('8') },
    })
    const lane = createWorkerOtlpPages(t.lane, async (_id, input) => ({
      sourceSeq: input.sourceSeq,
      cut: {
        streamId: descriptor.grant.streamId,
        turnId: descriptor.logicalTurnId,
        sourceCut: input.sourceCut,
        turnStartSeq: 10,
        rulesDigest: descriptor.grant.rulesDigest,
      },
      projectionGeneration: 'projection-1',
      destinationId: descriptor.grant.destinationId,
      sourceProof: input.sourceProof,
      page: { entries: [] },
    }))
    const signal = new AbortController().signal,
      record = () => t.lane.context(hash('4'), 'root')
    // An earlier job hands the scope to the Host, unless the scope is never exposed.
    const live = mode === 'never exposed' ? undefined : record()?.scope
    if (live)
      await lane.run('root', [job(20)], async () => {
        await lane.page('root', { sourceCut: 20, limit: 64 }, signal)
      })
    if (mode === 'guard dead' || mode === 'never exposed') t.deny()
    const refused = await lane
      .run('root', [job(mode === 'live replay' ? 20 : 21)], async () => {
        if (mode === 'guard dies mid-page') t.deny()
        if (mode === 'failed execution') throw Object.assign(Error('synthetic Host text'), { code: 'E_HOST' })
        await lane.page('root', { sourceCut: 21, limit: 64 }, signal)
      })
      .then(
        () => undefined,
        (error: unknown) => error as { code?: unknown; message?: unknown },
      )
    if (mode === 'live replay') {
      // A live scope's own protocol refusal is not this verdict, and the scope stays live.
      expect(refused).toMatchObject({ message: 'observerOtlpPageRefused' })
      expect(refused?.code).toBeUndefined()
      expect(record()?.scope).toBe(live)
      return
    }
    expect(refused).toMatchObject({ code: 'E_OBSERVER_SCOPE_DEAD', message: 'observerOtlpScopeDead' })
    // The verdict is final: the record is fenced and never serves a page again.
    expect(record()).toBeUndefined()
    if (live) expect(live.signal.aborted).toBe(true)
    let retired = false
    const retiring = t.lane.control(t.frame(2, 'retire')).then(() => {
      retired = true
    })
    await yieldControl()
    if (live) {
      // A scope the Host held still joins its original provider drain before retirement.
      expect(retired).toBe(false)
      t.lane.finish(live, Promise.resolve())
    }
    await retiring
    expect(t.lane.health()).toEqual({ records: 0, bytes: 0 })
  },
)

it('refuses a second scope for the SAME live immutable turn tuple', async () => {
  const t = fixture()
  await t.lane.control(t.frame(1))
  await expect(t.lane.control(t.frame(2, 'install', hash('8')))).rejects.toThrow('observerOtlpControlRefused')
})

it.each([
  ['child scope', { parentSessionId: 'parent', childIncarnation: hash('9') }, true],
  ['extra key', { parentSessionId: 'parent', childIncarnation: hash('9'), creationId: 'x' }, false],
  ['short incarnation', { parentSessionId: 'parent', childIncarnation: 'abc' }, false],
  ['self parent', { parentSessionId: descriptor.sessionId, childIncarnation: hash('9') }, false],
  ['null', null, false],
] as const)(
  'A6 installs a scope with an optional closed child binding only (%s)',
  async (_name, child, ok) => {
    const t = fixture()
    const install = t.lane.control({ ...t.frame(1), descriptor: { ...descriptor, child } })
    if (ok) await expect(install).resolves.toBeDefined()
    else await expect(install).rejects.toThrow('observerOtlpControlRefused')
  },
)

it('reclaims more than 512 sequential scope incarnations only after their original drain', async () => {
  const t = fixture()
  for (let turn = 1; turn <= 513; turn++) {
    const scopeId = turn.toString(16).padStart(64, '0'),
      sequence = (turn - 1) * 3
    await t.lane.control({
      ...t.frame(sequence + 1, 'install', scopeId),
      descriptor: { ...descriptor, logicalTurnId: `turn-${turn}` },
    })
    const scope = t.lane.context(scopeId, 'root')!.scope
    t.lane.finish(scope, Promise.resolve())
    await t.lane.control(t.frame(sequence + 2, 'seal', scopeId))
    await t.lane.control(t.frame(sequence + 3, 'retire', scopeId))
    expect(scope.beforeSend()).toBe(false)
  }
  expect(t.lane.health()).toEqual({ records: 0, bytes: 0 })
})

it.each([undefined, 'parked', 'completed', 'filtered', 'forged', 'cut-mismatch', 'untrusted'] as const)(
  'accepts a turn completion marker only with original terminal source evidence (%s)',
  async (mode) => {
    const { createWorkerOtlpPages } = await import('../src/observer-otlp-pages.js')
    const t = fixture()
    await t.lane.control(t.frame(1))
    const job = {
      jobId: hash('6'),
      scopeId: hash('4'),
      sourceCut: 20,
      sourceSeq: 20,
      projectionGeneration: 'projection-1',
      changeDigest: hash('7'),
      completion: 'turn-end' as const,
      sourceProof: { throughSeq: 30, integrityDigest: hash('8') },
    }
    const lane = createWorkerOtlpPages(t.lane, async () => ({
      sourceSeq: 20,
      cut: {
        streamId: descriptor.grant.streamId,
        turnId: descriptor.logicalTurnId,
        turnStartSeq: 10,
        sourceCut: 20,
        rulesDigest: descriptor.grant.rulesDigest,
      },
      projectionGeneration: descriptor.projectionGeneration,
      sourceProof: job.sourceProof,
      destinationId: descriptor.grant.destinationId,
      completion: 'turn-end',
      page: { entries: [] },
    }))
    const evidence = mode
      ? [
          {
            seq: mode === 'cut-mismatch' ? 21 : 20,
            type: 'turn/end',
            origin: 'system',
            trust: mode === 'untrusted' ? 'untrusted' : 'trusted',
            data:
              mode === 'filtered'
                ? { reason: 'completed', memoryContentOmitted: true }
                : mode === 'forged'
                  ? { reason: 'completed', memoryContentOmitted: true, forged: true }
                  : { reason: mode === 'parked' ? 'parked' : 'completed', lastAssistantSeq: null },
          },
        ]
      : []
    const result = lane.run(
      'root',
      [job],
      async () => {
        await lane.page('root', { sourceCut: 20, limit: 64 }, new AbortController().signal)
        return 'ok'
      },
      evidence as never,
    )
    if (mode === 'completed' || mode === 'filtered') expect(await result).toBe('ok')
    else await expect(result).rejects.toThrow('observerOtlpPageRefused')
  },
)

it('never publishes a held original provider prepare after an acknowledged priority fence', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const t = fixture(() => held)
  const installing = t.lane.control(t.frame(1))
  const outcome = installing.then(
    () => 'published',
    () => 'refused',
  )
  try {
    expect(t.lane.context(hash('4'), 'root')).toBeUndefined()
    await t.lane.control(t.frame(2, 'fence'))
    release()
    expect(await outcome).toBe('refused')
    expect(t.lane.context(hash('4'), 'root')).toBeUndefined()
  } finally {
    release()
    await outcome
  }
})

it('N-2 refuses an install the Host binding fails with the closed code, and retires that never-active record at once', async () => {
  const t = fixture(async () => {
    throw Object.assign(Error('synthetic Host binding text'), { code: 'E_HOST' })
  })
  await expect(t.lane.control(t.frame(1))).rejects.toMatchObject({
    code: 'E_OBSERVER_SCOPE_DEAD',
    message: 'observerOtlpScopeDead',
  })
  expect(t.lane.context(hash('4'), 'root')).toBeUndefined()
  // No Host feed ever held it, so no original provider drain exists to wait for.
  await t.lane.control(t.frame(2, 'fence'))
  await t.lane.control(t.frame(3, 'retire'))
  expect(t.lane.health()).toEqual({ records: 0, bytes: 0 })
})

it('masks configured content when default grant/current proofs lack owning whole-family content permission', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { observabilityConfig, observabilityDestinationKey } = await import('@agnes/observability')
  const { jcs, sha256Hex } = await import('@agnes/protocol')
  const { selectedObservabilityPreview } = await import('@agnes/observability')
  const { createWorkerObserverRuntime } = await import('../src/observer-runtime.js')
  const home = await mkdtemp(join(tmpdir(), 'worker-otlp-content-')),
    previous = process.env.AGH_HOME
  let receivedScope: import('@agnes/observability/contract').ObservabilityExportScope | undefined
  let runtime: ReturnType<typeof createWorkerObserverRuntime> | undefined
  try {
    process.env.AGH_HOME = home
    await writeFile(
      join(home, 'observability.json'),
      JSON.stringify({ enabled: true, endpoint: 'http://collector.invalid', redaction: 'content' }),
      { mode: 0o600 },
    )
    const config = observabilityConfig(),
      value = {
        ...descriptor,
        destinationKey: observabilityDestinationKey(config),
        configurationDigest: sha256Hex(jcs(config)),
        contentDigest: sha256Hex(jcs({ redaction: config.redaction })),
      }
    const actor = { role: 'owner', id: 'owner' }
    value.grantActorDigest = sha256Hex(jcs(actor))
    value.grant = { ...value.grant, destinationId: value.destinationKey }
    let actorResolved = false,
      prepareFails = false
    const actorCredentials: unknown[] = []
    const sourceCut = 11,
      jobId = hash('8'),
      scopeId = hash('4'),
      proof = { throughSeq: 11, integrityDigest: hash('7') }
    const event = { type: 'user/message', seq: sourceCut, data: { text: 'must-not-be-export-preview' } }
    const host = {
      resolveActor: async (credential: unknown) => {
        actorResolved = true
        actorCredentials.push(credential)
        return actor
      },
      observerBackend: async (
        _id: string,
        operation: string,
        _input: unknown,
        signal: AbortSignal,
        originalScope?: unknown,
      ) => {
        if (operation === 'otlp.prepare.local') {
          if (prepareFails) throw Object.assign(Error('synthetic Host binding text'), { code: 'E_HOST' })
          expect(Object.isFrozen(originalScope)).toBe(true)
          expect((originalScope as { signal: AbortSignal }).signal).toBe(signal)
          receivedScope = originalScope as typeof receivedScope
          return {
            configuration: {
              configurationDigest: value.configurationDigest,
              contentDigest: value.contentDigest,
              destinationKey: value.destinationKey,
              revision: 1,
            },
            guard: { signal: new AbortController().signal, current: () => true },
          }
        }
        if (operation !== 'deliver') throw Error('unexpected source operation')
        const page = await runtime!.observer.canonicalExport!('root', { sourceCut, limit: 64 }, signal)
        expect(page?.context.scope).toBe(receivedScope)
        expect(page?.context.scope.beforeSend()).toBe(true)
        expect(page?.context.scope.contentAllowed?.()).toBe(false)
        return selectedObservabilityPreview(event as never, page!.context.scope.contentAllowed!() === true)
      },
    }
    const page = {
      sourceSeq: sourceCut,
      cut: {
        streamId: value.grant.streamId,
        turnId: value.logicalTurnId,
        turnStartSeq: 10,
        sourceCut,
        rulesDigest: value.grant.rulesDigest,
      },
      projectionGeneration: value.projectionGeneration,
      sourceProof: proof,
      destinationId: value.grant.destinationId,
      page: { entries: [] },
    }
    const { SharedSessionChannel } = await import('../src/shared-session-channel.js')
    const authFrames: Array<{ requestId: string; sessionKey: string }> = []
    let authFrame: { requestId: string; sessionKey: string } | undefined,
      authEntered!: () => void,
      automatic = false
    const authorizing = new Promise<void>((resolve) => {
      authEntered = resolve
    })
    const channel = new SharedSessionChannel((raw) => {
      const request = raw as { requestId: string; sessionKey: string; params: { operation: string } }
      if (request.params.operation === 'otlp.page') {
        queueMicrotask(() => channel.settle({ ...request, kind: 'reply', result: page }))
      } else if (request.params.operation === 'otlp.authorize') {
        authFrame = request
        authFrames.push(request)
        authEntered()
        if (automatic)
          queueMicrotask(() => channel.settle({ ...request, kind: 'reply', result: 'current-owner' }))
      } else throw Error('unexpected authority operation')
    })
    runtime = createWorkerObserverRuntime(channel, () => host as never, undefined, 1)
    const frame = (method: string, params: object) =>
      new Promise<Record<string, unknown>>((resolve) => {
        expect(
          runtime!.observerBackend.cancelFrame(
            { kind: 'command', method, params, requestId: 'synthetic' } as never,
            (result) => resolve(result as Record<string, unknown>),
          ),
        ).toBe(true)
      })
    const policy = await frame('observer.policy', {
      version: 1,
      ownerGeneration: 'owner-1',
      workerGeneration: 1,
      nonce: hash('5'),
      sequence: 1,
      policyNamespaceId: value.policyNamespaceId,
      policyRevision: 1,
      channels: ['otlp'],
    })
    const hostIncarnation = (policy.result as { hostIncarnation: string }).hostIncarnation
    const installed = await frame('observer.otlp.context', {
      version: 1,
      ownerGeneration: 'owner-1',
      workerGeneration: 1,
      hostIncarnation,
      sequence: 1,
      nonce: hash('5'),
      scopeId,
      operation: 'install',
      descriptor: value,
    })
    expect(installed.error).toBeUndefined()
    const result = await runtime.observerBackend.command('observer.backend', {
      id: 'root',
      operation: 'deliver',
      runId: 'original',
      input: {
        events: [event],
        otlpJobs: [
          {
            jobId,
            scopeId,
            sourceCut,
            sourceSeq: sourceCut,
            changeDigest: hash('7'),
            projectionGeneration: value.projectionGeneration,
            sourceProof: proof,
          },
        ],
      },
    })
    expect(JSON.stringify(result)).not.toContain('must-not-be-export-preview')
    const one = receivedScope!.authorizeSend!(new AbortController().signal)
    const two = receivedScope!.authorizeSend!(new AbortController().signal)
    await authorizing
    await Promise.resolve()
    await expect(receivedScope!.authorizeSend!(new AbortController().signal)).rejects.toThrow('Retained')
    expect(authFrames).toHaveLength(2)
    channel.settle({ kind: 'reply', ...authFrames[0]!, result: 'first-owner' })
    channel.settle({ kind: 'reply', ...authFrames[1]!, result: 'second-owner' })
    await Promise.all([one, two])
    expect(actorCredentials).toEqual(['first-owner', 'second-owner'])
    actorResolved = false
    const cancel = new AbortController()
    let settled = false
    const authorization = receivedScope!.authorizeSend!(cancel.signal)
    const rejected = expect(authorization)
      .rejects.toBeDefined()
      .then(() => {
        settled = true
      })
    await Promise.resolve()
    cancel.abort(Error('cancelled after original dispatch'))
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(actorResolved).toBe(false)
    channel.settle({ kind: 'reply', ...authFrame!, result: 'current-owner' })
    await rejected
    expect(actorResolved).toBe(false)
    automatic = true
    await receivedScope!.authorizeSend!(new AbortController().signal)
    expect(actorResolved).toBe(true)
    // N-2: an install the Host binding refuses crosses the link as the one closed code, never Host text.
    prepareFails = true
    const refused = await frame('observer.otlp.context', {
      version: 1,
      ownerGeneration: 'owner-1',
      workerGeneration: 1,
      hostIncarnation,
      sequence: 2,
      nonce: hash('6'),
      scopeId: hash('9'),
      operation: 'install',
      descriptor: { ...value, logicalTurnId: hash('a') },
    })
    expect(refused.error).toEqual({ code: 'E_OBSERVER_SCOPE_DEAD', message: 'Worker operation failed.' })
    channel.closeAll()
  } finally {
    await runtime?.observerBackend.close()
    if (previous === undefined) delete process.env.AGH_HOME
    else process.env.AGH_HOME = previous
    await rm(home, { recursive: true, force: true })
  }
})

it.each(['logical-turn', 'source-proof', 'generation', 'completion'] as const)(
  'refuses a terminal page with mismatched authenticated %s binding',
  async (mode) => {
    const { createWorkerOtlpPages } = await import('../src/observer-otlp-pages.js')
    const t = fixture()
    await t.lane.control(t.frame(1))
    const job = {
      jobId: hash('6'),
      scopeId: hash('4'),
      sourceCut: 20,
      sourceSeq: 20,
      projectionGeneration: 'projection-1',
      changeDigest: hash('7'),
      completion: 'turn-end' as const,
      sourceProof: { throughSeq: 30, integrityDigest: hash('8') },
    }
    const page = {
      sourceSeq: 20,
      cut: {
        streamId: descriptor.grant.streamId,
        turnId: mode === 'logical-turn' ? hash('f') : descriptor.logicalTurnId,
        turnStartSeq: 10,
        sourceCut: 20,
        rulesDigest: descriptor.grant.rulesDigest,
      },
      projectionGeneration: mode === 'generation' ? 'foreign' : 'projection-1',
      sourceProof: mode === 'source-proof' ? { throughSeq: 30, integrityDigest: hash('f') } : job.sourceProof,
      destinationId: descriptor.grant.destinationId,
      completion: mode === 'completion' ? 'revision' : 'turn-end',
      page: { entries: [] },
    }
    const lane = createWorkerOtlpPages(t.lane, async () => page)
    const delivered: unknown[] = []
    await expect(
      lane.run(
        'root',
        [job],
        async () => {
          const result = await lane.page('root', { sourceCut: 20, limit: 64 }, new AbortController().signal)
          delivered.push(result)
        },
        [
          {
            seq: 20,
            type: 'turn/end',
            origin: 'system',
            trust: 'trusted',
            data: { reason: 'completed', memoryContentOmitted: true },
          },
        ] as never,
      ),
      // N-2: the execution ended without its page, so its scope is fenced with the closed verdict.
    ).rejects.toMatchObject({ code: 'E_OBSERVER_SCOPE_DEAD' })
    expect(delivered).toEqual([])
    expect(t.lane.context(hash('4'), 'root')).toBeUndefined()
  },
)

it('keeps one live original scope through more than 512 complete cut loops without retaining old lookups', async () => {
  const { createWorkerOtlpPages } = await import('../src/observer-otlp-pages.js')
  const { AsyncLocalStorage } = await import('node:async_hooks')
  const t = fixture()
  await t.lane.control(t.frame(1))
  const scope = t.lane.context(hash('4'), 'root')!.scope,
    seen: number[] = []
  let oldContext: ReturnType<typeof AsyncLocalStorage.snapshot> | undefined
  const job = (sourceCut: number) => ({
    jobId: sourceCut.toString(16).padStart(64, '0'),
    scopeId: hash('4'),
    sourceCut,
    sourceSeq: sourceCut,
    projectionGeneration: descriptor.projectionGeneration,
    changeDigest: hash('7'),
    sourceProof: { throughSeq: 1000, integrityDigest: hash('8') },
  })
  const pages = createWorkerOtlpPages(t.lane, async (_id, input) => ({
    sourceSeq: input.sourceSeq,
    cut: {
      streamId: descriptor.grant.streamId,
      turnId: descriptor.logicalTurnId,
      turnStartSeq: 10,
      sourceCut: input.sourceCut,
      rulesDigest: descriptor.grant.rulesDigest,
    },
    projectionGeneration: descriptor.projectionGeneration,
    sourceProof: input.sourceProof,
    destinationId: descriptor.grant.destinationId,
    page: { entries: [] },
    ...(input.completion ? { completion: input.completion } : {}),
  }))
  let releaseCallback!: () => void, callbackEntered!: () => void
  const heldCallback = new Promise<void>((resolve) => {
    releaseCallback = resolve
  })
  const entered = new Promise<void>((resolve) => {
    callbackEntered = resolve
  })
  const originalLoop = pages.run('root', [job(19)], async () => {
    await pages.page('root', { sourceCut: 19, limit: 64 }, new AbortController().signal)
    callbackEntered()
    await heldCallback
  })
  await entered
  try {
    expect(t.lane.health().records).toBe(2)
    await expect(pages.run('root', [job(20)], async () => {})).rejects.toThrow('observerOtlpPageRefused')
    expect(scope.beforeSend()).toBe(true)
  } finally {
    releaseCallback()
    await originalLoop
  }
  expect(t.lane.health().records).toBe(1)
  for (let seq = 20; seq < 533; seq++) {
    await pages.run('root', [job(seq)], async () => {
      oldContext ??= AsyncLocalStorage.snapshot()
      const value = await pages.page('root', { sourceCut: seq, limit: 64 }, new AbortController().signal)
      expect(value?.context.scope).toBe(scope)
      seen.push(seq)
    })
    expect(t.lane.health().records).toBe(1)
  }
  expect(seen).toEqual(Array.from({ length: 513 }, (_, index) => 20 + index))
  expect(
    await oldContext!(() => pages.page('root', { sourceCut: 20, limit: 64 }, new AbortController().signal)),
  ).toBeUndefined()
  await expect(pages.run('root', [job(20)], async () => {})).rejects.toThrow('observerOtlpPageRefused')
  const terminal = {
    ...job(533),
    sourceCut: 532,
    completion: 'turn-end' as const,
    sourceProof: { throughSeq: 1001, integrityDigest: hash('9') },
  }
  const evidence = [
    {
      seq: 533,
      type: 'turn/end',
      origin: 'system',
      trust: 'trusted',
      data: { reason: 'completed', memoryContentOmitted: true },
    },
  ]
  await expect(
    pages.run('root', [{ ...terminal, sourceSeq: 532 }], async () => {}, evidence as never),
  ).rejects.toThrow('observerOtlpPageRefused')
  await pages.run(
    'root',
    [terminal],
    async () => {
      const page = await pages.page('root', { sourceCut: 533, limit: 64 }, new AbortController().signal)
      expect(page?.cut.sourceCut).toBe(532)
      expect(page?.sourceSeq).toBe(533)
      expect(page?.context.scope).toBe(scope)
    },
    evidence as never,
  )
  t.lane.finish(scope, t.drained)
  await t.lane.control(t.frame(2, 'seal'))
  let retired = false
  const pending = t.lane.control(t.frame(3, 'retire')).then(() => {
    retired = true
  })
  await Promise.resolve()
  expect(retired).toBe(false)
  t.resolve()
  await pending
  expect(t.lane.health().records).toBe(0)
  expect(scope.beforeSend()).toBe(false)
})

it('bounds two distinct original authorizations, retains aborted tickets, and joins both before retirement', async () => {
  const originals: Array<() => void> = []
  const t = fixture(
    undefined,
    () =>
      new Promise<void>((resolve) => {
        originals.push(resolve)
      }),
  )
  await t.lane.control(t.frame(1))
  const scope = t.lane.context(hash('4'), 'root')!.scope,
    abort = new AbortController()
  const first = scope.authorizeSend!(abort.signal),
    second = scope.authorizeSend!(new AbortController().signal)
  const firstRejected = expect(first).rejects.toBeDefined()
  const secondRejected = expect(second).rejects.toBeDefined()
  expect(first).not.toBe(second)
  await Promise.resolve()
  expect(originals).toHaveLength(2)
  abort.abort()
  const third = scope.authorizeSend!(new AbortController().signal)
  void third.catch(() => undefined)
  await Promise.resolve()
  expect(originals).toHaveLength(2)
  await expect(third).rejects.toThrow('Retained')
  originals[0]!()
  await firstRejected
  const fresh = scope.authorizeSend!(new AbortController().signal)
  const freshRejected = expect(fresh).rejects.toBeDefined()
  await Promise.resolve()
  expect(originals).toHaveLength(3)
  t.lane.finish(scope, Promise.resolve())
  await t.lane.control(t.frame(2, 'seal'))
  let retired = false
  const retiring = t.lane.control(t.frame(3, 'retire')).then(() => {
    retired = true
  })
  await Promise.resolve()
  expect(retired).toBe(false)
  originals[1]!()
  await secondRejected
  expect(retired).toBe(false)
  originals[2]!()
  await freshRejected
  await retiring
  expect(t.lane.health()).toEqual({ records: 0, bytes: 0 })
})
