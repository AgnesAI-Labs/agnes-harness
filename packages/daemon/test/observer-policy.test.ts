import { expect, it } from 'vitest'
import { createObserverPolicyOwner } from '../src/supervisor/observer-policy.js'
import type {
  ObserverPolicyDocument,
  ObserverPolicyHead,
  ObserverPolicyOwnerOptions,
} from '../src/supervisor/observer-policy-contract.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const id = (n: number) => String(n).repeat(64)
function fixture() {
  let policy: ObserverPolicyDocument | undefined
  let head: ObserverPolicyHead | undefined
  let metadata = {
    bindingId: id(1),
    fingerprint: id(2),
    evidence: 'unknown' as 'unknown' | 'fresh' | 'unenrolled' | 'unsafe' | 'futureFormat',
  }
  let maximum = 5
  const events: string[] = []
  const options: ObserverPolicyOwnerOptions = {
    store: {
      beginSetup: async (bindingId, namespace, operationId) => {
        events.push('intent')
        return {
          version: 1,
          bindingId,
          policyNamespaceId: namespace,
          operationId,
          phase: 'intent',
          baseDigest: null,
          baseRevision: null,
          targetDigest: null,
          revision: null,
          kind: 'setup',
          target: null,
        }
      },
      finishSetup: async (intent, target) => {
        await options.store.commit(target, intent.operationId, 'setup')
      },
      read: async () => ({
        ...(policy ? { policy } : {}),
        ...(head ? { head } : {}),
        ...(head
          ? {
              marker: {
                version: 1,
                operationId: head.operationId,
                headDigest: 'unused',
                phase: 'settled' as const,
              },
            }
          : {}),
      }),
      commit: async (target, operationId, kind) => {
        events.push('commit')
        policy = structuredClone(target)
        head = {
          version: 1,
          bindingId: target.bindingId,
          policyNamespaceId: target.policyNamespaceId,
          operationId,
          phase: 'settled',
          baseDigest: null,
          baseRevision: null,
          targetDigest: 'unused',
          revision: target.revision,
          kind,
          target,
        }
      },
    },
    metadata: async () => metadata,
    authorize: async (context, write, session) => {
      const value = context as { owner?: boolean; readOnly?: boolean }
      if (!value?.owner || (session && session !== 'owned')) throw Error('ownerDenied')
      if (write && value.readOnly) throw Error('readOnly')
      return { readOnly: value.readOnly === true }
    },
    fence: () => {
      events.push('fence')
    },
    fenceAcknowledged: async () => {
      events.push('ack')
    },
    inventory: {
      begin: async () => {
        events.push('inventory')
        return { inventoryId: 'inventory', genuinelyFresh: metadata.evidence === 'fresh' }
      },
      sessions: async () => ({ keys: ['owned'], more: false }),
      revisions: async () => ({ rows: [{ seq: 1, policyRevision: maximum }], more: false }),
      finish: async () => {
        events.push('barrier')
      },
    },
    destination: (_channel, destinationId) =>
      destinationId === 'approved' ? { endpointHost: 'collector.example', approved: true } : undefined,
    session: {
      activate: async () => {
        events.push('activate')
      },
      revoke: async () => {
        events.push('revoke')
      },
      enrollContinuation: async () => {
        events.push('continuation')
      },
    },
  }
  return {
    options,
    events,
    setMetadata: (value: typeof metadata) => {
      metadata = value
    },
    metadata: () => metadata,
    setMaximum: (value: number) => {
      maximum = value
    },
  }
}
const ownerContext = { owner: true }
it('keeps cold missing evidence unknown, requires explicit abandonment and creates fresh denied floors from complete inventory', async () => {
  const f = fixture(),
    owner = createObserverPolicyOwner(f.options)
  const cold = await owner.get({}, ownerContext)
  expect(cold.state).toBe('unknown')
  expect(cold).not.toHaveProperty('revision')
  expect(f.events).toEqual([])
  expect(cold).toHaveProperty('precondition')
  if (cold.state !== 'unknown' || !cold.precondition) throw Error('setup challenge missing')
  await expect(
    owner.enrollPolicy({ mode: 'firstSetup', precondition: cold.precondition }, ownerContext),
  ).rejects.toThrow('observerPolicyUnknown')
  const challenge = await owner.get({}, ownerContext)
  if (challenge.state !== 'unknown' || !challenge.precondition) throw Error('setup challenge missing')
  const ready = await owner.enrollPolicy(
    { mode: 'newNamespace', precondition: challenge.precondition, abandonPreviousObserverPermissions: true },
    ownerContext,
  )
  expect(ready).toMatchObject({
    state: 'ready',
    revision: 6,
    channels: { otlp: { enabled: false }, usage: { enabled: false }, trajectory: { enabled: false } },
  })
  expect(f.events).toEqual(['fence', 'ack', 'inventory', 'intent', 'barrier', 'commit'])
  await expect(
    owner.enrollPolicy(
      {
        mode: 'newNamespace',
        precondition: challenge.precondition,
        abandonPreviousObserverPermissions: true,
      },
      ownerContext,
    ),
  ).rejects.toThrow('observerSetupChanged')
})
it('serializes global namespace CAS and preserves unaffected channel floors; owner/readOnly/session guards remain backend', async () => {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const owner = createObserverPolicyOwner(f.options)
  const cold = await owner.get({}, ownerContext)
  expect(cold.state).toBe('required')
  if (cold.state !== 'required') throw Error('required missing')
  const ready = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: cold.precondition },
    ownerContext,
  )
  if (ready.state !== 'ready') throw Error('ready missing')
  await expect(
    owner.enrollPolicy({ mode: 'firstSetup', precondition: ready.precondition }, ownerContext),
  ).rejects.toThrow('observerPolicyUnknown')
  const cas = { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: ready.revision }
  const configured = await owner.configure(
    { ...cas, channel: 'usage', enabled: true, destinationId: 'approved' },
    ownerContext,
  )
  expect(configured).toMatchObject({
    state: 'ready',
    revision: 7,
    channels: { usage: { enabled: true, endpointHost: 'collector.example' }, trajectory: { enabled: false } },
  })
  await expect(
    owner.configure({ ...cas, channel: 'trajectory', enabled: false }, ownerContext),
  ).rejects.toThrow('observerRevisionChanged')
  await expect(
    owner.activate(
      {
        ...cas,
        expectedPolicyNamespaceId: id(9),
        sessionId: 'owned',
        channel: 'usage',
        destinationId: 'approved',
      },
      ownerContext,
    ),
  ).rejects.toThrow('observerRevisionChanged')
  await expect(owner.get({}, {})).rejects.toThrow('ownerDenied')
  await expect(
    owner.get({ probe: true } as unknown as Parameters<typeof owner.get>[0], ownerContext),
  ).rejects.toThrow('observerSetupChanged')
  await expect(
    owner.configure({ ...cas, channel: 'usage', enabled: false }, { owner: true, readOnly: true }),
  ).rejects.toThrow('readOnly')
  await expect(owner.get({ sessionId: 'foreign' }, ownerContext)).rejects.toThrow('ownerDenied')
  const stored = await f.options.store.read()
  expect(stored.policy?.minimumGrantRevisionByChannel).toEqual({ otlp: 6, usage: 7, trajectory: 6 })
  const approvedDestination = f.options.destination
  f.options.destination = () => ({
    endpointHost: 'https://user:secret@collector.example/private/state',
    approved: true,
  })
  const sanitized = JSON.stringify(await owner.get({}, ownerContext))
  expect(sanitized).not.toContain('secret')
  expect(sanitized).not.toContain('/private/state')
  if (approvedDestination) f.options.destination = approvedDestination
  const latest = { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: 7 }
  await owner.activate(
    { ...latest, sessionId: 'owned', channel: 'usage', destinationId: 'approved' },
    ownerContext,
  )
  expect(f.events.slice(-3)).toEqual(['fence', 'ack', 'activate'])
  await owner.revoke(
    { ...latest, sessionId: 'owned', channel: 'usage', destinationId: 'approved' },
    ownerContext,
  )
  expect(f.events.slice(-3)).toEqual(['fence', 'ack', 'revoke'])
  await owner.enrollContinuation({ ...latest, sessionId: 'owned', reason: 'restore' }, ownerContext)
  expect(f.events.slice(-3)).toEqual(['fence', 'ack', 'continuation'])
})
it('refuses channel 3 without a destination and enrolls its empty catalog only before a changed enable commits', async () => {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const owner = createObserverPolicyOwner(f.options)
  const cold = await owner.get({}, ownerContext)
  if (cold.state !== 'required') throw Error('required missing')
  const ready = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: cold.precondition },
    ownerContext,
  )
  if (ready.state !== 'ready') throw Error('ready missing')
  const cas = { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: ready.revision }
  // An enabled channel 3 with nothing to share would turn the Observer on: a fixed refusal, no commit.
  const before = f.events.length
  await expect(
    owner.configure({ ...cas, channel: 'trajectory', enabled: true }, ownerContext),
  ).rejects.toThrow('observerDestinationRequired')
  expect(f.events.slice(before)).not.toContain('commit')
  // No installed channel 3 owner: the approved route alone cannot enable it.
  await expect(
    owner.configure(
      { ...cas, channel: 'trajectory', enabled: true, destinationId: 'approved' },
      ownerContext,
    ),
  ).rejects.toThrow('observerSourceUnsupported')
  f.options.trajectoryEnrollment = async () => {
    f.events.push('enroll')
    throw Error('syntheticQuotaFailure')
  }
  await expect(
    owner.configure(
      { ...cas, channel: 'trajectory', enabled: true, destinationId: 'approved' },
      ownerContext,
    ),
  ).rejects.toThrow('storageBlocked')
  expect(f.events.slice(-1)).toEqual(['enroll'])
  f.options.trajectoryEnrollment = async () => {
    f.events.push('enroll')
  }
  const enabled = await owner.configure(
    { ...cas, channel: 'trajectory', enabled: true, destinationId: 'approved' },
    ownerContext,
  )
  expect(f.events.slice(-4)).toEqual(['fence', 'ack', 'enroll', 'commit'])
  expect(enabled).toMatchObject({ channels: { trajectory: { enabled: true, destinationId: 'approved' } } })
  if (enabled.state !== 'ready') throw Error('ready missing')
  const stored = await f.options.store.read()
  expect(stored.policy?.minimumGrantRevisionByChannel.trajectory).toBe(enabled.revision)
  // An unchanged selection neither re-enrolls nor commits.
  await owner.configure(
    {
      expectedPolicyNamespaceId: enabled.policyNamespaceId,
      expectedPolicyRevision: enabled.revision,
      channel: 'trajectory',
      enabled: true,
      destinationId: 'approved',
    },
    ownerContext,
  )
  expect(f.events.slice(-2)).toEqual(['fence', 'ack'])
})
it('rotates setup challenges on metadata changes and restart and refuses unsafe inventory/overflow', async () => {
  const f = fixture(),
    owner = createObserverPolicyOwner(f.options)
  const first = await owner.get({}, ownerContext)
  expect(first).toHaveProperty('precondition')
  if (first.state !== 'unknown' || !first.precondition) throw Error('challenge missing')
  f.setMetadata({ ...f.metadata(), fingerprint: id(3) })
  await expect(
    owner.enrollPolicy(
      { mode: 'newNamespace', precondition: first.precondition, abandonPreviousObserverPermissions: true },
      ownerContext,
    ),
  ).rejects.toThrow('observerSetupChanged')
  const second = await owner.get({}, ownerContext)
  expect(second).not.toEqual(first)
  if (second.state !== 'unknown' || !second.precondition) throw Error('challenge missing')
  await expect(
    createObserverPolicyOwner(f.options).enrollPolicy(
      { mode: 'newNamespace', precondition: second.precondition, abandonPreviousObserverPermissions: true },
      ownerContext,
    ),
  ).rejects.toThrow('observerSetupChanged')
  f.setMaximum(Number.MAX_SAFE_INTEGER)
  await expect(
    owner.enrollPolicy(
      { mode: 'newNamespace', precondition: second.precondition, abandonPreviousObserverPermissions: true },
      ownerContext,
    ),
  ).rejects.toThrow('observerInventoryIncomplete')
  expect((await f.options.store.read()).policy).toBeUndefined()
})

it('fences quota failure and returns a new explicit denied setup challenge without publishing previous selections', async () => {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const owner = createObserverPolicyOwner(f.options)
  const cold = await owner.get({}, ownerContext)
  if (cold.state !== 'required') throw Error('required missing')
  const ready = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: cold.precondition },
    ownerContext,
  )
  if (ready.state !== 'ready') throw Error('ready missing')
  f.options.store.commit = async () => {
    f.events.push('quota')
    throw Error('storageBlocked')
  }
  await expect(
    owner.configure(
      {
        expectedPolicyNamespaceId: ready.policyNamespaceId,
        expectedPolicyRevision: ready.revision,
        channel: 'usage',
        enabled: false,
        destinationId: 'approved',
      },
      ownerContext,
    ),
  ).rejects.toThrow('storageBlocked')
  expect(f.events.slice(-3)).toEqual(['fence', 'ack', 'quota'])
  const denied = await owner.get({}, ownerContext)
  expect(denied.state).toBe('unknown')
  expect(denied).not.toHaveProperty('channels')
  expect(denied).toHaveProperty('precondition')
})
it('admits only one mutation while the original priority fence is held', async () => {
  const f = fixture()
  const held = deferred(),
    entered = deferred()
  f.options.fenceAcknowledged = async () => {
    entered.resolve()
    await held.promise
  }
  const owner = createObserverPolicyOwner(f.options)
  const cold = await owner.get({}, ownerContext)
  if (cold.state !== 'unknown' || !cold.precondition) throw Error('challenge missing')
  const input = {
    mode: 'newNamespace' as const,
    precondition: cold.precondition,
    abandonPreviousObserverPermissions: true as const,
  }
  const pending = owner.enrollPolicy(input, ownerContext)
  await entered.promise
  expect((await owner.get({}, ownerContext)).state).toBe('unknown')
  await expect(owner.enrollPolicy(input, ownerContext)).rejects.toThrow('observerMutationPending')
  expect(f.events).toEqual(['fence'])
  held.resolve()
  await pending
})
it.each(['unsafe', 'futureFormat'] as const)(
  'refuses %s metadata without minting setup actions',
  async (evidence) => {
    const f = fixture()
    f.setMetadata({ ...f.metadata(), evidence })
    const cold = await createObserverPolicyOwner(f.options).get({}, ownerContext)
    expect(cold.state).toBe('unknown')
    expect(cold).not.toHaveProperty('precondition')
    expect(f.events).toEqual([])
  },
)
it('requires a complete strictly advancing inventory across retained identities and preserves known checkpoint B', async () => {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const owner = createObserverPolicyOwner(f.options)
  const first = await owner.get({}, ownerContext)
  if (first.state !== 'required') throw Error('required missing')
  const ready = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: first.precondition },
    ownerContext,
  )
  if (ready.state !== 'ready') throw Error('ready missing')
  f.setMaximum(1)
  const current = await owner.get({}, ownerContext)
  if (current.state !== 'ready') throw Error('ready missing')
  const replaced = await owner.enrollPolicy(
    { mode: 'newNamespace', precondition: current.precondition, abandonPreviousObserverPermissions: true },
    ownerContext,
  )
  expect(replaced).toMatchObject({ state: 'ready', revision: 7 })
  if (replaced.state !== 'ready') throw Error('ready missing')
  expect(replaced.policyNamespaceId).not.toBe(ready.policyNamespaceId)
  if (!f.options.inventory) throw Error('inventory missing')
  f.options.inventory.sessions = async () => ({ keys: [], more: true })
  const latest = await owner.get({}, ownerContext)
  if (latest.state !== 'ready') throw Error('ready missing')
  await expect(
    owner.enrollPolicy(
      { mode: 'newNamespace', precondition: latest.precondition, abandonPreviousObserverPermissions: true },
      ownerContext,
    ),
  ).rejects.toThrow('observerInventoryIncomplete')
  expect((await owner.get({}, ownerContext)).state).toBe('unknown')
})

it('resumes an exact pending configure under current denial without minting another revision or operation', async () => {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const owner = createObserverPolicyOwner(f.options)
  const first = await owner.get({}, ownerContext)
  if (first.state !== 'required') throw Error('required missing')
  const ready = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: first.precondition },
    ownerContext,
  )
  if (ready.state !== 'ready') throw Error('ready missing')
  const cas = { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: ready.revision }
  await owner.configure({ ...cas, channel: 'usage', enabled: true, destinationId: 'approved' }, ownerContext)
  const stored = await f.options.store.read()
  if (!stored.policy || !stored.head) throw Error('settled missing')
  const pending = { ...stored.head, phase: 'target' as const, baseRevision: ready.revision }
  f.options.store.read = async () => ({ head: pending })
  const reopened = createObserverPolicyOwner(f.options)
  expect((await reopened.get({}, ownerContext)).state).toBe('unknown')
  await expect(
    reopened.configure(
      { ...cas, channel: 'trajectory', enabled: true, destinationId: 'approved' },
      ownerContext,
    ),
  ).rejects.toThrow('observerRevisionChanged')
  let recovered: ObserverPolicyDocument | undefined
  f.options.store.commit = async (target, operationId) => {
    expect(operationId).toBe(pending.operationId)
    recovered = target
    f.options.store.read = async () => stored
  }
  const result = await reopened.configure(
    { ...cas, channel: 'usage', enabled: true, destinationId: 'approved' },
    ownerContext,
  )
  expect(result).toMatchObject({ state: 'ready', revision: 7 })
  expect(recovered).toEqual(stored.policy)
})

it('initializes zero only with trusted genuinely fresh empty inventory, and folds every retained session before a replacement', async () => {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'fresh' })
  const inventory = f.options.inventory
  if (!inventory) throw Error('inventory missing')
  inventory.sessions = async () => ({ keys: [], more: false })
  const owner = createObserverPolicyOwner(f.options)
  const first = await owner.get({}, ownerContext)
  if (first.state !== 'required') throw Error('required missing')
  const fresh = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: first.precondition },
    ownerContext,
  )
  expect(fresh).toMatchObject({ state: 'ready', revision: 0 })
  f.setMetadata({ ...f.metadata(), evidence: 'unknown' })
  inventory.begin = async () => ({ inventoryId: 'all-retained', genuinelyFresh: false })
  inventory.sessions = async () => ({ keys: ['earlier-identity', 'latest-identity'], more: false })
  inventory.revisions = async (_inventory, session) => ({
    rows: [{ seq: 4, policyRevision: session === 'earlier-identity' ? 21 : 3 }],
    more: false,
  })
  const current = await owner.get({}, ownerContext)
  if (current.state !== 'ready') throw Error('ready missing')
  const replaced = await owner.enrollPolicy(
    { mode: 'newNamespace', precondition: current.precondition, abandonPreviousObserverPermissions: true },
    ownerContext,
  )
  expect(replaced).toMatchObject({ state: 'ready', revision: 22 })
  expect((await f.options.store.read()).policy?.minimumGrantRevisionByChannel).toEqual({
    otlp: 22,
    usage: 22,
    trajectory: 22,
  })
})

it('binds legacy writes to the current owner queue, persists denial before save, and never enables an unknown draft', async () => {
  const { createObserverPolicyLegacyAdapter } = await import('../src/supervisor/observer-policy.js')
  const { sha256Hex } = await import('@agnes/protocol')
  const f = fixture(),
    owner = createObserverPolicyOwner(f.options)
  let settings: import('@agnes/protocol/gen/app-server').ObservabilitySettings = { enabled: false }
  let fail = false
  const saves: (typeof settings)[] = []
  const result = () => ({
    settings,
    health: { status: 'disabled' as const, queued: 0, dropped: 0, failures: 0 },
  })
  const adapter = createObserverPolicyLegacyAdapter(owner, {
    read: async () => result(),
    save: async (value) => {
      f.events.push('legacy-save')
      if (fail) throw Error('save failed')
      settings = value
      saves.push(value)
      return result()
    },
    probe: async () => ({ ...result(), connection: 'ok' }),
    describe: async (value) => ({
      configurationDigest: sha256Hex(JSON.stringify(value)),
      destinationId: 'approved',
    }),
  })
  expect(await adapter({}, ownerContext)).toMatchObject({ settings: { enabled: false } })
  expect(f.events).toEqual([])
  await expect(
    adapter({ settings: { enabled: true, endpoint: 'https://collector.example' } }, ownerContext),
  ).rejects.toThrow('observerPolicyUnknown')
  expect(f.events).toEqual([])
  await adapter({ settings: { enabled: false, endpoint: 'https://collector.example' } }, ownerContext)
  expect(saves.at(-1)).toEqual({ enabled: false, endpoint: 'https://collector.example' })
  expect(f.events).toEqual(['fence', 'ack', 'legacy-save'])
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const cold = await owner.get({}, ownerContext)
  if (cold.state !== 'required') throw Error('required missing')
  await owner.enrollPolicy({ mode: 'firstSetup', precondition: cold.precondition }, ownerContext)
  f.events.length = 0
  await adapter({ settings: { enabled: true, endpoint: 'https://collector.example' } }, ownerContext)
  expect(f.events).toEqual(['fence', 'ack', 'commit', 'legacy-save', 'commit'])
  const stored = await f.options.store.read()
  expect(stored.policy?.minimumGrantRevisionByChannel).toEqual({ otlp: 8, usage: 6, trajectory: 6 })
  expect(stored.policy?.channels.otlp.enabled).toBe(true)
  const previous = saves.length
  await adapter(
    { settings: { enabled: true, endpoint: 'https://arbitrary.invalid' }, test: true },
    ownerContext,
  )
  expect(saves).toHaveLength(previous)
  fail = true
  await expect(adapter({ settings: { enabled: true } }, ownerContext)).rejects.toThrow('save failed')
  expect((await f.options.store.read()).policy?.channels.otlp.enabled).toBe(false)
  await expect(adapter({ settings: { enabled: true } }, { owner: true, readOnly: true })).rejects.toThrow(
    'readOnly',
  )
})

it.each(['unsafe', 'futureFormat'] as const)(
  'refuses direct mutations after settled policy metadata becomes %s while fencing negative actions',
  async (evidence) => {
    const f = fixture()
    f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
    const owner = createObserverPolicyOwner(f.options)
    const cold = await owner.get({}, ownerContext)
    if (cold.state !== 'required') throw Error('required missing')
    const denied = await owner.enrollPolicy(
      { mode: 'firstSetup', precondition: cold.precondition },
      ownerContext,
    )
    if (denied.state !== 'ready') throw Error('ready missing')
    const enabled = await owner.configure(
      {
        expectedPolicyNamespaceId: denied.policyNamespaceId,
        expectedPolicyRevision: denied.revision,
        channel: 'usage',
        enabled: true,
        destinationId: 'approved',
      },
      ownerContext,
    )
    if (enabled.state !== 'ready') throw Error('enabled missing')
    const cas = {
      expectedPolicyNamespaceId: enabled.policyNamespaceId,
      expectedPolicyRevision: enabled.revision,
    }
    const previous = structuredClone((await f.options.store.read()).policy)
    f.setMetadata({ ...f.metadata(), evidence })
    f.events.length = 0
    const reason = evidence === 'unsafe' ? 'observerBindingUnsafe' : 'observerFormatUnsupported'
    await expect(
      owner.configure(
        { ...cas, channel: 'trajectory', enabled: true, destinationId: 'approved' },
        ownerContext,
      ),
    ).rejects.toThrow(reason)
    await expect(
      owner.activate(
        { ...cas, sessionId: 'owned', channel: 'usage', destinationId: 'approved' },
        ownerContext,
      ),
    ).rejects.toThrow(reason)
    await expect(
      owner.enrollContinuation({ ...cas, sessionId: 'owned', reason: 'restore' }, ownerContext),
    ).rejects.toThrow(reason)
    expect(f.events).toEqual([])
    await expect(
      owner.configure({ ...cas, channel: 'usage', enabled: false, destinationId: 'approved' }, ownerContext),
    ).rejects.toThrow(reason)
    expect(f.events).toEqual(['fence', 'ack'])
    await expect(
      owner.revoke({ ...cas, sessionId: 'owned', channel: 'usage', destinationId: 'approved' }, ownerContext),
    ).rejects.toThrow(reason)
    expect(f.events).toEqual(['fence', 'ack', 'fence', 'ack'])
    expect((await f.options.store.read()).policy).toEqual(previous)
    expect(await owner.get({}, ownerContext)).toMatchObject({ state: 'unknown', reason })
  },
)

async function enabledOwner() {
  const f = fixture()
  f.setMetadata({ ...f.metadata(), evidence: 'unenrolled' })
  const owner = createObserverPolicyOwner(f.options)
  const cold = await owner.get({}, ownerContext)
  if (cold.state !== 'required') throw Error('required missing')
  const denied = await owner.enrollPolicy(
    { mode: 'firstSetup', precondition: cold.precondition },
    ownerContext,
  )
  if (denied.state !== 'ready') throw Error('ready missing')
  const ready = await owner.configure(
    {
      expectedPolicyNamespaceId: denied.policyNamespaceId,
      expectedPolicyRevision: denied.revision,
      channel: 'usage',
      enabled: true,
      destinationId: 'approved',
    },
    ownerContext,
  )
  if (ready.state !== 'ready') throw Error('ready missing')
  return {
    f,
    owner,
    cas: { expectedPolicyNamespaceId: ready.policyNamespaceId, expectedPolicyRevision: ready.revision },
  }
}
function sessionStatus(
  sessionId: string,
  policy: ObserverPolicyDocument,
  state: 'active' | 'pending' | 'blocked' | 'discarded' | 'denied',
  continuation = false,
) {
  const denied = { state: 'denied', canActivate: false, canRevoke: false } as const
  return {
    sessionId,
    policyNamespaceId: policy.policyNamespaceId,
    policyRevision: policy.revision,
    channels: {
      otlp: denied,
      trajectory: denied,
      usage: {
        state,
        ...(continuation ? { reason: 'observerContinuationRequired' as const } : {}),
        canActivate: !continuation && state !== 'active' && state !== 'pending',
        canRevoke: state === 'active' || state === 'pending',
      },
    },
    canEnrollContinuation: continuation,
  }
}
it('returns authoritative active, pending, revoke and continuation session snapshots from the owning backend', async () => {
  const { f, owner, cas } = await enabledOwner()
  const session = f.options.session
  if (!session) throw Error('writer missing')
  let current: 'active' | 'pending' | 'blocked' | 'discarded' | 'denied' = 'blocked',
    continuation = false
  Object.assign(session, {
    snapshot: async (id: string, policy: ObserverPolicyDocument) =>
      sessionStatus(id, policy, current, continuation),
    activate: async () => {
      current = 'active'
    },
    revoke: async () => {
      current = 'discarded'
    },
    enrollContinuation: async () => {
      continuation = false
      current = 'denied'
    },
  })
  expect(
    await owner.activate(
      { ...cas, sessionId: 'owned', channel: 'usage', destinationId: 'approved' },
      ownerContext,
    ),
  ).toMatchObject({
    state: 'ready',
    channels: { usage: { state: 'active', canActivate: false, canRevoke: true } },
  })
  current = 'pending'
  expect(await owner.get({ sessionId: 'owned' }, ownerContext)).toMatchObject({
    state: 'ready',
    channels: { usage: { state: 'pending', canRevoke: true } },
  })
  expect(
    await owner.revoke(
      { ...cas, sessionId: 'owned', channel: 'usage', destinationId: 'approved' },
      ownerContext,
    ),
  ).toMatchObject({
    state: 'ready',
    channels: { usage: { state: 'discarded', canActivate: true, canRevoke: false } },
  })
  continuation = true
  current = 'blocked'
  expect(await owner.get({ sessionId: 'owned' }, ownerContext)).toMatchObject({
    canEnrollContinuation: true,
    channels: { usage: { state: 'blocked', reason: 'observerContinuationRequired', canActivate: false } },
  })
  const enrolled = await owner.enrollContinuation(
    { ...cas, sessionId: 'owned', reason: 'restore' },
    ownerContext,
  )
  expect(enrolled).toMatchObject({
    state: 'ready',
    revision: cas.expectedPolicyRevision,
    canEnrollContinuation: false,
    channels: { usage: { state: 'denied', canActivate: true } },
  })
  if (enrolled.state !== 'ready') throw Error('ready missing')
  expect(enrolled.channels.usage).not.toHaveProperty('reason')
  await owner.configure({ ...cas, channel: 'usage', enabled: true }, ownerContext)
  expect(await owner.get({ sessionId: 'owned' }, ownerContext)).toMatchObject({
    channels: { usage: { canActivate: false } },
  })
})
it.each([
  'missing',
  'session',
  'namespace',
  'revision',
  'extra-channel',
  'extra-field',
  'invalid-action',
  'unknown-reason',
])(
  'keeps absent or invalid owning session status %s unsupported without assuming continuation',
  async (kind) => {
    const { f, owner } = await enabledOwner()
    const session = f.options.session
    if (!session) throw Error('writer missing')
    if (kind !== 'missing')
      Object.assign(session, {
        snapshot: async (id: string, policy: ObserverPolicyDocument) => {
          const value = sessionStatus(id, policy, 'active')
          if (kind === 'session') value.sessionId = 'foreign'
          if (kind === 'namespace') value.policyNamespaceId = 'f'.repeat(64)
          if (kind === 'revision') value.policyRevision++
          if (kind === 'extra-channel') Object.assign(value.channels, { other: value.channels.usage })
          if (kind === 'extra-field') Object.assign(value.channels.usage, { endpointHost: 'secret.example' })
          if (kind === 'invalid-action') Object.assign(value.channels.usage, { canActivate: 'yes' })
          if (kind === 'unknown-reason') Object.assign(value.channels.usage, { reason: '/private/secret' })
          return value
        },
      })
    f.events.length = 0
    const result = await owner.get({ sessionId: 'owned' }, ownerContext)
    expect(result).toMatchObject({
      state: 'ready',
      canEnrollContinuation: false,
      channels: {
        usage: {
          state: 'blocked',
          reason: 'observerSourceUnsupported',
          canActivate: false,
          canRevoke: false,
        },
      },
    })
    expect(JSON.stringify(result)).not.toContain('secret')
    expect(f.events).toEqual([])
  },
)
it.each(['revoke', 'enrollContinuation'] as const)(
  'refuses a held active status read crossing %s even when the policy revision does not change',
  async (operation) => {
    const { f, owner, cas } = await enabledOwner()
    const session = f.options.session
    if (!session) throw Error('writer missing')
    const entered = deferred(),
      release = deferred()
    let hold = true,
      current: 'active' | 'discarded' | 'denied' = 'active'
    Object.assign(session, {
      snapshot: async (id: string, policy: ObserverPolicyDocument) => {
        const captured = sessionStatus(id, policy, current)
        if (hold) {
          hold = false
          entered.resolve()
          await release.promise
        }
        return captured
      },
      revoke: async () => {
        current = 'discarded'
      },
      enrollContinuation: async () => {
        current = 'denied'
      },
    })
    const stale = owner.get({ sessionId: 'owned' }, ownerContext)
    expect(await Promise.race([entered.promise.then(() => 'entered'), stale.then(() => 'returned')])).toBe(
      'entered',
    )
    const result =
      operation === 'revoke'
        ? await owner.revoke(
            { ...cas, sessionId: 'owned', channel: 'usage', destinationId: 'approved' },
            ownerContext,
          )
        : await owner.enrollContinuation({ ...cas, sessionId: 'owned', reason: 'restore' }, ownerContext)
    expect(result).toMatchObject({
      state: 'ready',
      revision: cas.expectedPolicyRevision,
      channels: { usage: { state: operation === 'revoke' ? 'discarded' : 'denied' } },
    })
    release.resolve()
    expect(await stale).toMatchObject({ state: 'unknown', reason: 'observerMutationPending' })
  },
)
