import { createHash } from 'node:crypto'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { jcs, sha256Hex } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { TrajectoryHead } from '../src/trajectory-spool-contract.js'
import { cleanup, fixture, gate, selection } from './trajectory-spool-fixture.js'

const fault = vi.hoisted(() => ({ unlink: false, minimumQ: '' }))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      if (fault.unlink && /payload-[a-f0-9-]{36}\.bin$/.test(String(args[0])))
        throw Object.assign(Error('payload unlink unavailable'), { code: 'EIO' })
      return actual.unlinkSync(...args)
    },
  }
})
vi.mock('../src/usage-control.js', async (original) => {
  const actual = await original<typeof import('../src/usage-control.js')>()
  return {
    ...actual,
    async openCheckpointedControl(...args: Parameters<typeof actual.openCheckpointedControl>) {
      const control = await actual.openCheckpointedControl(...args)
      return new Proxy(control, {
        get(target, property) {
          if (property === 'next')
            return async (prefix: string, after = prefix) => {
              if (
                fault.minimumQ &&
                prefix.startsWith('q|') &&
                fault.minimumQ.startsWith(prefix) &&
                after < fault.minimumQ
              )
                throw Error('historical queue seek refused by bounded fixture')
              return target.next(prefix, after)
            }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})
afterEach(async () => {
  fault.unlink = false
  fault.minimumQ = ''
  await cleanup()
})
it('pairs positively verified empty enrollment without receiver contact and preserves enrollment across reopen', async () => {
  const f = await fixture(),
    store = await f.open()
  const state = await store.recover(f.options.signal)
  expect(state.head.generation).toBe(0)
  expect(state.head.intentId).toBeNull()
  expect(state.head.unpreparedCount).toBe(0)
  expect(state.head.enrollmentId).toMatch(/^[a-f0-9-]{36}$/)
  await store.close()
  f.firstEver = false
  const reopened = await f.open()
  expect((await reopened.recover(f.options.signal)).head.enrollmentId).toBe(state.head.enrollmentId)
})
it('finishes fixed-account physical inventory before the trusted owner can initialize a caused registry', async () => {
  const f = await fixture(),
    inspect = f.owner.inspect
  f.owner.inspect = async (signal) => {
    const file = f.options.outsideFiles.find((value) => value.account === f.options.registryAccount)
    if (!file) throw Error('missing registry fixture')
    expect(f.options.budget.account(f.options.registryAccount).used).toBe((await readFile(file.path)).length)
    return inspect(signal)
  }
  await f.open()
})
it.each(['before create', 'lost create reply'] as const)(
  'finishes SAME empty enrollment after %s without a replacement identity',
  async (cut) => {
    const f = await fixture(),
      create = f.owner.createExpectedAbsent,
      signal = f.options.signal
    f.owner.createExpectedAbsent = async (next, abort) => {
      if (cut === 'lost create reply') await create(next, abort)
      throw Error('creation interrupted')
    }
    await expect(f.open()).rejects.toThrow('creation interrupted')
    const marker = JSON.parse(
      (await readFile(join(f.options.directory, 'control', 'control-v1-0000000001.jsonl'), 'utf8'))
        .trimEnd()
        .split('\n')[0] as string,
    ).value
    const header = JSON.parse(
      (await readFile(join(f.options.directory, 'catalog', 'catalog-v1-0000000001.jsonl'), 'utf8')).trimEnd(),
    ).payload
    f.owner.createExpectedAbsent = create
    f.now = 1700000001000
    const reopened = await f.open(),
      state = await reopened.recover(signal)
    expect(state.head.enrollmentId).toBe(marker.enrollmentId)
    expect(state.head.catalog.id).toBe(header.journalId)
    expect(state.head).toMatchObject({ generation: 0, intentId: null, unpreparedCount: 0 })
  },
)
it('refuses a ready enrollment whose outside head or registry was lost instead of healing binding freshness', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal
  const original = await store.recover(signal)
  await store.close()
  const registry = f.options.outsideFiles.find((file) => file.account === f.options.registryAccount)
  if (!registry) throw Error('missing fixture registry')
  await rm(registry.path)
  await expect(f.open()).rejects.toThrow('replayWindowUnknown')
  expect(await f.owner.read(signal)).toEqual(original.head)
})
it('refuses a ready marker with missing head and repairs only a lost marker against the same verified head', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal
  const original = await store.recover(signal)
  await store.close()
  await rm(join(f.options.directory, 'control'), { recursive: true, force: true })
  f.firstEver = false
  const repaired = await f.open()
  expect((await repaired.recover(signal)).head).toEqual(original.head)
  await repaired.close()
  const headFile = f.options.outsideFiles.find((file) => file.account === f.options.headAccount)
  if (!headFile) throw Error('missing fixture head')
  await rm(headFile.path)
  await expect(f.open()).rejects.toThrow('replayWindowUnknown')
  await expect(readFile(headFile.path)).rejects.toMatchObject({ code: 'ENOENT' })
})
it('reserves the original time before source work, drains one projector batch and publishes exact stored bytes', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f)
  const batch = await store.stage(s.admission, s.open, f.options.signal)
  expect(batch.frame0.firstPreparedAt).toBe('2023-11-14T22:13:20.000Z')
  expect(batch.frame0.fromSeq).toBe(6)
  expect(batch.frame0.toSeq).toBe(6)
  expect(s.opened).toBe(1)
  expect((await store.recover(f.options.signal)).head).toMatchObject({ unpreparedCount: 1, intentId: null })
  expect(await store.readManifest(batch.frame0.batchId, f.options.signal)).toEqual(batch)
  expect(
    createHash('sha256')
      .update(await store.readFrame(batch.frame0.batchId, 0, f.options.signal))
      .digest('hex'),
  ).toBe(batch.frameDigests[0])
})
it('reserves known draft capacity before committing a retry window while retaining the eligible provider pin', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const prior = await f.owner.read(signal),
    occupied = f.options.budget.account('synthetic-control-occupant')
  occupied.replace(f.options.budget.quota - f.options.budget.used - 600)
  await expect(store.stage(s.admission, s.open, signal)).rejects.toThrow('storageBlocked')
  expect(await f.owner.read(signal)).toEqual(prior)
  expect(s.pinned).toBe(true)
  expect(s.opened).toBe(0)
})
it('latches a known reserve-without-draft gap after abort instead of permitting another operation or a fresh time', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const entered = gate(),
    release = gate(),
    abort = new AbortController(),
    replace = f.owner.replaceExpected
  f.owner.replaceExpected = async (expected, next, operation) => {
    await replace(expected, next, operation)
    if (next.unpreparedCount > expected.unpreparedCount) {
      entered.resolve()
      await release.promise
    }
  }
  const staging = store.stage(s.admission, s.open, abort.signal),
    outcome = staging.then(
      () => ({ ok: true as const }),
      (error) => ({ ok: false as const, error }),
    )
  try {
    await Promise.race([entered.promise, staging])
    abort.abort(Error('cancel reserved selection'))
  } finally {
    release.resolve()
  }
  const result = await outcome
  expect(result.ok).toBe(false)
  await expect(store.recover(signal)).rejects.toThrow('trajectorySpoolUnavailable')
  expect(s.opened).toBe(0)
  await store.close()
  f.owner.replaceExpected = replace
  f.firstEver = false
  await expect(f.open()).rejects.toThrow('replayWindowUnknown')
})
it.each(['caller abort', 'store close'] as const)(
  'keeps the original selected identity on retry and drains held duplicate proof through %s',
  async (mode) => {
    const f = await fixture(),
      store = await f.open(),
      s = await selection(f)
    const batch = await store.stage(s.admission, s.open, f.options.signal)
    expect(await store.stage(s.admission, s.open, f.options.signal)).toEqual(batch)
    expect(s.opened).toBe(1)
    await expect(
      store.markPrepared(batch, { batchId: batch.frame0.batchId }, f.options.signal),
    ).rejects.toThrow('sourceUnavailable')
    await expect(store.reclaim(batch, { status: 202 }, f.options.signal)).rejects.toThrow('sourceUnavailable')
    expect(await store.readManifest(batch.frame0.batchId, f.options.signal)).toEqual(batch)
    const signal = f.options.signal,
      before = await f.owner.read(signal),
      file = join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`),
      bytes = await readFile(file)
    const entered = gate(),
      release = gate(),
      abort = new AbortController(),
      verify = f.owner.verifyStored
    let proofSignal: AbortSignal | undefined,
      settled = false,
      closed = false
    f.owner.verifyStored = async (value, seen) => {
      await verify(value, seen)
      expect(value).toEqual(batch)
      proofSignal = seen
      entered.resolve()
      await release.promise
    }
    const duplicate = store.stage(s.admission, s.open, abort.signal).finally(() => {
        settled = true
      }),
      outcome = duplicate.then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
    let closing: Promise<void> | undefined
    try {
      await Promise.race([entered.promise, duplicate])
      if (mode === 'caller abort') abort.abort(Error('cancel duplicate proof'))
      else
        closing = store.close().then(() => {
          closed = true
        })
      expect(proofSignal?.aborted).toBe(true)
      await Promise.resolve()
      expect(settled).toBe(false)
      expect(closed).toBe(false)
    } finally {
      release.resolve()
    }
    const result = await outcome
    await closing
    expect(result).toHaveProperty('error')
    if ('error' in result)
      expect((result.error as Error).message).toBe(
        mode === 'caller abort' ? 'cancel duplicate proof' : 'trajectorySpoolClosed',
      )
    expect(await f.owner.read(signal)).toEqual(before)
    expect(await readFile(file)).toEqual(bytes)
    expect(s.opened).toBe(1)
    if (mode === 'store close') {
      f.firstEver = false
      const reopened = await f.open()
      expect(await reopened.readManifest(batch.frame0.batchId, signal)).toEqual(batch)
    } else expect(await store.readManifest(batch.frame0.batchId, signal)).toEqual(batch)
  },
)
it('fences the whole spool after unknown source close before any new clock or preparation work', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f)
  let allowClose = false
  const open = async () => {
    const owned = await s.open()
    return {
      ...owned,
      async close() {
        await owned.close()
        if (!allowClose) throw Error('source close unknown')
      },
    }
  }
  try {
    await expect(store.stage(s.admission, open, f.options.signal)).rejects.toThrow('source close unknown')
    const prior = await f.owner.read(f.options.signal)
    f.now = 1700000000001
    await expect(store.stage(s.admission, open, f.options.signal)).rejects.toThrow(
      'trajectorySpoolUnavailable',
    )
    expect(await f.owner.read(f.options.signal)).toEqual(prior)
  } finally {
    allowClose = true
    await store.close()
  }
})
it('marks source-prepared once and retires all three refs only after whole receipt proof, unlink and own-pin release', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal),
    prepared = Symbol('prepared'),
    receipt = Symbol('whole receipt')
  f.owner.verifyPrepared = async (actual, proof) => {
    if (proof !== prepared || jcs(actual) !== jcs(batch)) throw Error('sourceUnavailable')
  }
  f.owner.verifyReceipt = async (actual, proof) => {
    if (proof !== receipt || jcs(actual) !== jcs(batch)) throw Error('sourceUnavailable')
  }
  let released = false
  f.owner.releasePin = async (actual) => {
    expect(actual).toEqual(batch)
    await expect(
      readFile(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    released = true
  }
  await store.markPrepared(batch, prepared, signal)
  await store.markPrepared(batch, prepared, signal)
  expect((await store.recover(signal)).head.unpreparedCount).toBe(0)
  await store.reclaim(batch, receipt, signal)
  expect(released).toBe(true)
  await expect(store.readManifest(batch.frame0.batchId, signal)).rejects.toThrow('trajectoryBatchUnavailable')
})
it('abandons only the proven whole grant and preserves another epoch selection', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal,
    a = await selection(f)
  const first = await store.stage(a.admission, a.open, signal),
    b = await selection(f, 7, 2)
  const second = await store.stage(b.admission, b.open, signal),
    proof = Symbol('abandoned original grant')
  // The bounded retained listing names each selection's session and whole grant, one page at a time.
  const page = await store.retained(undefined, 1, signal)
  expect(page.items).toHaveLength(1)
  const rest = await store.retained(page.cursor, 64, signal)
  expect([...page.items, ...rest.items].map((item) => item.grant.epoch).sort()).toEqual([1, 2])
  expect(rest.cursor).toBeUndefined()
  await expect(store.retained('q|forged', 1, signal)).rejects.toThrow('trajectoryPageInvalid')
  f.owner.verifyAbandonment = async (grant, evidence) => {
    if (evidence !== proof || jcs(grant) !== jcs(first.grant)) throw Error('sourceUnavailable')
  }
  await store.abandon(first.grant, proof, signal)
  await expect(store.readManifest(first.frame0.batchId, signal)).rejects.toThrow('trajectoryBatchUnavailable')
  expect(await store.readManifest(second.frame0.batchId, signal)).toEqual(second)
  expect((await store.retained(undefined, 64, signal)).items).toEqual([
    { sessionId: 'session', grant: second.grant },
  ])
  expect((await store.recover(signal)).head.unpreparedCount).toBe(1)
})
it('abandons an intact original draft after incomplete output without manufacturing a prepared batch', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal,
    s = await selection(f)
  await expect(
    store.stage(s.admission, async () => ({ frames: (async function* () {})(), async close() {} }), signal),
  ).rejects.toThrow('trajectoryIncomplete')
  const retained = await store.recover(signal)
  expect(retained.draft?.firstPreparedAt).toBe('2023-11-14T22:13:20.000Z')
  const proof = Symbol('abandon draft')
  f.owner.verifyAbandonment = async (g, p) => {
    if (p !== proof || jcs(g) !== jcs(s.admission.grant)) throw Error('sourceUnavailable')
  }
  await store.abandon(s.admission.grant, proof, signal)
  expect((await store.recover(signal)).head).toMatchObject({ intentId: null, unpreparedCount: 0 })
})
it('requires a verified finite seek and preserves a generation-bound cursor across ordinary prefix advances', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal)
  await expect(store.find(batch.grant, undefined, 1, signal)).rejects.toThrow('seekUnavailable')
  f.owner.seekStart = async (input) => {
    const state = await store.recover(signal) // must run OUTSIDE the find mutation tail
    expect(input.catalog.id).toBe(state.head.catalog.id)
    return {
      state: 'ready',
      position: input.cursor ? { kind: 'after', qKey: input.cursor.after } : { kind: 'before', fromSeq: 6 },
    }
  }
  const first = await store.find(batch.grant, undefined, 1, signal)
  expect(first.items).toEqual([
    { intentId: batch.intentId, manifestDigest: sha256Hex(jcs(batch)), state: 'staged' },
  ])
  expect(first.cursor).toBeDefined()
  const cursor = JSON.parse(first.cursor as string)
  expect(cursor).toMatchObject({
    version: 1,
    namespace: 'a'.repeat(64),
    catalogId: (await store.recover(signal)).head.catalog.id,
    grantDigest: batch.grantDigest,
  })
  f.owner.verifyPrepared = async () => {}
  await store.markPrepared(batch, Symbol('source proof'), signal)
  expect((await store.find(batch.grant, first.cursor, 1, signal)).items).toEqual([])
})
it('uses a finite verified end for repeated all-settled polls and includes new work inserted at that bound', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal)
  f.owner.verifyReceipt = async () => {}
  await store.reclaim(batch, Symbol('whole receipt'), signal)
  f.owner.seekStart = async () => ({ state: 'ready', position: { kind: 'before', fromSeq: 7 } })
  for (let i = 0; i < 3; i++) expect((await store.find(batch.grant, undefined, 64, signal)).items).toEqual([])
  const next = await selection(f, 7),
    stored = await store.stage(next.admission, next.open, signal)
  expect((await store.find(stored.grant, undefined, 64, signal)).items[0]?.intentId).toBe(stored.intentId)
})
it('rebuilds a lost derivative payload after reopen with the same original selection, bytes and time', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal)
  await store.close()
  await rm(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`))
  f.now = 1700000001000
  const reopened = await f.open(),
    result = await reopened.stage(s.admission, s.open, signal)
  expect(result).toEqual(batch)
  expect(s.opened).toBe(2)
  expect(
    createHash('sha256')
      .update(await reopened.readFrame(batch.frame0.batchId, 0, signal))
      .digest('hex'),
  ).toBe(batch.frameDigests[0])
  expect((await reopened.recover(signal)).head.unpreparedCount).toBe(1)
})
it.each(['before CAS', 'lost reply'] as const)(
  'recovers the exact final candidate after %s without renewing original time',
  async (cut) => {
    const f = await fixture(),
      store = await f.open(),
      s = await selection(f),
      signal = f.options.signal
    const replace = f.owner.replaceExpected
    f.owner.replaceExpected = async (expected, next, abort) => {
      if (
        expected.intentId !== null &&
        next.intentId === null &&
        next.catalog.sequence > expected.catalog.sequence
      ) {
        if (cut === 'lost reply') await replace(expected, next, abort)
        throw Error('final publication unavailable')
      }
      await replace(expected, next, abort)
    }
    await expect(store.stage(s.admission, s.open, signal)).rejects.toThrow('final publication unavailable')
    const file = await readFile(join(f.options.directory, 'catalog', 'catalog-v1-0000000001.jsonl'), 'utf8')
    const final = JSON.parse(file.trimEnd().split('\n').at(-1) as string).payload.changes[0].value
    expect(final.frame0.firstPreparedAt).toBe('2023-11-14T22:13:20.000Z')
    expect(() => f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
    await store.close()
    f.owner.replaceExpected = replace
    f.firstEver = false
    f.now = 1700000001000
    const reopened = await f.open()
    expect(await reopened.readManifest(final.frame0.batchId, signal)).toEqual(final)
    expect((await reopened.recover(signal)).head).toMatchObject({
      intentId: null,
      unpreparedCount: 1,
      maxObservedAt: 1700000000000,
    })
  },
)
it('recovers a witnessed prepared candidate from ONE shared prior-state pass without decrementing twice', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal),
    proof = Symbol('already durable prepared fact')
  f.owner.verifyPrepared = async (actual, evidence) => {
    if (jcs(actual) !== jcs(batch) || (evidence !== proof && evidence !== undefined))
      throw Error('sourceUnavailable')
  }
  const replace = f.owner.replaceExpected
  f.owner.replaceExpected = async (expected, next, abort) => {
    if (
      next.unpreparedCount === expected.unpreparedCount - 1 &&
      next.catalog.sequence > expected.catalog.sequence
    )
      throw Error('prepared CAS unavailable')
    await replace(expected, next, abort)
  }
  await expect(store.markPrepared(batch, proof, signal)).rejects.toThrow('prepared CAS unavailable')
  await store.close()
  f.owner.replaceExpected = replace
  f.firstEver = false
  f.now = 1700000001000
  const reopened = await f.open()
  expect((await reopened.recover(signal)).head.unpreparedCount).toBe(0)
  await reopened.markPrepared(batch, proof, signal)
  expect((await reopened.recover(signal)).head.unpreparedCount).toBe(0)
  expect(await reopened.readManifest(batch.frame0.batchId, signal)).toEqual(batch)
})
it('recovers ONE published cleanup transition after actual private unlink failure before accepting later mutations', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal)
  f.owner.verifyReceipt = async (actual) => {
    if (jcs(actual) !== jcs(batch)) throw Error('sourceUnavailable')
  }
  let released = false
  f.owner.releasePin = async (actual) => {
    expect(actual).toEqual(batch)
    await expect(
      readFile(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    released = true
  }
  fault.unlink = true
  await expect(store.reclaim(batch, Symbol('durable whole source receipt'), signal)).rejects.toThrow(
    'payload unlink unavailable',
  )
  const before = await f.owner.read(signal)
  f.now = 1700000001000
  await expect(store.stage(s.admission, s.open, signal)).rejects.toThrow('trajectorySpoolUnavailable')
  expect(await f.owner.read(signal)).toEqual(before)
  expect(released).toBe(false)
  expect(() => f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
  fault.unlink = false
  await store.close()
  f.firstEver = false
  const reopened = await f.open()
  expect(released).toBe(true)
  expect((await reopened.recover(signal)).head).toMatchObject({
    unpreparedCount: 0,
    intentId: null,
    maxObservedAt: 1700000000000,
  })
  await expect(reopened.readManifest(batch.frame0.batchId, signal)).rejects.toThrow(
    'trajectoryBatchUnavailable',
  )
})
it('retains the latest cleanup transition and close ownership through an aborted original pin release', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal),
    entered = gate(),
    release = gate(),
    abort = new AbortController()
  f.owner.verifyReceipt = async () => {}
  let observed: AbortSignal | undefined
  f.owner.releasePin = async (_selection, seen) => {
    observed = seen
    entered.resolve()
    await release.promise
  }
  let settled = false,
    closed = false
  const reclaiming = store.reclaim(batch, Symbol('whole source receipt'), abort.signal).finally(() => {
    settled = true
  })
  const outcome = reclaiming.then(
    () => ({ ok: true as const }),
    (error) => ({ ok: false as const, error }),
  )
  let closing: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, reclaiming])
    const before = await f.owner.read(signal)
    abort.abort(Error('cancel original pin'))
    expect(observed?.aborted).toBe(true)
    expect(observed?.reason.message).toBe('cancel original pin')
    f.now = 1700000001000
    await expect(store.stage(s.admission, s.open, signal)).rejects.toThrow('trajectorySpoolUnavailable')
    expect(await f.owner.read(signal)).toEqual(before)
    closing = store.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(closed).toBe(false)
  } finally {
    release.resolve()
    await outcome
    await closing
  }
  const result = await outcome
  expect(result.ok).toBe(false)
  if (!result.ok) expect(result.error.message).toBe('cancel original pin')
})
it('refuses two absent files without positive first-ever inventory and does not create local evidence', async () => {
  const f = await fixture()
  f.firstEver = false
  await expect(f.open()).rejects.toThrow('replayWindowUnknown')
  expect(f.head).toBeUndefined()
  await expect(
    readFile(join(f.options.directory, 'control', 'control-v1-0000000001.jsonl')),
  ).rejects.toMatchObject({ code: 'ENOENT' })
})

it('retains bounded pages after whole receipts across a real multi-page settled catalog and restart', async () => {
  const f = await fixture(),
    signal = f.options.signal,
    receipt = Symbol('original whole receipt and witness'),
    prepared = Symbol('original preparation and witness')
  let store = await f.open(),
    receiptedB: string | undefined
  // Recovery re-reads the same persisted whole receipt/witness; wire/202 never supplies that fact.
  f.owner.verifyReceipt = async (batch, proof) => {
    if ((proof !== receipt && proof !== undefined) || batch.frame0.batchId !== receiptedB)
      throw Error('sourceUnavailable')
  }
  // 24 original m/b/q triples retain 72 distinct tombstone keys, beyond one 64-key page.
  for (let seq = 6; seq < 30; seq++) {
    const source = await selection(f, seq),
      batch = await store.stage(source.admission, source.open, signal)
    receiptedB = batch.frame0.batchId
    await store.reclaim(batch, receipt, signal)
  }
  // Observable fixture precondition only; no page IDs/layout supply selection or proof.
  const pageFiles = (await readdir(join(f.options.directory, 'catalog'))).filter((name) =>
    /^metadata-v1-[0-9]{10}\.page$/.test(name),
  )
  expect(pageFiles.length).toBeGreaterThan(1)
  const originalSource = await selection(f, 30),
    original = await store.stage(originalSource.admission, originalSource.open, signal)
  const laterSource = await selection(f, 31),
    later = await store.stage(laterSource.admission, laterSource.open, signal)
  const lastSource = await selection(f, 32),
    last = await store.stage(lastSource.admission, lastSource.open, signal)
  const batches = [original, later, last],
    digest = original.grantDigest,
    prefix = `q|${digest}|`
  f.owner.verifyPrepared = async (batch, proof) => {
    if (proof !== prepared || !batches.some((value) => jcs(value) === jcs(batch)))
      throw Error('sourceUnavailable')
  }
  let floor = 30
  const setFloor = (value: number) => {
    floor = value
    fault.minimumQ = prefix + String(value).padStart(16, '0')
  }
  setFloor(30)
  f.owner.seekStart = async (input) => {
    const current = await store.recover(signal) // proof runs outside the storage tail
    expect(input.catalog.id).toBe(current.head.catalog.id)
    if (sha256Hex(jcs(input.grant)) !== digest) return { state: 'seekUnavailable' }
    const after = input.cursor?.after,
      afterSeq = after ? Number(after.slice(prefix.length, prefix.length + 16)) : undefined
    return {
      state: 'ready',
      position:
        after && afterSeq !== undefined && afterSeq >= floor
          ? { kind: 'after', qKey: after }
          : { kind: 'before', fromSeq: floor },
    }
  }
  const first = await store.find(original.grant, undefined, 1, signal)
  expect(first.items).toEqual([
    { intentId: original.intentId, manifestDigest: sha256Hex(jcs(original)), state: 'staged' },
  ])
  expect(Object.isFrozen(first.items)).toBe(true)
  expect(Object.isFrozen(first.items[0])).toBe(true)
  await store.markPrepared(original, prepared, signal)
  const before202 = await f.owner.read(signal)
  await expect(
    store.reclaim(original, { status: 202, acceptedThrough: original.frame0.toSeq }, signal),
  ).rejects.toThrow('sourceUnavailable')
  expect(await f.owner.read(signal)).toEqual(before202)
  expect((await store.find(original.grant, undefined, 1, signal)).items[0]?.intentId).toBe(original.intentId)
  expect(await store.readManifest(original.frame0.batchId, signal)).toEqual(original)
  const second = await store.find(original.grant, first.cursor, 1, signal),
    third = await store.find(original.grant, second.cursor, 1, signal)
  expect(second.items).toEqual([
    { intentId: later.intentId, manifestDigest: sha256Hex(jcs(later)), state: 'staged' },
  ])
  expect(third.items).toEqual([
    { intentId: last.intentId, manifestDigest: sha256Hex(jcs(last)), state: 'staged' },
  ])
  expect((await store.find(original.grant, third.cursor, 1, signal)).items).toEqual([])
  receiptedB = original.frame0.batchId
  await store.reclaim(original, receipt, signal)
  setFloor(31)
  await expect(store.readManifest(original.frame0.batchId, signal)).rejects.toThrow(
    'trajectoryBatchUnavailable',
  )
  expect((await store.find(original.grant, first.cursor, 1, signal)).items[0]?.intentId).toBe(later.intentId)
  await store.markPrepared(later, prepared, signal)
  await store.markPrepared(last, prepared, signal)
  expect((await store.recover(signal)).head.unpreparedCount).toBe(0)
  expect((await store.find(original.grant, undefined, 1, signal)).items[0]?.intentId).toBe(later.intentId)
  receiptedB = later.frame0.batchId
  await store.reclaim(later, receipt, signal)
  setFloor(32)
  expect((await store.find(original.grant, second.cursor, 1, signal)).items[0]?.intentId).toBe(last.intentId)
  receiptedB = last.frame0.batchId
  await store.reclaim(last, receipt, signal)
  setFloor(33)
  const retained = third.cursor
  for (let poll = 0; poll < 2; poll++)
    expect((await store.find(original.grant, retained, 1, signal)).items).toEqual([])
  await store.close()
  f.firstEver = false
  store = await f.open()
  expect((await store.find(original.grant, retained, 1, signal)).items).toEqual([])
  const nextSource = await selection(f, 33),
    next = await store.stage(nextSource.admission, nextSource.open, signal)
  const atBound = await store.find(original.grant, retained, 1, signal)
  expect(atBound.items).toEqual([
    { intentId: next.intentId, manifestDigest: sha256Hex(jcs(next)), state: 'staged' },
  ])
  expect(JSON.parse(atBound.cursor as string).catalogId).toBe(JSON.parse(retained as string).catalogId)
})
it('reverifies an affected grant outside the tail when an earlier insertion changes the captured revision', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal
  const selected = await selection(f, 8),
    batch = await store.stage(selected.admission, selected.open, signal)
  const first = gate(),
    release = gate()
  let earliest = 8,
    held = true
  f.owner.seekStart = async () => {
    const bound = earliest
    if (held) {
      held = false
      first.resolve()
      await release.promise
    }
    return { state: 'ready', position: { kind: 'before', fromSeq: bound } }
  }
  const finding = store.find(batch.grant, undefined, 64, signal),
    outcome = finding.then(
      (value) => ({ value }),
      (error) => ({ error }),
    )
  let earlier: Awaited<ReturnType<typeof store.stage>> | undefined
  try {
    await Promise.race([first.promise, finding])
    const insertion = await selection(f, 7)
    earlier = await store.stage(insertion.admission, insertion.open, signal)
    earliest = 7
  } finally {
    release.resolve()
  }
  const result = await outcome
  if ('error' in result) throw result.error
  expect(result.value.items.map((item) => item.intentId)).toEqual([earlier?.intentId, batch.intentId])
  const aDigest = batch.grantDigest
  const bSource = await selection(f, 9, 2),
    b = await store.stage(bSource.admission, bSource.open, signal)
  let aFloor = 7,
    invalidAfter: string | undefined
  f.owner.seekStart = async (input) => {
    await store.recover(signal) // both grant proofs remain outside the tail
    const digest = sha256Hex(jcs(input.grant))
    if (digest !== aDigest && digest !== b.grantDigest) return { state: 'seekUnavailable' }
    if (digest === aDigest && input.cursor?.after === invalidAfter && invalidAfter !== undefined)
      return { state: 'seekUnavailable' }
    return {
      state: 'ready',
      position: input.cursor
        ? { kind: 'after', qKey: input.cursor.after }
        : { kind: 'before', fromSeq: digest === aDigest ? aFloor : 9 },
    }
  }
  fault.minimumQ = `q|${aDigest}|${String(aFloor).padStart(16, '0')}`
  const retainedA = await store.find(batch.grant, undefined, 1, signal),
    retainedB = await store.find(b.grant, undefined, 1, signal)
  expect(retainedA.items[0]?.intentId).toBe(earlier?.intentId)
  expect(retainedB.items[0]?.intentId).toBe(b.intentId)
  const bLaterSource = await selection(f, 10, 2),
    bLater = await store.stage(bLaterSource.admission, bLaterSource.open, signal)
  const insertion = await selection(f, 6),
    verify = f.owner.verifyStage
  f.owner.verifyStage = async (value, seen) => {
    await verify(value, seen)
    invalidAfter = JSON.parse(retainedA.cursor as string).after
    aFloor = 6
    fault.minimumQ = `q|${aDigest}|${String(aFloor).padStart(16, '0')}`
  }
  const inserted = await store.stage(insertion.admission, insertion.open, signal)
  await expect(store.find(batch.grant, retainedA.cursor, 1, signal)).rejects.toThrow('seekUnavailable')
  expect((await store.find(b.grant, retainedB.cursor, 1, signal)).items.map((item) => item.intentId)).toEqual(
    [bLater.intentId],
  )
  const rederived = await store.find(batch.grant, undefined, 64, signal)
  expect(rederived.items.map((item) => item.intentId)).toEqual([
    inserted.intentId,
    earlier?.intentId,
    batch.intentId,
  ])
  expect((await store.find(batch.grant, rederived.cursor, 1, signal)).items).toEqual([])
  expect((await store.find(b.grant, retainedB.cursor, 1, signal)).items[0]?.intentId).toBe(bLater.intentId)
})
it('refuses cursor namespace, catalog generation, whole grant and canonical size substitutions', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal,
    s = await selection(f)
  const batch = await store.stage(s.admission, s.open, signal)
  f.owner.seekStart = async (input) => ({
    state: 'ready',
    position: input.cursor ? { kind: 'after', qKey: input.cursor.after } : { kind: 'before', fromSeq: 6 },
  })
  const page = await store.find(batch.grant, undefined, 1, signal),
    cursor = JSON.parse(page.cursor as string)
  for (const changed of [
    { namespace: 'f'.repeat(64) },
    { catalogId: '00000000-0000-4000-8000-000000000000' },
    { grantDigest: 'f'.repeat(64) },
    { after: `${cursor.after}x` },
  ])
    await expect(store.find(batch.grant, jcs({ ...cursor, ...changed }), 1, signal)).rejects.toThrow()
  await expect(store.find(batch.grant, ' '.repeat(1025), 1, signal)).rejects.toThrow()
  await expect(
    store.find({ ...batch.grant, epoch: batch.grant.epoch + 1 }, page.cursor, 1, signal),
  ).rejects.toThrow('seekUnavailable')
})
it.each(['manifest', 'recover'] as const)(
  'refuses an aborted queued %s read after the original storage operation drains',
  async (kind) => {
    const f = await fixture(),
      store = await f.open(),
      signal = f.options.signal,
      s = await selection(f)
    const batch = await store.stage(s.admission, s.open, signal),
      later = await selection(f, 7),
      entered = gate(),
      release = gate(),
      abort = new AbortController()
    const verify = f.owner.verifyStored
    f.owner.verifyStored = async (value, seen) => {
      await verify(value, seen)
      if (value.frame0.fromSeq === 7) {
        entered.resolve()
        await release.promise
      }
    }
    const staging = store.stage(later.admission, later.open, signal)
    let reading: Promise<unknown> | undefined,
      outcome: Promise<{ error: unknown } | { value: unknown }> | undefined
    try {
      await Promise.race([entered.promise, staging])
      reading =
        kind === 'manifest'
          ? store.readManifest(batch.frame0.batchId, abort.signal)
          : store.recover(abort.signal)
      outcome = reading.then(
        (value) => ({ value }),
        (error) => ({ error }),
      )
      abort.abort(Error('cancel queued read'))
    } finally {
      release.resolve()
      await staging
    }
    const result = await outcome
    expect(result).toHaveProperty('error')
    if (result && 'error' in result) expect((result.error as Error).message).toBe('cancel queued read')
    expect(await store.readManifest(batch.frame0.batchId, signal)).toEqual(batch)
  },
)
it('preserves original time through the exact rollback boundary and expires the original 90-day window', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal,
    original = 1700000000000
  const batch = await store.stage(s.admission, s.open, signal)
  f.now = original - 300000
  expect(await store.stage(s.admission, s.open, signal)).toEqual(batch)
  const before = await f.owner.read(signal)
  f.now = original - 300001
  await expect(store.stage(s.admission, s.open, signal)).rejects.toThrow('observerClockRegression')
  expect(await f.owner.read(signal)).toEqual(before)
  f.now = original + 90 * 86400000 - 1
  expect(await store.stage(s.admission, s.open, signal)).toEqual(batch)
  const retained = await f.owner.read(signal)
  f.now = original + 90 * 86400000
  await expect(store.stage(s.admission, s.open, signal)).rejects.toThrow('replayWindowExpired')
  expect(await f.owner.read(signal)).toEqual(retained)
  expect(s.opened).toBe(1)
})
it.each(['before clock CAS', 'lost clock reply'] as const)(
  'preserves head-only clock authority after %s without a catalog transition or renewed window',
  async (cut) => {
    const f = await fixture(),
      store = await f.open(),
      s = await selection(f),
      signal = f.options.signal
    const batch = await store.stage(s.admission, s.open, signal),
      before = await store.recover(signal),
      replace = f.owner.replaceExpected
    f.now = 1700000001000
    f.owner.replaceExpected = async (expected, next, abort) => {
      if (next.maxObservedAt > expected.maxObservedAt && jcs(next.catalog) === jcs(expected.catalog)) {
        if (cut === 'lost clock reply') await replace(expected, next, abort)
        throw Error('clock publication interrupted')
      }
      await replace(expected, next, abort)
    }
    await expect(store.readFrame(batch.frame0.batchId, 0, signal)).rejects.toThrow(
      'clock publication interrupted',
    )
    await expect(store.recover(signal)).rejects.toThrow('trajectorySpoolUnavailable')
    expect(() => f.options.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
    const actual = (await f.owner.read(signal)) as TrajectoryHead
    expect(actual.catalog).toEqual(before.head.catalog)
    expect(actual.maxObservedAt).toBe(cut === 'lost clock reply' ? 1700000001000 : 1700000000000)
    await store.close()
    f.owner.replaceExpected = replace
    f.firstEver = false
    const reopened = await f.open()
    expect(await reopened.readManifest(batch.frame0.batchId, signal)).toEqual(batch)
    expect((await reopened.recover(signal)).head.maxObservedAt).toBe(actual.maxObservedAt)
  },
)
it.each(['unprepared', 'prepared but incomplete source inventory'] as const)(
  'preserves outside authority when the catalog is lost with %s',
  async (kind) => {
    const f = await fixture(),
      store = await f.open(),
      s = await selection(f),
      signal = f.options.signal
    const batch = await store.stage(s.admission, s.open, signal)
    if (kind === 'prepared but incomplete source inventory') {
      f.owner.verifyPrepared = async () => {}
      await store.markPrepared(batch, Symbol('original source prepared'), signal)
    }
    const before = await f.owner.read(signal)
    await store.close()
    f.firstEver = false
    await rm(join(f.options.directory, 'catalog'), { recursive: true, force: true })
    await expect(f.open()).rejects.toThrow('replayWindowUnknown')
    expect(await f.owner.read(signal)).toEqual(before)
    expect(
      await readFile(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`)),
    ).toHaveLength(batch.payloadBytes)
  },
)
it('preserves and charges a partial surviving catalog instead of treating count zero as a replacement license', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal)
  f.owner.verifyPrepared = async () => {}
  await store.markPrepared(batch, Symbol('original source prepared'), signal)
  const before = await f.owner.read(signal)
  await store.close()
  f.firstEver = false
  const segment = join(f.options.directory, 'catalog', 'catalog-v1-0000000001.jsonl')
  await rm(segment)
  await expect(f.open()).rejects.toThrow('replayWindowUnknown')
  expect(await f.owner.read(signal)).toEqual(before)
  expect(f.options.budget.account(join(f.options.directory, 'catalog')).used).toBeGreaterThan(0)
  expect(await readFile(join(f.options.directory, 'payload', `payload-${batch.intentId}.bin`))).toHaveLength(
    batch.payloadBytes,
  )
})
it('holds close until the original outtail source seek drains and forbids its post-close lookup', async () => {
  const f = await fixture(),
    store = await f.open(),
    s = await selection(f),
    signal = f.options.signal
  const batch = await store.stage(s.admission, s.open, signal),
    entered = gate(),
    release = gate()
  let seen: AbortSignal | undefined,
    closed = false,
    settled = false
  f.owner.seekStart = async (_input, abort) => {
    seen = abort
    entered.resolve()
    await release.promise
    return { state: 'ready', position: { kind: 'before', fromSeq: 6 } }
  }
  const finding = store.find(batch.grant, undefined, 1, signal).finally(() => {
      settled = true
    }),
    outcome = finding.then(
      (value) => ({ value }),
      (error) => ({ error }),
    )
  let closing: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, finding])
    closing = store.close().then(() => {
      closed = true
    })
    expect(seen?.aborted).toBe(true)
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(closed).toBe(false)
  } finally {
    release.resolve()
    await outcome
    await closing
  }
  expect(await outcome).toHaveProperty('error')
  expect(closed).toBe(true)
})
it('requires original whole receipt evidence before resuming a pending tombstone and preserves another unresolved selection', async () => {
  const f = await fixture(),
    store = await f.open(),
    signal = f.options.signal,
    s = await selection(f)
  const first = await store.stage(s.admission, s.open, signal),
    later = await selection(f, 7),
    second = await store.stage(later.admission, later.open, signal)
  const receipt = Symbol('original whole source receipt'),
    replace = f.owner.replaceExpected
  let recoveryProof = false,
    released = false
  f.owner.verifyReceipt = async (batch, proof) => {
    if (jcs(batch) !== jcs(first) || (proof !== receipt && !(proof === undefined && recoveryProof)))
      throw Error('source receipt unavailable')
  }
  f.owner.replaceExpected = async (expected, next, abort) => {
    if (
      next.unpreparedCount === expected.unpreparedCount - 1 &&
      next.catalog.sequence > expected.catalog.sequence
    )
      throw Error('retirement CAS interrupted')
    await replace(expected, next, abort)
  }
  f.owner.releasePin = async (batch) => {
    expect(batch).toEqual(first)
    released = true
  }
  await expect(store.reclaim(first, receipt, signal)).rejects.toThrow('retirement CAS interrupted')
  await store.close()
  f.owner.replaceExpected = replace
  f.firstEver = false
  await expect(f.open()).rejects.toThrow('trajectoryRecoveryUnverified')
  expect(released).toBe(false)
  expect(await readFile(join(f.options.directory, 'payload', `payload-${first.intentId}.bin`))).toHaveLength(
    first.payloadBytes,
  )
  recoveryProof = true
  const reopened = await f.open()
  expect(released).toBe(true)
  expect(await reopened.readManifest(second.frame0.batchId, signal)).toEqual(second)
  expect((await reopened.recover(signal)).head.unpreparedCount).toBe(1)
  await expect(reopened.readManifest(first.frame0.batchId, signal)).rejects.toThrow(
    'trajectoryBatchUnavailable',
  )
  await reopened.close()
  const replayed = await f.open()
  expect(await replayed.readManifest(second.frame0.batchId, signal)).toEqual(second)
})
