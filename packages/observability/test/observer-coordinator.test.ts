import type { EventEnvelope } from '@agnes/protocol'
import { expect, it } from 'vitest'
import type { ObserverReadPort } from '../src/observer-contract.js'
import {
  createObserverCoordinator,
  type ObserverCoordinatorOptions,
  type ObserverSourceBatch,
  type ObserverSourcePrivacy,
} from '../src/observer-coordinator.js'
import { filterObserverEvent } from '../src/observer-privacy.js'

const event = (seq: number, type: string, data: object) =>
  ({
    seq,
    type,
    data,
    id: String(seq),
    ts: '2026-01-01T00:00:00Z',
    actor: { id: 'owner', org: 'test', role: 'owner', deptPath: [], attrs: {} },
    origin: 'system',
    trust: 'trusted',
  }) as EventEnvelope
function fixture() {
  const rows = new Map<string, EventEnvelope[]>([['s', [event(1, 'session/start', {})]]])
  const delivered: ObserverSourceBatch[] = []
  let privacyFails = false,
    integrityFails = false,
    concurrent = 0,
    peak = 0
  const read: ObserverReadPort = {
    list: async () => ({
      items: [...rows].map(([sessionId, events]) => ({ sessionId, lastSeq: events.length })),
    }),
    scan: async (id, query, signal) => {
      signal.throwIfAborted()
      concurrent++
      peak = Math.max(peak, concurrent)
      await Promise.resolve()
      concurrent--
      const events = rows
        .get(id)!
        .filter((e) => e.seq >= query.fromSeq && e.seq <= query.toSeq)
        .slice(0, query.limit)
      return { events, sourceBytes: JSON.stringify(events).length, nextSeq: events.at(-1)!.seq + 1 }
    },
    integrityAt: async () => {
      if (integrityFails) throw Error('integrity')
      return 'a'.repeat(64)
    },
    privacy: async () => {
      if (privacyFails) throw Error('privacy')
      return { workspace: '/work', privateRoots: ['/private-state'], memory: false }
    },
  }
  const open = (options: Partial<ObserverCoordinatorOptions> = {}) =>
    createObserverCoordinator({
      read,
      onCommitted: async () => {},
      authorizeExport: async () => {},
      onExport: async (batch) => {
        delivered.push(batch)
      },
      yield: async () => {},
      ...options,
    })
  return {
    rows,
    delivered,
    read,
    open,
    failures: (privacy: boolean, integrity: boolean) => {
      privacyFails = privacy
      integrityFails = integrity
    },
    peak: () => peak,
  }
}
it('keeps a refused discovery on its own session and clears it after a later success', async () => {
  const f = fixture()
  f.rows.set('cold', [event(1, 'session/start', {})])
  let coldLive = false
  const coordinator = f.open({
    discover: async (id) => {
      if (id === 'cold' && !coldLive) throw Error('observerSourceUnsupported')
    },
  })
  await coordinator.tick()
  expect(coordinator.health().state).toBe('active')
  expect(coordinator.discoveryState('cold')).toBe('observerSourceUnsupported')
  expect(coordinator.discoveryState('s')).toBeUndefined()
  expect(coordinator.sourceUnsupported('cold')).toBe(true)
  expect(coordinator.sourceUnsupported('s')).toBe(false)
  f.rows.get('s')!.push(event(2, 'user/message', { text: 'new' }))
  coordinator.notify('s')
  await coordinator.tick()
  expect(f.delivered.flatMap((b) => b.events).map((e) => e.seq)).toEqual([2])
  coldLive = true
  await coordinator.tick()
  expect(coordinator.discoveryState('cold')).toBeUndefined()
  await coordinator.dispose()
})

it('reconciles lost, duplicate and reordered wakes without replaying historical content', async () => {
  const f = fixture()
  let repair = 'held'
  const coordinator = f.open({
    discover: async () => {
      if (repair === 'released') repair = 'repaired'
    },
  })
  await coordinator.tick()
  expect(f.delivered).toEqual([])
  repair = 'released'
  await coordinator.tick() // Idle discovery must not depend on a new append or semantic job.
  expect(repair).toBe('repaired')
  expect(f.delivered).toEqual([])
  f.rows.get('s')!.push(event(2, 'user/message', { text: 'new' }))
  await Promise.all([coordinator.tick(), coordinator.tick()])
  coordinator.notify('s')
  coordinator.notify('s')
  for (let index = 0; index < 1100; index++) coordinator.notify(`dropped-${index}`)
  await coordinator.tick()
  expect(f.delivered.flatMap((b) => b.events).map((e) => e.seq)).toEqual([2])
  expect(f.peak()).toBe(1)
  await coordinator.dispose()
})
it('refuses privacy and integrity failures without advancing or falling back to raw events', async () => {
  const f = fixture(),
    coordinator = f.open()
  await coordinator.tick()
  f.rows.get('s')!.push(event(2, 'user/message', { text: 'new' }))
  for (const [privacy, integrity] of [
    [true, false],
    [false, true],
  ]) {
    f.failures(privacy!, integrity!)
    await coordinator.tick()
    expect(f.delivered).toEqual([])
    expect(coordinator.health().state).toBe('blocked')
  }
  f.failures(false, false)
  await coordinator.tick()
  expect(f.delivered).toHaveLength(1)
  await coordinator.dispose()
})
it.each(['own-root', 'family-root', 'late-family-root', 'memory-context'])(
  'reconstructs %s privacy before later content, including a child and restart',
  async (mode) => {
    const f = fixture()
    f.rows.get('s')!.push(
      event(2, 'tool/call', {
        args: { path: mode === 'own-root' ? '/private-state/key' : '/public/file' },
      }),
      event(3, 'subagent/start', { childKey: 'child' }),
    )
    f.rows.set('child', [event(1, 'session/start', { parent: { key: 's' } })])
    let familyRoot = mode === 'late-family-root' ? '/parent/initial' : '/parent/internal-vault'
    if (mode.endsWith('family-root')) {
      f.read.privacy = async (id) => ({
        workspace: id === 's' ? '/parent' : '/child',
        privateRoots: [id === 's' ? familyRoot : '/child/session-state'],
        memory: false,
      })
      f.rows.get('child')!.push(event(2, 'tool/call', { args: { path: '/parent/internal-vault/key' } }))
      const parent = f.rows.get('s')!
      f.rows.delete('s')
      f.rows.set('s', parent)
    }
    if (mode === 'memory-context')
      f.read.privacy = async (id) => ({
        workspace: '/work',
        privateRoots: ['/private-state'],
        memory: id === 's',
      })
    const context: ObserverSourcePrivacy[] = [],
      committed: ObserverSourcePrivacy[] = []
    const options = {
      privacyParents: async (id: string) => (id === 'child' ? [{ key: 's', throughSeq: 3 }] : []),
      onContext: async (batch: ObserverSourceBatch) => {
        context.push(batch.privacy)
      },
      onCommitted: async (batch: ObserverSourceBatch) => {
        committed.push(batch.privacy)
      },
    }
    let coordinator = f.open(options)
    await coordinator.tick()
    await coordinator.dispose()
    coordinator = f.open(options)
    await coordinator.tick()
    familyRoot = '/parent/internal-vault'
    f.rows.get('s')!.push(event(4, 'assistant/message', { text: 'secret recalled' }))
    f.rows
      .get('child')!
      .push(event(f.rows.get('child')!.length + 1, 'assistant/message', { text: 'secret inherited' }))
    await coordinator.tick()
    expect(JSON.stringify(f.delivered)).not.toContain('secret')
    expect(f.delivered.flatMap((b) => b.events)).toHaveLength(2)
    expect(context.every((privacy) => privacy.tainted !== false)).toBe(true)
    expect(committed.every((privacy) => privacy.tainted === true)).toBe(true)
    expect(f.delivered.every((batch) => batch.privacy.tainted === true)).toBe(true)
    if (mode.endsWith('family-root'))
      expect(f.delivered[0]!.privacy.privateRoots).toEqual(['/child/session-state', '/parent/internal-vault'])
    if (mode === 'memory-context')
      expect(f.delivered.find((batch) => batch.sessionId === 'child')!.privacy.memory).toBe(false)
    await coordinator.dispose()
  },
)
it('bounds channel1 previews without truncating raw local or shared trajectory values', async () => {
  const f = fixture(),
    local: Readonly<EventEnvelope>[] = [],
    coordinator = f.open({
      onCommitted: async (batch) => {
        local.push(...batch.events)
      },
    })
  await coordinator.tick()
  f.rows.get('s')!.push(
    event(2, 'x/agnes/import/unmapped', {
      originalType: 'x/observer/receipt',
      raw: 'private'.repeat(3000),
    }),
    event(3, 'user/message', { text: 'Bearer private-credential' }),
    event(4, 'assistant/message', { text: 'public text '.repeat(2000) }),
  )
  await coordinator.tick()
  const events = f.delivered.flatMap((b) => b.events)
  expect(events.map((e) => e.seq)).toEqual([3, 4])
  expect(JSON.stringify(events)).not.toContain('private-credential')
  expect(events[1]!.data).not.toHaveProperty('text')
  const raw = local.find((row) => row.seq === 4)!
  expect((raw.data as { text: string }).text).toHaveLength(24000)
  const full = filterObserverEvent(
    raw,
    { workspace: '/work', privateRoots: ['/private-state'], memory: false },
    false,
  )!.event
  expect((full.data as { text: string }).text).toHaveLength(24000)
  await coordinator.dispose()
})
it('aborts a pending consumer and drains only its own task', async () => {
  const f = fixture()
  let entered!: () => void
  const started = new Promise<void>((resolve) => {
    entered = resolve
  })
  const coordinator = createObserverCoordinator({
    read: f.read,
    yield: async () => {},
    onCommitted: async (_batch, signal) => {
      entered()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
  })
  await coordinator.tick()
  f.rows.get('s')!.push(event(2, 'user/message', {}))
  const work = coordinator.tick()
  await started
  await coordinator.dispose()
  await work
  expect(coordinator.health().state).toBe('disabled')
})

it('keeps raw historical context and memory usage local while external candidates require trusted admission', async () => {
  const f = fixture(),
    context: string[] = [],
    local: Readonly<EventEnvelope>[] = [],
    external: Readonly<EventEnvelope>[] = []
  f.read.privacy = async () => ({ privateRoots: ['/private-state'], memory: true })
  let allowed = false
  const coordinator = createObserverCoordinator({
    read: f.read,
    yield: async () => {},
    onContext: async (batch) => {
      context.push(...batch.events.map((event) => event.type))
    },
    onCommitted: async (batch) => {
      local.push(...batch.events)
    },
    authorizeExport: async () => {
      if (!allowed) throw Error('observerGrantInactive')
    },
    onExport: async (batch) => {
      external.push(...batch.events)
    },
  })
  await coordinator.tick()
  expect(context).toEqual(['session/start'])
  expect(local).toEqual([])
  f.rows.get('s')!.push(
    event(2, 'x/observer/rules', { rules: { private: 'rule context' } }),
    event(3, 'cost/ledger', {
      effectId: 'effect',
      usage: { tokens: { input: 7 } },
      text: 'private memory',
    }),
  )
  await coordinator.tick()
  expect(local.map((event) => event.type)).toEqual(['x/observer/rules', 'cost/ledger'])
  expect(local[1]!.data).toMatchObject({ usage: { tokens: { input: 7 } }, text: 'private memory' })
  expect(external).toEqual([])
  allowed = true
  f.rows.get('s')!.push(event(4, 'assistant/message', { text: 'new private memory' }))
  await coordinator.tick()
  expect(external).toHaveLength(1)
  expect(JSON.stringify(external)).not.toContain('private memory')
  await coordinator.dispose()
})

it('does not export from a changed cut between reconstruction and the immutable delivery transaction', async () => {
  const f = fixture()
  let leases = 0
  f.read.snapshot = async (_id, toSeq) => {
    leases++
    const current = leases
    return {
      scan: (query, signal) => f.read.scan('s', { ...query, toSeq }, signal),
      integrityAt: async () => (current === 3 ? 'b' : 'a').repeat(64),
      close: async () => {},
    }
  }
  const coordinator = f.open()
  await coordinator.tick()
  f.rows.get('s')!.push(event(2, 'user/message', { text: 'new content' }))
  await coordinator.tick()
  expect(f.delivered).toEqual([])
  expect(coordinator.health().state).toBe('blocked')
  await coordinator.dispose()
})

it('uses fresh delegation only for privacy, waits for its parent cut, and never inherits an export grant', async () => {
  const f = fixture(),
    local: number[] = [],
    grants = new Set(['s'])
  f.rows.get('s')!.push(event(2, 'tool/call', { args: { path: '/private-state/key' } }))
  f.rows.set('fresh', [event(1, 'session/start', {})])
  let parentCut = 2
  const coordinator = f.open({
    privacyParents: async (id) => (id === 'fresh' ? [{ key: 's', throughSeq: parentCut }] : []),
    onCommitted: async (batch) => {
      if (batch.sessionId === 'fresh') local.push(...batch.events.map((e) => e.seq))
    },
    authorizeExport: async (id) => {
      if (!grants.has(id)) throw Error('observerGrantInactive')
    },
  })
  await coordinator.tick()
  f.rows.get('fresh')!.push(event(2, 'user/message', { text: 'derived private response' }))
  parentCut = 3
  await coordinator.tick()
  expect(local).toEqual([])
  expect(coordinator.health().state).toBe('blocked')
  f.rows.get('s')!.push(event(3, 'user/message', {}))
  await coordinator.tick()
  expect(local).toEqual([2])
  expect(f.delivered.filter((batch) => batch.sessionId === 'fresh')).toEqual([])
  grants.add('fresh')
  f.rows.get('fresh')!.push(event(3, 'user/message', { text: 'still private' }))
  await coordinator.tick()
  const exported = f.delivered.find((batch) => batch.sessionId === 'fresh')!
  expect(exported.events.map((e) => e.seq)).toEqual([3])
  expect(exported.events[0]!.data).toMatchObject({ memoryContentOmitted: true })
  expect(exported.events[0]!.data).not.toHaveProperty('text')
  await coordinator.dispose()
})

it('reports bounded-source refusal without skipping the blocked cut or stopping unrelated sessions', async () => {
  const f = fixture(),
    coordinator = f.open()
  f.rows.set('other', [event(1, 'session/start', {})])
  await coordinator.tick()
  f.rows.get('s')!.push(event(2, 'user/message', {}))
  f.rows.get('other')!.push(event(2, 'user/message', {}))
  const scan = f.read.scan
  f.read.scan = async (id, query, signal) => {
    if (id === 's') throw Error('eventTooLarge')
    return scan(id, query, signal)
  }
  await coordinator.tick()
  expect(coordinator.health().state).toBe('eventTooLarge')
  expect(f.delivered.map((batch) => batch.sessionId)).toEqual(['other'])
  f.read.scan = scan
  await coordinator.tick()
  expect(
    f.delivered.filter((batch) => batch.sessionId === 's').flatMap((batch) => batch.events.map((e) => e.seq)),
  ).toEqual([2])
  f.read.list = async () => {
    throw Error('observerSourceUnsupported')
  }
  await coordinator.tick()
  expect(coordinator.health().state).toBe('observerSourceUnsupported')
  await coordinator.dispose()
})

it('blocks missing family privacy while an unrelated family continues', async () => {
  const f = fixture()
  f.rows.set('child', [event(1, 'session/start', {})])
  f.rows.set('other', [event(1, 'session/start', {})])
  const privacy = f.read.privacy
  let unavailable = true
  f.read.privacy = async (id, signal) => {
    if (id === 's' && unavailable) throw Error('privacy missing')
    return privacy(id, signal)
  }
  const coordinator = f.open({
    privacyParents: async (id) => (id === 'child' ? [{ key: 's', throughSeq: f.rows.get('s')!.length }] : []),
  })
  await coordinator.tick()
  for (const id of ['s', 'child', 'other']) f.rows.get(id)!.push(event(2, 'user/message', { text: 'new' }))
  await coordinator.tick()
  expect(f.delivered.map((batch) => batch.sessionId)).toEqual(['other'])
  unavailable = false
  await coordinator.tick()
  expect(f.delivered.map((batch) => batch.sessionId).sort()).toEqual(['child', 'other', 's'])
  await coordinator.dispose()
})

it('publishes only after the original delivery snapshot closes while raw local facts keep their lease contract', async () => {
  const f = fixture(),
    external: Array<{ open: boolean; seq: number; proof: unknown }> = [],
    local: number[] = []
  let active = false,
    committed = false,
    release!: () => void,
    entered!: () => void
  const held = new Promise<void>((resolve) => {
      release = resolve
    }),
    closing = new Promise<void>((resolve) => {
      entered = resolve
    })
  f.read.snapshot = async (_id, toSeq) => {
    active = true
    return {
      scan: (query, signal) => f.read.scan('s', { ...query, toSeq }, signal),
      integrityAt: async () => 'a'.repeat(64),
      close: async () => {
        if (committed) {
          entered()
          await held
        }
        active = false
      },
    }
  }
  const coordinator = f.open({
    onCommitted: async (batch) => {
      local.push(...batch.events.map((row) => row.seq))
      expect(active).toBe(true)
      committed = true
    },
    onExport: async (batch, _signal, proof) => {
      external.push({ open: active, seq: batch.events[0]!.seq, proof })
    },
  })
  let tick: Promise<void> | undefined
  try {
    await coordinator.tick()
    f.rows.get('s')!.push(event(2, 'user/message', { text: 'new' }))
    tick = coordinator.tick()
    await closing
    expect(local).toEqual([2])
    expect(external).toEqual([])
    release()
    await tick
    expect(external).toEqual([
      { open: false, seq: 2, proof: { throughSeq: 2, integrityDigest: 'a'.repeat(64) } },
    ])
  } finally {
    release()
    await tick
    await coordinator.dispose()
  }
})

it('resumes unadmitted source work without repeating raw local new-cut hooks', async () => {
  const f = fixture(),
    local: number[] = [],
    accepted: number[] = []
  let capacity = false
  const coordinator = f.open({
    onCommitted: async (batch) => {
      local.push(...batch.events.map((event) => event.seq))
    },
    onExport: async (batch) => {
      const through = capacity ? batch.toSeq : 2
      accepted.push(...batch.events.filter((event) => event.seq <= through).map((event) => event.seq))
      return { acceptedThrough: through }
    },
  })
  try {
    await coordinator.tick()
    f.rows.get('s')!.push(event(2, 'user/message', {}), event(3, 'assistant/message', {}))
    await coordinator.tick()
    expect(accepted).toEqual([2])
    expect(local).toEqual([2, 3])
    capacity = true
    await coordinator.tick()
    expect(accepted).toEqual([2, 3])
    expect(local).toEqual([2, 3])
  } finally {
    await coordinator.dispose()
  }
})

it.each(['zero', 'below', 'above', 'noninteger', 'extra'] as const)(
  'keeps the original cut pending for %s export acceptance',
  async (mode) => {
    const f = fixture(),
      local: number[] = [],
      accepted: number[] = []
    let resume = false
    const coordinator = f.open({
      onCommitted: async (batch) => {
        local.push(...batch.events.map((event) => event.seq))
      },
      onExport: async (batch) => {
        if (resume) {
          accepted.push(...batch.events.map((event) => event.seq))
          return
        }
        return mode === 'extra'
          ? ({ acceptedThrough: 2, extra: true } as never)
          : {
              acceptedThrough: mode === 'zero' ? 1 : mode === 'below' ? 0 : mode === 'above' ? 3 : 1.5,
            }
      },
    })
    try {
      await coordinator.tick()
      f.rows.get('s')!.push(event(2, 'user/message', {}))
      await coordinator.tick()
      expect(accepted).toEqual([])
      resume = true
      await coordinator.tick()
      expect(accepted).toEqual([2])
      expect(local).toEqual([2])
    } finally {
      await coordinator.dispose()
    }
  },
)

it('retries a failed raw local callback without claiming its cut committed or exporting it early', async () => {
  const f = fixture(),
    committed: number[] = [],
    exported: number[] = []
  let refuse = true
  const coordinator = f.open({
    onCommitted: async (batch) => {
      if (refuse) throw Error('local write refused')
      committed.push(...batch.events.map((event) => event.seq))
    },
    onExport: async (batch) => {
      exported.push(...batch.events.map((event) => event.seq))
    },
  })
  try {
    await coordinator.tick()
    f.rows.get('s')!.push(event(2, 'user/message', {}))
    await coordinator.tick()
    expect(committed).toEqual([])
    expect(exported).toEqual([])
    refuse = false
    await coordinator.tick()
    expect(committed).toEqual([2])
    expect(exported).toEqual([2])
  } finally {
    await coordinator.dispose()
  }
})

it('hands filtered-empty pages to the detached owner after original close, with no legacy double sender', async () => {
  const f = fixture(),
    ranges: number[][] = [],
    local: number[] = []
  let open = false,
    capacity = false
  f.read.snapshot = async (_id, toSeq) => {
    open = true
    return {
      scan: (query, signal) => f.read.scan('s', { ...query, toSeq }, signal),
      integrityAt: async () => 'a'.repeat(64),
      close: async () => {
        open = false
      },
    }
  }
  const coordinator = f.open({
    onCommitted: async (batch) => {
      expect(open).toBe(true)
      local.push(...batch.events.map((row) => row.seq))
    },
    onDetachedPage: async (batch, _signal, proof) => {
      expect(open).toBe(false)
      expect(batch.events).toEqual([])
      expect(proof.throughSeq).toBe(66)
      ranges.push([batch.fromSeq, batch.toSeq])
      return { acceptedThrough: capacity ? batch.toSeq : batch.fromSeq - 1 }
    },
  })
  try {
    await coordinator.tick()
    for (let seq = 2; seq <= 66; seq++) f.rows.get('s')!.push(event(seq, 'x/observer/status', {}))
    await coordinator.tick()
    expect(ranges).toEqual([[2, 65]])
    expect(f.delivered).toEqual([])
    capacity = true
    await coordinator.tick()
    expect(ranges).toEqual([
      [2, 65],
      [2, 65],
      [66, 66],
    ])
    expect(local).toHaveLength(65)
    expect(f.delivered).toEqual([])
  } finally {
    await coordinator.dispose()
  }
})

it('filters a detached page only while its owner reads the events', async () => {
  const f = fixture(),
    pages: { reads: boolean; seqs: number[]; from: number; to: number }[] = []
  let reads = false
  const coordinator = f.open({
    detachedEvents: (id) => {
      expect(id).toBe('s')
      return reads
    },
    onDetachedPage: async (batch) => {
      pages.push({ reads, seqs: batch.events.map((row) => row.seq), from: batch.fromSeq, to: batch.toSeq })
      return { acceptedThrough: batch.toSeq }
    },
  })
  try {
    await coordinator.tick()
    f.rows.get('s')!.push(event(2, 'turn/start', { turn: 1 }), event(3, 'x/observer/status', {}))
    await coordinator.tick()
    reads = true
    f.rows.get('s')!.push(event(4, 'turn/end', { turn: 1, reason: 'completed' }))
    await coordinator.tick()
    // Unread pages are accepted whole and empty; a read page carries the filtered events. The
    // private observer status event is filtered out either way.
    expect(pages).toEqual([
      { reads: false, seqs: [], from: 2, to: 3 },
      { reads: true, seqs: [4], from: 4, to: 4 },
    ])
    expect(coordinator.health().state).toBe('active')
  } finally {
    await coordinator.dispose()
  }
})

it('reads a detached page from source only while a consumer needs it', async () => {
  const f = fixture(),
    leases: number[] = [],
    committed: number[][] = [],
    pages: { read: boolean; seqs: number[]; from: number; to: number; proof: unknown }[] = []
  let read = false
  f.read.snapshot = async (_id, toSeq) => {
    leases.push(toSeq)
    return {
      scan: (query, signal) => f.read.scan('s', { ...query, toSeq }, signal),
      integrityAt: async () => 'a'.repeat(64),
      close: async () => {},
    }
  }
  const coordinator = f.open({
    onCommitted: async (batch) => {
      committed.push(batch.events.map((row) => row.seq))
    },
    detachedRead: (id) => {
      expect(id).toBe('s')
      return read
    },
    onDetachedPage: async (batch, _signal, proof) => {
      pages.push({
        read,
        seqs: batch.events.map((row) => row.seq),
        from: batch.fromSeq,
        to: batch.toSeq,
        proof,
      })
      return { acceptedThrough: batch.toSeq }
    },
  })
  try {
    await coordinator.tick()
    for (let seq = 2; seq <= 70; seq++) f.rows.get('s')!.push(event(seq, 'x/observer/status', {}))
    leases.length = 0
    await coordinator.tick()
    // Inspection reads the new events once; the unread delivery is one empty page through the
    // inspected head, proved by the digest inspection verified, and commits nothing new.
    expect(leases).toEqual([70])
    expect(pages).toEqual([
      { read: false, seqs: [], from: 2, to: 70, proof: { throughSeq: 70, integrityDigest: 'a'.repeat(64) } },
    ])
    expect(committed).toEqual([])
    read = true
    f.rows.get('s')!.push(event(71, 'turn/end', { turn: 1, reason: 'completed' }))
    leases.length = 0
    await coordinator.tick()
    // A consumer again: the page is read from its own snapshot and committed, as before.
    expect(leases).toEqual([71, 71])
    expect(pages.at(-1)).toMatchObject({ read: true, from: 71, to: 71 })
    expect(committed).toEqual([[71]])
    expect(coordinator.health().state).toBe('active')
  } finally {
    await coordinator.dispose()
  }
})
