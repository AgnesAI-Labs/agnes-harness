import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { writePrivateFileSync } from './fixtures/private-temp.js'
import { cleanup, gate as deferred, selection, sourceRow } from './trajectory-spool-fixture.js'
import { lostCatalog, phase } from './trajectory-spool-reconstruction-fixture.js'

const fault = vi.hoisted(() => ({
  active: false,
  phase: '',
  readyStarted: false,
  ready: undefined as (() => Promise<void>) | undefined,
  repair: undefined as (() => Promise<void>) | undefined,
  failRepair: false,
  controlClose: false,
}))
vi.mock('../src/usage-control.js', async (original) => {
  const actual = await original<typeof import('../src/usage-control.js')>()
  return {
    ...actual,
    async openUsageControl(...args: Parameters<typeof actual.openUsageControl>) {
      const control = await actual.openUsageControl(...args)
      return new Proxy(control, {
        get(target, key) {
          if (key === 'close')
            return async () => {
              await target.close()
              if (fault.controlClose) throw Error('ordinary control close unknown')
            }
          if (key === 'set')
            return async (name: string, value: unknown) => {
              const phase = (value as { phase?: string })?.phase
              if (fault.active) {
                if (phase === 'ready') {
                  fault.readyStarted = true
                  fault.phase = 'ready'
                } else if (phase === 'intent') fault.phase = fault.readyStarted ? 'repair' : 'intent'
              }
              try {
                return await target.set(name, value)
              } finally {
                fault.phase = ''
              }
            }
          const value = Reflect.get(target, key, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})
// Ordinary control publishes a write by its synced journal append; its resident index commits in
// memory right after. The pause sits after that durable append, while control.set is still owned.
vi.mock('../src/usage-journal.js', async (original) => {
  const actual = await original<typeof import('../src/usage-journal.js')>()
  class ControlSegments extends actual.UsageSegments {
    override async append(...args: Parameters<InstanceType<typeof actual.UsageSegments>['append']>) {
      const location = await super.append(...args)
      if (fault.active && this.prefix === 'control') {
        if (fault.phase === 'ready') await fault.ready?.()
        if (fault.phase === 'repair') {
          if (fault.failRepair) throw Error('actual intent repair append unavailable')
          await fault.repair?.()
        }
      }
      return location
    }
  }
  return { ...actual, UsageSegments: ControlSegments }
})
afterEach(async () => {
  fault.active = false
  fault.phase = ''
  fault.readyStarted = false
  fault.ready = fault.repair = undefined
  fault.failRepair = false
  fault.controlClose = false
  await cleanup()
})
it('reconstructs original source-prepared selections through real header/item CAS with unchanged wire identities and charged old payloads', async () => {
  const x = await lostCatalog(),
    { f, old } = x,
    signal = f.options.signal
  f.owner.releasePin = async () => {
    throw Error('old pin is not derivative cleanup authority')
  }
  const reopened = await f.open(),
    state = await reopened.recover(signal)
  expect(x.released).toBe(true)
  expect(state.head).toMatchObject({
    enrollmentId: old.enrollmentId,
    continuityId: old.continuityId,
    maxObservedAt: old.maxObservedAt,
    unpreparedCount: 0,
    intentId: null,
  })
  expect(state.head.catalog.id).not.toBe(old.catalog.id)
  expect(state.head.generation).toBe(old.generation + 3)
  for (const { batch } of x.originals) {
    const rebuilt = await reopened.readManifest(batch.frame0.batchId, signal)
    expect(rebuilt.frame0).toEqual(batch.frame0)
    expect(rebuilt.intentId).not.toBe(batch.intentId)
    expect(rebuilt.frameDigests).toEqual(batch.frameDigests)
    expect(
      await readFile(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`)),
    ).toHaveLength(batch.payloadBytes)
    expect(
      Buffer.compare(
        await reopened.readFrame(batch.frame0.batchId, 0, signal),
        await readFile(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`)),
      ),
    ).toBe(0)
  }
  expect(f.options.budget.account(join(f.options.directory, 'payload')).used).toBeGreaterThan(
    x.originals.reduce((n, { batch }) => n + batch.payloadBytes, 0),
  )
})

it.each(['before header', 'lost header reply', 'before item', 'lost item reply', 'finish'] as const)(
  'resumes the SAME derivative generation after %s without renewing original preparations',
  async (cut) => {
    const x = await lostCatalog(),
      { f, old } = x,
      signal = f.options.signal,
      replace = f.owner.replaceExpected,
      finish = x.gate.finishReconstruction
    f.owner.replaceExpected = async (expected, next, abort) => {
      const header = next.catalog.id !== old.catalog.id && next.catalog.sequence === 1
      const item = next.catalog.id !== old.catalog.id && next.catalog.sequence === 2
      if ((header && cut.includes('header')) || (item && cut.includes('item'))) {
        if (cut.startsWith('lost')) await replace(expected, next, abort)
        throw Error('reconstruction interrupted')
      }
      await replace(expected, next, abort)
    }
    if (cut === 'finish')
      x.gate.finishReconstruction = async () => {
        throw Error('reconstruction interrupted')
      }
    await expect(f.open()).rejects.toThrow('reconstruction interrupted')
    expect(x.released).toBe(true)
    expect(await phase(f)).toBe('intent')
    const header = JSON.parse(
      (await readFile(join(f.options.directory, 'catalog', 'catalog-v1-0000000001.jsonl'), 'utf8')).split(
        '\n',
      )[0] as string,
    ).payload
    f.owner.replaceExpected = replace
    x.gate.finishReconstruction = finish
    const reopened = await f.open(),
      state = await reopened.recover(signal)
    expect(state.head.catalog.id).toBe(header.journalId)
    expect(state.head.maxObservedAt).toBe(old.maxObservedAt)
    for (const { batch, source } of x.originals) {
      expect((await reopened.readManifest(batch.frame0.batchId, signal)).frame0).toEqual(batch.frame0)
      expect(source.opened).toBe(2) // one original stage plus one derivative projection, including restart
    }
    expect(await phase(f)).toBe('ready')
  },
)
it.each(['complete empty', 'incomplete empty'] as const)(
  'requires a complete positive source proof for %s reconciliation',
  async (kind) => {
    const x = await lostCatalog(0),
      { f } = x
    if (kind === 'incomplete empty')
      x.gate.reconstructionPage = async () => ({ version: 1, items: [], complete: false })
    if (kind === 'incomplete empty') {
      await expect(f.open()).rejects.toThrow('replayWindowUnknown')
      expect(await phase(f)).toBe('intent')
      expect(x.released).toBe(true)
    } else {
      const reopened = await f.open(),
        head = (await reopened.recover(f.options.signal)).head
      expect(head.catalog.id).not.toBe(x.old.catalog.id)
      expect(head).toMatchObject({ unpreparedCount: 0, intentId: null, maxObservedAt: x.old.maxObservedAt })
      expect(await phase(f)).toBe('ready')
    }
  },
)
it.each(['original context missing', 'eligible target unproven'] as const)(
  'blocks %s even when the source wire payload hash still matches',
  async (reason) => {
    const x = await lostCatalog(1),
      { f } = x
    x.gate.verifyReconstructionPrepared = async () => {
      throw Error(reason)
    }
    await expect(f.open()).rejects.toThrow(reason)
    expect(x.originals[0]?.source.opened).toBe(1)
    expect(await phase(f)).toBe('intent')
    expect(x.released).toBe(true)
  },
)
it.each(['page', 'proof', 'rows', 'finish', 'gate close'] as const)(
  'retains original %s ownership through negative-fence cancellation and actual drain',
  async (where) => {
    const x = await lostCatalog(1),
      { f } = x,
      entered = deferred(),
      release = deferred(),
      abort = new AbortController()
    const original = x.gate
    Object.defineProperty(original, 'signal', { value: abort.signal })
    const wait = async () => {
      entered.resolve()
      await release.promise
    }
    if (where === 'page') {
      const next = original.reconstructionPage.bind(original)
      original.reconstructionPage = async (...args) => {
        const page = await next(...args)
        await wait()
        return page
      }
    }
    if (where === 'proof') {
      const prove = original.verifyReconstructionPrepared.bind(original)
      original.verifyReconstructionPrepared = async (...args) => {
        await prove(...args)
        await wait()
      }
    }
    if (where === 'rows') {
      const open = original.openReconstructionBatch.bind(original)
      original.openReconstructionBatch = async (...args) => {
        const owned = await open(...args)
        return {
          ...owned,
          async close() {
            await owned.close()
            await wait()
          },
        }
      }
    }
    if (where === 'finish') {
      original.finishReconstruction = wait
    }
    if (where === 'gate close') {
      const close = original.close.bind(original)
      original.close = async () => {
        await wait()
        await close()
      }
    }
    let settled = false
    const opening = f.open().finally(() => {
        settled = true
      }),
      outcome = opening.then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    try {
      await Promise.race([entered.promise, opening])
      abort.abort(Error('operator revoke wins'))
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(x.released).toBe(false)
    } finally {
      release.resolve()
    }
    expect(await outcome).toHaveProperty('error')
    expect(x.released).toBe(true)
    expect(await phase(f)).toBe('intent')
  },
)

it.each(['repair drains', 'repair fails'] as const)(
  'keeps the SAME ordinary control owner through canceled ready publication until actual %s',
  async (mode) => {
    const x = await lostCatalog(1),
      { f } = x,
      ready = deferred(),
      readyRelease = deferred(),
      repair = deferred(),
      repairRelease = deferred(),
      abort = new AbortController()
    Object.defineProperty(x.gate, 'signal', { value: abort.signal })
    fault.active = true
    fault.ready = async () => {
      ready.resolve()
      await readyRelease.promise
    }
    fault.repair = async () => {
      repair.resolve()
      await repairRelease.promise
    }
    let settled = false
    const opening = f.open().finally(() => {
        settled = true
      }),
      outcome = opening.then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    try {
      await Promise.race([ready.promise, opening])
      expect(await phase(f)).toBe('ready') // actual canonical append is durable; control.set is still owned
      abort.abort(Error('operator route fence'))
      expect(settled).toBe(false)
      expect(x.released).toBe(false)
      if (mode === 'repair fails') fault.failRepair = true
      readyRelease.resolve()
      if (mode === 'repair drains') {
        await Promise.race([repair.promise, opening])
        expect(await phase(f)).toBe('intent')
        expect(settled).toBe(false)
        expect(x.released).toBe(false)
      }
    } finally {
      readyRelease.resolve()
      repairRelease.resolve()
    }
    const result = await outcome
    expect(result).toHaveProperty('error')
    expect(x.released).toBe(true)
    expect(await phase(f)).toBe('intent')
    if (mode === 'repair fails') {
      if ('error' in result) expect(result.error).toBeInstanceOf(AggregateError)
      expect(() => f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
    }
  },
)
it.each([
  'wrong catalog',
  'wrong grant',
  'wrong source P',
  'nonprogress',
  'incomplete empty',
  'after original prefix',
  'two items',
  'oversized response',
] as const)('refuses reconstruction page %s before treating it as a preparation', async (problem) => {
  const x = await lostCatalog(),
    { f } = x,
    page = x.gate.reconstructionPage.bind(x.gate)
  x.gate.reconstructionPage = async (input, signal) => {
    const result = await page(input, signal)
    if (problem === 'incomplete empty') return { version: 1, items: [], complete: false }
    const originalItem = result.items[0]
    if (!originalItem) throw Error('missing original item')
    if (problem === 'two items') return { ...result, items: [originalItem, originalItem] }
    if (problem === 'oversized response')
      return { ...result, items: [{ ...originalItem, retentionReason: 'x'.repeat(21 * 1024) }] }

    const altered = JSON.parse(jcs(result)) as Awaited<ReturnType<typeof page>>
    if (problem === 'after original prefix') {
      const item = altered.items[0]
      if (item)
        return {
          ...altered,
          items: [
            {
              ...item,
              target: {
                ...item.target,
                seq: item.preparedSource.seq,
                fixedSourceCut: item.preparedSource.seq,
              },
            },
          ],
        }
    }
    if (!altered.cursor) throw Error('fixture needs cursor')
    const cursor = { ...altered.cursor, after: { ...altered.cursor.after } }
    if (problem === 'wrong catalog') cursor.catalogId = x.old.catalog.id
    if (problem === 'wrong grant') cursor.after.grantDigest = 'f'.repeat(64)
    if (problem === 'wrong source P') cursor.after.preparedSeq++
    if (problem === 'nonprogress' && input.cursor) return { ...altered, cursor: input.cursor }
    return { ...altered, cursor }
  }
  await expect(f.open()).rejects.toThrow()
  expect(await phase(f)).toBe('intent')
  expect(x.released).toBe(true)
})
it('quarantines unknown ORIGINAL gate release instead of treating repaired intent as evidence of source cleanup', async () => {
  const x = await lostCatalog(1),
    { f } = x
  x.gate.close = async () => {
    throw Error('original gate cleanup unknown')
  }
  await expect(f.open()).rejects.toThrow('original gate cleanup unknown')
  expect(await phase(f)).toBe('intent')
  expect(() => f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
})

it.each(['eligible start', 'omission start with original coverage'] as const)(
  'rebuilds a control-ending 64-row batch using a proved later eligible target: %s',
  async (kind) => {
    const from = kind === 'eligible start' ? 6 : 70,
      target = from + 64
    const x = await lostCatalog(1, async (f) =>
      selection(f, from, 1, {
        targetSeq: target,
        ...(kind === 'eligible start' ? {} : { acceptedThrough: from - 1 }),
        rows: async function* () {
          for (let seq = from; seq <= target; seq++)
            yield sourceRow(seq, 'hello', seq !== target && (kind !== 'eligible start' || seq !== from))
        },
      }),
    )
    const first = x.originals[0]
    if (!first) throw Error('missing original boundary batch')
    expect(first.batch.frame0.toSeq).toBe(from + 63)
    expect(first.batch.sourceCount).toBe(64)
    expect(x.items[0]?.target.seq).toBeGreaterThan(first.batch.frame0.toSeq)
    const reopened = await x.f.open(),
      rebuilt = await reopened.readManifest(first.batch.frame0.batchId, x.f.options.signal)
    expect(rebuilt.frame0).toEqual(first.batch.frame0)
    expect(rebuilt.frameDigests).toEqual(first.batch.frameDigests)
  },
)
it.each(['blind control endpoint', 'missing original coverage'] as const)(
  'refuses %s through the unchanged real projector instead of manufacturing an execution proof',
  async (problem) => {
    const from = problem === 'blind control endpoint' ? 6 : 70,
      target = from + 64
    const x = await lostCatalog(1, async (f) =>
      selection(f, from, 1, {
        targetSeq: target,
        ...(from === 70 ? { acceptedThrough: 69 } : {}),
        rows: async function* () {
          for (let seq = from; seq <= target; seq++)
            yield sourceRow(seq, 'hello', seq !== target && (from === 70 || seq !== from))
        },
      }),
    )
    const item = x.items[0],
      original = x.originals[0]
    if (!item || !original) throw Error('missing boundary fixture')
    if (problem === 'blind control endpoint')
      x.items[0] = { ...item, target: { ...item.target, seq: item.frame0.toSeq } }
    else x.gate.openReconstructionBatch = async (value) => original.source.openAt(value.target, null)
    await expect(x.f.open()).rejects.toThrow(
      problem === 'blind control endpoint'
        ? 'trajectorySourceTargetInvalid'
        : 'trajectorySourceFirstExecutionRequired',
    )
    expect(await phase(x.f)).toBe('intent')
  },
)
it('releases the ORIGINAL gate handle even if a callback replaces its close property', async () => {
  const x = await lostCatalog(1),
    prove = x.gate.verifyReconstructionPrepared.bind(x.gate)
  let replacementReleased = false
  x.gate.verifyReconstructionPrepared = async (...args) => {
    await prove(...args)
    x.gate.close = async () => {
      replacementReleased = true
    }
  }
  await x.f.open()
  expect(x.released).toBe(true)
  expect(replacementReleased).toBe(false)
})

it('walks original prepared P in physical order across unsorted whole-grant digests', async () => {
  let epochs: [number, number] = [1, 2]
  const x = await lostCatalog(2, async (f, index) => {
    if (index === 0) {
      const initial = await selection(f, 6, 1),
        grant = initial.admission.grant
      const candidates = Array.from({ length: 16 }, (_, n) => ({
        epoch: n + 1,
        digest: sha256Hex(jcs({ ...grant, epoch: n + 1 })),
      })).sort((a, b) => a.digest.localeCompare(b.digest))
      const first = candidates.at(-1),
        second = candidates[0]
      if (!first || !second) throw Error('missing fixed synthetic epochs')
      epochs = [first.epoch, second.epoch]
    }
    return selection(f, 6 + index, epochs[index] ?? 1)
  })
  expect(sha256Hex(jcs(x.items[0]?.grant)) > sha256Hex(jcs(x.items[1]?.grant))).toBe(true)
  const store = await x.f.open()
  for (const { batch } of x.originals)
    expect((await store.readManifest(batch.frame0.batchId, x.f.options.signal)).frame0).toEqual(batch.frame0)
})
it('waits for failed begin to drain its ORIGINAL partial gate after factory lifetime close', async () => {
  const x = await lostCatalog(0),
    entered = deferred(),
    release = deferred()
  x.f.owner.beginReconstruction = async () => {
    try {
      entered.resolve()
      await release.promise
      throw Error('begin acquisition failed')
    } finally {
      await x.gate.close()
    }
  }
  let settled = false
  const opening = x.f.open().finally(() => {
      settled = true
    }),
    outcome = opening.then(
      (value) => ({ value }),
      (error) => ({ error }),
    )
  try {
    await Promise.race([entered.promise, opening])
    x.f.abortLifetime(Error('factory lifetime closed'))
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(x.released).toBe(false)
  } finally {
    release.resolve()
  }
  expect(await outcome).toHaveProperty('error')
  expect(x.released).toBe(true)
  await expect(
    readFile(join(x.f.options.directory, 'catalog', 'catalog-v1-0000000001.jsonl')),
  ).rejects.toMatchObject({ code: 'ENOENT' })
})
it('honors a strict synchronous owner/override fence even before its abort signal is observed', async () => {
  const x = await lostCatalog(1)
  let fence: Error | undefined
  x.gate.assertCurrent = () => {
    if (fence) throw fence
  }
  x.gate.finishReconstruction = async () => {
    fence = Error('owner override denied immediately')
  }
  await expect(x.f.open()).rejects.toThrow('owner override denied immediately')
  expect(await phase(x.f)).toBe('intent')
  expect(x.released).toBe(true)
})

it('preserves and charges unknown catalog evidence beside a known reconstruction header instead of promoting it', async () => {
  const x = await lostCatalog(1),
    { f } = x,
    replace = f.owner.replaceExpected
  f.owner.replaceExpected = async () => {
    throw Error('header CAS interrupted')
  }
  await expect(f.open()).rejects.toThrow('header CAS interrupted')
  f.owner.replaceExpected = replace
  const unknown = join(f.options.directory, 'catalog', 'unexplained-evidence')
  writePrivateFileSync(unknown, 'preserve original evidence')
  await expect(f.open()).rejects.toThrow('replayWindowUnknown')
  expect(await readFile(unknown, 'utf8')).toBe('preserve original evidence')
  expect(f.head).toEqual(x.old)
  expect(() => f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
})

it('acquires the actual derivative pin before payload quota refusal and retains it with the original source preparation', async () => {
  const x = await lostCatalog(1),
    prove = x.gate.verifyReconstructionPrepared.bind(x.gate)
  let pinned: string | undefined
  x.gate.verifyReconstructionPrepared = async (item, signal) => {
    await prove(item, signal)
    pinned = item.frame0.batchId
    const budget = x.f.options.budget
    budget.account('synthetic-bounded-data-occupant').replace(budget.quota - budget.used - 1024 * 1024 - 10)
  }
  x.f.owner.releasePin = async () => {
    throw Error('quota refusal cannot release provider pin')
  }
  await expect(x.f.open()).rejects.toThrow('storageBlocked')
  expect(pinned).toBe(x.items[0]?.frame0.batchId)
  expect(await phase(x.f)).toBe('intent')
  expect(x.released).toBe(true)
})
it('blocks stricter current privacy that changes original bytes without replacing source batch identity or timestamp', async () => {
  const x = await lostCatalog(1),
    original = x.originals[0]
  if (!original) throw Error('original source missing')
  x.gate.openReconstructionBatch = async (item) => original.source.openAt(item.target, null, ['hello'])
  await expect(x.f.open()).rejects.toThrow('replayWindowUnknown')
  expect(await phase(x.f)).toBe('intent')
  expect(
    await readFile(join(x.f.options.directory, 'payload', `payload-${original.batch.intentId}.bin`), 'utf8'),
  ).toContain('hello')
  expect(original.batch.frame0.firstPreparedAt).toBe('2023-11-14T22:13:20.000Z')
})

it('preserves the ORIGINAL source failure together with an ordinary control cleanup failure', async () => {
  const x = await lostCatalog(1)
  fault.controlClose = true
  x.gate.verifyReconstructionPrepared = async () => {
    throw Error('original context unavailable')
  }
  const failure = await x.f.open().then(
    () => undefined,
    (error) => error,
  )
  expect(failure).toBeInstanceOf(AggregateError)
  expect((failure as AggregateError).errors.map((error) => (error as Error).message)).toEqual(
    expect.arrayContaining(['original context unavailable', 'ordinary control close unknown']),
  )
  expect(() => x.f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
})
