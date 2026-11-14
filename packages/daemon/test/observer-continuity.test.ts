import { copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createObserverContinuity } from '../src/supervisor/observer-continuity.js'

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
    managedRoots: [home],
    location: async () => ({ home, profile: 'synthetic', persistence }),
    head: async () => head,
    integrityAt: async () => 'a'.repeat(64),
  })
  try {
    await continuity.enroll('s', 'stream', signal)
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
