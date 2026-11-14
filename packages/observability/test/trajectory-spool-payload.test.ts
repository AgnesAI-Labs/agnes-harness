import { createHash } from 'node:crypto'
import { appendFile, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EventEnvelope } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { TrajectoryProjectionInput } from '../src/trajectory-delivery-contract.js'
import { projectTrajectory } from '../src/trajectory-project.js'
import type { OwnedBatchProjection } from '../src/trajectory-spool-contract.js'
import { openTrajectoryPayload } from '../src/trajectory-spool-payload.js'
import { createUsageStorageBudget } from '../src/usage-budget.js'
import { inventoryUsageStorage } from '../src/usage-inventory.js'

const roots: string[] = [],
  stores: Array<{ close(): Promise<void> }> = []
const held = vi.hoisted(() => ({
  barrier: undefined as (() => Promise<void>) | undefined,
  rename: undefined as (() => Promise<void>) | undefined,
}))
vi.mock('@agnes/system-node', async (original) => {
  const actual = await original<typeof import('@agnes/system-node')>()
  return {
    ...actual,
    syncDirectory: async (...args: Parameters<typeof actual.syncDirectory>) => {
      const gate = held.barrier
      held.barrier = undefined
      await gate?.()
      return actual.syncDirectory(...args)
    },
    renameWriteThrough: async (...args: Parameters<typeof actual.renameWriteThrough>) => {
      const gate = held.rename
      held.rename = undefined
      await gate?.()
      return actual.renameWriteThrough(...args)
    },
  }
})
function gate() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
afterEach(async () => {
  held.barrier = held.rename = undefined
  await Promise.all(stores.splice(0).map((s) => s.close()))
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })))
})
const hash = (value: Uint8Array) => createHash('sha256').update(value).digest('hex')
const id = '11111111-1111-4111-8111-111111111111'
function projection(count = 1): TrajectoryProjectionInput {
  return {
    range: {
      fromSeq: 1,
      target: {
        seq: count,
        integrityDigest: 'c'.repeat(64),
        fixedSourceCut: count,
        fixedSourceDigest: 'c'.repeat(64),
        grantDigest: 'd'.repeat(64),
        rulesDigest: 'a'.repeat(64),
        policyContextDigest: 'b'.repeat(64),
        ownerGeneration: 1,
      },
    },
    rows: (async function* () {})(),
    policy: {
      implementation: 'observer-mandatory-v1',
      rulesDigest: 'a'.repeat(64),
      contextDigest: 'b'.repeat(64),
      privacy: { privateRoots: ['/synthetic/private'], memory: false },
      tainted: false,
      secrets: [],
    },
    signal: new AbortController().signal,
  }
}
async function fixture(count = 1) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'trajectory-payload-'))
  roots.push(root)
  const directory = join(root, 'payload'),
    budget = createUsageStorageBudget(),
    signal = new AbortController().signal
  await inventoryUsageStorage({ budget, directories: [directory], files: [], signal })
  const store = await openTrajectoryPayload({ directory, budget, signal })
  stores.push(store)
  const input = projection(count)
  input.rows = (async function* () {
    for (let seq = 1; seq <= count; seq++)
      yield {
        event: {
          seq,
          ts: '2026-11-14T00:00:00.000Z',
          id: `synthetic-${seq}`,
          actor: { id: 'system', org: 'local', role: 'system', deptPath: [], attrs: {} },
          type: 'message/part',
          data: { text: count === 1 ? '界'.repeat(100000) : 'hello' },
          lane: 'main',
          origin: 'system',
          trust: 'trusted',
        } satisfies EventEnvelope,
        integrityDigest: 'c'.repeat(64),
        eligibility: 'eligible' as const,
        exclusion: null,
      }
  })()
  const target = input.range.target
  if (!target) throw Error('fixture requires target')
  return { root, directory, budget, signal, store, input, target }
}
it('persists one actual projector batch as exact bounded frames and verifies private reads', async () => {
  const f = await fixture()
  const result = await f.store.write(
    id,
    1,
    f.target,
    async () => ({ frames: projectTrajectory(f.input), async close() {} }),
    f.signal,
  )
  expect(result.payloadBytes).toBeGreaterThan(262144)
  expect(result.frameDigests).toHaveLength(2)
  const file = await readFile(join(f.directory, `payload-${id}.bin`))
  expect(hash(file)).toBe(result.payloadDigest)
  for (let i = 0; i < 2; i++) {
    const bytes = await f.store.read(id, result, i)
    expect(bytes.length).toBeLessThanOrEqual(262144)
    expect(hash(bytes)).toBe(result.frameDigests[i])
  }
  await expect(f.store.read(id, result, 2)).rejects.toThrow()
})
it.each(['complete', 'close', 'abort'] as const)(
  'stops at one batch and drains original rows/owner before %s settles',
  async (mode) => {
    const f = await fixture(65)
    let released: () => void = () => {},
      entered: () => void = () => {}
    const wait = new Promise<void>((resolve) => {
        released = resolve
      }),
      arrived = new Promise<void>((resolve) => {
        entered = resolve
      })
    let rowsClosed = false,
      settled = false
    const rows = f.input.rows
    f.input.rows = (async function* () {
      try {
        yield* rows
      } finally {
        rowsClosed = true
      }
    })()
    const abort = new AbortController()
    const pending = f.store
      .write(
        id,
        1,
        f.target,
        async () => ({
          frames: projectTrajectory(f.input),
          async close() {
            entered()
            await wait
          },
        }),
        abort.signal,
      )
      .finally(() => {
        settled = true
      })
    let closing: Promise<void> | undefined,
      closed = false
    try {
      await Promise.race([arrived, pending])
      if (mode === 'close')
        closing = f.store.close().then(() => {
          closed = true
        })
      if (mode === 'abort') abort.abort(Error('cancel original'))
      await Promise.resolve()
      expect(rowsClosed).toBe(true)
      expect(settled).toBe(false)
      expect(closed).toBe(false)
      expect((await readdir(f.directory)).includes('writer.lock')).toBe(true)
      expect((await readdir(f.directory)).includes(`payload-${id}.bin`)).toBe(false)
    } finally {
      released()
    }
    if (mode === 'abort') await expect(pending).rejects.toThrow('cancel original')
    else expect((await pending).toSeq).toBe(64)
    await closing
  },
)
it('drains the original owner even when its frame iterator cannot be opened', async () => {
  const f = await fixture()
  let closed = false
  const owned: OwnedBatchProjection = {
    frames: {
      [Symbol.asyncIterator]() {
        throw Error('iterator unavailable')
      },
    },
    async close() {
      closed = true
    },
  }
  await expect(f.store.write(id, 1, f.target, async () => owned, f.signal)).rejects.toThrow(
    'iterator unavailable',
  )
  expect(closed).toBe(true)
  expect((await readdir(f.directory)).includes(`payload-${id}.bin`)).toBe(false)
})
it('refuses extra completion fields instead of persisting unverified callback metadata', async () => {
  const f = await fixture()
  const frames = (async function* () {
    for await (const frame of projectTrajectory(f.input))
      yield frame.complete
        ? { ...frame, complete: { ...frame.complete, privateRoot: '/synthetic/private' } }
        : frame
  })()
  await expect(
    f.store.write(id, 1, f.target, async () => ({ frames, async close() {} }), f.signal),
  ).rejects.toThrow('trajectoryCompletionInvalid')
  expect((await readdir(f.directory)).includes(`payload-${id}.bin`)).toBe(false)
})
it('retains an incomplete part and drains source ownership without publishing a batch', async () => {
  const f = await fixture()
  let closed = false
  const frames = (async function* () {
    for await (const frame of projectTrajectory(f.input)) {
      yield frame
      return
    }
  })()
  await expect(
    f.store.write(
      id,
      1,
      f.target,
      async () => ({
        frames,
        async close() {
          closed = true
        },
      }),
      f.signal,
    ),
  ).rejects.toThrow('trajectoryIncomplete')
  expect(closed).toBe(true)
  expect((await readFile(join(f.directory, `payload-${id}.part`))).length).toBe(262144)
  expect((await readdir(f.directory)).includes(`payload-${id}.bin`)).toBe(false)
})
it('reserves actual frame bytes from the shared data budget while preserving the control reserve', async () => {
  const f = await fixture()
  let closed = false
  const occupied = f.budget.account('synthetic-other-component')
  occupied.replace(f.budget.quota - f.budget.used - 1024 * 1024 - 10)
  await expect(
    f.store.write(
      id,
      1,
      f.target,
      async () => ({
        frames: projectTrajectory(f.input),
        async close() {
          closed = true
        },
      }),
      f.signal,
    ),
  ).rejects.toThrow('storageBlocked')
  expect(closed).toBe(true)
  expect((await readFile(join(f.directory, `payload-${id}.part`))).length).toBe(0)
  expect(() => occupied.reserve(10, true)).not.toThrow()
})
it('retains uncertain source closure and conservative charges instead of admitting another operation', async () => {
  const f = await fixture()
  let allowClose = false
  const open = async () => ({
    frames: projectTrajectory(f.input),
    async close() {
      if (!allowClose) throw Error('source close unknown')
    },
  })
  try {
    await expect(f.store.write(id, 1, f.target, open, f.signal)).rejects.toThrow('source close unknown')
    expect(() => f.budget.account(f.directory).reserve(1, true)).toThrow('storageBlocked')
    await expect(
      f.store.write('22222222-2222-4222-8222-222222222222', 1, f.target, open, f.signal),
    ).rejects.toThrow('trajectorySourceCloseUnknown')
  } finally {
    allowClose = true
    await f.store.close()
  }
  expect((await readdir(f.directory)).includes(`payload-${id}.bin`)).toBe(false)
})
it('quarantines a changed payload without deleting unknown bytes or undercharging later growth', async () => {
  const f = await fixture()
  const result = await f.store.write(
    id,
    1,
    f.target,
    async () => ({ frames: projectTrajectory(f.input), async close() {} }),
    f.signal,
  )
  const file = join(f.directory, `payload-${id}.bin`)
  await appendFile(file, 'x')
  await expect(f.store.read(id, result, 0)).rejects.toThrow('trajectoryPayloadConflict')
  expect(() => f.budget.account(f.directory).reserve(1, true)).toThrow('storageBlocked')
  expect((await readFile(file)).length).toBe(result.payloadBytes + 1)
})
it('holds unlink credits and close ownership until the original cleanup directory barrier drains', async () => {
  const f = await fixture()
  await f.store.write(
    id,
    1,
    f.target,
    async () => ({ frames: projectTrajectory(f.input), async close() {} }),
    f.signal,
  )
  const entered = gate(),
    release = gate(),
    before = f.budget.used
  held.barrier = async () => {
    entered.resolve()
    await release.promise
  }
  const removing = f.store.remove(id)
  let closed = false
  let closing: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, removing])
    closing = f.store.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(closed).toBe(false)
    expect(f.budget.used).toBe(before)
    expect((await readdir(f.directory)).includes('writer.lock')).toBe(true)
  } finally {
    release.resolve()
  }
  await removing
  await closing
  expect(f.budget.used).toBe(0)
})
it('drains a held original rename after abort and retains its known derivative bytes and charges', async () => {
  const f = await fixture(),
    entered = gate(),
    release = gate(),
    abort = new AbortController()
  held.rename = async () => {
    entered.resolve()
    await release.promise
  }
  let sourceClosed = false,
    settled = false,
    closed = false
  const writing = f.store
    .write(
      id,
      1,
      f.target,
      async () => ({
        frames: projectTrajectory(f.input),
        async close() {
          sourceClosed = true
        },
      }),
      abort.signal,
    )
    .finally(() => {
      settled = true
    })
  const rejected = expect(writing).rejects.toThrow('cancel rename')
  let closing: Promise<void> | undefined
  try {
    await Promise.race([entered.promise, writing])
    expect(sourceClosed).toBe(true)
    abort.abort(Error('cancel rename'))
    closing = f.store.close().then(() => {
      closed = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(closed).toBe(false)
    expect((await readdir(f.directory)).includes('writer.lock')).toBe(true)
  } finally {
    release.resolve()
  }
  await rejected
  await closing
  expect(f.budget.used).toBe((await readFile(join(f.directory, `payload-${id}.bin`))).length)
})
it('preserves the original producer failure together with an uncertain original source-close failure', async () => {
  const f = await fixture()
  let allowClose = false
  const source: OwnedBatchProjection = {
    frames: {
      [Symbol.asyncIterator]() {
        throw Error('original iterator failed')
      },
    },
    async close() {
      if (!allowClose) throw Error('original close failed')
    },
  }
  try {
    const failure = await f.store
      .write(id, 1, f.target, async () => source, f.signal)
      .then(
        () => undefined,
        (error) => error,
      )
    expect(failure).toBeInstanceOf(AggregateError)
    expect((failure as AggregateError).errors.map((error) => (error as Error).message)).toEqual(
      expect.arrayContaining(['original iterator failed', 'original close failed']),
    )
  } finally {
    allowClose = true
    await f.store.close()
  }
})
it('requires an actual directory barrier before confirming cleanup even when retired files are already absent', async () => {
  const f = await fixture(),
    entered = gate(),
    release = gate()
  held.barrier = async () => {
    entered.resolve()
    await release.promise
  }
  const removing = f.store.remove(id)
  try {
    const reached = await Promise.race([entered.promise.then(() => true), removing.then(() => false)])
    expect(reached).toBe(true)
  } finally {
    release.resolve()
    await removing
  }
})

it('quarantines a privately inadmissible retained part before permitting any later growth', async () => {
  const f = await fixture(),
    part = join(f.directory, `payload-${id}.part`)
  await writeFile(part, '', { mode: 0o644 })
  await expect(
    f.store.write(
      id,
      1,
      f.target,
      async () => ({ frames: projectTrajectory(f.input), async close() {} }),
      f.signal,
    ),
  ).rejects.toThrow()
  expect(() => f.budget.account('probe').reserve(1, true)).toThrow('storageBlocked')
  expect(await readFile(part)).toHaveLength(0)
})
