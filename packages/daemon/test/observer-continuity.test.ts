import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createObserverContinuity } from '../src/supervisor/observer-continuity.js'
import { createOtlpControl } from '../src/supervisor/observer-otlp-control.js'
import { createOtlpRecordBudget } from '../src/supervisor/observer-otlp-progress.js'
import { admitObserverRecovery } from '../src/supervisor/observer-recovery-admission.js'
import { createObserverRequests } from '../src/supervisor/observer-requests.js'
import { createObserverSourceBudget } from '../src/supervisor/observer-source-budget.js'

it('charges original birth recovery frames before work and refuses the seventh maximum input', async () => {
  const controls = createOtlpControl(
    { businessWorker: () => ({ generation: 1, link: {} }) } as never,
    'birth-budget',
  )
  const budget = createOtlpRecordBudget()
  const input = { data: 'x'.repeat(16373) } // Exactly 16KiB JSON: 11-byte wrapper +16373.
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = 0
  const held: Promise<void>[] = []
  try {
    for (let index = 0; index < 6; index++)
      held.push(
        admitObserverRecovery(controls, budget, input, async () => {
          entered++
          await gate
        }),
      )
    while (entered < 6) await new Promise<void>((resolve) => setImmediate(resolve))
    expect(budget.health()).toEqual({ records: 6, bytes: 903168 })
    await expect(
      admitObserverRecovery(controls, budget, input, async () => {
        throw Error('must not enter overflow')
      }),
    ).rejects.toThrow('observerOtlpCapacity')
    expect(entered).toBe(6)
    await controls.priority(async () => {})
    expect(budget.health()).toEqual({ records: 6, bytes: 903168 })
  } finally {
    release()
    await Promise.all(held)
  }
  expect(budget.health()).toEqual({ records: 0, bytes: 0 })
})

const heldRecoveryCleanup = vi.hoisted(() => ({ run: undefined as (() => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (original) => {
  const actual = await original<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (String(args[0]).includes('.pending-')) await heldRecoveryCleanup.run?.()
      return actual.rm(...args)
    },
  }
})

it('retains restart identity, isolates copies, requires explicit restore, and detects rollback or unavailable witness', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-continuity-'))
  const signal = new AbortController().signal
  try {
    const registryRoot = join(root, 'registry'),
      homeA = join(root, 'a'),
      homeB = join(root, 'b')
    await mkdir(homeA)
    await mkdir(homeB)
    const dbA = join(homeA, 'ledger'),
      dbB = join(homeB, 'ledger')
    await writeFile(dbA, 'synthetic')
    await copyFile(dbA, dbB)
    let seq = 100,
      digest = 'a'.repeat(64),
      streamA = 'original',
      streamB = 'copy'
    const make = (home: string, persistence: string, registry = registryRoot) =>
      createObserverContinuity({
        root: registry,
        admitRecovery: async (_input, original) => original(),
        managedRoots: [home],
        location: async () => ({ home, profile: 'synthetic', persistence }),
        head: async () => ({
          seq,
          streamId: home === homeA ? streamA : streamB,
          policyRevision: 1,
          authoritySeq: Math.min(seq, 100),
          preparedIds: [],
        }),
        integrityAt: async () => digest,
      })
    const a = make(homeA, dbA),
      b = make(homeB, dbB)
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
    await a.enroll('s', streamA, signal)
    const anchor = await a.anchor?.('s', signal)
    expect(anchor).toMatchObject({
      version: 1,
      seq: 100,
      streamId: 'original',
      policyRevision: 1,
      integrityDigest: 'a'.repeat(64),
    })
    expect(anchor?.anchorDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(anchor?.preparedDigest).toMatch(/^[a-f0-9]{64}$/)
    const upgraded = a.executeRecovery?.('s', 'anchor', { version: 2 }, signal)
    if (!upgraded) throw Error('missing original V2 execution')
    try {
      expect(await upgraded.result).toMatchObject({
        version: 2,
        seq: 100,
        bindingDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        originSeal: null,
      })
    } finally {
      await upgraded.drained
    }

    expect(await make(homeA, dbA).inspect('s', signal)).toMatchObject({ state: 'continuous' })
    expect(await b.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
    await b.enroll('s', streamB, signal)
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    expect(await b.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    expect(await make(homeA, dbA, join(root, 'other-machine')).inspect('s', signal)).toMatchObject({
      state: 'continuationRequired',
    })
    seq = 99
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
    seq = 100
    digest = 'b'.repeat(64)
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
    streamA = 'restored'
    await a.enroll('s', streamA, signal)
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    await rename(dbA, `${dbA}.old`)
    await writeFile(dbA, 'replacement with the same logical prefix')
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
    streamA = 'replacement'
    await a.enroll('s', streamA, signal)
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    for (const file of await readdir(registryRoot)) {
      if (file === 'registry.json') continue
      const path = join(registryRoot, file)
      if (JSON.parse(await readFile(path, 'utf8')).streamId === streamA)
        await writeFile(path, 'unreadable-json')
    }
    expect(await a.inspect('s', signal)).toMatchObject({ state: 'continuityUnavailable' })
    const badRoot = join(root, 'bad')
    await writeFile(badRoot, 'not a directory')
    expect(await make(homeA, dbA, badRoot).inspect('s', signal)).toMatchObject({
      state: 'continuityUnavailable',
    })
    expect(await make(homeA, dbA, join(homeA, 'unsafe')).inspect('s', signal)).toMatchObject({
      state: 'continuityUnavailable',
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('composes real writer facts and witness publication across revoke, rules changes, restore and authority restart', async () => {
  const { createObserverAuthority } = await import('@agnes/host')
  const { createTestHost } = await import('@agnes/host/testkit')
  const { jcs, sha256Hex } = await import('@agnes/protocol')
  const root = await mkdtemp(join(tmpdir(), 'observer-composed-'))
  const home = join(root, 'home'),
    signal = new AbortController().signal
  const { host } = await createTestHost({ dataDir: home, disableSessionTitle: true })
  try {
    const session = await host.createSession({ key: 's', cwd: home, skipBackgroundWriters: true })
    const integrityAt = async (_id: string, seq: number) =>
      sha256Hex(jcs(await session.scan({ toSeq: seq, order: 'asc', limit: 64 })))
    const continuity = createObserverContinuity({
      root: join(root, 'witness'),
      managedRoots: [home],
      location: async () => ({ home, profile: 'synthetic', persistence: join(home, 'sessions.db') }),
      integrityAt,
      head: async () => {
        const rows = await session.scan({ order: 'asc', limit: 64 })
        const identity = rows.findLast((row) => row.type === 'x/observer/identity')
        const sensitive = new Set(
          ['identity', 'grant', 'revoke', 'prepared', 'receipt'].map((name) => `x/observer/${name}`),
        )
        return {
          seq: session.lastSeq,
          streamId: String((identity?.data as { streamId?: string })?.streamId ?? ''),
          policyRevision: rows.reduce(
            (maximum, row) =>
              row.type === 'x/observer/grant' || row.type === 'x/observer/revoke'
                ? Math.max(maximum, (row.data as { policyRevision: number }).policyRevision)
                : maximum,
            0,
          ),
          authoritySeq: rows.findLast((row) => sensitive.has(row.type))?.seq ?? 0,
          preparedIds: [],
        }
      },
    })
    const deps = {
      session: async () => session,
      authorize: async () => ({
        actor: session.d.actor,
        policy: {
          revision: 1,
          telemetryDisabled: false,
          destinations: [{ channel: 'usage' as const, destinationId: 'synthetic' }],
        },
      }),
      rules: (rulesVersion: string) => ({
        rulesVersion,
        schemaVersion: 1,
        canonicalizationVersion: 'jcs-utf8-lf-v1' as const,
        accountingVersion: 'v1',
        classificationVersion: 'v1',
        timingVersion: 'v1',
        redactionVersion: 'v1',
        toolCategories: [],
      }),
      continuity,
      source: {
        list: async () => ({ items: [] }),
        scan: async () => {
          throw new Error('synthetic source payloads are not requested by admission tests')
        },
        integrityAt,
        privacy: async () => ({ privateRoots: [home, join(root, 'witness')], memory: false }),
      },
      integrityAt,
      fenceRequests() {},
    }
    const authority = createObserverAuthority(deps)
    await authority.installRules('s', { rulesVersion: 'v1' }, signal)
    expect(await continuity.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    const activate = () =>
      authority.activate(
        's',
        { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
        signal,
      )
    const first = await activate()
    await authority.revoke('s', 'usage', 'synthetic', signal)
    expect(await continuity.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    const second = await activate()
    expect(second.streamId).toBe(first.streamId)
    expect(second.epoch).toBeGreaterThan(first.epoch)
    const installed = await authority.installRules('s', { rulesVersion: 'v2' }, signal)
    await authority.setRulesBoundary(
      's',
      { rulesDigest: installed.rulesDigest, expectedPolicyRevision: 1 },
      signal,
    )
    expect(await continuity.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    const third = await activate()
    expect(third.rulesDigest).toBe(installed.rulesDigest)
    const restored = await authority.enrollContinuation(
      's',
      { expectedPolicyRevision: 1, reason: 'restore' },
      signal,
    )
    expect(restored.streamId).not.toBe(first.streamId)
    await expect(authority.admitRequest('s', third, signal, () => 'sent')).rejects.toThrow()
    const fourth = await activate()
    expect(fourth.streamId).toBe(restored.streamId)
    expect(await createObserverAuthority(deps).admitRequest('s', fourth, signal, () => 'sent')).toBe('sent')
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses pairing an old source cut with a newer maximum and keeps full current witness checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-current-witness-'))
  const home = join(root, 'home'),
    signal = new AbortController().signal
  await mkdir(home)
  const persistence = join(home, 'sessions.db')
  await writeFile(persistence, 'synthetic')
  let head = { seq: 10, streamId: 'stream', policyRevision: 0, authoritySeq: 10, preparedIds: [] as string[] }
  const continuity = createObserverContinuity({
    root: join(root, 'outside'),
    admitRecovery: async (_input, original) => original(),
    managedRoots: [home],
    location: async () => ({ home, profile: 'synthetic', persistence }),
    head: async () => head,
    integrityAt: async () => 'a'.repeat(64),
  })
  try {
    await continuity.enroll('s', 'stream', signal)
    const anchor = await continuity.anchor?.('s', signal)
    if (!anchor || !continuity.executeRecovery) throw Error('missing original recovery execution')
    await expect(
      continuity.executeRecovery(
        's',
        'witness',
        {
          anchorDigest: anchor.anchorDigest,
          seq: head.seq,
          integrityDigest: 'a'.repeat(64),
          policyRevision: head.policyRevision,
        },
        signal,
      ).result,
    ).rejects.toThrow('observerRecoveryUnavailable')
    head = { ...head, seq: 11, policyRevision: 2 }
    await expect(
      continuity.witness('s', { seq: 10, policyRevision: 2, integrityDigest: 'a'.repeat(64) }, signal),
    ).rejects.toThrow('observerContinuityWitnessMismatch')
    await continuity.witness('s', { seq: 11, policyRevision: 2, integrityDigest: 'a'.repeat(64) }, signal)
    expect(await continuity.inspect('s', signal)).toMatchObject({ state: 'continuous' })
    head = { ...head, preparedIds: ['new-prepared'] }
    expect(await continuity.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
    head = { ...head, preparedIds: [], authoritySeq: 12, seq: 12 }
    expect(await continuity.inspect('s', signal)).toMatchObject({ state: 'continuationRequired' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each(['recovery', 'recovery-v2', 'normal-callback'] as const)(
  'keeps the same home ticket and bytes until daemon witness cleanup after its caller Worker exits (%s)',
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'observer-recovery-owned-'))
    const home = join(root, 'home'),
      registry = join(root, 'witness'),
      signal = new AbortController().signal
    await mkdir(home)
    const persistence = join(home, 'ledger')
    await writeFile(persistence, 'synthetic')
    let callerAlive = true,
      callerExit!: (value: boolean) => void
    const exited = new Promise<boolean>((resolve) => {
      callerExit = resolve
    })
    const worker = { generation: 1, link: {} }
    const controls = createOtlpControl(
      {
        businessWorker: () => (callerAlive ? worker : undefined),
        waitForGenerationExit: () => exited,
      } as never,
      'owner',
    )
    const budget = createOtlpRecordBudget()
    let seq = 1
    const continuity = createObserverContinuity({
      root: registry,
      managedRoots: [home],
      location: async () => ({ home, profile: 'synthetic', persistence }),
      head: async () => ({
        seq,
        streamId: 'local-only',
        policyRevision: 0,
        authoritySeq: seq,
        preparedIds: [],
      }),
      integrityAt: async () => 'a'.repeat(64),
      admitRecovery: (input, original) => admitObserverRecovery(controls, budget, input, original),
      verifyRecovery: async (_id, proof) => {
        if (proof.from.seq !== 1 || proof.target.seq !== seq) throw Error('source changed')
        return undefined
      },
    })
    await continuity.enroll('s', 'local-only', signal)
    const upgrade =
      kind === 'recovery-v2' ? continuity.executeRecovery?.('s', 'anchor', { version: 2 }, signal) : undefined
    let anchor = await continuity.anchor?.('s', signal)
    if (upgrade) {
      try {
        anchor = await upgrade.result
      } finally {
        await upgrade.drained
      }
    }
    const executeRecovery = continuity.executeRecovery
    if (!anchor || !executeRecovery) throw Error('expected original private producer')
    let entered!: () => void, release!: () => void
    const entering = new Promise<void>((resolve) => {
      entered = resolve
    })
    const cleanup = new Promise<void>((resolve) => {
      release = resolve
    })
    heldRecoveryCleanup.run = async () => {
      entered()
      await cleanup
    }
    seq = 2
    const abort = new AbortController()
    const sourceBudget = createObserverSourceBudget({
      owner: () => (callerAlive ? worker : undefined),
      acquireOwner: async () => worker,
    })
    const requests = createObserverRequests({
      state: { sessionOwnership: { resolve: () => ({ active: true }) } } as never,
      pool: { businessWorker: () => (callerAlive ? worker : undefined) } as never,
      signal,
      budget: sourceBudget,
      continuity,
      notify() {},
      fence() {},
    })
    const input = { seq, integrityDigest: 'a'.repeat(64), policyRevision: 0 }
    const normal =
      kind === 'normal-callback'
        ? sourceBudget.authority('s', abort.signal, () =>
            requests('s', { operation: 'continuity.witness', input }, abort.signal, worker),
          )
        : undefined
    const originSeal =
      anchor.version === 2
        ? {
            version: 1 as const,
            producerIncarnation: 'c'.repeat(64),
            sessionId: 's',
            lane: 'main',
            streamId: 'local-only',
            continuityId: anchor.continuityId,
            bindingDigest: anchor.bindingDigest,
            coveredSeq: seq,
            integrityDigest: input.integrityDigest,
            policyRevision: input.policyRevision,
            mac: 'd'.repeat(64),
          }
        : undefined // Trusted metadata fixture; only the Core producer owns the real MAC.
    const execution = normal
      ? {
          result: normal,
          drained: normal.then(
            () => undefined,
            () => undefined,
          ),
        }
      : executeRecovery(
          's',
          'witness',
          {
            ...input,
            anchorDigest: anchor.anchorDigest,
            ...(originSeal ? { version: 2 as const, originSeal } : {}),
          },
          abort.signal,
        )
    const rejected = expect(execution.result).rejects.toThrow('caller stopped')
    let drained = false
    void execution.drained.then(() => {
      drained = true
    })
    try {
      await entering
      abort.abort(Error('caller stopped'))
      if (kind !== 'normal-callback') await rejected
      callerAlive = false
      callerExit(true)
      for (let n = 0; n < 16; n++) await Promise.resolve()
      expect(drained).toBe(false)
      expect(controls.health().outstanding).toBe(1)
      expect(budget.health().records).toBe(1)
      if (kind === 'normal-callback') {
        let enteredNext = false
        const next = sourceBudget.acquire(signal).then((release) => {
          enteredNext = true
          release()
        })
        await Promise.resolve()
        await Promise.resolve()
        expect(enteredNext).toBe(false)
        void next
      }
      let unblock!: () => void
      const gate = new Promise<void>((resolve) => {
        unblock = resolve
      })
      const ordinary = Array.from({ length: 6 }, () => controls.operation(() => gate))
      try {
        await expect(controls.operation(async () => undefined)).rejects.toThrow('observerOtlpCapacity')
        await expect(controls.priority(async () => 'fence')).resolves.toBe('fence')
        expect(controls.health().outstanding).toBe(7)
      } finally {
        unblock()
        await Promise.all(ordinary)
      }
    } finally {
      heldRecoveryCleanup.run = undefined
      release()
      await execution.drained
      await rejected
      await continuity.anchor?.('s', signal) // Join the real serial tail even on the pre-fix RED path.
      try {
        if (originSeal) {
          const saved = executeRecovery('s', 'anchor', { version: 2 }, signal)
          try {
            expect(await saved.result).toMatchObject({ version: 2, seq, originSeal })
          } finally {
            await saved.drained
          }
          seq++
          await continuity.witness(
            's',
            { seq, integrityDigest: input.integrityDigest, policyRevision: input.policyRevision },
            signal,
          )
          const advanced = executeRecovery('s', 'anchor', { version: 2 }, signal)
          try {
            expect(await advanced.result).toMatchObject({ version: 2, seq, originSeal })
          } finally {
            await advanced.drained
          }
        }
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }
    expect(controls.health().outstanding).toBe(0)
    expect(budget.health().records).toBe(0)
  },
)
