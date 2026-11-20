import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ObserverReadPort, observerTurnAdmission } from '@agnes/observability/observer'
import { writeObserverPolicy } from '@agnes/observability/testkit'
import type { ObserverProjectionRules } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import {
  createObserverAuthority,
  type ObserverAuthorityDeps,
} from '../src/runtime/services/observer-authority.js'
import { createTestHost } from '../testkit/index.js'
import { privateTempRoot } from './fixtures/private-temp.js'

const signal = new AbortController().signal
const actor = { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} }
const rules: ObserverProjectionRules = {
  rulesVersion: 'v1',
  schemaVersion: 1,
  canonicalizationVersion: 'jcs-utf8-lf-v1',
  accountingVersion: 'v1',
  classificationVersion: 'v1',
  timingVersion: 'v1',
  redactionVersion: 'v1',
  toolCategories: [],
}
/**
 * The Observer is off by default: a case that records locally enables usage (channel 2) first. The
 * policy is read through canonical paths, so such a case uses a real (symlink-free) root.
 */
const enableLocalUsage = (root: string, privateRoot: string) =>
  writeObserverPolicy({
    home: root,
    profile: 'local-dev',
    persistence: join(root, 'sessions.db'),
    privateRoot,
    enabled: { usage: true },
  })
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
async function fixture(imported = false) {
  const root = await mkdtemp(join(tmpdir(), 'observer-authority-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const { host } = await createTestHost({ dataDir: root, disableSessionTitle: true })
  cleanups.push(() => host.close())
  const session = await host.createSession({
    key: 's',
    cwd: root,
    skipBackgroundWriters: true,
    ...(imported ? { imported: { source: 'agnes' as const, sourceId: 'synthetic', cwd: root } } : {}),
  })
  let permitted = true,
    revision = 1,
    disabled = false,
    failWitness = false
  let witnessHold: Promise<void> | undefined
  let stream: string | undefined
  const witnesses: { seq: number; policyRevision: number }[] = []
  const deps: ObserverAuthorityDeps = {
    session: async (id) => {
      if (id !== 's') throw new Error('owner required')
      return session
    },
    authorize: async (id) => {
      if (!permitted || id !== 's') throw new Error('owner required')
      return {
        actor,
        policy: {
          revision,
          destinations: [
            { channel: 'usage', destinationId: 'synthetic' },
            { channel: 'usage', destinationId: 'alternate' },
          ],
          telemetryDisabled: disabled,
        },
      }
    },
    rules: (version) =>
      version === 'v1' ? rules : version === 'v2' ? { ...rules, rulesVersion: 'v2' } : undefined,
    source: {
      list: async () => ({ items: [] }),
      scan: async () => {
        throw new Error('synthetic source payloads are not requested by admission tests')
      },
      integrityAt: async () => 'a'.repeat(64),
      privacy: async () => ({ privateRoots: [root], memory: false }),
    },
    continuity: {
      inspect: async () =>
        stream ? { state: 'continuous', continuityId: 'witness' } : { state: 'continuationRequired' },
      enroll: async (_id, value) => {
        stream = value
      },
      witness: async (_id, value) => {
        witnesses.push(value)
        await witnessHold
        if (failWitness) throw new Error('witness failed')
      },
    },
    integrityAt: async () => 'a'.repeat(64),
    fenceRequests: () => undefined,
  }
  const authority = createObserverAuthority(deps)
  const install = () => authority.installRules('s', { rulesVersion: 'v1' }, signal)
  const activate = () =>
    authority.activate(
      's',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: revision },
      signal,
    )
  return {
    host,
    session,
    deps,
    witnesses,
    authority,
    install,
    activate,
    permit: (value: boolean) => {
      permitted = value
    },
    policy: (value: number) => {
      revision = value
    },
    disable: (value: boolean) => {
      disabled = value
    },
    failWitness: () => {
      failWitness = true
    },
    holdWitness: (value: Promise<void>) => {
      witnessHold = value
    },
  }
}

it('installs immutable rules and assigns grant/upgrade/rebuild cuts on the owning writer', async () => {
  const f = await fixture()
  const installed = await f.install()
  const before = f.session.lastSeq
  const grant = await f.activate()
  expect(grant.grantCut).toBeGreaterThanOrEqual(before)
  expect(grant.rulesDigest).toBe(installed.rulesDigest)
  const next = await f.authority.installRules('s', { rulesVersion: 'v2' }, signal)
  const [boundary] = await Promise.all([
    f.authority.setRulesBoundary('s', { rulesDigest: next.rulesDigest, expectedPolicyRevision: 1 }, signal),
    f.session.locked(() => f.session.append([f.session.ev('x/test/race', {}, { ignorable: true })])),
  ])
  const [fact] = await f.session.scan({ fromSeq: boundary.seq, toSeq: boundary.seq, limit: 1 })
  expect(fact?.data).toEqual({ rulesDigest: next.rulesDigest, effectiveAfterSeq: boundary.seq - 1 })
  const rebuild = await f.authority.bindLocalRebuild('s', { rulesDigest: installed.rulesDigest }, signal)
  expect(rebuild).toMatchObject({ fromSeq: 1, toSeq: rebuild.seq - 1 })
  expect(await f.session.scan({ type: 'x/observer/grant', limit: 64 })).toHaveLength(1)
})

it('witnesses only committed source grant/revoke revisions across identity replacement', async () => {
  const f = await fixture()
  await f.install()
  expect(f.witnesses.at(-1)).toMatchObject({ seq: f.session.lastSeq, policyRevision: 0 })
  await f.activate()
  expect(f.witnesses.at(-1)).toMatchObject({ seq: f.session.lastSeq, policyRevision: 1 })
  f.policy(2)
  await f.authority.enrollContinuation('s', { expectedPolicyRevision: 2, reason: 'restore' }, signal)
  expect(f.witnesses.at(-1)).toMatchObject({ seq: f.session.lastSeq, policyRevision: 1 })
  await f.install()
  expect(f.witnesses.at(-1)?.policyRevision).toBe(1)
  await f.activate()
  expect(f.witnesses.at(-1)?.policyRevision).toBe(2)
  f.policy(3)
  await f.authority.revoke('s', 'usage', 'synthetic', signal)
  expect(f.witnesses.at(-1)).toMatchObject({ seq: f.session.lastSeq, policyRevision: 3 })
})

it('keeps an unchanged whole grant through unrelated policy CAS and fences an affected floor', async () => {
  const f = await fixture()
  const authorize = f.deps.authorize
  let floor = 1
  f.deps.authorize = async (...args) => {
    const current = await authorize(...args)
    return {
      ...current,
      policy: {
        ...current.policy,
        policyNamespaceId: 'a'.repeat(64),
        minimumGrantRevisionByChannel: { otlp: 1, usage: floor, trajectory: 1 },
      },
    }
  }
  await f.install()
  const grant = await f.activate()
  const retained = structuredClone(grant)
  f.policy(2)
  expect(await f.authority.admitRequest('s', grant, signal, () => 'sent')).toBe('sent')
  expect(grant).toEqual(retained)
  floor = 2
  await expect(f.authority.admitRequest('s', grant, signal, () => 'sent')).rejects.toThrow(
    'observerGrantInactive',
  )
  floor = 0
  f.deps.authorize = authorize
  await expect(f.authority.admitRequest('s', grant, signal, () => 'sent')).rejects.toThrow(
    'observerGrantInactive',
  )
})

it('refuses unknown rules, caller-owned authority fields, stale policy and child scope', async () => {
  const f = await fixture()
  await expect(f.authority.installRules('s', { rulesVersion: 'unknown' }, signal)).rejects.toThrow()
  await f.install()
  for (const extra of [{ actor }, { epoch: 1 }, { grantCut: 0 }, { seq: 1 }, { streamId: 'forged' }])
    await expect(
      f.authority.activate(
        's',
        { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1, ...extra },
        signal,
      ),
    ).rejects.toThrow()
  await expect(
    f.authority.setRulesBoundary('s', { rulesDigest: 'f'.repeat(64), expectedPolicyRevision: 1 }, signal),
  ).rejects.toThrow()
  await expect(
    f.authority.activate(
      'child',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
      signal,
    ),
  ).rejects.toThrow()
  f.policy(2)
  await expect(
    f.authority.activate(
      's',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
      signal,
    ),
  ).rejects.toThrow()
  f.permit(false)
  await expect(f.install()).rejects.toThrow()
})

it('never publishes a grant before durable witness, without blocking ordinary conversation', async () => {
  const f = await fixture()
  await f.install()
  let release!: () => void
  f.holdWitness(
    new Promise<void>((resolve) => {
      release = resolve
    }),
  )
  const granting = f.activate()
  // Wait for the committed grant, not a wall-clock timer.
  while (!(await f.session.scan({ type: 'x/observer/grant', limit: 1 })).length)
    await new Promise<void>((resolve) => setImmediate(resolve))
  await f.session.locked(() =>
    f.session.append([f.session.ev('x/test/conversation', {}, { ignorable: true })]),
  )
  f.failWitness()
  release()
  await expect(granting).rejects.toThrow('witness failed')
  const [row] = await f.session.scan({ type: 'x/observer/grant', limit: 1 })
  await expect(f.authority.admitRequest('s', row!.data as never, signal, () => 'sent')).rejects.toThrow()
})

it('fresh epochs fence revoke and environment disable, and receipt JSON is never authority', async () => {
  const f = await fixture()
  await f.install()
  const first = await f.activate()
  expect(await f.authority.admitRequest('s', first, signal, () => 'sent')).toBe('sent')
  await f.authority.revoke('s', 'usage', 'synthetic', signal)
  await expect(f.authority.admitRequest('s', first, signal, () => 'sent')).rejects.toThrow()
  const second = await f.activate()
  expect(second.epoch).toBeGreaterThan(first.epoch)
  expect(second.grantCut).toBeGreaterThan(first.grantCut)
  f.disable(true)
  await expect(f.authority.admitRequest('s', second, signal, () => 'sent')).rejects.toThrow()
  f.disable(false)
  await expect(f.authority.admitRequest('s', second, signal, () => 'sent')).rejects.toThrow()
  const third = await f.activate()
  expect(third.epoch).toBeGreaterThan(second.epoch)
  await expect(
    f.authority.acknowledge(
      's',
      {
        version: 'agh-observer-ingest/1',
        channel: 'usage',
        destinationId: third.destinationId,
        streamId: third.streamId,
        epoch: third.epoch,
        batchId: 'a'.repeat(64),
        durable: true,
        accepted: [],
      },
      signal,
    ),
  ).rejects.toThrow()
})

it('cancels while waiting for the writer and rechecks owner inside admission', async () => {
  const f = await fixture()
  await f.install()
  let release!: () => void
  const held = f.session.locked(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  const ac = new AbortController()
  const waiting = f.authority.activate(
    's',
    { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
    ac.signal,
  )
  ac.abort()
  await expect(waiting).rejects.toThrow()
  release()
  await held
  expect(await f.session.scan({ type: 'x/observer/grant', limit: 1 })).toEqual([])
})

it.each(['prepared', 'receipt'] as const)(
  'keeps %s commit failures unsendable and accepts only verifier-bound receipts',
  async (failure) => {
    const f = await fixture()
    await f.install()
    const grant = await f.activate()
    const manifest = {
      version: 'agh-observer-ingest/1' as const,
      channel: 'usage' as const,
      destinationId: grant.destinationId,
      streamId: grant.streamId,
      epoch: grant.epoch,
      batchId: 'a'.repeat(64),
      rulesDigest: grant.rulesDigest,
      firstPreparedAt: '2026-11-13T00:00:00.000Z',
      records: [{ recordId: 'b'.repeat(64), recordDigest: 'c'.repeat(64) }],
    }
    await expect(f.authority.prepare('s', manifest, signal)).rejects.toThrow('observerPreparedUnverified')
    f.deps.verifyPrepared = (_id, value) => JSON.stringify(value) === JSON.stringify(manifest)
    if (failure === 'prepared') {
      const original = f.session.append.bind(f.session)
      f.session.append = async (tx) => {
        if (tx.some((row) => row.type === 'x/observer/prepared')) throw new Error('commit failed')
        return original(tx)
      }
      await expect(f.authority.prepare('s', manifest, signal)).rejects.toThrow('commit failed')
      expect(await f.session.scan({ type: 'x/observer/prepared', limit: 1 })).toEqual([])
      await expect(f.authority.admitRequest('s', grant, signal, () => 'sent')).rejects.toThrow()
      return
    }
    const prepared = await f.authority.prepare('s', manifest, signal)
    expect(prepared.seq).toBeGreaterThan(grant.grantCut)
    const authorize = f.deps.authorize
    f.deps.authorize = async (...args) => {
      const current = await authorize(...args)
      return {
        ...current,
        policy: {
          ...current.policy,
          policyNamespaceId: 'a'.repeat(64),
          minimumGrantRevisionByChannel: { otlp: 2, usage: 1, trajectory: 1 },
        },
      }
    }
    f.policy(2)
    await f.session.locked(() => f.session.append([f.session.ev('x/test/later', {}, { ignorable: true })]))
    expect(await f.authority.prepare('s', manifest, signal)).toEqual(prepared)
    expect(f.witnesses.at(-1)).toMatchObject({ seq: f.session.lastSeq, policyRevision: 1 })
    const receipt = {
      version: manifest.version,
      channel: manifest.channel,
      destinationId: manifest.destinationId,
      streamId: manifest.streamId,
      epoch: manifest.epoch,
      batchId: manifest.batchId,
      durable: true as const,
      accepted: manifest.records,
    }
    await expect(f.authority.acknowledge('s', receipt, signal)).rejects.toThrow('observerReceiptUnverified')
    f.deps.verifyReceipt = (_id, value) => JSON.stringify(value) === JSON.stringify(receipt)
    const accepted = await f.authority.acknowledge('s', receipt, signal)
    expect((await f.session.scan({ fromSeq: accepted.seq, toSeq: accepted.seq, limit: 1 }))[0]?.data).toEqual(
      receipt,
    )
    const original = f.session.append.bind(f.session)
    f.session.append = async (tx) => {
      if (tx.some((row) => row.type === 'x/observer/receipt')) throw new Error('commit failed')
      return original(tx)
    }
    await expect(f.authority.acknowledge('s', receipt, signal)).rejects.toThrow('commit failed')
    expect(await f.session.scan({ type: 'x/observer/receipt', limit: 64 })).toHaveLength(1)
    await expect(f.authority.admitRequest('s', grant, signal, () => 'sent')).rejects.toThrow()
  },
)

it('serializes grant cuts with real turn admission and fences requests queued behind completed revocation', async () => {
  const f = await fixture()
  await f.install()
  await f.session.enqueue('next-turn', {
    content: [{ type: 'text', text: 'synthetic' }],
    actor,
    origin: 'principal',
    trust: 'trusted',
  } as never)
  const [grant] = await Promise.all([f.activate(), f.session.acceptInput()])
  const [start] = await f.session.scan({ type: 'turn/start', limit: 1 })
  expect(start).toBeDefined()
  const [grantRow] = await f.session.scan({ type: 'x/observer/grant', limit: 1 })
  expect(grant.grantCut).toBe(grantRow!.seq - 1)
  expect(start!.seq > grant.grantCut).toBe(start!.seq > grantRow!.seq)
  expect(
    observerTurnAdmission(await f.session.scan({ order: 'asc', limit: 64 }), grant, 'main', 1).eligible,
  ).toBe(start!.seq > grant.grantCut)
  let admitted = 0
  let release!: () => void
  const held = f.session.locked(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  const revoking = f.authority.revoke('s', 'usage', 'synthetic', signal)
  await new Promise<void>((resolve) => setImmediate(resolve))
  const requesting = f.authority.admitRequest('s', grant, signal, () => {
    admitted++
    return 'sent'
  })
  const refused = expect(requesting).rejects.toThrow()
  release()
  await held
  await revoking
  await refused
  expect(admitted).toBe(0)
})

it('rechecks owner after awaited source reads immediately before request admission', async () => {
  const f = await fixture()
  await f.install()
  const grant = await f.activate()
  let release!: () => void, reading!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const started = new Promise<void>((resolve) => {
    reading = resolve
  })
  const scan = f.session.scan.bind(f.session)
  f.session.scan = async (query) => {
    reading()
    await held
    return scan(query)
  }
  let admitted = 0
  const requesting = f.authority.admitRequest('s', grant, signal, () => {
    admitted++
    return 'sent'
  })
  await started
  f.permit(false)
  release()
  await expect(requesting).rejects.toThrow('owner required')
  expect(admitted).toBe(0)
})

it('destination changes and explicit import enrollment never transfer the previous grant', async () => {
  const f = await fixture()
  await f.install()
  const first = await f.activate()
  const alternate = await f.authority.activate(
    's',
    { channel: 'usage', destinationId: 'alternate', expectedPolicyRevision: 1 },
    signal,
  )
  expect(alternate.epoch).toBeGreaterThan(first.epoch)
  expect(alternate.grantCut).toBeGreaterThan(first.grantCut)
  await expect(f.authority.admitRequest('s', first, signal, () => 'sent')).rejects.toThrow()
  const imported = await fixture(true)
  await imported.install()
  expect(await imported.session.scan({ type: 'x/observer/identity', limit: 1 })).toEqual([])
  await expect(imported.activate()).rejects.toThrow('observerContinuationRequired')
  const enrolled = await imported.authority.enrollContinuation(
    's',
    { expectedPolicyRevision: 1, reason: 'import' },
    signal,
  )
  expect(await imported.session.scan({ type: 'x/observer/grant', limit: 1 })).toEqual([])
  const fresh = await imported.activate()
  expect(fresh.streamId).toBe(enrolled.streamId)
  expect(fresh.grantCut).toBeGreaterThan(enrolled.inheritedThrough)
})

it('does not hold turn admission while an already-started request awaits its response', async () => {
  const f = await fixture()
  await f.install()
  const grant = await f.activate()
  let started!: () => void, finish!: (value: string) => void
  const admitted = new Promise<void>((resolve) => {
    started = resolve
  })
  const response = new Promise<string>((resolve) => {
    finish = resolve
  })
  const request = f.authority.admitRequest('s', grant, signal, () => {
    started()
    return response
  })
  await admitted
  await f.authority.revoke('s', 'usage', 'synthetic', signal)
  finish('accepted-before-revoke')
  expect(await request).toBe('accepted-before-revoke')
  await expect(f.authority.admitRequest('s', grant, signal, () => 'sent')).rejects.toThrow()
})

it('refuses unavailable historical rule implementations and snapshots queued command inputs', async () => {
  const f = await fixture()
  await f.install()
  let release!: () => void
  const held = f.session.locked(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  await new Promise<void>((resolve) => setImmediate(resolve))
  const input = { channel: 'usage' as const, destinationId: 'synthetic', expectedPolicyRevision: 1 }
  const activating = f.authority.activate('s', input, signal)
  input.destinationId = 'alternate'
  release()
  await held
  const grant = await activating
  expect(grant.destinationId).toBe('synthetic')
  f.deps.rules = () => undefined
  await expect(f.activate()).rejects.toThrow('projectionRulesUnavailable')
})

it('never transfers an active grant to a changed fitted owner', async () => {
  const f = await fixture()
  await f.install()
  const grant = await f.activate()
  const authorize = f.deps.authorize
  f.deps.authorize = async (id, abort) => {
    const current = await authorize(id, abort)
    return { ...current, actor: { ...current.actor, id: 'replacement-owner' } }
  }
  await expect(f.authority.admitRequest('s', grant, signal, () => 'sent')).rejects.toThrow(
    'observerGrantInactive',
  )
})

it.each(['owner', 'cancel', 'head'] as const)(
  'refuses %s changes after the underlying ledger writer wait before committing a grant',
  async (change) => {
    const f = await fixture()
    await f.install()
    let release!: () => void, entered!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const background = f.session.d.log.append([f.session.ev('x/test/background', {}, { ignorable: true })], {
      beforeCommit: async () => {
        entered()
        await held
      },
    })
    await started
    let queued!: () => void
    const enqueued = new Promise<void>((resolve) => {
      queued = resolve
    })
    const append = f.session.append.bind(f.session)
    f.session.append = (tx, options) => {
      if (tx.some((row) => row.type === 'x/observer/grant')) queued()
      return append(tx, options)
    }
    const ac = new AbortController()
    const granting = f.authority.activate(
      's',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
      ac.signal,
    )
    const refusal = expect(granting).rejects.toThrow()
    await enqueued
    if (change === 'owner') f.permit(false)
    if (change === 'cancel') ac.abort()
    release()
    await background
    await refusal
    await f.session.locked(async () => undefined)
    expect(await f.session.scan({ type: 'x/observer/grant', limit: 64 })).toEqual([])
  },
)

it('reconstructs exact referenced facts beyond 4096 controls without a whole-history fixture array', async () => {
  const { observerFacts } = await import('../src/runtime/services/observer-facts.js')
  const { jcs, sha256Hex } = await import('@agnes/protocol')
  const digest = sha256Hex(jcs(rules))
  const manifest = {
    version: 'agh-observer-ingest/1',
    channel: 'usage',
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch: 1,
    batchId: 'b'.repeat(64),
    rulesDigest: digest,
    firstPreparedAt: '2026-11-13T00:00:00.000Z',
    records: [],
  }
  const lastGrant = {
    channel: 'usage',
    destinationId: 'synthetic',
    streamId: 'stream',
    epoch: 5001,
    grantCut: 5000,
    policyRevision: 1,
    rulesDigest: digest,
    rulesEventSeq: 2,
    continuityId: 'witness',
  }
  const row = (seq: number) => {
    const base = {
      v: 1,
      seq,
      id: '00000000000000000000000000',
      ts: '2026-11-13T00:00:00.000Z',
      actor,
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
      ignorable: true,
    }
    if (seq === 1) return { ...base, type: 'session/start', data: { imported: undefined } }
    if (seq === 2) return { ...base, type: 'x/observer/rules', data: { rules, rulesDigest: digest } }
    if (seq === 3)
      return {
        ...base,
        type: 'x/observer/identity',
        data: { streamId: 'stream', rulesDigest: digest, rulesEventSeq: 2 },
      }
    if (seq === 42) return { ...base, type: 'x/observer/prepared', data: manifest }
    if (seq === 5001) return { ...base, type: 'x/observer/grant', data: lastGrant }
    return {
      ...base,
      type: 'x/observer/revoke',
      data: {
        channel: ['otlp', 'usage', 'trajectory'][seq % 3],
        destinationId: 'synthetic',
        streamId: 'stream',
        epoch: seq,
        policyRevision: seq === 20 ? 9 : 1,
        reason: 'owner',
      },
    }
  }
  const source = {
    lastSeq: 5001,
    scan: async (query: { type?: string | string[]; fromSeq?: number; toSeq?: number; order?: string }) => {
      const types = [query.type].flat(),
        lower = query.fromSeq ?? 1,
        upper = query.toSeq ?? 5001
      for (
        let seq = query.order === 'desc' ? upper : lower;
        seq >= lower && seq <= upper;
        seq += query.order === 'desc' ? -1 : 1
      ) {
        const event = row(seq)
        if (types.includes(event.type)) return [event]
      }
      return []
    },
  }
  const facts = await observerFacts(source as never, signal, { batchId: manifest.batchId })
  expect(facts.sourcePolicyRevision).toBe(9)
  expect(facts.grant('usage')).toEqual(lastGrant)
  expect(facts.grant('otlp')).toBeUndefined()
  expect(facts.epoch('usage')).toBe(5001)
  expect(await facts.rules(digest)).toMatchObject({ seq: 2, data: { rules, rulesDigest: digest } })
  expect(await facts.prepared(manifest.batchId)).toEqual({ seq: 42, data: manifest })
})

it.each(['absent', 'integrity', 'privacy'] as const)(
  'initializes locally but refuses %s source admission',
  async (failure) => {
    const f = await fixture()
    if (failure === 'absent') delete f.deps.source
    else if (failure === 'integrity') f.deps.source!.integrityAt = async () => 'b'.repeat(64)
    else
      f.deps.source!.privacy = async () => {
        throw new Error('privacy unavailable')
      }
    await f.install()
    const grant = await f.activate()
    let admitted = 0
    await expect(
      f.authority.admitRequest('s', grant, signal, () => {
        admitted++
        return 'sent'
      }),
    ).rejects.toThrow()
    expect(admitted).toBe(0)
  },
)

it('reopens a pre-feature session and injects the outside witness root into its real exporter privacy context', async () => {
  const { observabilityKind } = await import('@agnes/observability')
  const { normalizePluginExport } = await import('@agnes/plugin-runtime/host')
  const root = privateTempRoot('observer-root-binding-')
  // The session works beside the private data home, not in it: inside it, every relative text
  // (the session key included) would name a private path and the delivery would be refused.
  const workspace = `${root}-workspace`
  await mkdir(workspace)
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  cleanups.push(() => rm(workspace, { recursive: true, force: true }))
  const privateRoot = `${root}-outside-witness`
  const bound = new Map<string, readonly string[]>()
  const provider = {
    id: 'synthetic-observability',
    version: '1.0.0',
    bindSession: (id: string, input?: { privateRoots?: readonly string[] }) => {
      bound.set(id, input?.privateRoots ?? [])
      return () => undefined
    },
    observe() {},
    child() {},
    lifecycle() {},
    queueDepth() {},
    correlation: () => undefined,
    flush: async () => undefined,
    dispose: async () => undefined,
  }
  const plugin = {
    inject: ['providers'],
    apply(context: import('@agnes/extension-api').ProviderPluginContext) {
      context.providers.register(observabilityKind, {
        id: provider.id,
        version: provider.version,
        open: () => provider,
      })
    },
  }
  const packages = {
    '@agnes/base': {
      plugins: [
        {
          declaration: {
            id: 'observability:fixture',
            export: 'fixture',
            apiRange: '^5.0.0',
            default: true,
            inject: ['providers'],
            provide: [],
            runtime: 'in-process' as const,
            config: {},
          },
          entry: normalizePluginExport(plugin),
        },
      ],
    },
  }
  const first = await createTestHost({
    dataDir: root,
    workspaceRoot: workspace,
    packages,
    disableSessionTitle: true,
  })
  cleanups.push(() => first.host.close())
  await first.host.createSession({ key: 'pre-feature', cwd: workspace, skipBackgroundWriters: true })
  expect(bound.get('pre-feature')).toBeUndefined()
  const originalPrivacy = (await first.host.observerBackend!('pre-feature', 'privacy', {}, signal)) as {
    privateRoots: string[]
  }
  expect(originalPrivacy.privateRoots).not.toContain(privateRoot)
  await first.host.close()
  let stream: string | undefined
  const exportLifetime = new AbortController()
  const exportContext: import('@agnes/observability/contract').ObservabilityObservationContext = {
    scope: {
      signal: exportLifetime.signal,
      destinationKey: 'd'.repeat(64),
      authorizeSend: async (abort) => abort.throwIfAborted(),
      beforeSend: () => !exportLifetime.signal.aborted,
    },
  }
  cleanups.push(async () => exportLifetime.abort())
  const next = await createTestHost({
    dataDir: root,
    workspaceRoot: workspace,
    packages,
    disableSessionTitle: true,
    observer: {
      privateRoot,
      authorizeExport: async () => {},
      canonicalExport: async (_id, { sourceCut }) => ({
        cut: {
          streamId: 'synthetic-stream',
          turnId: 'a'.repeat(64),
          turnStartSeq: 1,
          sourceCut,
          rulesDigest: 'b'.repeat(64),
        },
        projectionGeneration: 'synthetic-generation',
        sourceProof: { throughSeq: sourceCut, integrityDigest: 'c'.repeat(64) },
        destinationId: 'synthetic-exporter',
        page: { entries: [] },
        context: exportContext,
      }),
      authorize: async () => ({ actor, policy: { revision: 0, telemetryDisabled: false, destinations: [] } }),
      rules: () => rules,
      integrityAt: async () => 'a'.repeat(64),
      fenceRequests() {},
      continuity: {
        inspect: async () =>
          stream ? { state: 'continuous', continuityId: 'synthetic' } : { state: 'continuationRequired' },
        enroll: async (_id, id) => {
          stream = id
        },
        witness: async () => undefined,
      },
    },
  })
  cleanups.push(() => next.host.close())
  const session = await next.host.createSession({
    key: 'pre-feature',
    cwd: workspace,
    skipBackgroundWriters: true,
  })
  expect(session.key).toBe('pre-feature')
  const privacy = (await next.host.observerBackend!('pre-feature', 'privacy', {}, signal)) as {
    privateRoots: string[]
  }
  expect(privacy.privateRoots).toContain(privateRoot)
  const page = (await next.host.observerBackend!(
    'pre-feature',
    'scan',
    { fromSeq: 1, toSeq: session.lastSeq, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
    signal,
  )) as { events: import('@agnes/protocol').EventEnvelope[] }
  await next.host.observerBackend!('pre-feature', 'deliver', { events: page.events, privacy }, signal)
  expect(bound.get('pre-feature')).toEqual([])
  const command = next.host.observerCommand
  if (!command) throw new Error('missing assembled command')
  await expect(
    command(session.key, 'installRules', { rulesVersion: 'v1' }, { credential: { kind: 'local' }, signal }),
  ).resolves.toMatchObject({ rulesDigest: expect.any(String) })
})

it('commits original local admission before first-turn hooks without waiting for witness or supervisor authorization', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-first-turn-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  let deferred = false,
    enrollments = 0
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    observer: {
      privateRoot: join(root, 'outside'),
      rules: (version) => (version === 'v1' ? rules : undefined),
      authorize: async () => {
        if (!deferred) throw Error('admission must not await supervisor')
        return { actor, policy: { revision: 0, telemetryDisabled: false, destinations: [] } }
      },
      continuity: {
        inspect: async () =>
          enrollments
            ? { state: 'continuous', continuityId: 'synthetic' }
            : { state: 'continuityUnavailable' },
        enroll: async () => {
          if (!deferred) throw Error('no witness in admission')
          enrollments++
        },
        witness: async () => {
          throw Error('no witness in admission')
        },
      },
      integrityAt: async () => {
        throw Error('no source reads in admission')
      },
      fenceRequests() {},
    },
  })
  cleanups.push(() => host.close())
  enableLocalUsage(root, join(root, 'outside'))
  const session = await host.createSession({ key: 'first', cwd: root })
  const rows = await session.scan({
    type: ['x/observer/rules', 'x/observer/identity', 'x/observer/local-admission'],
    limit: 10,
  })
  expect(rows.map((row) => row.type)).toEqual([
    'x/observer/rules',
    'x/observer/identity',
    'x/observer/local-admission',
  ])
  expect(rows[2]?.data).toEqual({
    schemaVersion: 1,
    rulesEventSeq: rows[0]!.seq,
    identitySeq: rows[1]!.seq,
    rulesDigest: (rows[0]!.data as { rulesDigest: string }).rulesDigest,
  })
  expect(enrollments).toBe(0)
  deferred = true
  const context = { credential: { kind: 'local' }, signal: new AbortController().signal }
  await host.observerCommand!('first', 'reconcileLocal', {}, context)
  await host.observerCommand!('first', 'reconcileLocal', {}, context)
  expect(enrollments).toBe(1)
  for (const [key, extra] of [
    ['raw', { skipBackgroundWriters: true }],
    [
      'import',
      { skipSessionStartHooks: true, imported: { source: 'agnes', sourceId: 'synthetic', cwd: root } },
    ],
  ] as const) {
    const bypass = await host.createSession({ key, cwd: root, ...extra })
    expect(await bypass.scan({ type: 'x/observer/local-admission', limit: 1 })).toEqual([])
    await host.observerCommand!(key, 'reconcileLocal', {}, context)
    expect(enrollments).toBe(1)
  }
})

it('bounds default admission owner state across closed sessions while continuity remains unavailable', async () => {
  const { createObserverContext } = await import('../src/runtime/services/observer-writer.js')
  const { initializeLocal } = await import('../src/runtime/services/observer-rules-commands.js')
  const context = createObserverContext({
    localSourceSupported: true,
    localAdmission: () => true,
    rules: () => rules,
    session: async () => {
      throw Error('closed session')
    },
    authorize: async () => ({ actor, policy: { revision: 0, telemetryDisabled: false, destinations: [] } }),
    continuity: {
      inspect: async () => ({ state: 'continuityUnavailable' }),
      enroll: async () => {
        throw Error('no witness')
      },
      witness: async () => {
        throw Error('no witness')
      },
    },
    integrityAt: async () => {
      throw Error('no source')
    },
    fenceRequests() {},
  })
  for (let i = 0; i < 1100; i++) {
    let lastSeq = 1,
      closed = false
    const session = {
      key: `closed-${i}`,
      get lastSeq() {
        return lastSeq
      },
      get closingOrClosed() {
        return closed
      },
      d: { log: {} },
      ev: (type: string, data: unknown) => ({ type, data }),
      locked: async (work: () => Promise<void>) => work(),
      append: async (rows: unknown[], options: { commitCheck(): void }) => {
        options.commitCheck()
        lastSeq += rows.length
      },
      diag: async () => {
        throw Error('unexpected admission failure')
      },
    } as unknown as Parameters<typeof initializeLocal>[1]
    await initializeLocal(context, session, signal)
    expect(lastSeq).toBe(4)
    closed = true
  }
  expect(context.localAdmissions.size).toBeLessThanOrEqual(1024)
  expect(context.blocked.size).toBe(0)
  const f = await fixture()
  context.deps.session = f.deps.session
  context.deps.authorize = async () => ({
    actor,
    policy: {
      revision: 0,
      telemetryDisabled: false,
      destinations: [{ channel: 'usage', destinationId: 'synthetic' }],
    },
  })
  await initializeLocal(context, f.session, signal)
  expect(context.localAdmissions.has('s')).toBe(false)
  const { reconcileLocal } = await import('../src/runtime/services/observer-rules-commands.js')
  const { activate } = await import('../src/runtime/services/observer-identity-commands.js')
  await reconcileLocal(context, 's', signal)
  await expect(
    activate(
      context,
      's',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 0 },
      signal,
    ),
  ).rejects.toThrow('observerContinuityUnavailable')
  expect(await f.session.scan({ type: 'x/observer/grant', limit: 1 })).toEqual([])
  const { readObserverOwnBirth } = await import('@agnes/core')
  context.deps.ownsSession = (actual) => f.host.kernel.get(actual.key) === actual
  const slot = f.host.kernel.o.observerOrigin
  if (!slot) throw Error('missing actual Kernel observer slot')
  slot.current = context.origin
  slot.admits = () => true
  const overflow = await f.host.createSession({
    key: 'real-overflow',
    cwd: f.session.d.cwd,
    skipBackgroundWriters: true,
  })
  expect(context.localAdmissions.size).toBe(1024)
  expect(readObserverOwnBirth(context.origin, overflow)).toBeUndefined()
  await overflow.append([overflow.ev('x/test/ordinary-progress', {}, { ignorable: true })])
  expect(overflow.d.log.faulted).toBe(false)
})

it('binds explicit local rebuild through the sole writer while the outside witness is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-local-rebuild-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    observer: {
      privateRoot: join(root, 'outside'),
      rules: () => rules,
      authorize: async () => ({ actor, policy: { revision: 4, telemetryDisabled: false, destinations: [] } }),
      continuity: {
        inspect: async () => ({ state: 'continuityUnavailable' }),
        enroll: async () => {
          throw Error('outside unavailable')
        },
        witness: async () => {
          throw Error('outside unavailable')
        },
      },
      integrityAt: async () => {
        throw Error('outside unavailable')
      },
      fenceRequests() {},
    },
  })
  cleanups.push(() => host.close())
  const session = await host.createSession({ key: 'legacy-local', cwd: root, skipBackgroundWriters: true })
  const context = { credential: { kind: 'local' }, signal: new AbortController().signal }
  await expect(
    host.observerCommand!('legacy-local', 'rebuildLocal' as never, { expectedPolicyRevision: -1 }, context),
  ).rejects.toThrow('observerAuthorityDenied')
  expect(await session.scan({ type: 'x/observer/rebuild-binding', limit: 10 })).toEqual([])
  const result = await host.observerCommand!(
    'legacy-local',
    'rebuildLocal' as never,
    { expectedPolicyRevision: 3 },
    context,
  )
  expect(result).toMatchObject({
    streamId: expect.any(String),
    binding: { data: { fromSeq: 1 } },
    rulesEvent: { data: { rules } },
  })
  expect(
    await host.observerCommand!(
      'legacy-local',
      'rebuildLocal' as never,
      { expectedPolicyRevision: 3 },
      context,
    ),
  ).toEqual(result)
  expect(await session.scan({ type: 'x/observer/grant', limit: 10 })).toEqual([])
})

it.each(['delivery', 'command'] as const)(
  'keeps the exact %s writer execution draining after caller cancellation',
  async (kind) => {
    const f = await fixture()
    await f.install()
    const grant = await f.activate()
    const manifest = {
      version: 'agh-observer-ingest/1' as const,
      channel: 'usage' as const,
      destinationId: grant.destinationId,
      streamId: grant.streamId,
      epoch: grant.epoch,
      batchId: 'a'.repeat(64),
      rulesDigest: grant.rulesDigest,
      firstPreparedAt: '2026-11-13T00:00:00.000Z',
      records: [{ recordId: 'b'.repeat(64), recordDigest: 'c'.repeat(64) }],
    }
    f.deps.verifyPrepared = () => true
    let release!: () => void
    f.holdWitness(
      new Promise<void>((resolve) => {
        release = resolve
      }),
    )
    const abort = new AbortController()
    const execution =
      kind === 'delivery'
        ? f.authority.executeDelivery('s', 'prepare', manifest, abort.signal)
        : f.authority.executeCommand('s', 'prepare', manifest, abort.signal)
    const rejected = expect(execution.result).rejects.toThrow('cancel delivery')
    while (!(await f.session.scan({ type: 'x/observer/prepared', limit: 1 })).length)
      await new Promise<void>((resolve) => setImmediate(resolve))
    let drained = false
    const completion = execution.drained.then(() => {
      drained = true
    })
    abort.abort(Error('cancel delivery'))
    await rejected
    expect(drained).toBe(false)
    release()
    await completion
    expect(drained).toBe(true)
  },
)

it('recovers one ledger batch only with matching original source and a covering continuity witness', async () => {
  const { readUsageDeliveryRecovery } = await import('../src/runtime/services/observer-usage-recovery.js')
  const f = await fixture()
  await f.install()
  const grant = await f.activate()
  f.deps.verifyPrepared = () => true
  f.deps.verifyReceipt = () => true
  const manifest = {
    version: 'agh-observer-ingest/1' as const,
    channel: 'usage' as const,
    destinationId: grant.destinationId,
    streamId: grant.streamId,
    epoch: grant.epoch,
    batchId: 'a'.repeat(64),
    rulesDigest: grant.rulesDigest,
    firstPreparedAt: '2026-11-01T00:00:00.000Z',
    records: [{ recordId: 'b'.repeat(64), recordDigest: 'c'.repeat(64) }],
  }
  await f.authority.prepare('s', manifest, signal)
  await f.session.append([
    f.session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
    f.session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
  ])
  const receipt = {
    version: manifest.version,
    channel: manifest.channel,
    destinationId: manifest.destinationId,
    streamId: manifest.streamId,
    epoch: manifest.epoch,
    batchId: manifest.batchId,
    durable: true as const,
    accepted: manifest.records,
  }
  await f.authority.acknowledge('s', receipt, signal)
  let altered = false
  const source: ObserverReadPort = {
    ...f.deps.source!,
    scan: async (_id, query) => {
      const events = await f.session.scan(query)
      return {
        events: altered ? events.map((row) => ({ ...row, ts: '2000-01-01T00:00:00.000Z' })) : events,
        nextSeq: (events.at(-1)?.seq ?? query.fromSeq - 1) + 1,
        done: true,
        sourceBytes: 0,
      }
    },
  }
  source.snapshot = async (_id, head) => {
    let next: number | undefined
    return {
      async scan(query) {
        if (next !== undefined && query.fromSeq !== next) throw Error('snapshotSequenceMismatch')
        const page = await source.scan('s', { ...query, toSeq: head }, signal)
        next = page.nextSeq
        return page
      },
      integrityAt: async () => 'a'.repeat(64),
      close: async () => {},
    }
  }
  const read = () => readUsageDeliveryRecovery(f.session, source, f.deps.continuity, { grant }, signal)
  expect(await read()).toMatchObject({ manifest, receipt, sourceProof: { integrityDigest: 'a'.repeat(64) } })
  altered = true
  await expect(read()).rejects.toThrow('observerSourceMismatch')
  altered = false
  f.deps.continuity.inspect = async () => ({ state: 'continuationRequired' })
  await expect(read()).rejects.toThrow('observerContinuityUnavailable')
})

it.each(['root', 'import', 'child', 'missing-lookup', 'failed-lookup', 'closed'] as const)(
  'classifies only the actual default-factory physical root (%s)',
  async (mode) => {
    const f = await fixture(mode === 'import')
    const storage = f.session.d.log.storage as unknown as { lookupByKey?: unknown },
      original = storage.lookupByKey
    if (mode === 'child') storage.lookupByKey = async () => ({ childKey: 's' })
    if (mode === 'missing-lookup') storage.lookupByKey = undefined
    if (mode === 'failed-lookup')
      storage.lookupByKey = async () => {
        throw Error('owning child lookup unavailable')
      }
    if (mode === 'closed') await f.session.close()
    try {
      const result = await f.host.observerBackend!('s', 'otlp.root', {}, signal)
      if (mode !== 'root') expect(result).toEqual({ supported: false })
      else
        expect(result).toMatchObject({
          supported: true,
          throughSeq: expect.any(Number),
          integrityDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          startDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        })
    } finally {
      storage.lookupByKey = original
    }
  },
)

it.each(['import', 'fork', 'copy', 'restore', 'delegated-fork'] as const)(
  'requires verified own birth and independent enrollment for a new %s root',
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'observer-own-birth-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const enrolled = new Map<string, string>()
    const { host } = await createTestHost({
      dataDir: root,
      disableSessionTitle: true,
      observer: {
        privateRoot: join(root, 'outside'),
        rules: () => rules,
        authorize: async () => ({
          actor,
          policy: {
            revision: 0,
            telemetryDisabled: false,
            destinations: [{ channel: 'otlp', destinationId: 'synthetic' }],
          },
        }),
        continuity: {
          inspect: async (id) =>
            enrolled.has(id)
              ? { state: 'continuous', continuityId: 'synthetic' }
              : { state: 'continuationRequired' },
          enroll: async (id, stream) => {
            enrolled.set(id, stream)
          },
          witness: async () => {},
        },
        integrityAt: async () => 'a'.repeat(64),
        fenceRequests() {},
      },
    })
    const observer = host.observerCommand,
      backend = host.observerBackend
    if (!observer || !backend) throw Error('missing actual Observer ports')
    cleanups.push(() => host.close())
    const base = await host.createSession({ key: 'base', cwd: root, skipBackgroundWriters: true })
    const command = (
      id: string,
      operation: Parameters<NonNullable<typeof host.observerCommand>>[1],
      input: unknown,
    ) => observer(id, operation, input, { credential: 'owner', signal })
    await command(base.key, 'installRules', { rulesVersion: 'v1' })
    await command(base.key, 'reconcileLocal', {})
    const old = (await command(base.key, 'activate', {
      channel: 'otlp',
      destinationId: 'synthetic',
      expectedPolicyRevision: 0,
    })) as import('@agnes/protocol').ObserverGrant
    const fork = mode === 'fork' || mode === 'delegated-fork'
    const branch = await host.createSession({
      key: 'branch',
      cwd: root,
      skipBackgroundWriters: true,
      ...(fork ? { parent: { key: base.key, boundarySeq: base.lastSeq } } : {}),
      ...(mode === 'import'
        ? { imported: { source: 'agnes' as const, sourceId: 'fixture', cwd: root } }
        : {}),
      ...(mode === 'delegated-fork'
        ? {
            delegation: {
              kind: 'fork' as const,
              creationId: 'base:main:actual-child:1',
              rootTaskId: 'base:main:1',
              generationDepth: 1,
            },
          }
        : {}),
    })
    await command(branch.key, 'installRules', { rulesVersion: 'v1' })
    if (fork || mode === 'import')
      expect(await backend(branch.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
    const enrollment = (await command(branch.key, 'enrollContinuation', {
      reason: mode === 'delegated-fork' ? 'fork' : mode,
      expectedPolicyRevision: 0,
    })) as { streamId: string; inheritedThrough: number }
    expect(enrollment.streamId).not.toBe(old.streamId)
    const grant = (await command(branch.key, 'activate', {
      channel: 'otlp',
      destinationId: 'synthetic',
      expectedPolicyRevision: 0,
    })) as import('@agnes/protocol').ObserverGrant
    expect(grant.streamId).toBe(enrollment.streamId)
    expect(grant.grantCut).toBeGreaterThan(enrollment.inheritedThrough)
    const result = await backend(branch.key, 'otlp.root', {}, signal)
    if (mode === 'delegated-fork') expect(result).toEqual({ supported: false })
    else expect(result).toMatchObject({ supported: true, grant })
    const parent = await backend(base.key, 'otlp.root', {}, signal)
    expect(parent).toMatchObject({ supported: true, grant: old })
  },
)

it('invalidates local source-current OTLP evidence synchronously on the actual privileged revoke while usage stays independent', async () => {
  const { createObserverSourceCurrent } = await import('../src/runtime/services/observer-source-current.js')
  const f = await fixture(),
    original = f.deps.authorize
  f.deps.authorize = async (...args) => {
    const value = await original(...args)
    return {
      ...value,
      policy: {
        ...value.policy,
        destinations: [
          ...value.policy.destinations,
          { channel: 'otlp' as const, destinationId: 'synthetic' },
        ],
      },
    }
  }
  await f.install()
  const grant = await f.authority.activate(
    's',
    { channel: 'otlp', destinationId: 'synthetic', expectedPolicyRevision: 1 },
    signal,
  )
  const source = createObserverSourceCurrent({ get: () => f.session } as never, signal)
  const token = source.begin('s', f.session)
  const { sha256Hex, jcs } = await import('@agnes/protocol')
  const grantActorDigest = sha256Hex(jcs(actor))
  const bindingId = token.publish(grant, 'a'.repeat(64), grantActorDigest)
  const binding = source.bind('s', grant, bindingId!, grantActorDigest)
  expect(binding?.current()).toBe(true)
  await f.activate()
  expect(binding?.current()).toBe(true)
  await f.authority.revoke('s', 'otlp', 'synthetic', signal)
  expect(binding?.current()).toBe(false)
  expect(binding?.signal.aborted).toBe(true)
  expect(source.bind('s', grant, bindingId!, grantActorDigest)).toBeUndefined()
  binding?.release()
})

it.each(['matching', 'mismatch', 'future', 'extra'] as const)(
  'checks the exact old Root source prefix before a fresh verified head (%s)',
  async (mode) => {
    const f = await fixture()
    const old = (await f.host.observerBackend!('s', 'otlp.root', {}, signal)) as {
      supported: boolean
      throughSeq: number
      integrityDigest: string
    }
    expect(old.supported).toBe(true)
    await f.session.append([
      f.session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
      f.session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
    ])
    const query = {
      sourceProof: {
        throughSeq: mode === 'future' ? f.session.lastSeq + 1 : old.throughSeq,
        integrityDigest: mode === 'mismatch' ? '0'.repeat(64) : old.integrityDigest,
      },
      ...(mode === 'extra' ? { trusted: true } : {}),
    }
    const result = (await f.host.observerBackend!('s', 'otlp.root', query, signal)) as {
      supported: boolean
      throughSeq?: number
    }
    if (mode === 'matching') {
      expect(result.supported).toBe(true)
      expect(result.throughSeq).toBeGreaterThan(old.throughSeq)
    } else expect(result).toEqual({ supported: false })
  },
)

it('keeps ordinary Root reads evidence-only and publishes target guards only after original source close', async () => {
  const { createObserverSourceCurrent } = await import('../src/runtime/services/observer-source-current.js')
  const { readObserverRoot } = await import('../src/runtime/services/observer-root-admission.js')
  const { jcs, sha256Hex } = await import('@agnes/protocol')
  const f = await fixture(),
    authorize = f.deps.authorize
  f.deps.authorize = async (...args) => {
    const value = await authorize(...args)
    return {
      ...value,
      policy: {
        ...value.policy,
        destinations: [
          ...value.policy.destinations,
          { channel: 'otlp' as const, destinationId: 'synthetic' },
        ],
      },
    }
  }
  await f.install()
  const grant = await f.authority.activate(
    's',
    { channel: 'otlp', destinationId: 'synthetic', expectedPolicyRevision: 1 },
    signal,
  )
  const originalStart = f.session.lastSeq + 1
  await f.session.append([
    f.session.ev('turn/start', { turn: 1, trigger: 'prompt' }),
    f.session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }),
  ])
  const owner = new AbortController(),
    sourceCurrent = createObserverSourceCurrent(f.host.kernel, owner.signal)
  let closeHold: Promise<void> | undefined, closing: (() => void) | undefined
  const backend = f.host.observerBackend!
  const source = {
    snapshot: async (_id: string, head: number, signal: AbortSignal) => {
      const lease = (await backend('s', 'snapshot.open', { toSeq: head }, signal)) as { leaseId: string }
      return {
        scan: (query: unknown, signal: AbortSignal) =>
          backend('s', 'snapshot.scan', { ...lease, query }, signal),
        integrityAt: (seq: number, signal: AbortSignal) =>
          backend('s', 'snapshot.integrity', { ...lease, seq }, signal),
        close: async () => {
          closing?.()
          await closeHold
          await backend('s', 'snapshot.close', lease, new AbortController().signal)
        },
      }
    },
  } as unknown as ObserverReadPort
  const input = { kernel: f.host.kernel, sourceCurrent, root: async () => f.session }
  const actorDigest = sha256Hex(jcs(actor))
  let release!: () => void
  try {
    const first = await readObserverRoot(input, source, 's', signal)
    expect(first.supported).toBe(true)
    if (!first.supported || !first.sourceBinding) throw Error('missing verified Root evidence')
    expect(sourceCurrent.bind('s', grant, first.sourceBinding, actorDigest)).toBeUndefined()
    expect(sourceCurrent.health().records).toBe(0)
    await readObserverRoot(input, source, 's', signal, {
      sourceProof: { throughSeq: first.throughSeq, integrityDigest: first.integrityDigest },
    })
    expect(sourceCurrent.health().records).toBe(0)
    const entered = new Promise<void>((resolve) => {
      closing = resolve
    })
    closeHold = new Promise<void>((resolve) => {
      release = resolve
    })
    const target = {
      grant,
      turnStartSeq: originalStart,
      turnId: sha256Hex(jcs([grant.streamId, originalStart])),
      sourceProof: { throughSeq: first.throughSeq, integrityDigest: first.integrityDigest },
    }
    const pending = readObserverRoot(input, source, 's', signal, target)
    await entered
    expect(sourceCurrent.bind('s', grant, first.sourceBinding, actorDigest)).toBeUndefined()
    release()
    closeHold = undefined
    closing = undefined
    expect((await pending).supported).toBe(true)
    const bound = sourceCurrent.bind('s', grant, first.sourceBinding, actorDigest)
    expect(bound?.current()).toBe(true)
    await readObserverRoot(input, source, 's', signal)
    expect(bound?.current()).toBe(true)
    expect(bound?.signal.aborted).toBe(false)
    const otherStart = f.session.lastSeq + 1
    await f.session.append([
      f.session.ev('turn/start', { turn: 1, trigger: 'prompt' }, { lane: 'other' }),
      f.session.ev('turn/end', { reason: 'completed', lastAssistantSeq: null }, { lane: 'other' }),
    ])
    const current = await readObserverRoot(input, source, 's', signal)
    if (!current.supported) throw Error('missing current Root evidence')
    const other = await readObserverRoot(input, source, 's', signal, {
      grant,
      turnStartSeq: otherStart,
      turnId: sha256Hex(jcs([grant.streamId, otherStart])),
      sourceProof: { throughSeq: current.throughSeq, integrityDigest: current.integrityDigest },
    })
    expect(other.supported).toBe(false)
    expect(bound?.current()).toBe(true)
    const refused = await readObserverRoot(input, source, 's', signal, {
      ...target,
      sourceProof: { ...target.sourceProof, integrityDigest: '0'.repeat(64) },
    })
    expect(refused.supported).toBe(false)
    expect(bound?.current()).toBe(false)
    bound?.release()
    expect(sourceCurrent.health().records).toBe(0)
  } finally {
    release?.()
    owner.abort()
  }
})

it('commits a real default child origin while an original Observer witness tail is held', async () => {
  const { fakeModel, ScriptedProvider } = await import('@agnes/ai/testkit')
  const { textTurn, toolTurn } = await import('@agnes/core/testkit')
  const { Type } = await import('@sinclair/typebox')
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-origin-host-')))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const provider = new ScriptedProvider({
    models: [fakeModel({ route: 'gw', id: 'm1' })],
    scripts: [toolTurn('origin_delegate', {}), textTurn('after')].map((events) =>
      events.filter((event) => event.type !== 'sent'),
    ),
  })
  let release!: () => void, entered!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const witnessing = new Promise<void>((resolve) => {
    entered = resolve
  })
  let hold = false
  let actual: import('@agnes/core').SessionImpl | undefined
  const { host } = await createTestHost({
    dataDir: root,
    disableSessionTitle: true,
    provider,
    treeBudgetCredits: 20,
    currentRuntime: { current: () => undefined },
    presets: { standard: { name: 'standard', extends: 'base', tools: { core: ['origin_delegate'] } } },
    observer: {
      privateRoot: join(root, 'outside-fixture-witness'),
      rules: () => rules,
      authorize: async () => ({
        actor: actual?.d.actor ?? actor,
        policy: {
          revision: 1,
          telemetryDisabled: false,
          destinations: [{ channel: 'usage', destinationId: 'synthetic' }],
        },
      }),
      continuity: {
        inspect: async () => ({ state: 'continuous', continuityId: 'synthetic' }),
        enroll: async () => undefined,
        witness: async () => {
          if (hold) {
            entered()
            await held
          }
        },
      },
      integrityAt: async () => 'a'.repeat(64),
      fenceRequests: () => undefined,
    },
  })
  cleanups.push(() => host.close())
  let childKey: string | undefined
  host.kernel.tools.add(
    {
      name: 'origin_delegate',
      description: 'delegate',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'never',
      },
      execute: async (_args: unknown, context: import('@agnes/extension-api').ToolContext) => {
        childKey = (await context.subagent.spawn('later', { start: false })).childKey
        return { content: [{ type: 'text', text: 'deferred' }] }
      },
    } as never,
    { source: 'fixture', trust: 'builtin' },
  )
  const command = host.observerCommand
  if (!command) throw new Error('expected actual Observer authority')
  enableLocalUsage(root, join(root, 'outside-fixture-witness'))
  const parent = await host.createSession({ key: 'origin-parent', cwd: root, skipBackgroundWriters: true })
  actual = parent
  await command('origin-parent', 'installRules', { rulesVersion: 'v1' }, { credential: 'synthetic', signal })
  hold = true
  const activating = command(
    'origin-parent',
    'activate',
    { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
    { credential: 'synthetic', signal },
  )
  try {
    await witnessing
    await parent.enqueue('next-turn', { actor: parent.d.actor, content: [{ type: 'text', text: 'go' }] })
    const outcome = await parent.run({ until: 'turn-end', signal })
    expect(outcome).toMatchObject({ reason: 'completed' })
    expect(childKey).toBeDefined()
    expect(await parent.scan({ type: 'x/observer/child-origin', toSeq: parent.lastSeq })).toHaveLength(1)
    await parent.locked(() => parent.append([parent.ev('x/fixture/progress', {}, { ignorable: true })]))
    expect(parent.d.log.faulted).toBe(false)
  } finally {
    release()
    await activating
  }
  const grant = await activating
  await expect(
    command(
      'origin-parent',
      'admitRequest',
      { grant, attempt: 'after-origin' },
      { credential: 'synthetic', signal },
    ),
  ).rejects.toThrow('observerContinuityUnavailable')
})

it.each([
  'unchanged',
  'new-origin',
  'unknown-control',
  'forged-clone',
  'forged-absent',
  'forged-direct',
  'forged-covered',
  'forged-sealed',
  'reopen-repaired',
  'reopen-dirty',
  'reopen-invalid',
  'reopen-foreign',
  'fork-root',
  'fork-delegated',
  'seed-close',
] as const)(
  'uses the actual Host loop producer for a null-step origin with every external channel disabled (%s)',
  async (change) => {
    const { loopCheckpointCodec, loopKind } = await import('@agnes/extension-api')
    const { normalizePluginExport } = await import('@agnes/plugin-runtime/host')
    const { fakeModel, ScriptedProvider } = await import('@agnes/ai/testkit')
    const { textTurn } = await import('@agnes/core/testkit')
    const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-origin-loop-host-')))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const codec = loopCheckpointCodec(1, (value) => {
      if (value !== 'ready') throw Error('invalid checkpoint')
      return 'ready'
    })
    let anchor: import('@agnes/observability/contract').ObserverRecoveryAnchor | undefined
    let witnessed: import('@agnes/observability/contract').ObserverRecoveryWitness | undefined
    let witnessDrain: Promise<void> | undefined
    let witnessEntered: (() => void) | undefined
    let childKey: string | undefined,
      childOrdinal = 0,
      initialEnrollment = true,
      ordinaryWitness = false
    const driver = (ctx: import('@agnes/extension-api').LoopContext) => ({
      checkpoint: () => codec.encode('ready'),
      cancel() {},
      dispose() {},
      async step() {
        if (!(await ctx.input.accept())) return { outcome: 'idle' as const, phase: 'idle' as const }
        if (!ctx.sessionKey.includes('/')) {
          if (!ctx.children) throw Error('missing actual child provider')
          childKey = (
            await ctx.children.start('local child', {
              invocationId: ++childOrdinal === 1 ? 'host-loop-one' : `host-loop-${childOrdinal}`,
              fork: true,
            })
          ).id
        }
        await ctx.events.assistant(
          { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' },
          codec.encode('ready'),
        )
        await ctx.events.finish('completed')
        return { outcome: 'turn-ended' as const, phase: 'terminal' as const, reason: 'completed' as const }
      },
    })
    const loop = {
      id: 'fixture.host-origin-loop',
      version: '1.0.0',
      capabilities: ['children'],
      codec,
      create: driver,
      resume: driver,
    }
    const packages: NonNullable<Parameters<typeof createTestHost>[0]>['packages'] = {
      '@agnes/code': {
        plugins: [
          {
            declaration: {
              id: 'loop:fixture.host-origin-loop',
              export: 'originLoop',
              apiRange: '^5.0.0',
              default: true,
              inject: ['providers'],
              provide: [],
              runtime: 'in-process',
              config: {},
            },
            entry: normalizePluginExport({
              inject: ['providers'],
              apply(ctx: import('@agnes/extension-api').ProviderPluginContext) {
                ctx.providers.register(loopKind, loop)
              },
            }),
          },
        ],
      },
    }
    const { host } = await createTestHost({
      dataDir: root,
      disableSessionTitle: true,
      treeBudgetCredits: 20,
      env: { AGH_TELEMETRY_DISABLED: '1' },
      ...(change === 'forged-direct'
        ? {
            provider: new ScriptedProvider({
              models: [fakeModel({ route: 'gw', id: 'm1' })],
              scripts: [textTurn('direct child complete')].map((events) =>
                events.filter((event) => event.type !== 'sent'),
              ),
            }),
          }
        : {}),
      packages,
      observer: {
        privateRoot: join(root, 'outside-fixture-witness'),
        rules: () => rules,
        authorize: async () => ({
          actor,
          policy: { revision: 0, telemetryDisabled: true, destinations: [] },
        }),
        continuity: {
          inspect: async () => ({
            state: anchor ? 'continuous' : 'continuationRequired',
            ...(anchor ? { continuityId: anchor.continuityId } : {}),
          }),
          enroll: async () => {
            if (!initialEnrollment) throw Error('origin repair must not enroll across dirty')
          },
          witness: async (id, input) => {
            if (!ordinaryWitness) throw Error('origin repair must use original owned execution')
            if (!backend) throw Error('missing original outside fixture backend')
            const head = (await backend(id, 'head', {}, signal)) as { streamId: string }
            if (anchor?.version !== 2) throw Error('missing original outside fixture binding')
            anchor = { ...anchor, ...input, streamId: head.streamId, version: 2, originSeal: null }
          },
          executeRecovery: (_id, operation, input) => {
            const result = Promise.resolve().then(() => {
              if (operation === 'anchor') return anchor
              witnessed = input as import('@agnes/observability/contract').ObserverRecoveryWitness
              witnessEntered?.()
              return undefined
            })
            return {
              result,
              drained: result.then(async () => {
                if (operation === 'witness') {
                  await witnessDrain
                  if (anchor && witnessed)
                    anchor = {
                      ...anchor,
                      seq: witnessed.seq,
                      integrityDigest: witnessed.integrityDigest,
                      policyRevision: witnessed.policyRevision,
                      ...(anchor.version === 2 && witnessed.version === 2
                        ? { originSeal: witnessed.originSeal }
                        : {}),
                    }
                }
              }),
            }
          },
        },
        integrityAt: async (id, seq, abort) => {
          if (!backend) throw Error('missing original outside fixture backend')
          return backend(id, 'integrityAt', { seq }, abort) as Promise<string>
        },
        fenceRequests: () => undefined,
      },
    })
    const observer = host.observerCommand,
      backend = host.observerBackend
    if (!observer || !backend) throw Error('missing actual Observer ports')
    cleanups.push(() => host.close())
    // Every external channel is disabled; only local usage recording (channel 2) is enabled.
    enableLocalUsage(root, join(root, 'outside-fixture-witness'))
    let parent = await host.createSession({ key: 'host-loop-parent', cwd: root, loop })
    const initial = (await backend(parent.key, 'head', {}, signal)) as {
      streamId: string
      seq: number
      policyRevision: number
    }
    const initialDigest = (await backend(parent.key, 'integrityAt', { seq: initial.seq }, signal)) as string
    const { jcs, sha256Hex } = await import('@agnes/protocol')
    anchor = {
      version: 2,
      bindingDigest: 'b'.repeat(64),
      originSeal: null,
      continuityId: '00000000-0000-4000-8000-000000000001',
      streamId: initial.streamId,
      seq: initial.seq,
      integrityDigest: initialDigest,
      policyRevision: initial.policyRevision,
      preparedDigest: sha256Hex(jcs([])),
      anchorDigest: 'a'.repeat(64),
    }
    if (change === 'unchanged') {
      const {
        verifyObserverBirthSource,
        readObserverOriginGap,
        isObserverOwnBirth,
        isObserverOriginChild,
        isObserverOriginChildQuery,
      } = await import('@agnes/observability/contract')
      const originalBirth = await backend(
        parent.key,
        'origin.child',
        { version: 3, kind: 'own-birth' },
        signal,
      )
      if (!isObserverOriginChild(originalBirth) || originalBirth.version !== 3 || !originalBirth.record)
        throw Error('missing real birth descriptor')
      for (const invalid of [
        { ...originalBirth, extra: true },
        { ...originalBirth, version: 2 },
        { ...originalBirth, sessionId: 'x'.repeat(257) },
        { ...originalBirth, sessionId: '界'.repeat(86) },
        {
          ...originalBirth,
          record: { ...originalBirth.record, parent: { sessionId: '界'.repeat(86), boundarySeq: 1 } },
        },
        { ...originalBirth, record: { ...originalBirth.record, ownStartSeq: 0 } },
        { ...originalBirth, record: { ...originalBirth.record, ownStartDigest: 'A'.repeat(64) } },
        {
          ...originalBirth,
          record: { ...originalBirth.record, parent: { sessionId: 'x'.repeat(257), boundarySeq: 1 } },
        },
        { ...originalBirth, record: { ...originalBirth.record, lane: 'x'.repeat(65) } },
        { ...originalBirth, record: { ...originalBirth.record, extra: true } },
      ])
        expect(isObserverOriginChild(invalid)).toBe(false)
      expect(
        isObserverOriginChildQuery({ version: 3, kind: 'own-birth', record: originalBirth.record }),
      ).toBe(false)
      const boundaryReply = {
        ...originalBirth,
        sessionId: `${'界'.repeat(85)}s`,
        record: { ...originalBirth.record, parent: { sessionId: `${'界'.repeat(85)}p`, boundarySeq: 1 } },
      }
      expect(isObserverOriginChild(boundaryReply)).toBe(true) // Both IDs exactly256UTF8 bytes.
      const aggregateReply = { ...boundaryReply, sessionId: '\0'.repeat(256) }
      expect(isObserverOwnBirth(aggregateReply.record)).toBe(true) // Each field and the descriptor fit, whole reply does not.
      expect(isObserverOriginChild(aggregateReply)).toBe(false)

      const source: ObserverReadPort = {
        list: (cursor, limit, abort) =>
          backend('', 'list', { cursor, limit }, abort) as ReturnType<ObserverReadPort['list']>,
        scan: (id, query, abort) => backend(id, 'scan', query, abort) as ReturnType<ObserverReadPort['scan']>,
        privacy: (id, abort) => backend(id, 'privacy', {}, abort) as ReturnType<ObserverReadPort['privacy']>,
        integrityAt: (id, seq, abort) => backend(id, 'integrityAt', { seq }, abort) as Promise<string>,
        snapshot: async (id, toSeq, abort) => {
          const opened = (await backend(id, 'snapshot.open', { toSeq }, abort)) as {
            supported: boolean
            leaseId: string
          }
          if (!opened.supported || !opened.leaseId) throw Error('missing actual snapshot')
          const leaseId = opened.leaseId
          return {
            scan: (query, inner) =>
              backend(id, 'snapshot.scan', { leaseId, query }, inner) as ReturnType<
                import('@agnes/observability/contract').ObserverReadSnapshot['scan']
              >,
            integrityAt: (seq, inner) =>
              backend(id, 'snapshot.integrity', { leaseId, seq }, inner) as Promise<string>,
            close: async () => {
              await backend(id, 'snapshot.close', { leaseId }, signal)
            },
          }
        },
      }
      for (const mutation of [
        { ownStartSeq: 2 },
        { ownStartDigest: '0'.repeat(64) },
        { lane: 'foreign' },
        { parent: { sessionId: parent.key, boundarySeq: 1 } },
      ])
        await expect(
          verifyObserverBirthSource(
            source,
            parent.key,
            parent.lastSeq,
            { ...originalBirth.record, ...mutation },
            signal,
          ),
        ).rejects.toThrow()
      const verified = await verifyObserverBirthSource(
        source,
        parent.key,
        parent.lastSeq,
        originalBirth.record,
        signal,
      )
      expect(verified.prefix).toMatchObject({
        throughSeq: 1,
        integrityDigest: originalBirth.record.ownStartDigest,
        policyRevision: 0,
      })
      await expect(
        readObserverOriginGap(
          source,
          parent.key,
          parent.lastSeq,
          { ...anchor, policyRevision: 1 },
          verified.prefix.throughSeq,
          signal,
          undefined,
          verified.prefix,
        ),
      ).rejects.toThrow('observerOriginRepairRequired')
      await expect(
        readObserverOriginGap(
          source,
          parent.key,
          parent.lastSeq,
          anchor,
          verified.prefix.throughSeq,
          signal,
          undefined,
          { ...verified.prefix, policyRevision: 1 },
        ),
      ).rejects.toThrow('observerOriginRepairRequired')
      const snapshot = source.snapshot
      if (!snapshot) throw Error('missing original source snapshot')
      for (const corrupt of ['lineage', 'admission'] as const) {
        const altered: ObserverReadPort = {
          ...source,
          snapshot: async (id, head, abort) => {
            const original = await snapshot(id, head, abort)
            return {
              ...original,
              scan: async (query, inner) => {
                const page = await original.scan(query, inner)
                return {
                  ...page,
                  events: page.events.map((event) => {
                    if (corrupt === 'lineage' && event.type === 'x/observer/identity')
                      return {
                        ...event,
                        data: {
                          ...(event.data as object),
                          lineage: {
                            parentStreamId: 'foreign-stream',
                            reason: 'fork',
                            inheritedThrough: event.seq - 1,
                            inheritedDigest: '0'.repeat(64),
                          },
                        },
                      }
                    if (corrupt === 'admission' && event.type === 'x/observer/local-admission')
                      return { ...event, data: { ...(event.data as object), identitySeq: event.seq } }
                    return event
                  }),
                }
              },
            }
          },
        }
        await expect(
          verifyObserverBirthSource(altered, parent.key, parent.lastSeq, originalBirth.record, signal),
        ).rejects.toThrow('observerBirthMismatch')
      }
      expect(
        (await verifyObserverBirthSource(source, parent.key, parent.lastSeq, originalBirth.record, signal))
          .integrityDigest,
      ).toBe(verified.integrityDigest)

      expect(parent.d.log.faulted).toBe(false)
      expect(
        await backend(parent.key, 'origin.child', { version: 3, kind: 'own-birth' }, signal),
      ).toMatchObject({
        version: 3,
        kind: 'own-birth',
        sessionId: parent.key,
        record: {
          lane: 'main',
          ownStartSeq: 1,
          ownStartDigest: await backend(parent.key, 'integrityAt', { seq: 1 }, signal),
          parent: null,
        },
      })
      for (const query of [
        { version: 3, kind: 'own-birth', sessionId: parent.key },
        { version: 3, kind: 'foreign' },
        { version: 3, kind: 'own-birth', extra: true },
      ])
        await expect(backend(parent.key, 'origin.child', query, signal)).rejects.toThrow(
          'observerSourceUnsupported',
        )
    }
    if (change === 'seed-close') {
      let releaseSeed!: () => void
      witnessDrain = new Promise<void>((resolve) => {
        releaseSeed = resolve
      })
      const entered = new Promise<void>((resolve) => {
        witnessEntered = resolve
      })
      const seeding = observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
      const refused = expect(seeding).rejects.toThrow('observerWriterMoved')
      try {
        await entered
        await parent.enqueue('next-turn', {
          actor: parent.d.actor,
          content: [{ type: 'text', text: 'child while first seal cleanup held' }],
        })
        expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
        expect(await parent.scan({ type: 'x/observer/child-origin', toSeq: parent.lastSeq })).toHaveLength(1)
        const head = parent.lastSeq
        await parent.close()
        expect(host.kernel.get(parent.key)).toBeUndefined()
        parent = await host.createSession({ key: parent.key, cwd: root, loop })
        releaseSeed()
        await refused
        expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
        witnessDrain = undefined
        witnessEntered = undefined
        await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
        expect(parent.lastSeq).toBe(head)
        expect(await backend(parent.key, 'otlp.root', {}, signal)).toMatchObject({
          supported: true,
          throughSeq: head,
        })
        expect(
          await backend(parent.key, 'origin.child', { version: 3, kind: 'own-birth' }, signal),
        ).toMatchObject({ record: null })
      } finally {
        releaseSeed()
        await seeding.catch(() => undefined)
      }
      return
    }
    await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
    if (change === 'unchanged')
      expect(
        await backend(parent.key, 'origin.child', { version: 3, kind: 'own-birth' }, signal),
      ).toMatchObject({ record: null })
    initialEnrollment = false
    await parent.enqueue('next-turn', { actor: parent.d.actor, content: [{ type: 'text', text: 'go' }] })
    expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
    expect(childKey).toBeDefined()
    const origins = await parent.scan({ type: 'x/observer/child-origin', toSeq: parent.lastSeq })
    expect(origins).toHaveLength(1)
    expect(origins[0]?.data).toMatchObject({
      schemaVersion: 2,
      parentStepStartSeq: null,
      childSessionId: childKey,
      source: { kind: 'loop', invocationId: 'host-loop-one' },
    })
    expect(await parent.scan({ type: 'step/start', toSeq: parent.lastSeq })).toEqual([])
    const issuedOrigin = origins[0]
    if (!issuedOrigin) throw Error('missing actual normal issued origin')
    const issuedData = issuedOrigin.data as import('@agnes/protocol').ObserverChildOrigin
    const originQuery = {
      version: 2 as const,
      childSessionId: issuedData.childSessionId,
      creationId: issuedData.creationId,
      originSeq: issuedOrigin.seq,
      originDigest: (await backend(parent.key, 'integrityAt', { seq: issuedOrigin.seq }, signal)) as string,
    }
    expect(await backend(parent.key, 'origin.child', originQuery, signal)).toMatchObject({
      ...originQuery,
      parentSessionId: parent.key,
    })
    await expect(
      backend(parent.key, 'origin.child', { ...originQuery, extra: true }, signal),
    ).rejects.toThrow('observerSourceUnsupported')
    for (const query of [
      { ...originQuery, originSeq: originQuery.originSeq + 1 },
      { ...originQuery, originDigest: '0'.repeat(64) },
      { ...originQuery, creationId: 'foreign' },
    ])
      await expect(backend(parent.key, 'origin.child', query, signal)).rejects.toThrow(
        'observerOriginIssuerRequired',
      )

    expect(parent.d.log.faulted).toBe(false)
    expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
    if (change === 'forged-sealed') {
      await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
      expect(anchor).toMatchObject({ version: 2, originSeal: { coveredSeq: parent.lastSeq } })
      await parent.enqueue('next-turn', {
        actor: parent.d.actor,
        content: [{ type: 'text', text: 'a new pending origin beyond the original seal' }],
      })
      expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
    }
    if (change.startsWith('forged-')) {
      const original = origins[0]
      if (!original) throw Error('missing actual origin')
      const forged = structuredClone(original.data) as import('@agnes/protocol').ObserverChildOrigin
      if (change === 'forged-absent') {
        forged.childSessionId = `${parent.key}/absent`
        forged.creationId = 'caller-json'
      }
      if (change === 'forged-direct') {
        const direct = await parent.d.children.createWithKind?.('fork', {
          parent: parent.key,
          cwd: root,
          input: 'direct',
          start: false,
        })
        if (!direct) throw Error('missing actual default fork factory')
        await direct.run('direct')
        const { hasChildControl } = await import('@agnes/core')
        if (!hasChildControl(parent.d.log.storage)) throw Error('missing child-control owner')
        const row = await parent.d.log.storage.lookupByKey(direct.key)
        if (!row) throw Error('missing actual direct child row')
        forged.childSessionId = direct.key
        forged.creationId = row.creationId
      }
      const input = parent.ev('x/observer/child-origin', forged, { ignorable: true })
      const before = parent.lastSeq
      await expect(parent.append([input])).rejects.toThrow('observerOriginIssuerRequired')
      await expect(parent.d.log.append([input])).rejects.toThrow('observerOriginIssuerRequired')
      expect(parent.lastSeq).toBe(before)
      // Model preexisting raw storage with an exclusive ledger writer after the original really closes.
      // The normal chain is valid; this constructor has no original Core issuer or concurrent writer.
      const storage = parent.d.log.storage
      await parent.close()
      const { SessionLogImpl, defaultIds } = await import('@agnes/core')
      const legacy = await SessionLogImpl.open({
        storage,
        key: parent.key,
        writerRunId: 'legacy-fixture-writer',
        ttlMs: 30000,
        ids: defaultIds(),
        clock: Date.now,
        timers: { setTimeout: () => 0, clearTimeout: () => {} },
      })
      let raw: Awaited<ReturnType<typeof legacy.append>>
      try {
        raw = await legacy.append([input])
      } finally {
        await legacy.close()
      }
      parent = await host.createSession({ key: parent.key, cwd: root, loop })
      if (change === 'forged-covered' || change === 'forged-sealed') {
        // An ordinary outside witness is a continuity cut, never a Core issuer baseline.
        // Model that preexisting cut with the trusted outside fixture, then add a REAL new origin.
        anchor = {
          ...anchor,
          seq: parent.lastSeq,
          integrityDigest: (await backend(
            parent.key,
            'integrityAt',
            { seq: parent.lastSeq },
            signal,
          )) as string,
        }
        await parent.enqueue('next-turn', {
          actor: parent.d.actor,
          content: [{ type: 'text', text: 'a genuine origin after the ordinary witness' }],
        })
        expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
        expect(await parent.scan({ type: 'x/observer/child-origin', toSeq: parent.lastSeq })).toHaveLength(
          change === 'forged-sealed' ? 4 : 3,
        )
      }
      const forgedQuery = {
        version: 2,
        childSessionId: forged.childSessionId,
        creationId: forged.creationId,
        originSeq: raw.firstSeq,
        originDigest: await backend(parent.key, 'integrityAt', { seq: raw.firstSeq }, signal),
      }
      // V1 remains phase metadata, including a real direct child's record; it supplies no issuer proof.
      expect(
        await backend(
          parent.key,
          'origin.child',
          { version: 1, childSessionId: forged.childSessionId, creationId: forged.creationId },
          signal,
        ),
      ).toMatchObject({ version: 1, record: change === 'forged-absent' ? null : expect.any(Object) })
      await expect(backend(parent.key, 'origin.child', forgedQuery, signal)).rejects.toThrow(
        'observerOriginIssuerRequired',
      )
      await expect(
        observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal }),
      ).rejects.toThrow('observerOriginIssuerRequired')
      expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
      await parent.append([parent.ev('x/test/ordinary-progress', {}, { ignorable: true })])
      expect(parent.d.log.faulted).toBe(false)
      return
    }
    if (change === 'reopen-dirty') {
      const before = parent.lastSeq
      await parent.close()
      parent = await host.createSession({ key: parent.key, cwd: root, loop })
      expect(parent.lastSeq).toBe(before)
    }
    const dirtyHead = parent.lastSeq
    await expect(
      observer(
        parent.key,
        'enrollContinuation',
        { reason: 'restore', expectedPolicyRevision: 0 },
        { credential: 'local', signal },
      ),
    ).rejects.toThrow('observerOriginRepairRequired')
    expect(parent.lastSeq).toBe(dirtyHead)
    let release!: () => void
    witnessDrain = new Promise<void>((resolve) => {
      release = resolve
    })
    const entered = new Promise<void>((resolve) => {
      witnessEntered = resolve
    })
    const repair = observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
    const outcome = repair.catch((error: unknown) => error)
    try {
      await Promise.race([
        entered,
        repair.then(() => {
          throw Error('repair returned without original witness')
        }),
      ])
      expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
      expect(witnessed).toMatchObject({ anchorDigest: anchor.anchorDigest, seq: parent.lastSeq })
      if (change === 'new-origin') {
        await parent.enqueue('next-turn', {
          actor: parent.d.actor,
          content: [{ type: 'text', text: 'another child before old repair drain' }],
        })
        expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
        expect(await parent.scan({ type: 'x/observer/child-origin', toSeq: parent.lastSeq })).toHaveLength(2)
      }
      if (change === 'unknown-control')
        await parent.append([parent.ev('x/observer/foreign-control', {}, { ignorable: true })])
      release()
      if (change !== 'new-origin' && change !== 'unknown-control') await repair
      else {
        expect(await outcome).toBeInstanceOf(Error)
        expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
        witnessDrain = undefined
        witnessEntered = undefined
        if (change === 'unknown-control') {
          await expect(
            observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal }),
          ).rejects.toThrow('observerOriginRepairRequired')
          await parent.append([parent.ev('x/test/ordinary-progress', {}, { ignorable: true })])
          expect(parent.d.log.faulted).toBe(false)
          return
        }
        await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
      }
      expect(await backend(parent.key, 'otlp.root', {}, signal)).toMatchObject({
        supported: true,
        throughSeq: parent.lastSeq,
      })
      await expect(backend(parent.key, 'origin.child', originQuery, signal)).rejects.toThrow(
        'observerOriginIssuerRequired',
      ) // Covered attestation is not a replayable capability.
      if (change === 'fork-root' || change === 'fork-delegated') {
        const base = parent,
          boundarySeq = base.lastSeq
        parent = await host.createSession({
          key: 'user-fork',
          cwd: root,
          loop: { id: loop.id, version: loop.version },
          parent: { key: base.key, boundarySeq },
          skipBackgroundWriters: true,
          ...(change === 'fork-delegated'
            ? {
                delegation: {
                  kind: 'fork' as const,
                  creationId: 'actual-kernel-delegated-birth',
                  rootTaskId: 'kernel-birth-only',
                  generationDepth: 1,
                },
              }
            : {}),
        })
        expect(
          await backend(parent.key, 'origin.child', { version: 3, kind: 'own-birth' }, signal),
        ).toMatchObject({
          sessionId: parent.key,
          record: { ownStartSeq: boundarySeq + 1, parent: { sessionId: base.key, boundarySeq } },
        })
        expect(
          await parent.scan({ type: 'session/start', fromSeq: boundarySeq + 1, toSeq: boundarySeq + 1 }),
        ).toMatchObject([
          { seq: boundarySeq + 1, data: { key: parent.key, parent: { key: base.key, boundarySeq } } },
        ])
        initialEnrollment = true
        ordinaryWitness = true
        try {
          await observer(parent.key, 'installRules', { rulesVersion: 'v1' }, { credential: 'local', signal })
          await observer(
            parent.key,
            'enrollContinuation',
            { reason: 'fork', expectedPolicyRevision: 0 },
            { credential: 'local', signal },
          )
        } finally {
          initialEnrollment = false
          ordinaryWitness = false
        }
        if (change === 'fork-delegated') {
          await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
          expect(anchor).toMatchObject({
            version: 2,
            originSeal: { sessionId: parent.key, coveredSeq: parent.lastSeq },
          })
          expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
          expect(
            await backend(parent.key, 'origin.child', { version: 3, kind: 'own-birth' }, signal),
          ).toMatchObject({ record: null })
          return
        }
        expect(await backend(parent.key, 'otlp.root', {}, signal)).toMatchObject({ supported: true })
        await parent.enqueue('next-turn', {
          actor: parent.d.actor,
          content: [{ type: 'text', text: 'a real child from the independently enrolled user fork' }],
        })
        expect(await parent.run({ until: 'turn-end', signal })).toMatchObject({ reason: 'completed' })
        expect(
          await parent.scan({
            type: 'x/observer/child-origin',
            fromSeq: boundarySeq + 1,
            toSeq: parent.lastSeq,
          }),
        ).toHaveLength(1)
        await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal })
        expect(anchor).toMatchObject({
          version: 2,
          originSeal: { sessionId: parent.key, coveredSeq: parent.lastSeq },
        })
        expect(await backend(parent.key, 'otlp.root', {}, signal)).toMatchObject({
          supported: true,
          throughSeq: parent.lastSeq,
        })
      }
      if (change.startsWith('reopen-')) {
        expect(anchor).toMatchObject({
          version: 2,
          originSeal: { coveredSeq: parent.lastSeq, sessionId: parent.key },
        })
        const { createObserverCoordinator } = await import('@agnes/observability/observer')
        const { createObserverSourceCurrent } = await import(
          '../src/runtime/services/observer-source-current.js'
        )
        const currentLifetime = new AbortController()
        const oldCurrent = createObserverSourceCurrent(host.kernel, currentLifetime.signal).begin(
          parent.key,
          parent,
        )
        expect(oldCurrent.current()).toBe(true)
        const read: ObserverReadPort = {
          list: (cursor, limit, abort) =>
            backend('', 'list', { cursor, limit }, abort) as ReturnType<ObserverReadPort['list']>,
          scan: (id, query, abort) =>
            backend(id, 'scan', query, abort) as ReturnType<ObserverReadPort['scan']>,
          integrityAt: (id, seq, abort) => backend(id, 'integrityAt', { seq }, abort) as Promise<string>,
          privacy: (id, abort) =>
            backend(id, 'privacy', {}, abort) as ReturnType<ObserverReadPort['privacy']>,
        }
        let discoveryError: unknown
        const coordinator = createObserverCoordinator({
          read,
          discover: async (id) => {
            if (id === parent.key)
              try {
                await observer(id, 'reconcileLocal', {}, { credential: 'local', signal })
              } catch (error) {
                discoveryError = error
                throw error
              }
          },
          onCommitted: async () => {},
        })
        try {
          await coordinator.tick()
          const before = parent.lastSeq
          await parent.close()
          parent = await host.createSession({ key: parent.key, cwd: root, loop })
          expect(oldCurrent.current()).toBe(false)
          expect(parent.lastSeq).toBe(before)
          expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
          if (change === 'reopen-invalid') {
            if (anchor.version !== 2 || !anchor.originSeal) throw Error('missing real Core prefix seal')
            const originalSeal = anchor.originSeal
            for (const mutation of [
              { mac: '0'.repeat(64) },
              { producerIncarnation: '0'.repeat(64) },
              { sessionId: 'foreign-session' },
              { lane: 'foreign-lane' },
              { streamId: 'foreign-stream' },
              { continuityId: '00000000-0000-4000-8000-000000000002' },
              { bindingDigest: '0'.repeat(64) },
              { coveredSeq: originalSeal.coveredSeq - 1 },
              { integrityDigest: '0'.repeat(64) },
              { policyRevision: originalSeal.policyRevision + 1 },
              { version: 2 },
              { extra: true },
              { sessionId: 'x'.repeat(4097) },
            ]) {
              anchor = { ...anchor, originSeal: { ...originalSeal, ...mutation } } as typeof anchor
              await observer(parent.key, 'reconcileLocal', {}, { credential: 'local', signal }).catch(
                () => undefined,
              )
              expect(await backend(parent.key, 'otlp.root', {}, signal)).toEqual({ supported: false })
              expect(parent.lastSeq).toBe(before)
            }
            anchor = { ...anchor, originSeal: originalSeal }
          }
          if (change === 'reopen-foreign') {
            await host.close()
            const replacement = await createTestHost({
              dataDir: root,
              packages,
              disableSessionTitle: true,
              treeBudgetCredits: 20,
              env: { AGH_TELEMETRY_DISABLED: '1' },
              observer: {
                privateRoot: join(root, 'outside-fixture-witness'),
                rules: () => rules,
                authorize: async () => ({
                  actor,
                  policy: { revision: 0, telemetryDisabled: true, destinations: [] },
                }),
                integrityAt: async () => 'a'.repeat(64),
                fenceRequests() {},
                continuity: {
                  inspect: async () => ({ state: 'continuous' }),
                  enroll: async () => {
                    throw Error('must not enroll a foreign producer')
                  },
                  witness: async () => {
                    throw Error('must not witness a foreign producer')
                  },
                  executeRecovery: () => ({ result: Promise.resolve(anchor), drained: Promise.resolve() }),
                },
              },
            })
            cleanups.push(() => replacement.host.close())
            const foreign = await replacement.host.createSession({ key: parent.key, cwd: root })
            const foreignCommand = replacement.host.observerCommand,
              foreignRead = replacement.host.observerBackend
            if (!foreignCommand || !foreignRead) throw Error('missing replacement Observer ports')
            await expect(
              foreignCommand(foreign.key, 'reconcileLocal', {}, { credential: 'local', signal }),
            ).rejects.toThrow('observerOriginSealInvalid')
            expect(await foreignRead(foreign.key, 'otlp.root', {}, signal)).toEqual({
              supported: false,
            })
            await foreign.append([foreign.ev('x/test/ordinary-progress', {}, { ignorable: true })])
            expect(foreign.d.log.faulted).toBe(false)
            return
          }
          await coordinator.tick() // unchanged head; no child or ledger append wakes repair.
          if (discoveryError) throw discoveryError
          expect(parent.lastSeq).toBe(before)
          expect(await backend(parent.key, 'otlp.root', {}, signal)).toMatchObject({
            supported: true,
            throughSeq: before,
          })
          expect(oldCurrent.current()).toBe(false)
        } finally {
          currentLifetime.abort()
          await coordinator.dispose()
        }
      }
    } finally {
      release()
      await repair.catch(() => undefined)
    }
  },
)
