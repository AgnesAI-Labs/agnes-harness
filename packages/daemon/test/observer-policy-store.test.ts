import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsageStorageBudget } from '@agnes/observability/observer'
import { jcs } from '@agnes/protocol'
import * as system from '@agnes/system-node'
import { afterEach, expect, it, vi } from 'vitest'
import type {
  ObserverPolicyDocument,
  ObserverPolicyHead,
  ObserverPolicyIO,
  ObserverPolicyStoreOptions,
} from '../src/supervisor/observer-policy-contract.js'
import { createObserverPolicyStore } from '../src/supervisor/observer-policy-store.js'

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
const hash = (v: unknown) =>
  createHash('sha256')
    .update(jcs(v) + '\n')
    .digest('hex')
const io = <T>(result: Promise<T>): ObserverPolicyIO<T> => ({
  result,
  drained: result.then(
    () => undefined,
    () => undefined,
  ),
})
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const id = (n: number) => String(n).repeat(64)
const target = (revision = 6): ObserverPolicyDocument => ({
  version: 1,
  bindingId: id(1),
  policyNamespaceId: id(2),
  revision,
  minimumGrantRevisionByChannel: { otlp: revision, usage: revision, trajectory: revision },
  channels: {
    otlp: { enabled: false, routeGeneration: revision },
    usage: { enabled: false, routeGeneration: revision },
    trajectory: { enabled: false, routeGeneration: revision },
  },
})
async function fixture() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'observer-policy-')))
  roots.push(directory)
  let head: ObserverPolicyHead | undefined
  const events: string[] = []
  let cut = 0,
    calls = 0
  const budget = createUsageStorageBudget(16 * 1024 * 1024)
  const checkpoint = {
    replacementCost: (next: ObserverPolicyHead, previous: ObserverPolicyHead | undefined) => ({
      peakAdditionalBytes: Buffer.byteLength(`${jcs(next)}\n`) * 2,
      settledDeltaBytes:
        Buffer.byteLength(`${jcs(next)}\n`) - (previous ? Buffer.byteLength(`${jcs(previous)}\n`) : 0),
    }),
    read: async () => structuredClone(head),
    writeIfAbsent: (next: ObserverPolicyHead) =>
      io(
        (async () => {
          events.push('absent')
          if (head) throw Error('collision')
          head = structuredClone(next)
          if (++calls === cut) throw Error('lost result')
        })(),
      ),
    compareAndSwap: (digest: string, next: ObserverPolicyHead) =>
      io(
        (async () => {
          events.push('cas')
          if (!head || hash(head) !== digest) throw Error('collision')
          head = structuredClone(next)
          if (++calls === cut) throw Error('lost result')
        })(),
      ),
  }
  const options: ObserverPolicyStoreOptions = {
    directory,
    checkpoint,
    budget,
    admit: async () => {
      events.push('admit')
    },
  }
  return {
    directory,
    options,
    budget,
    events,
    head: () => head,
    crash: (n: number) => {
      cut = n
    },
    setHead: (value: ObserverPolicyHead | undefined) => {
      head = value
    },
  }
}
it('keeps cold reads empty and publishes outside intent before local marker then settles exact denied target', async () => {
  const f = await fixture(),
    store = createObserverPolicyStore(f.options)
  expect(await store.read()).toEqual({})
  expect(await readdir(f.directory)).toEqual([])
  expect(f.budget.used).toBe(0)
  const intent = await store.beginSetup(id(1), id(2), id(3))
  expect(f.head()).toMatchObject({ phase: 'intent', target: null })
  expect(JSON.parse(await readFile(join(f.directory, 'observer-policy-marker.json'), 'utf8'))).toMatchObject({
    phase: 'intent',
    operationId: id(3),
  })
  await store.finishSetup(intent, target())
  expect(await store.read()).toMatchObject({
    policy: target(),
    head: { phase: 'settled' },
    marker: { phase: 'settled' },
  })
  expect(f.events[0]).toBe('admit')
  expect(f.events[1]).toBe('absent')
  const sizes = await Promise.all(
    ['observer-policy.json', 'observer-policy-marker.json'].map(
      async (name) => (await readFile(join(f.directory, name))).length,
    ),
  )
  expect(f.budget.used).toBe(sizes.reduce((a, b) => a + b, 0) + Buffer.byteLength(jcs(f.head()) + '\n'))
})
it.each([1, 2, 3])(
  'waits original lost-result work and readbacks exact checkpoint at phase %s',
  async (cut) => {
    const f = await fixture()
    f.crash(cut)
    const store = createObserverPolicyStore(f.options)
    const intent = await store.beginSetup(id(1), id(2), id(3))
    await store.finishSetup(intent, target())
    expect((await createObserverPolicyStore(f.options).read()).policy).toEqual(target())
  },
)
it('refuses future, unknown and mismatched pairs instead of restoring a local positive policy', async () => {
  const f = await fixture(),
    store = createObserverPolicyStore(f.options)
  await writeFile(join(f.directory, 'observer-policy.json'), JSON.stringify({ version: 2 }), { mode: 0o600 })
  await expect(store.read()).rejects.toThrow('observerFormatUnsupported')
  await rm(join(f.directory, 'observer-policy.json'))
  const intent = await store.beginSetup(id(1), id(2), id(3))
  await store.finishSetup(intent, target())
  f.setHead(undefined)
  await expect(store.read()).rejects.toThrow('observerPolicyUnknown')
})
it('charges inventory and replacement peaks against the shared budget and preserves unknown holds through real drain', async () => {
  const f = await fixture()
  const other = f.budget.account('usage')
  other.reserve(f.budget.quota - 100, true)
  const store = createObserverPolicyStore(f.options)
  await expect(store.beginSetup(id(1), id(2), id(3))).rejects.toThrow('storageBlocked')
  expect(f.head()).toBeUndefined()
  expect(await readdir(f.directory)).toEqual([])
  expect(f.budget.used).toBe(f.budget.quota - 100)
})

it('retains replacement reservations after early rejection until the original checkpoint work really drains', async () => {
  const f = await fixture(),
    started = deferred(),
    drain = deferred()
  const original = f.options.checkpoint.writeIfAbsent
  f.options.checkpoint.writeIfAbsent = (next) => {
    started.resolve()
    return {
      result: Promise.reject(Error('lost result')),
      drained: drain.promise.then(async () => {
        await original(next).result
      }),
    }
  }
  const store = createObserverPolicyStore(f.options)
  let settled = false
  const pending = store.beginSetup(id(1), id(2), id(3)).finally(() => {
    settled = true
  })
  await started.promise
  expect(settled).toBe(false)
  expect(f.budget.used).toBeGreaterThan(0)
  expect(await readdir(f.directory)).toEqual([])
  await expect(store.beginSetup(id(1), id(2), id(4))).rejects.toThrow('observerMutationPending')
  drain.resolve()
  await pending
  expect(settled).toBe(true)
  expect(f.head()).toMatchObject({ phase: 'intent', operationId: id(3) })
})
it('admits retained temporary/orphan bytes and keeps the fixed shared account limit', async () => {
  const f = await fixture()
  await writeFile(join(f.directory, 'observer-policy.json.orphan.tmp'), 'orphan', { mode: 0o600 })
  f.options.admit = async (account) => {
    account.reserve(6, true)
  }
  const store = createObserverPolicyStore(f.options)
  const intent = await store.beginSetup(id(1), id(2), id(3))
  await store.finishSetup(intent, target())
  const files = await readdir(f.directory)
  const physical = (
    await Promise.all(files.map(async (name) => (await readFile(join(f.directory, name))).length))
  ).reduce((a, b) => a + b, 0)
  expect(f.budget.used).toBe(physical + Buffer.byteLength(jcs(f.head()) + '\n'))
  const other = await fixture()
  for (let n = 0; n < 16; n++) other.budget.account(`existing-${n}`)
  await expect(createObserverPolicyStore(other.options).beginSetup(id(1), id(2), id(3))).rejects.toThrow(
    'usageBudgetAccountsExceeded',
  )
  expect(other.head()).toBeUndefined()
})
it.each(['policy', 'marker', 'head'] as const)(
  'refuses an oversized closed %s without repair or file growth',
  async (kind) => {
    const f = await fixture(),
      store = createObserverPolicyStore(f.options)
    if (kind === 'head')
      f.setHead({ version: 1, padding: 'x'.repeat(16384) } as unknown as ObserverPolicyHead)
    else
      await writeFile(
        join(f.directory, kind === 'policy' ? 'observer-policy.json' : 'observer-policy-marker.json'),
        jcs({ version: 1, padding: 'x'.repeat(kind === 'policy' ? 65536 : 16384) }) + '\n',
        { mode: 0o600 },
      )
    await expect(store.read()).rejects.toThrow()
    expect(f.budget.used).toBe(0)
  },
)

it.each(
  (['intent', 'target', 'settled'] as const).flatMap((phase) => [
    { phase, replacement: false },
    { phase, replacement: true },
  ]),
)(
  'keeps a persisted $phase crash cut denied and resumes only the same explicit setup operation (replacement=$replacement)',
  async ({ phase, replacement }) => {
    const f = await fixture(),
      store = createObserverPolicyStore(f.options)
    if (replacement) {
      await store.finishSetup(await store.beginSetup(id(1), id(2), id(3)), target())
      const oldHead = (await store.read()).head
      if (!oldHead) throw Error('old head missing')
      const positive = target()
      positive.revision = 7
      positive.minimumGrantRevisionByChannel.usage = 7
      positive.channels.usage = { enabled: true, destinationId: 'approved', routeGeneration: 7 }
      await store.commit(positive, id(6), 'configure', oldHead)
      expect((await store.read()).policy?.channels.usage.enabled).toBe(true)
    }
    const previous = (await store.read()).head
    const next = target(replacement ? 8 : 6)
    next.policyNamespaceId = replacement ? id(4) : id(2)
    const operationId = replacement ? id(5) : id(3)
    const originalRead = f.options.checkpoint.read
    let armed = true
    f.options.checkpoint.read = async () => {
      const current = (await originalRead()) as ObserverPolicyHead | undefined
      if (armed && current?.operationId === operationId && current.phase === phase) {
        armed = false
        throw Error('checkpoint readback unavailable')
      }
      return current
    }
    await expect(
      (async () => {
        const intent = await store.beginSetup(id(1), next.policyNamespaceId, operationId, previous)
        await store.finishSetup(intent, next)
      })(),
    ).rejects.toThrow('checkpoint readback unavailable')
    // The original I/O/drain has settled. A fresh lifetime admits its complete physical inventory.
    const budget = createUsageStorageBudget(16 * 1024 * 1024)
    const reopened = createObserverPolicyStore({
      ...f.options,
      budget,
      admit: async (account) => {
        let size = Buffer.byteLength(`${jcs(f.head())}\n`)
        for (const name of await readdir(f.directory))
          size += (await readFile(join(f.directory, name))).length
        account.reserve(size, true)
      },
    })
    const cold = await reopened.read()
    expect(cold.policy).toBeUndefined()
    expect(cold.head).toMatchObject({ operationId, policyNamespaceId: next.policyNamespaceId })
    if (replacement && phase === 'intent') {
      const exact = f.head()
      if (!exact) throw Error('intent missing')
      f.setHead({ ...exact, baseDigest: id(9) })
      await expect(reopened.read()).rejects.toThrow('observerPolicyUnknown')
      f.setHead(exact)
    }
    await expect(reopened.beginSetup(id(1), id(8), id(9), cold.head)).rejects.toThrow('observerPolicyUnknown')
    if (replacement && phase === 'intent') {
      const { createObserverPolicyOwner } = await import('../src/supervisor/observer-policy.js')
      const owner = createObserverPolicyOwner({
        store: reopened,
        metadata: async () => ({ bindingId: id(1), fingerprint: id(7), evidence: 'unknown' }),
        authorize: async (context) => {
          if (!(context as { owner?: boolean }).owner) throw Error('ownerDenied')
          return { readOnly: false }
        },
        fence: () => {},
        fenceAcknowledged: async () => {},
        inventory: {
          begin: async () => ({ inventoryId: 'renewed-proof', genuinelyFresh: false }),
          sessions: async () => ({ keys: [], more: false }),
          revisions: async () => ({ rows: [], more: false }),
          finish: async () => {},
        },
      })
      const pending = await owner.get({}, { owner: true })
      expect(pending).toMatchObject({ state: 'unknown', canNewNamespace: true })
      if (pending.state !== 'unknown' || !pending.precondition) throw Error('renewed challenge missing')
      expect(
        await owner.enrollPolicy(
          {
            mode: 'newNamespace',
            precondition: pending.precondition,
            abandonPreviousObserverPermissions: true,
          },
          { owner: true },
        ),
      ).toMatchObject({ state: 'ready', policyNamespaceId: next.policyNamespaceId, revision: next.revision })
    } else {
      const resumed = await reopened.beginSetup(id(1), next.policyNamespaceId, operationId, cold.head)
      await reopened.finishSetup(resumed, next)
    }
    expect((await reopened.read()).head?.operationId).toBe(operationId)
    expect((await reopened.read()).policy).toEqual(next)
  },
)

it('recovers only the exact known normal transition and refuses stale namespace, base and floor changes', async () => {
  const f = await fixture(),
    store = createObserverPolicyStore(f.options)
  await store.finishSetup(await store.beginSetup(id(1), id(2), id(3)), target())
  const base = (await store.read()).head
  if (!base) throw Error('base missing')
  const next = target(7)
  next.minimumGrantRevisionByChannel = { otlp: 6, usage: 7, trajectory: 6 }
  next.channels = {
    ...target().channels,
    usage: { enabled: true, destinationId: 'approved', routeGeneration: 7 },
  }
  const originalRead = f.options.checkpoint.read
  let fail = true
  f.options.checkpoint.read = async () => {
    const current = await originalRead()
    if (fail && (current as ObserverPolicyHead | undefined)?.kind === 'configure') {
      fail = false
      throw Error('lost normal reply')
    }
    return current
  }
  await expect(store.commit(next, id(4), 'configure', base)).rejects.toThrow('lost normal reply')
  const budget = createUsageStorageBudget(16 * 1024 * 1024)
  const reopened = createObserverPolicyStore({
    ...f.options,
    budget,
    admit: async (account) => {
      let size = Buffer.byteLength(jcs(f.head()) + '\n')
      for (const name of await readdir(f.directory)) size += (await readFile(join(f.directory, name))).length
      account.reserve(size, true)
    },
  })
  const cold = await reopened.read()
  expect(cold.policy).toBeUndefined()
  const changed = structuredClone(next)
  changed.channels.trajectory.enabled = true
  await expect(reopened.commit(changed, id(4), 'configure', base)).rejects.toThrow('observerRevisionChanged')
  await reopened.commit(next, id(4), 'configure', base)
  expect((await reopened.read()).policy).toEqual(next)
  const latest = (await reopened.read()).head
  if (!latest) throw Error('settled missing')
  const invalid = structuredClone(next)
  invalid.revision++
  invalid.channels.trajectory.enabled = true
  await expect(reopened.commit(invalid, id(5), 'configure', latest)).rejects.toThrow(
    'observerRevisionChanged',
  )
  const beforeShrink = budget.used
  const shrink = structuredClone(next)
  shrink.revision = 8
  shrink.minimumGrantRevisionByChannel.usage = 8
  shrink.channels.usage = { enabled: true, destinationId: 'x', routeGeneration: 8 }
  await reopened.commit(shrink, id(6), 'configure', latest)
  expect(budget.used).toBeLessThan(beforeShrink)
  let physical = Buffer.byteLength(`${jcs(f.head())}\n`)
  for (const name of await readdir(f.directory)) physical += (await readFile(join(f.directory, name))).length
  expect(budget.used).toBe(physical)
})

it('reserves checkpoint-caused registry growth before any outside publication and refuses invalid cost evidence', async () => {
  const f = await fixture()
  f.budget.account('usage').reserve(f.budget.quota - 2048, true)
  const cost = f.options.checkpoint as typeof f.options.checkpoint & {
    replacementCost: (
      next: ObserverPolicyHead,
      previous: ObserverPolicyHead | undefined,
    ) => { peakAdditionalBytes: number; settledDeltaBytes: number }
  }
  const originalCost = cost.replacementCost
  cost.replacementCost = (next, previous) => {
    const planned = originalCost(next, previous)
    return {
      peakAdditionalBytes: planned.peakAdditionalBytes + 4096,
      settledDeltaBytes: planned.settledDeltaBytes + 2048,
    }
  }
  await expect(createObserverPolicyStore(f.options).beginSetup(id(1), id(2), id(3))).rejects.toThrow(
    'storageBlocked',
  )
  expect(f.head()).toBeUndefined()
  expect(await readdir(f.directory)).toEqual([])
  const invalid = await fixture()
  ;(invalid.options.checkpoint as typeof cost).replacementCost = () => ({
    peakAdditionalBytes: -1,
    settledDeltaBytes: 0,
  })
  await expect(createObserverPolicyStore(invalid.options).beginSetup(id(1), id(2), id(3))).rejects.toThrow(
    'storageBlocked',
  )
  expect(invalid.head()).toBeUndefined()
})

it('keeps the real paired files denied through inventory failure and resumes the same namespace after renewed proof', async () => {
  const { createObserverPolicyOwner } = await import('../src/supervisor/observer-policy.js')
  const f = await fixture(),
    store = createObserverPolicyStore(f.options)
  let fail = true
  const options: import('../src/supervisor/observer-policy-contract.js').ObserverPolicyOwnerOptions = {
    store,
    metadata: async () => ({ bindingId: id(1), fingerprint: id(2), evidence: 'unknown' }),
    authorize: async (context) => {
      if (!(context as { owner?: boolean }).owner) throw Error('ownerDenied')
      return { readOnly: false }
    },
    fence: () => {
      f.events.push('fence')
    },
    fenceAcknowledged: async () => {
      f.events.push('ack')
    },
    inventory: {
      begin: async () => ({ inventoryId: 'complete-binding', genuinelyFresh: false }),
      sessions: async () => {
        if (fail) throw Error('inventory unavailable')
        return { keys: ['retained'], more: false }
      },
      revisions: async () => ({ rows: [{ seq: 4, policyRevision: 19 }], more: false }),
      finish: async () => {},
    },
  }
  const context = { owner: true },
    owner = createObserverPolicyOwner(options)
  const cold = await owner.get({}, context)
  if (cold.state !== 'unknown' || !cold.precondition) throw Error('challenge missing')
  await expect(
    owner.enrollPolicy(
      { mode: 'newNamespace', precondition: cold.precondition, abandonPreviousObserverPermissions: true },
      context,
    ),
  ).rejects.toThrow('inventory unavailable')
  const pending = await store.read()
  expect(pending.policy).toBeUndefined()
  expect(pending.head?.phase).toBe('intent')
  expect(pending.marker?.phase).toBe('intent')
  expect(f.events.slice(0, 3)).toEqual(['fence', 'ack', 'admit'])
  fail = false
  const reopened = createObserverPolicyOwner(options)
  const retry = await reopened.get({}, context)
  if (retry.state !== 'unknown' || !retry.precondition) throw Error('retry missing')
  const ready = await reopened.enrollPolicy(
    { mode: 'newNamespace', precondition: retry.precondition, abandonPreviousObserverPermissions: true },
    context,
  )
  expect(ready).toMatchObject({
    state: 'ready',
    policyNamespaceId: pending.head?.policyNamespaceId,
    revision: 20,
  })
  expect((await store.read()).head?.operationId).toBe(pending.head?.operationId)
  expect((await store.read()).policy?.minimumGrantRevisionByChannel).toEqual({
    otlp: 20,
    usage: 20,
    trajectory: 20,
  })
})

it('retains a failed private replacement reservation until durable cleanup is proven', async () => {
  const f = await fixture(),
    store = createObserverPolicyStore(f.options)
  const replacement = vi.spyOn(system, 'renameWriteThroughSync').mockImplementation(() => {
    throw Error('directory durability unavailable')
  })
  try {
    await expect(store.beginSetup(id(1), id(2), id(3))).rejects.toThrow('directory durability unavailable')
    expect(f.head()).toMatchObject({ phase: 'intent' })
    expect(await readdir(f.directory)).toEqual([])
    expect(f.budget.used).toBeGreaterThan(Buffer.byteLength(`${jcs(f.head())}\n`))
    await expect(store.beginSetup(id(1), id(2), id(3), f.head())).rejects.toThrow('storageBlocked')
  } finally {
    replacement.mockRestore()
  }
})

it('composes the real outside checkpoint with one admitted physical budget and cold read-only metadata', async () => {
  const { mkdir, stat } = await import('node:fs/promises')
  const { createObserverPolicyPhysicalStorage } = await import(
    '../src/supervisor/observer-policy-checkpoint.js'
  )
  const root = await realpath(await mkdtemp(join(tmpdir(), 'observer-physical-policy-')))
  roots.push(root)
  const home = join(root, 'home'),
    outside = join(root, 'outside')
  await mkdir(home, { mode: 0o700 })
  const persistence = join(home, 'sessions.db')
  await writeFile(persistence, 'synthetic', { mode: 0o600 })
  const open = () =>
    createObserverPolicyPhysicalStorage({
      home,
      profile: 'synthetic',
      persistence,
      privateRoot: outside,
      signal: new AbortController().signal,
    })
  const { createObserverPolicyCurrent } = await import('@agnes/system-node/observer-policy-current')
  const local = createObserverPolicyCurrent({
    home,
    profile: 'synthetic',
    persistence,
    privateRoot: outside,
    canonical: jcs,
  })
  const physical = open()
  expect(await physical.store.read()).toEqual({})
  await expect(stat(outside)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(join(home, 'observability'))).rejects.toMatchObject({ code: 'ENOENT' })
  const metadata = await physical.metadata()
  const intent = await physical.store.beginSetup(metadata.bindingId, id(2), id(3))
  await physical.store.finishSetup(intent, { ...target(), bindingId: metadata.bindingId })
  expect((await physical.store.read()).policy?.revision).toBe(6)
  const used = physical.budget.used
  expect(used).toBeGreaterThan(0)
  await physical.admit()
  expect(physical.budget.used).toBe(used)
  expect((await open().store.read()).policy?.revision).toBe(6)
  const previous = await physical.store.read()
  const next = structuredClone(previous.policy!)
  next.revision++
  next.minimumGrantRevisionByChannel.otlp = next.revision
  next.channels.otlp = { enabled: false, routeGeneration: next.revision, configurationDigest: id(4) }
  const entered = deferred(),
    release = deferred(),
    originalSync = system.syncDirectory
  const barrier = vi.spyOn(system, 'syncDirectory').mockImplementation(async (directory) => {
    if (directory === outside) {
      entered.resolve()
      await release.promise
      expect(physical.isCurrent(previous.policy!, 'usage', previous.head)).toBe(true)
      expect(local.current(previous.policy!, 'usage', previous.head)).toBe(true)
      expect(physical.isCurrent(previous.policy!, 'otlp', previous.head)).toBe(false)
      expect(local.current(previous.policy!, 'otlp', previous.head)).toBe(false)
    }
    await originalSync(directory)
  })
  const committing = physical.store.commit(next, id(5), 'configure', previous.head)
  try {
    await entered.promise
    expect(physical.budget.used).toBeGreaterThan(used)
    expect(physical.isCurrent(previous.policy!, 'usage', previous.head)).toBe(true)
    expect(local.current(previous.policy!, 'usage', previous.head)).toBe(true)
    expect(physical.isCurrent(previous.policy!, 'otlp', previous.head)).toBe(false)
    expect(local.current(previous.policy!, 'otlp', previous.head)).toBe(false)
  } finally {
    release.resolve()
    await committing
    barrier.mockRestore()
  }
  expect(physical.isCurrent(next)).toBe(true)
  expect(local.current(next)).toBe(true)
  expect(local.check(next).settled?.policy).toEqual(next)
  const { createUsageContext } = await import('../src/supervisor/observer-usage-context.js')
  const usageOptions = {
    home,
    profile: 'synthetic',
    persistence,
    privateRoot: outside,
    signal: new AbortController().signal,
    read: {} as never,
    backend: async () => {
      throw Error('no source read for control bootstrap')
    },
    authority: async <T>(_id: string, _signal: AbortSignal, work: (signal: AbortSignal) => Promise<T>) =>
      work(new AbortController().signal),
    storage: physical,
  }
  let usage = createUsageContext(usageOptions)
  await usage.controlReady()
  await usage.close()
  const beforeReopen = physical.budget.used
  usage = createUsageContext(usageOptions)
  await usage.controlReady()
  await usage.close()
  expect(physical.budget.used).toBeGreaterThanOrEqual(beforeReopen)
  const pending = physical.budget.account('outside-registry:pending')
  pending.reserve(4096, true)
  await writeFile(join(outside, '.pending-22222222-2222-2222-2222-222222222222'), Buffer.alloc(4096), {
    mode: 0o600,
  })
  pending.quarantine()
  const heldCharge = physical.budget.used
  usage = createUsageContext(usageOptions)
  await expect(usage.controlReady()).rejects.toThrow('storageBlocked')
  await usage.close()
  expect(physical.budget.used).toBe(heldCharge)
  expect(pending.used).toBe(4096)
  const registry = JSON.parse(await readFile(join(outside, 'registry.json'), 'utf8'))
  expect(registry).toMatchObject({ version: 1, continuityId: expect.any(String) })
  await writeFile(
    join(outside, 'registry.json'),
    JSON.stringify({ version: 1, continuityId: '11111111-1111-1111-1111-111111111111' }) + '\n',
    { mode: 0o600 },
  )
  expect(physical.isCurrent(next)).toBe(false)
  expect(local.current(next)).toBe(false)
  await expect(physical.store.read()).rejects.toThrow('observerPolicyUnknown')
  // A quota refusal must precede outside registry creation as well as checkpoint growth.
  const deniedHome = join(root, 'denied')
  await mkdir(deniedHome, { mode: 0o700 })
  const deniedDb = join(deniedHome, 'sessions.db')
  await writeFile(deniedDb, 'synthetic', { mode: 0o600 })
  const deniedRoot = join(root, 'denied-outside')
  const denied = createObserverPolicyPhysicalStorage({
    home: deniedHome,
    profile: 'synthetic',
    persistence: deniedDb,
    privateRoot: deniedRoot,
    signal: new AbortController().signal,
  })
  await denied.admit()
  denied.budget.account('synthetic-held-io').reserve(denied.budget.quota, true)
  await expect(denied.store.beginSetup((await denied.metadata()).bindingId, id(2), id(3))).rejects.toThrow(
    'storageBlocked',
  )
  await expect(stat(deniedRoot)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['settled', 'target'] as const)(
  'persists the fixed negative usage/trajectory pair through a %s checkpoint cut',
  async (phase) => {
    const f = await fixture(),
      store = createObserverPolicyStore(f.options)
    const initial = target()
    initial.channels.usage = {
      enabled: true,
      destinationId: 'usage',
      configurationDigest: id(4),
      routeGeneration: initial.revision,
    }
    initial.channels.trajectory = {
      enabled: true,
      destinationId: 'trajectory',
      routeGeneration: initial.revision,
    }
    // Setup itself remains all-denied; select each channel through ordinary exact CAS.
    const intent = await store.beginSetup(id(1), id(2), id(3))
    await store.finishSetup(intent, target())
    for (const channel of ['usage', 'trajectory'] as const) {
      const previous = await store.read(),
        next = structuredClone(previous.policy!)
      next.revision++
      next.minimumGrantRevisionByChannel[channel] = next.revision
      next.channels[channel] = { ...initial.channels[channel], routeGeneration: next.revision }
      await store.commit(next, id(channel === 'usage' ? 4 : 5), 'configure', previous.head)
    }
    const previous = await store.read(),
      next = structuredClone(previous.policy!)
    next.revision++
    for (const channel of ['usage', 'trajectory'] as const) {
      next.minimumGrantRevisionByChannel[channel] = next.revision
      next.channels[channel].routeGeneration = next.revision
    }
    const originalRead = f.options.checkpoint.read
    let armed = phase === 'target'
    f.options.checkpoint.read = async () => {
      const head = (await originalRead()) as ObserverPolicyHead | undefined
      if (armed && head?.operationId === id(6) && head.phase === 'target') {
        armed = false
        throw Error('checkpoint readback unavailable')
      }
      return head
    }
    if (phase === 'target')
      await expect(store.commit(next, id(6), 'configure', previous.head)).rejects.toThrow(
        'checkpoint readback unavailable',
      )
    else await store.commit(next, id(6), 'configure', previous.head)
    const reopened = createObserverPolicyStore({
      ...f.options,
      budget: createUsageStorageBudget(16 * 1024 * 1024),
      admit: async (account) => {
        let bytes = Buffer.byteLength(`${jcs(f.head())}\n`)
        for (const name of await readdir(f.directory))
          bytes += (await readFile(join(f.directory, name))).length
        account.reserve(bytes, true)
      },
    })
    if (phase === 'target') {
      expect((await reopened.read()).policy).toBeUndefined()
      const pending = (await reopened.read()).head
      expect(pending).toMatchObject({ phase: 'target', target: next })
      await reopened.commit(next, id(6), 'configure', pending)
    }
    expect((await reopened.read()).policy).toEqual(next)
    expect(next.channels.otlp).toEqual(previous.policy!.channels.otlp)
    expect(next.minimumGrantRevisionByChannel.otlp).toBe(previous.policy!.minimumGrantRevisionByChannel.otlp)
  },
)

it.each(['enable', 'destination', 'digest', 'otlp', 'floor', 'route'] as const)(
  'refuses a negative pair that also changes %s',
  async (mutation) => {
    const f = await fixture(),
      store = createObserverPolicyStore(f.options)
    const intent = await store.beginSetup(id(1), id(2), id(3))
    await store.finishSetup(intent, target())
    const previous = await store.read(),
      next = structuredClone(previous.policy!)
    next.revision++
    for (const channel of ['usage', 'trajectory'] as const) {
      next.minimumGrantRevisionByChannel[channel] = next.revision
      next.channels[channel].routeGeneration = next.revision
    }
    if (mutation === 'enable') next.channels.usage.enabled = true
    if (mutation === 'destination') next.channels.trajectory.destinationId = 'changed'
    if (mutation === 'digest') next.channels.usage.configurationDigest = id(4)
    if (mutation === 'otlp') {
      next.channels.otlp.routeGeneration = next.revision
      next.minimumGrantRevisionByChannel.otlp = next.revision
    }
    if (mutation === 'floor') next.minimumGrantRevisionByChannel.trajectory--
    if (mutation === 'route') next.channels.trajectory.routeGeneration--
    await expect(store.commit(next, id(4), 'configure', previous.head)).rejects.toThrow(
      'observerRevisionChanged',
    )
    expect((await store.read()).policy).toEqual(previous.policy)
  },
)
