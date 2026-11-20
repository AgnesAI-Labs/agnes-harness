import { inspectJsonData } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createOtlpControl } from '../src/supervisor/observer-otlp-control.js'

function controlFixture() {
  let exited!: (value: boolean) => void, reply!: () => void
  const exit = new Promise<boolean>((resolve) => {
    exited = resolve
  })
  const held = new Promise<void>((resolve) => {
    reply = resolve
  })
  const commands: Record<string, unknown>[] = []
  const old = {
    generation: 1,
    link: {
      async command(_method: string, input: Record<string, unknown>) {
        commands.push(input)
        if (input.operation === 'retire') await held
        const { descriptor: _, ...ack } = input
        return ack
      },
    },
  }
  let current = old
  const pool = { businessWorker: () => current, waitForGenerationExit: () => exit }
  const controls = createOtlpControl(pool as never, 'owner')
  return {
    old,
    commands,
    controls,
    link: controls.capture(old as never, 'a'.repeat(64)),
    reply,
    exited,
    replace: () => {
      current = { generation: 2, link: { command: old.link.command } }
    },
  }
}
it.each(['reply', 'exit'] as const)(
  'retains original retirement through replacement until captured %s proof',
  async (proof) => {
    const t = controlFixture(),
      scope = 'b'.repeat(64)
    let drained = false
    const pending = t.link.retire(scope, false).then(() => {
      drained = true
    })
    await Promise.resolve()
    await Promise.resolve()
    t.replace()
    await Promise.resolve()
    expect(drained).toBe(false)
    if (proof === 'reply') t.reply()
    else t.exited(true)
    await pending
    expect(drained).toBe(true)
    if (proof === 'exit') t.reply()
  },
)
it('reserves one priority slot across ordinary controls and the actual policy fence lane', async () => {
  const t = controlFixture(),
    held: Promise<unknown>[] = []
  for (let index = 0; index < 7; index++) held.push(t.link.send('retire', String(index).padStart(64, '0')))
  await expect(t.link.send('seal', 'c'.repeat(64))).rejects.toThrow('observerOtlpCapacity')
  let release!: () => void
  const priority = t.controls.priority(
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  await expect(t.controls.priority(async () => {})).rejects.toThrow('observerOtlpCapacity')
  release()
  await priority
  t.reply()
  await Promise.all(held)
})
it('resumes a counted retirement after ordinary control capacity drains, without waiting for process exit', async () => {
  const t = controlFixture(),
    held: Promise<unknown>[] = []
  for (let index = 0; index < 7; index++) held.push(t.link.send('retire', String(index).padStart(64, '0')))
  let retired = false
  const pending = t.link.retire('d'.repeat(64), false).then(() => {
    retired = true
  })
  await Promise.resolve()
  expect(retired).toBe(false)
  t.reply()
  await Promise.all(held)
  await pending
  expect(retired).toBe(true)
})

it.each(['drain', 'missing', 'corrupt', 'unclosed', 'source', 'epoch'] as const)(
  'requires the captured reset receipt and original obligations before new baseline (%s)',
  async (mode) => {
    const { createOtlpProgress, createOtlpRecordBudget } = await import(
      '../src/supervisor/observer-otlp-progress.js'
    )
    const { createOtlpReset } = await import('../src/supervisor/observer-otlp-reset.js')
    const hash = 'a'.repeat(64),
      grant = {
        channel: 'otlp',
        destinationId: hash,
        streamId: hash,
        epoch: 1,
        policyRevision: 1,
        rulesDigest: hash,
        grantCut: 1,
        rulesEventSeq: 1,
        continuityId: hash,
      }
    const oldRows = new Map<string, unknown>(),
      nextRows = new Map<string, unknown>()
    const index = (rows: Map<string, unknown>) => ({
      get: async <T>(key: string) => rows.get(key) as T | undefined,
      set: async (key: string, value: unknown) => {
        if (value === null) rows.delete(key)
        else {
          if (!inspectJsonData(value, 1024 * 1024).ok) throw Error('invalid indexed JSON')
          rows.set(key, structuredClone(value))
        }
      },
      next: async <T>(prefix: string, after?: string) =>
        [...rows.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .find(([key]) => key.startsWith(prefix) && (!after || key > after)) as [string, T] | undefined,
      transaction: async <T>(work: () => Promise<T>) => work(),
    })
    const budget = createOtlpRecordBudget(),
      progress = createOtlpProgress({
        index: index(oldRows),
        budget,
        key: 's',
        sourceBinding: hash,
        projectionGeneration: 'old',
      })
    await progress.baseline(10, { throughSeq: 10, integrityDigest: hash })
    const job = await progress.scan(
      11,
      { cut: {}, changeDigest: hash },
      { throughSeq: 11, integrityDigest: hash },
    )
    progress.fence()
    let release!: () => void
    const original = new Promise<void>((resolve) => {
      release = resolve
    })
    const root = {
      supported: true,
      throughSeq: 12,
      integrityDigest: hash,
      startDigest: hash,
      sourceBinding: hash,
      grantActorDigest: hash,
      otlpGrants: 1,
      grant,
    }
    const old = {
      root,
      grant,
      progress,
      scopes: new Map(),
      epoch: 1,
      generation: 'old',
      control: {},
      fenced: true,
      resetOriginals: [original],
    }
    const sessions = new Map([['s', old]])
    let epoch = 1,
      generation = 'old'
    const candidate = { grant, worker: { generation: 2, link: {} }, host: hash }
    const reset = createOtlpReset({
      ownerGeneration: 'owner',
      sessions: sessions as never,
      budget,
      controls: { capture: () => ({ current: () => true }) } as never,
      policy: () => ({ recoverOtlp: async () => {}, otlpCandidate: () => candidate }) as never,
      usage: () => ({ otlpIndex: async () => ({ generation: 'next', index: index(nextRows) }) }) as never,
      epoch: () => epoch,
      generation: () => generation,
      root: async () =>
        ({ ...root, ...(mode === 'source' ? { sourceBinding: 'b'.repeat(64) } : {}) }) as never,
      drop: async () => {
        throw Error('an ordinary session is never dropped')
      },
    })
    if (mode === 'missing') oldRows.delete('otlp/progress/s')
    if (mode === 'corrupt') oldRows.set('otlp/progress/s', { version: 2 })
    await reset.prepare()
    if (mode !== 'unclosed') reset.closed()
    epoch = 2
    generation = 'next'
    const pending = reset.recover('s')
    await Promise.resolve()
    await Promise.resolve()
    expect(sessions.get('s')!.fenced).toBe(true)
    expect(nextRows.size).toBe(0)
    expect(budget.health().records).toBe(2)
    if (mode === 'epoch') epoch = 3
    if (mode === 'missing' || mode === 'corrupt') await expect(progress.drained(job!)).rejects.toThrow()
    else await progress.drained(job!)
    release()
    if (mode === 'source' || mode === 'epoch') await expect(pending).rejects.toThrow()
    else await pending
    if (mode === 'drain') {
      expect(sessions.get('s')!.fenced).toBe(false)
      expect(sessions.get('s')!.grant).toEqual(grant)
      expect(sessions.get('s')!.progress.snapshot()).toMatchObject({
        A: 12,
        D: 12,
        scanThrough: 12,
        projectionGeneration: 'next',
      })
      expect(budget.health().records).toBe(1)
    } else {
      expect(sessions.get('s')).toBe(old)
      expect(nextRows.size).toBe(0)
      expect(budget.health().records).toBe(2)
    }
  },
)

it('allows only explicit known-owner fresh activation after original settlement, while H advances over denied local facts', async () => {
  const { prepareOtlpActivation, settleOtlpActivation } = await import(
    '../src/supervisor/observer-otlp-activation.js'
  )
  const { createOtlpProgress, createOtlpRecordBudget } = await import(
    '../src/supervisor/observer-otlp-progress.js'
  )
  const hash = 'a'.repeat(64),
    rows = new Map<string, unknown>(),
    budget = createOtlpRecordBudget()
  const index = {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      if (value === null) rows.delete(key)
      else {
        if (!inspectJsonData(value, 1024 * 1024).ok) throw Error('invalid indexed JSON')
        rows.set(key, structuredClone(value))
      }
    },
    next: async <T>(prefix: string, after?: string) =>
      [...rows.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .find(([key]) => key.startsWith(prefix) && (!after || key > after)) as [string, T] | undefined,
    transaction: async <T>(work: () => Promise<T>) => work(),
  }
  const progress = createOtlpProgress({
    index,
    budget,
    key: 's',
    sourceBinding: hash,
    projectionGeneration: 'g',
  })
  await progress.baseline(10, { throughSeq: 10, integrityDigest: hash })
  const id = await progress.scan(
    11,
    { cut: {}, changeDigest: hash },
    { throughSeq: 11, integrityDigest: hash },
  )
  progress.fence()
  let release!: () => void,
    read = false
  const original = new Promise<void>((resolve) => {
    release = resolve
  })
  const grant = { epoch: 1, grantCut: 1, streamId: hash }
  const prior = {
    root: { startDigest: hash, otlpGrants: 1 },
    grant,
    progress,
    scopes: new Map([['original', { retiring: original }]]),
    fenced: true,
  } as never
  const preparing = prepareOtlpActivation(prior, async (input) => {
    expect(input).toEqual({ sourceProof: { throughSeq: 11, integrityDigest: hash } })
    read = true
    return {
      supported: true,
      startDigest: hash,
      throughSeq: 15,
      integrityDigest: hash,
      otlpGrants: 1,
    } as never
  })
  await Promise.resolve()
  expect(read).toBe(false)
  expect(budget.health().records).toBe(2)
  await progress.drained(id!)
  release()
  await preparing
  Object.assign(prior, { nativeRetained: { settled: false, drained: new Promise<void>(() => {}) } })
  await expect(
    prepareOtlpActivation(prior, async () => {
      throw Error('unexpected source read with retained native ownership')
    }),
  ).rejects.toThrow('observerOtlpNativeRetained')
  delete (prior as { nativeRetained?: unknown }).nativeRetained
  const fresh = { ...grant, epoch: 2, grantCut: 17 }
  await settleOtlpActivation(
    prior,
    {
      supported: true,
      startDigest: hash,
      throughSeq: 18,
      integrityDigest: hash,
      otlpGrants: 2,
      grant: fresh,
    } as never,
    fresh as never,
  )
  expect(budget.health().records).toBe(0)
  await expect(
    prepareOtlpActivation(undefined, async () => ({ supported: true, otlpGrants: 1 }) as never),
  ).rejects.toThrow('observerOtlpActivationUnproved')
})

it('classifies a new late source revision as accounting-only even when the detached batch contains the old original start', async () => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  const f = await otlpOwnerFixture(),
    signal = new AbortController().signal
  try {
    f.setHead(10)
    const event = (seq: number, type: string, data: unknown) => ({
      seq,
      type,
      data,
      lane: 'main',
      origin: 'system',
      trust: 'trusted',
    })
    const batch = {
      sessionId: 's',
      fromSeq: 7,
      toSeq: 10,
      privacy: { privateRoots: ['/synthetic-private'], memory: false, tainted: false },
      events: [
        event(7, 'turn/start', { turn: 1, trigger: 'prompt' }),
        event(8, 'cost/ledger', {}),
        event(9, 'turn/end', { reason: 'completed', lastAssistantSeq: null }),
        event(10, 'cost/ledger', {}),
      ],
    }
    f.runtime.stage(batch as never)
    expect(await f.runtime.detached(batch as never, signal, f.proof())).toEqual({ acceptedThrough: 10 })
    expect(f.delivered.find((value) => value.seq === 10)).toMatchObject({
      completion: 'revision',
      revision: { sourceSeq: 10, mode: 'replacement' },
    })
  } finally {
    await f.close()
  }
})

it('removes completed original-control waiters across more than 512 scopes without retaining Worker-exit history', async () => {
  const t = controlFixture()
  t.reply()
  for (let index = 0; index < 514; index++) {
    await t.link.retire(index.toString(16).padStart(64, '0'), false)
    expect(t.controls.health()).toMatchObject({ outstanding: 0, exitWaiters: 0, slotWaiters: 0 })
  }
  const off = Array.from({ length: 512 }, () => t.link.watchExit(() => {}))
  try {
    expect(() => t.link.watchExit(() => {})).toThrow('observerOtlpCapacity')
  } finally {
    for (const remove of off) remove()
  }
  expect(t.controls.health().exitWaiters).toBe(0)
})

it('retains an unpublished original source stage until the captured original Worker really exits', async () => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  const f = await otlpOwnerFixture()
  try {
    const batch = {
      sessionId: 's',
      fromSeq: 7,
      toSeq: 7,
      privacy: { privateRoots: ['/synthetic-private'], memory: false },
      events: [
        {
          seq: 7,
          type: 'turn/start',
          data: { turn: 1, trigger: 'prompt' },
          origin: 'system',
          trust: 'trusted',
          lane: 'main',
        },
      ],
    }
    f.runtime.stage(batch as never)
    expect(f.runtime.health().stages).toBe(1)
    f.runtime.ownerChanged()
    await Promise.resolve()
    expect(f.runtime.health().stages).toBe(1)
    f.originalExited(true)
    await expect.poll(() => f.runtime.health().stages).toBe(0)
    expect(f.runtime.health().records).toBe(1) // Original Session frontier remains owned and charged.
  } finally {
    await f.close()
  }
})

it('keeps the two retained usage proof slots across owner replacement in the same home budget', async () => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  const f = await otlpOwnerFixture()
  const first = f.runtime.reserveRecovery({ sessionId: 'a' }, 64, 128 * 1024)
  const second = f.runtime.reserveRecovery({ sessionId: 'b' }, 64, 128 * 1024)
  try {
    f.runtime.ownerChanged()
    const before = f.runtime.health()
    expect(() => f.runtime.reserveRecovery({ sessionId: 'c' }, 64, 128 * 1024)).toThrow(
      'observerOtlpCapacity',
    )
    expect(f.runtime.health().records).toBe(before.records)
    expect(f.runtime.health().bytes).toBe(before.bytes)
    first()
    const replacement = f.runtime.reserveRecovery({ sessionId: 'c' }, 64, 128 * 1024)
    replacement()
  } finally {
    first()
    second()
    f.originalExited(true)
    await f.close()
  }
})

const childBinding = { parentSessionId: 'parent', childIncarnation: 'c'.repeat(64) }
const turnBatch = (seq: number) => ({
  sessionId: 's',
  fromSeq: seq,
  toSeq: seq,
  privacy: { privateRoots: ['/synthetic-private'], memory: false },
  events: [
    {
      seq,
      type: 'turn/start',
      data: { turn: 1, trigger: 'prompt' },
      origin: 'system',
      trust: 'trusted',
      lane: 'main',
    },
  ],
})

it('I-1 drops a child OTLP session for good, returns its reservation, and settles a re-activation against its recorded cut', async () => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  const f = await otlpOwnerFixture(undefined, { binding: childBinding })
  try {
    expect(f.runtime.health()).toMatchObject({ sessions: 1, records: 1 })
    // Every root query of a child session names its live child target.
    expect(f.roots.every((input) => JSON.stringify(input).includes(childBinding.childIncarnation))).toBe(true)
    f.runtime.fence('s')
    await f.runtime.drop('s')
    expect(f.runtime.health()).toMatchObject({ sessions: 0, records: 0, bytes: 0 })
    // The same live child, re-granted after its revoke, settles against the dropped session's recorded cut.
    f.setHead(8)
    await f.runtime.beforeActivate('s', childBinding)
    // The activate command then writes the new own grant row.
    f.setHead(9)
    f.regrant({ ...f.grant(), epoch: 2, grantCut: 8 })
    await f.runtime.activate('s', f.grant(), undefined, childBinding)
    expect(f.runtime.health()).toMatchObject({ sessions: 1, records: 1 })
    expect(f.runtime.current('s', f.grant())).toBe(true)
    // After a Worker change nothing settled survives: a fresh activation of an already-granted child is refused.
    f.runtime.fence('s')
    await f.runtime.drop('s')
    f.runtime.ownerChanged()
    f.regrant({ ...f.grant(), epoch: 3, grantCut: 9 })
    await expect(f.runtime.beforeActivate('s', childBinding)).rejects.toThrow(
      'observerOtlpActivationUnproved',
    )
    expect(f.runtime.health()).toMatchObject({ sessions: 0, records: 0 })
  } finally {
    f.originalExited(true)
    await f.close()
  }
})

it('I-2 ends a child operator entry when the Host refuses its child target, without failing the tick', async () => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  let refuse = false
  const f = await otlpOwnerFixture(undefined, { binding: childBinding, refuseTurn: () => refuse })
  try {
    refuse = true
    const batch = turnBatch(7)
    f.runtime.stage(batch as never)
    f.setHead(7)
    const accepted = await f.runtime.detached(batch as never, new AbortController().signal, f.proof())
    expect(accepted).toEqual({ acceptedThrough: 6 })
    expect(f.released).toEqual(['s'])
    expect(f.delivered).toEqual([])
  } finally {
    f.originalExited(true)
    await f.close()
  }
})

it('M3/I-1 drops a child OTLP session at its first recovery check once its reset originals drain', async () => {
  const { createOtlpProgress, createOtlpRecordBudget } = await import(
    '../src/supervisor/observer-otlp-progress.js'
  )
  const { createOtlpReset } = await import('../src/supervisor/observer-otlp-reset.js')
  const hash = 'a'.repeat(64)
  const rows = new Map<string, unknown>()
  const index = {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      if (value === null) rows.delete(key)
      else rows.set(key, structuredClone(value))
    },
    next: async <T>(prefix: string, after?: string) =>
      [...rows.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .find(([key]) => key.startsWith(prefix) && (!after || key > after)) as [string, T] | undefined,
    transaction: async <T>(work: () => Promise<T>) => work(),
  }
  const budget = createOtlpRecordBudget(),
    progress = createOtlpProgress({
      index,
      budget,
      key: 'child',
      sourceBinding: hash,
      projectionGeneration: 'old',
    })
  await progress.baseline(10, { throughSeq: 10, integrityDigest: hash })
  progress.fence()
  let release!: () => void
  const original = new Promise<void>((resolve) => {
    release = resolve
  })
  const child = {
    root: { supported: true, throughSeq: 10, integrityDigest: hash, startDigest: hash, otlpGrants: 1 },
    grant: {},
    progress,
    scopes: new Map(),
    epoch: 1,
    generation: 'old',
    control: { worker: { generation: 1, link: {} } },
    fenced: true,
    resetOriginals: [original],
    child: childBinding,
  }
  const sessions = new Map([['child', child]])
  const roots: unknown[] = []
  let epoch = 1,
    generation = 'old'
  const reset = createOtlpReset({
    ownerGeneration: 'owner',
    sessions: sessions as never,
    budget,
    controls: { capture: () => ({ current: () => true }) } as never,
    policy: () => ({}) as never,
    usage: () => ({}) as never,
    epoch: () => epoch,
    generation: () => generation,
    root: async (...args: unknown[]) => {
      roots.push(args)
      throw Error('a child never takes a root call on recovery')
    },
    drop: async (id) => {
      const { settleOtlpChild } = await import('../src/supervisor/observer-otlp-child.js')
      const session = sessions.get(id)!
      if (await settleOtlpChild(session as never, async () => {})) sessions.delete(id)
    },
  })
  // An ordinary tick's recovery call before any owner change leaves a live child's session alone.
  const live = { ...child, resetOriginals: undefined }
  sessions.set('child', live as never)
  await reset.recover('child')
  expect(sessions.get('child')).toBe(live)
  sessions.set('child', child)
  await reset.prepare()
  reset.closed()
  epoch = 2
  generation = 'next'
  const pending = reset.recover('child')
  await Promise.resolve()
  expect(sessions.has('child')).toBe(true)
  expect(budget.health().records).toBe(1)
  release()
  await pending
  expect(roots).toEqual([])
  expect(sessions.has('child')).toBe(false)
  expect(budget.health().records).toBe(0)
})

it.each(['shared', 'worktree'] as const)(
  'F4 keeps a live parent scope across a spawn that keeps the family privacy view and fences one that changes it (%s)',
  async (isolation) => {
    const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
    const f = await otlpOwnerFixture(),
      signal = new AbortController().signal
    try {
      const event = (seq: number, type: string, data: unknown) => ({
        seq,
        type,
        data,
        lane: 'main',
        origin: 'system',
        trust: 'trusted',
      })
      const privacy = { privateRoots: ['/synthetic-private'], memory: false, tainted: false }
      const page = (fromSeq: number, events: unknown[], view: typeof privacy) =>
        ({ sessionId: 's', fromSeq, toSeq: fromSeq + events.length - 1, privacy: view, events }) as never
      f.setHead(8)
      const first = page(
        7,
        [event(7, 'turn/start', { turn: 1, trigger: 'prompt' }), event(8, 'cost/ledger', {})],
        privacy,
      )
      f.runtime.stage(first)
      expect(await f.runtime.detached(first, signal, f.proof())).toEqual({ acceptedThrough: 8 })
      expect(f.runtime.health().scopes).toBe(1)
      // Only a worktree child adds its private roots to the parent's family privacy view.
      f.setHead(9)
      const view =
        isolation === 'worktree'
          ? { ...privacy, privateRoots: [...privacy.privateRoots, '/synthetic-worktree'] }
          : privacy
      const next = page(9, [event(9, 'cost/ledger', {})], view)
      f.runtime.stage(next)
      if (isolation === 'shared') {
        expect(await f.runtime.detached(next, signal, f.proof())).toEqual({ acceptedThrough: 9 })
        expect(f.runtime.health().scopes).toBe(1)
        expect(f.delivered.map((value) => value.seq)).toEqual([7, 8, 9])
      } else {
        await expect(f.runtime.detached(next, signal, f.proof())).rejects.toThrow('observerOtlpUnavailable')
        await expect.poll(() => f.runtime.health().scopes).toBe(0)
        expect(f.delivered.map((value) => value.seq)).toEqual([7, 8])
      }
    } finally {
      f.originalExited(true)
      await f.close()
    }
  },
)

it.each([
  ['refused', () => ({ supported: false }), 'released'],
  ['unpublished prefix (F6)', ({ sourceBinding: _, ...rest }: Record<string, unknown>) => rest, 'released'],
  [
    'transport error',
    () => {
      throw Error('synthetic link loss')
    },
    'held',
  ],
  ['missing reply', () => undefined, 'held'],
  ['unclear refusal', () => ({ supported: false, extra: true }), 'held'],
  [
    'published, then refused',
    (verified: Record<string, unknown>) => ({ ...verified, sourceBinding: 'b'.repeat(64) }),
    'held',
  ],
] as const)(
  'releases the native target claim only when the Host clearly published nothing (%s)',
  async (_case, reply, claim) => {
    const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
    const f = await otlpOwnerFixture(),
      signal = new AbortController().signal
    try {
      const event = (seq: number, type: string, data: unknown) => ({
        seq,
        type,
        data,
        lane: 'main',
        origin: 'system',
        trust: 'trusted',
      })
      const batch = {
        sessionId: 's',
        fromSeq: 7,
        toSeq: 8,
        privacy: { privateRoots: ['/synthetic-private'], memory: false, tainted: false },
        events: [event(7, 'turn/start', { turn: 1, trigger: 'prompt' }), event(8, 'cost/ledger', {})],
      } as never
      f.setHead(8)
      f.setScopeRoot(reply)
      f.runtime.stage(batch)
      await expect(f.runtime.detached(batch, signal, f.proof())).rejects.toThrow()
      expect(f.runtime.health()).toMatchObject({
        scopes: 0,
        jobs: 0,
        retainedNative: claim === 'released' ? 0 : 1,
      })
      // A later tick, with the Host now publishing, installs only when no uncertain claim remains.
      f.setScopeRoot(undefined)
      f.runtime.stage(batch)
      const retried = await f.runtime.detached(batch, signal, f.proof())
      if (claim === 'released') {
        expect(retried).toEqual({ acceptedThrough: 8 })
        expect(f.delivered.map((value) => value.seq)).toEqual([7, 8])
        expect(f.runtime.health()).toMatchObject({ scopes: 1, retainedNative: 0 })
      } else {
        expect(retried).toEqual({ acceptedThrough: 6 })
        expect(f.delivered).toEqual([])
        expect(f.runtime.health()).toMatchObject({ scopes: 0, retainedNative: 1 })
      }
    } finally {
      f.originalExited(true)
      await f.close()
    }
  },
)

it.each([
  ['clear refusal', () => ({ supported: false }), 'released'],
  ['unpublished prefix (F6)', ({ sourceBinding: _, ...rest }: Record<string, unknown>) => rest, 'released'],
  [
    'transport error',
    () => {
      throw Error('synthetic link loss')
    },
    'held',
  ],
] as const)('applies the same native claim rule to a child scope (%s)', async (reply, answer, claim) => {
  const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
  const f = await otlpOwnerFixture(undefined, { binding: childBinding })
  try {
    const batch = turnBatch(7)
    f.setHead(7)
    f.setScopeRoot(answer)
    f.runtime.stage(batch as never)
    const outcome = await f.runtime.detached(batch as never, new AbortController().signal, f.proof()).then(
      (value) => value,
      (error: unknown) => error,
    )
    expect(f.runtime.health()).toMatchObject({
      scopes: 0,
      jobs: 0,
      retainedNative: claim === 'released' ? 0 : 1,
    })
    // A clear refusal of the child's target also ends its operator entry (I-2) without failing the tick.
    if (reply === 'clear refusal') {
      expect(outcome).toEqual({ acceptedThrough: 6 })
      expect(f.released).toEqual(['s'])
    } else {
      expect(outcome).toBeInstanceOf(Error)
      expect(f.released).toEqual([])
    }
    // Its session then drops at once; only an uncertain claim waits for the captured Worker to exit.
    f.runtime.fence('s')
    const dropped = await Promise.race([
      f.runtime.drop('s').then(() => 'dropped'),
      new Promise((resolve) => setTimeout(resolve, 300, 'held')),
    ])
    expect(dropped).toBe(claim === 'released' ? 'dropped' : 'held')
  } finally {
    f.originalExited(true)
    await f.close()
  }
})

/** The Worker's one closed refusal naming a scope it fenced for good; any other reply is not definitive. */
const scopeDead = () => Promise.reject({ code: 'E_OBSERVER_SCOPE_DEAD', message: 'Worker operation failed.' })
const n2Event = (seq: number, type: string, data: unknown) => ({
  seq,
  type,
  data,
  lane: 'main',
  origin: 'system',
  trust: 'trusted',
})
const n2Privacy = { privateRoots: ['/synthetic-private'], memory: false, tainted: false }

it.each([
  ['scope dead', scopeDead, 'settled'],
  ['transport error', () => Promise.reject(Error('synthetic link loss')), 'held'],
  ['other refusal', () => Promise.reject({ code: 'E_WORKER', message: 'Worker operation failed.' }), 'held'],
  ['missing reply', () => new Promise<never>(() => {}), 'held'],
] as const)(
  'N-2 settles a scope whose Host guard died without a Daemon fence, only on the definitive refusal (%s)',
  async (_case, refusal, outcome) => {
    const { setTimeout: pause } = await import('node:timers/promises')
    const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
    const f = await otlpOwnerFixture(),
      signal = new AbortController().signal
    f.noRevisionWait()
    const ledger = [
      n2Event(7, 'turn/start', { turn: 1, trigger: 'prompt' }),
      n2Event(8, 'cost/ledger', {}),
      n2Event(9, 'cost/ledger', {}),
      n2Event(10, 'cost/ledger', {}),
      n2Event(11, 'turn/end', { reason: 'completed', lastAssistantSeq: null }),
    ]
    let delivered = 6
    // One coordinator tick: the page from the first undelivered row through the head.
    const tick = async (through: number) => {
      f.setHead(through)
      const events = ledger.filter((row) => row.seq > delivered && row.seq <= through)
      const batch = {
        sessionId: 's',
        fromSeq: events[0]!.seq,
        toSeq: events.at(-1)!.seq,
        privacy: n2Privacy,
        events,
      } as never
      f.runtime.stage(batch)
      const result = await Promise.race([
        f.runtime.detached(batch, signal, f.proof()).catch(() => 'refused' as const),
        pause(300, 'pending' as const),
      ])
      if (typeof result === 'object') delivered = result.acceptedThrough
      return result
    }
    try {
      expect(await tick(8)).toEqual({ acceptedThrough: 8 })
      const baseline = f.runtime.health()
      expect(baseline).toMatchObject({ scopes: 1, jobs: 0 })
      // The Host guard of that live scope dies; the Daemon gets no fence.
      f.setDelivery(refusal)
      if (outcome === 'held') {
        expect(await tick(9)).toBe(_case === 'missing reply' ? 'pending' : 'refused')
        // An uncertain outcome keeps today's holds: the job, its scope and their reservations (and the
        // staged page while its delivery is still pending).
        const stages = _case === 'missing reply' ? 1 : 0
        expect(f.runtime.health()).toMatchObject({
          scopes: 1,
          jobs: 1,
          stages,
          records: baseline.records + stages,
        })
        expect(f.runtime.health().dropped).toBe(0)
        return
      }
      for (const through of [9, 10, 11]) await tick(through)
      // No job leaks per tick: the refused job settles through retirement, its scope and every
      // reservation return to the session frontier, and each undelivered row is counted as dropped.
      await expect
        .poll(() => f.runtime.health().scopes, { timeout: 1000 })
        .toBe(0)
        .catch(() => undefined)
      expect(f.runtime.health()).toMatchObject({ scopes: 0, jobs: 0, stages: 0, records: 1 })
      expect(f.runtime.health().dropped).toBe(3)
      expect(delivered).toBe(11)
      expect(f.delivered.map((value) => value.seq)).toEqual([7, 8])
      // A later turn installs a new scope and exports.
      f.setDelivery(undefined)
      f.setTurnStart(12)
      ledger.push(
        n2Event(12, 'turn/start', { turn: 2, trigger: 'prompt' }),
        n2Event(13, 'cost/ledger', {}),
        n2Event(14, 'turn/end', { reason: 'completed', lastAssistantSeq: null }),
      )
      expect(await tick(14)).toEqual({ acceptedThrough: 14 })
      expect(f.delivered.map((value) => value.seq)).toEqual([7, 8, 12, 13, 14])
      await expect.poll(() => f.runtime.health().scopes).toBe(0)
      expect(f.runtime.health()).toMatchObject({ jobs: 0, records: 1, dropped: 3 })
    } finally {
      f.originalExited(true)
      await f.close()
    }
  },
)

it.each([
  ['scope dead', scopeDead, 'released'],
  ['transport error', () => Promise.reject(Error('synthetic link loss')), 'held'],
  ['other refusal', () => Promise.reject({ code: 'E_WORKER', message: 'Worker operation failed.' }), 'held'],
] as const)(
  'N-2 releases a refused install, its scope and its native claim only on the definitive refusal (%s)',
  async (_case, refusal, claim) => {
    const { setTimeout: pause } = await import('node:timers/promises')
    const { otlpOwnerFixture } = await import('./fixtures/observer-otlp-owner.js')
    const f = await otlpOwnerFixture(),
      signal = new AbortController().signal
    const batch = {
      sessionId: 's',
      fromSeq: 7,
      toSeq: 8,
      privacy: n2Privacy,
      events: [n2Event(7, 'turn/start', { turn: 1, trigger: 'prompt' }), n2Event(8, 'cost/ledger', {})],
    } as never
    try {
      f.setHead(8)
      // Root admission published; the Host binding then died before the scope's install.
      f.setControl((value) => (value.operation === 'install' ? refusal() : undefined))
      f.runtime.stage(batch)
      const first = await Promise.race([
        f.runtime.detached(batch, signal, f.proof()),
        pause(300, 'pending' as const),
      ])
      if (claim === 'held') {
        // An uncertain install outcome keeps the scope and the claim until the captured Worker exits.
        expect(first).toBe('pending')
        expect(f.runtime.health()).toMatchObject({ scopes: 1, retainedNative: 1 })
        return
      }
      // Nothing was installed or scanned: the row waits for a later tick, with no scope or claim left.
      expect(first).toEqual({ acceptedThrough: 6 })
      await expect.poll(() => f.runtime.health().scopes).toBe(0)
      expect(f.runtime.health()).toMatchObject({ jobs: 0, retainedNative: 0, records: 1, dropped: 0 })
      f.setControl(undefined)
      f.runtime.stage(batch)
      expect(await f.runtime.detached(batch, signal, f.proof())).toEqual({ acceptedThrough: 8 })
      expect(f.delivered.map((value) => value.seq)).toEqual([7, 8])
      expect(f.runtime.health()).toMatchObject({ scopes: 1, retainedNative: 0 })
    } finally {
      f.originalExited(true)
      await f.close()
    }
  },
)
