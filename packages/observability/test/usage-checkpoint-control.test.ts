import { createHash } from 'node:crypto'
import { appendFile, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { jcs } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { createUsageStorageBudget } from '../src/usage-budget.js'
import type { CatalogPrefix, CheckpointedControl } from '../src/usage-checkpoint-contract.js'
import { openCheckpointedControl, openUsageControl } from '../src/usage-control.js'
import { usageByteView } from '../src/usage-journal.js'
import {
  privateTempRoot,
  replaceWithOrdinaryFileSync,
  writePrivateFileSync,
} from './fixtures/private-temp.js'

function deferred() {
  let resolve: () => void = () => {
    throw Error('deferred not initialized')
  }
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const fault = vi.hoisted(() => ({
  root: false,
  slot: false,
  rename: undefined as (() => Promise<void>) | undefined,
  barrier: undefined as (() => Promise<void>) | undefined,
  measure: undefined as string | undefined,
  measureArmed: false,
  beforeAppend: undefined as (() => void) | undefined,
  catalogCreated: undefined as ((file: string) => void) | undefined,
  afterCatalogAppend: undefined as (() => void) | undefined,
  catalogIdentity: undefined as string | undefined,
}))
vi.mock('node:fs', async (original) => {
  const actual = await original<typeof import('node:fs')>()
  return {
    ...actual,
    fsyncSync: (fd: number) => {
      actual.fsyncSync(fd)
      const stat = actual.fstatSync(fd)
      if (stat.size && `${stat.dev}:${stat.ino}` === fault.catalogIdentity) fault.afterCatalogAppend?.()
    },
    lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
      if (fault.measureArmed && String(args[0]) === fault.measure) {
        fault.measureArmed = false
        throw Object.assign(Error('entry disappeared during inventory'), { code: 'ENOENT' })
      }
      return actual.lstatSync(...args)
    },
  }
})
vi.mock('@agnes/system-node', async (original) => {
  const actual = await original<typeof import('@agnes/system-node')>()
  const { fstatSync, statSync } = await import('node:fs')
  return {
    ...actual,
    // Windows appends and flushes through one native call instead of a Node fsync.
    windowsAppendPrivateFileSync: (...args: Parameters<typeof actual.windowsAppendPrivateFileSync>) => {
      actual.windowsAppendPrivateFileSync(...args)
      const stat = statSync(args[0])
      if (stat.size && `${stat.dev}:${stat.ino}` === fault.catalogIdentity) fault.afterCatalogAppend?.()
    },
    createPrivateFileSync: (...args: Parameters<typeof actual.createPrivateFileSync>) => {
      const fd = actual.createPrivateFileSync(...args)
      if (fault.measure && args[0].endsWith('writer.lock')) fault.measureArmed = true
      if (args[0].endsWith('metadata-v1-root.tmp')) fault.beforeAppend?.()
      if (/catalog-v1-[0-9]{10}\.jsonl$/.test(args[0])) {
        const stat = fstatSync(fd)
        fault.catalogIdentity = `${stat.dev}:${stat.ino}`
        fault.catalogCreated?.(args[0])
      }
      return fd
    },
    syncDirectory: async (...args: Parameters<typeof actual.syncDirectory>) => {
      const gate = fault.barrier
      fault.barrier = undefined
      await gate?.()
      return actual.syncDirectory(...args)
    },
    renameWriteThrough: async (...args: Parameters<typeof actual.renameWriteThrough>) => {
      if (args[0].includes('publication-')) await fault.rename?.()
      if (fault.root && args[0].endsWith('metadata-v1-root.tmp'))
        throw Error('held index publication failure')
      if (fault.slot && args[0].includes('publication-')) throw Error('slot publication failure')
      return actual.renameWriteThrough(...args)
    },
  }
})
const stores: Array<{ close(): Promise<void> }> = [],
  roots: string[] = []
afterEach(async () => {
  fault.root = fault.slot = false
  fault.rename = fault.barrier = undefined
  fault.measure = undefined
  fault.measureArmed = false
  fault.beforeAppend = undefined
  fault.catalogCreated = fault.afterCatalogAppend = undefined
  fault.catalogIdentity = undefined
  await Promise.all(stores.splice(0).map((store) => store.close()))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
function required(prefix: CatalogPrefix | null): CatalogPrefix {
  if (!prefix) throw Error('fixture needs a committed prefix')
  return prefix
}
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
async function fixture() {
  const root = privateTempRoot('checkpoint-control-')
  roots.push(root)
  const directory = join(root, 'catalog'),
    namespace = 'a'.repeat(64)
  const signal = new AbortController().signal
  let outside: CatalogPrefix | null = null
  const open = async (prefix = outside, budget = createUsageStorageBudget(), openSignal = signal) => {
    const store = await openCheckpointedControl({ directory, namespace, prefix, budget, signal: openSignal })
    stores.push(store)
    return store
  }
  const publish = async (store: CheckpointedControl) => {
    const candidate = store.pending
    if (!candidate) throw Error('fixture requires pending candidate')
    await store.publish(
      candidate,
      async (next) => {
        outside = next
      },
      signal,
    )
    return candidate
  }
  return {
    root,
    directory,
    namespace,
    signal,
    open,
    publish,
    get outside() {
      return outside
    },
  }
}

it('keeps ordinary control bytes compatible and publishes new canonical transactions only after CAS', async () => {
  const f = await fixture()
  const ordinary = await openUsageControl({
    directory: join(f.root, 'ordinary'),
    budget: createUsageStorageBudget(),
    signal: f.signal,
  })
  stores.push(ordinary)
  await ordinary.set('z', { z: 1, a: 2 })
  expect(await readFile(join(f.root, 'ordinary', 'control-v1-0000000001.jsonl'), 'utf8')).toBe(
    '{"key":"z","value":{"z":1,"a":2}}\n',
  )
  const store = await f.open()
  await expect(store.get('a')).rejects.toThrow('publicationPending')
  await f.publish(store)
  const changes = [
    { key: 'a', value: { z: 1, a: '界' } },
    { key: 'b', value: 2 },
    { key: 'c', value: null },
  ]
  const candidate = await store.prepare(changes, required(store.prefix), f.signal)
  Object.assign(changes[0]?.value as object, { a: 'mutated caller value' })
  await expect(store.get('a')).rejects.toThrow('publicationPending')
  await expect(store.next('')).rejects.toThrow('publicationPending')
  await expect(store.prepare([{ key: 'd', value: 4 }], required(store.prefix), f.signal)).rejects.toThrow(
    'publicationPending',
  )
  await f.publish(store)
  expect(await store.get('a')).toEqual({ a: '界', z: 1 })
  expect(await store.next('')).toEqual(['a', { a: '界', z: 1 }])
  expect(await store.get('c')).toBeNull()
  const bytes = await readFile(join(f.directory, 'catalog-v1-0000000001.jsonl'))
  const lines = bytes.toString('utf8').split('\n').slice(0, -1)
  for (const line of lines) expect(line).toBe(jcs(JSON.parse(line)))
  expect(candidate.next.digest).toBe(hash(Buffer.from(`${lines[1]}\n`)))
  expect(candidate.next.endOffset).toBe(bytes.length)
  expect(Object.isFrozen(candidate)).toBe(true)
  expect(Object.isFrozen(candidate.next)).toBe(true)
  expect(await store.next('', 'a')).toEqual(['b', 2])
  expect(await store.next('b', 'b')).toBeUndefined() // A different prefix is not an eligible successor.
  expect(await store.next('', 'b')).toBeUndefined() // Skip the retained null tail in a root leaf.
  await store.prepare(
    [
      { key: 'a', value: null },
      { key: 'b', value: null },
    ],
    required(store.prefix),
    f.signal,
  )
  await f.publish(store)
  expect(await store.get('a')).toBeNull()
  expect(await store.next('')).toBeUndefined() // All rows remain literal null values, not deletions.
  expect(await store.next('', 'a')).toBeUndefined()
  expect(await store.next('c')).toBeUndefined()
  await store.close()
  await expect(f.open(null)).rejects.toThrow()
  const reopened = await f.open()
  expect(await reopened.get('b')).toBeNull()
  expect(await reopened.next('')).toBeUndefined()
  await ordinary.close()
  const ordinaryReopen = await openUsageControl({
    directory: join(f.root, 'ordinary'),
    budget: createUsageStorageBudget(),
    signal: f.signal,
  })
  stores.push(ordinaryReopen)
  expect(await ordinaryReopen.get('z')).toEqual({ z: 1, a: 2 })
})

it('reopens exactly one known candidate under the original committed prefix and rejects foreign/settled handles', async () => {
  const f = await fixture(),
    store = await f.open()
  const enrollment = await f.publish(store)
  const candidate = await store.prepare(
    [{ key: 'same-time', value: 'original' }],
    required(store.prefix),
    f.signal,
  )
  await expect(store.publish(enrollment, async () => {}, f.signal)).rejects.toThrow('candidateInvalid')
  await expect(store.publish({ ...candidate }, async () => {}, f.signal)).rejects.toThrow('candidateInvalid')
  await store.close()
  const reopened = await f.open()
  expect(reopened.pending?.next).toEqual(candidate.next)
  expect(reopened.pending).not.toBe(candidate)
  await expect(reopened.get('same-time')).rejects.toThrow('publicationPending')
  await expect(reopened.publish(candidate, async () => {}, f.signal)).rejects.toThrow('candidateInvalid')
  await f.publish(reopened)
  expect(await reopened.get('same-time')).toBe('original')
})

it('retains an unpublished empty header across reopen without minting another catalog ID', async () => {
  const f = await fixture(),
    store = await f.open()
  const prefix = store.pending?.next
  await store.close()
  const reopened = await f.open(null)
  expect(reopened.pending?.next).toEqual(prefix)
  await f.publish(reopened)
  expect(reopened.prefix).toEqual(prefix)
})

it.each(['before append', 'after append', 'replaced file', 'nonempty file'] as const)(
  'drains initial enrollment cancellation %s without an undescribed catalog tail',
  async (boundary) => {
    const f = await fixture(),
      abort = new AbortController()
    const entered = deferred(),
      release = deferred()
    const cleanupEntered = deferred(),
      cleanupRelease = deferred()
    if (boundary !== 'after append')
      fault.catalogCreated = () => {
        fault.barrier = async () => {
          entered.resolve()
          await release.promise
          if (boundary === 'before append')
            fault.barrier = async () => {
              cleanupEntered.resolve()
              await cleanupRelease.promise
            }
        }
      }
    else fault.afterCatalogAppend = () => abort.abort(Error('cancel enrollment'))
    let settled = false
    const opening = f.open(null, createUsageStorageBudget(), abort.signal).finally(() => {
      settled = true
    })
    const rejected = expect(opening).rejects.toThrow()
    const file = join(f.directory, 'catalog-v1-0000000001.jsonl')
    if (boundary !== 'after append') {
      try {
        await entered.promise
        if (boundary === 'replaced file') {
          await rename(file, `${file}.foreign`)
          writePrivateFileSync(file, '')
        } else if (boundary === 'nonempty file') await appendFile(file, 'foreign bytes')
        abort.abort(Error('cancel enrollment'))
        await Promise.resolve()
        expect(settled).toBe(false)
        expect((await readdir(f.directory)).includes('writer.lock')).toBe(true)
      } finally {
        release.resolve()
      }
    }
    if (boundary === 'before append') {
      try {
        await cleanupEntered.promise
        expect(settled).toBe(false)
        expect((await readdir(f.directory)).includes('writer.lock')).toBe(true)
      } finally {
        cleanupRelease.resolve()
      }
    }
    await rejected
    fault.catalogCreated = fault.afterCatalogAppend = undefined
    if (boundary === 'before append') {
      expect((await readdir(f.directory)).includes('catalog-v1-0000000001.jsonl')).toBe(false)
      await f.open(null)
    } else if (boundary === 'after append') {
      const bytes = await readFile(file)
      const id = JSON.parse(bytes.toString('utf8')).payload.journalId
      const reopened = await f.open(null)
      expect(reopened.pending?.next.id).toBe(id)
      expect(reopened.pending?.next.digest).toBe(hash(bytes))
      await f.publish(reopened)
      await reopened.close()
      expect((await f.open()).prefix?.id).toBe(id)
    } else {
      expect(await readFile(file, 'utf8')).toBe(boundary === 'replaced file' ? '' : 'foreign bytes')
      await expect(f.open(null)).rejects.toThrow('replayWindowUnknown')
    }
  },
)

it('captures the original namespace before asynchronous bootstrap rather than rereading mutable options', async () => {
  const f = await fixture()
  const options = {
    directory: f.directory,
    namespace: f.namespace,
    prefix: null,
    budget: createUsageStorageBudget(),
    signal: f.signal,
  }
  const opening = openCheckpointedControl(options)
  options.namespace = 'b'.repeat(64)
  const store = await opening
  stores.push(store)
  const header = JSON.parse((await readFile(join(f.directory, 'catalog-v1-0000000001.jsonl'), 'utf8')).trim())
  expect(header.payload.namespace).toBe(f.namespace)
})

it.each([
  ['four changes', Array.from({ length: 4 }, (_, i) => ({ key: String(i), value: i }))],
  [
    'duplicate keys',
    [
      { key: 'a', value: 1 },
      { key: 'a', value: 2 },
    ],
  ],
  ['extra fields', [{ key: 'a', value: 1, permission: true }]],
  ['oversize canonical record', [{ key: 'a', value: '界'.repeat(11000) }]],
  ['non JSON value', [{ key: 'a', value: undefined }]],
])('refuses %s before changing the committed prefix', async (_name, changes) => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  const prefix = store.prefix
  await expect(store.prepare(changes, required(prefix), f.signal)).rejects.toThrow()
  expect(store.pending).toBeUndefined()
  expect(store.prefix).toEqual(prefix)
  expect(await store.get('a')).toBeUndefined()
  await expect(
    store.prepare([{ key: 'a', value: 1 }], { ...required(prefix), digest: 'f'.repeat(64) }, f.signal),
  ).rejects.toThrow()
})

it('retains the original CAS and lock through abort/close and recovers a committed prefix forward', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  const candidate = await store.prepare([{ key: 'retained', value: 5 }], required(store.prefix), f.signal)
  const entered = deferred(),
    release = deferred()
  const abort = new AbortController()
  let outside = f.outside,
    settled = false,
    closed = false
  const pending = store
    .publish(
      candidate,
      async (next) => {
        entered.resolve()
        await release.promise
        outside = next
      },
      abort.signal,
    )
    .finally(() => {
      settled = true
    })
  const rejected = expect(pending).rejects.toThrow()
  await entered.promise
  abort.abort(Error('cancel'))
  const closing = store.close().then(() => {
    closed = true
  })
  try {
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(closed).toBe(false)
    expect((await readdir(f.directory)).includes('writer.lock')).toBe(true)
    await expect(store.get('retained')).rejects.toThrow()
  } finally {
    release.resolve()
  }
  await rejected
  await closing
  const reopened = await f.open(outside)
  expect(await reopened.get('retained')).toBe(5)
})

it('does not roll authority back after CAS succeeds but disposable index publication fails', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  await store.prepare([{ key: 'committed', value: 'yes' }], required(store.prefix), f.signal)
  fault.root = true
  await expect(f.publish(store)).rejects.toThrow('held index publication failure')
  await expect(store.get('committed')).rejects.toThrow()
  fault.root = false
  await store.close()
  const reopened = await f.open()
  expect(reopened.pending).toBeUndefined()
  expect(await reopened.get('committed')).toBe('yes')
})

it.each(['tamper', 'gap', 'unknown-tail', 'extra-segment', 'slot-version'] as const)(
  'refuses %s rather than trusting an index or silently clearing evidence',
  async (mode) => {
    const f = await fixture(),
      store = await f.open()
    await f.publish(store)
    await store.prepare([{ key: 'a', value: 1 }], required(store.prefix), f.signal)
    await f.publish(store)
    await store.close()
    const file = join(f.directory, 'catalog-v1-0000000001.jsonl')
    if (mode === 'tamper')
      await writeFile(file, (await readFile(file, 'utf8')).replace('"value":1', '"value":2'))
    if (mode === 'gap') await rm(file)
    if (mode === 'unknown-tail') await appendFile(file, '{"untrusted":"tail"}\n')
    if (mode === 'extra-segment')
      writePrivateFileSync(join(f.directory, 'catalog-v1-0000000002.jsonl'), '{}\n')
    if (mode === 'slot-version') {
      const slot = join(f.directory, 'publication-a.json')
      await writeFile(slot, (await readFile(slot, 'utf8')).replace('"version":1', '"version":2'))
    }
    const before = mode === 'gap' ? undefined : await readFile(file)
    await expect(f.open()).rejects.toThrow()
    if (before) expect((await readFile(file)).equals(before)).toBe(true)
  },
)

it('bounds numeric replay before traversal and refuses unknown unsafe files before new growth', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  await store.close()
  await expect(f.open({ ...required(f.outside), segment: Number.MAX_SAFE_INTEGER })).rejects.toThrow()
  const unknown = join(f.directory, 'unrelated-private-file')
  writePrivateFileSync(unknown, 'preserved')
  const reopened = await f.open()
  await reopened.close()
  expect(await readFile(unknown, 'utf8')).toBe('preserved')
  replaceWithOrdinaryFileSync(unknown)
  await expect(f.open()).rejects.toThrow()
})

it.each(['ordinary', 'caller abort', 'lifetime abort', 'close', 'close after append'] as const)(
  'rolls numeric segments and fences %s at the original creation barrier',
  async (mode) => {
    const f = await fixture(),
      lifetime = new AbortController(),
      store = await f.open(null, createUsageStorageBudget(), lifetime.signal)
    await f.publish(store)
    const initialCount = mode === 'ordinary' ? 33 : 32
    const count = initialCount + (mode === 'close after append' ? 1 : 0)
    for (let i = 0; i < initialCount; i++) {
      await store.prepare(
        [{ key: String(i).padStart(2, '0'), value: 'x'.repeat(32000) }],
        required(store.prefix),
        f.signal,
      )
      await f.publish(store)
    }
    if (mode !== 'ordinary') {
      const entered = deferred(),
        release = deferred(),
        caller = new AbortController()
      fault.catalogCreated = () => {
        fault.barrier = async () => {
          entered.resolve()
          await release.promise
        }
      }
      let settled = false,
        closed = false
      const preparing = store
        .prepare([{ key: '32', value: 'x'.repeat(32000) }], required(store.prefix), caller.signal)
        .finally(() => {
          settled = true
        })
      const rejected = expect(preparing).rejects.toThrow()
      let closing: Promise<void> | undefined
      try {
        await entered.promise
        if (mode === 'caller abort') caller.abort(Error('cancel rollover'))
        else if (mode === 'lifetime abort') lifetime.abort(Error('cancel rollover'))
        else if (mode === 'close after append')
          fault.afterCatalogAppend = () => {
            closing = store.close().then(() => {
              closed = true
            })
          }
        else
          closing = store.close().then(() => {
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
      fault.catalogCreated = fault.afterCatalogAppend = undefined
      expect((await readdir(f.directory)).includes('catalog-v1-0000000002.jsonl')).toBe(
        mode === 'close after append',
      )
    }
    expect(store.prefix?.segment).toBe(mode === 'ordinary' ? 2 : 1)
    const first = await readFile(join(f.directory, 'catalog-v1-0000000001.jsonl'))
    expect(first.length).toBeGreaterThan(1024 * 1024 - 32768)
    expect(first.length).toBeLessThanOrEqual(1024 * 1024)
    await store.close()
    const reopened = await f.open()
    if (mode === 'close after append') {
      expect(reopened.pending?.next.id).toBe(store.prefix?.id)
      const bytes = await readFile(join(f.directory, 'catalog-v1-0000000002.jsonl'))
      expect(reopened.pending?.next.digest).toBe(hash(bytes))
      await f.publish(reopened)
    }
    let cursor: string | undefined
    for (let i = 0; i < count; i++) {
      const next = await reopened.next<string>('', cursor)
      expect(next?.[0]).toBe(String(i).padStart(2, '0'))
      expect(next?.[1].length).toBe(32000)
      cursor = next?.[0]
    }
    expect(await reopened.next('', cursor)).toBeUndefined()
  },
)

it('exposes a bounded Buffer view rather than copying or exposing bytes outside the transferred slice', () => {
  const bytes = new Uint8Array([7, 1, 2, 3, 9]),
    view = usageByteView(bytes.subarray(1, 4))
  expect([...view]).toEqual([1, 2, 3])
  bytes[2] = 8
  expect([...view]).toEqual([1, 8, 3])
  view[0] = 6
  expect([...bytes]).toEqual([7, 6, 8, 3, 9])
})

it('accepts exactly 32 KiB including chain wrapper and LF while refusing the next byte', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  const prefix = required(store.prefix)
  const payload = { kind: 'transaction', changes: [{ key: 'limit', value: '' }] }
  const overhead = Buffer.byteLength(jcs({ version: 1, sequence: 2, previous: prefix.digest, payload })) + 1
  await expect(
    store.prepare([{ key: 'limit', value: 'x'.repeat(32768 - overhead + 1) }], prefix, f.signal),
  ).rejects.toThrow()
  await store.prepare([{ key: 'limit', value: 'x'.repeat(32768 - overhead) }], prefix, f.signal)
  await f.publish(store)
  const lines = (await readFile(join(f.directory, 'catalog-v1-0000000001.jsonl'), 'utf8')).split('\n')
  expect(Buffer.byteLength(lines[1] ?? '')).toBe(32767)
})

it('retains preparation ownership through held slot rename and rejects aborted preparation only after drain', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  const entered = deferred(),
    release = deferred()
  const abort = new AbortController()
  fault.rename = async () => {
    entered.resolve()
    await release.promise
  }
  let settled = false
  const preparing = store
    .prepare([{ key: 'held', value: 1 }], required(store.prefix), abort.signal)
    .finally(() => {
      settled = true
    })
  const rejected = expect(preparing).rejects.toThrow('cancel preparation')
  try {
    await entered.promise
    abort.abort(Error('cancel preparation'))
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    await expect(store.get('held')).rejects.toThrow('publicationPending')
  } finally {
    fault.rename = undefined
    release.resolve()
  }
  await rejected
  expect(store.pending).toBeDefined()
  await f.publish(store)
  expect(await store.get('held')).toBe(1)
})

it('does not credit retired pages before their actual directory barrier drains', async () => {
  const f = await fixture(),
    budget = createUsageStorageBudget(),
    store = await f.open(null, budget)
  await f.publish(store)
  await store.prepare([{ key: 'replace', value: 1 }], required(store.prefix), f.signal)
  await f.publish(store)
  const candidate = await store.prepare([{ key: 'replace', value: 2 }], required(store.prefix), f.signal)
  const entered = deferred(),
    release = deferred()
  const before = budget.used
  const publishing = store.publish(
    candidate,
    async () => {
      fault.barrier = async () => {
        entered.resolve()
        await release.promise
      }
    },
    f.signal,
  )
  try {
    await entered.promise
    expect(budget.used).toBe(before)
  } finally {
    fault.barrier = undefined
    release.resolve()
    await publishing
  }
})

it('charges lock/catalog/index/slot peaks to the supplied budget and preserves committed state on quota failure', async () => {
  const f = await fixture(),
    budget = createUsageStorageBudget(16 * 1024 * 1024),
    store = await f.open(null, budget)
  await f.publish(store)
  const occupied = budget.account('other-channel3-component')
  occupied.replace(budget.quota - budget.used - 64)
  const original = store.prefix
  await expect(
    store.prepare([{ key: 'quota', value: 'x'.repeat(1000) }], required(store.prefix), f.signal),
  ).rejects.toThrow('storageBlocked')
  expect(store.prefix).toEqual(original)
  expect(() => occupied.reserve(1, true)).toThrow('storageBlocked')
  await store.close()
  const reopened = await f.open()
  expect(await reopened.get('quota')).toBeUndefined()
})

it.each(['before', 'after'] as const)(
  'uses outside readback after a lost CAS result %s publication',
  async (when) => {
    const f = await fixture(),
      store = await f.open()
    await f.publish(store)
    const candidate = await store.prepare(
      [{ key: 'reply', value: 'retained' }],
      required(store.prefix),
      f.signal,
    )
    let outside = f.outside
    await expect(
      store.publish(
        candidate,
        async (next) => {
          if (when === 'after') outside = next
          throw Error('CAS result unknown')
        },
        f.signal,
      ),
    ).rejects.toThrow('CAS result unknown')
    await store.close()
    const reopened = await f.open(outside)
    if (when === 'before') {
      expect(reopened.pending?.next).toEqual(candidate.next)
      await f.publish(reopened)
    } else expect(reopened.pending).toBeUndefined()
    expect(await reopened.get('reply')).toBe('retained')
  },
)

it('retains conservative charges on an uncertain post-CAS cleanup barrier and recovers forward', async () => {
  const f = await fixture(),
    budget = createUsageStorageBudget(),
    store = await f.open(null, budget)
  await f.publish(store)
  await store.prepare([{ key: 'cleanup', value: 1 }], required(store.prefix), f.signal)
  await f.publish(store)
  const candidate = await store.prepare([{ key: 'cleanup', value: 2 }], required(store.prefix), f.signal)
  let outside = f.outside
  const before = budget.used
  await expect(
    store.publish(
      candidate,
      async (next) => {
        outside = next
        fault.barrier = async () => {
          throw Error('directory barrier unknown')
        }
      },
      f.signal,
    ),
  ).rejects.toThrow('directory barrier unknown')
  expect(budget.used).toBe(before)
  expect(() => budget.account('other').reserve(1, true)).toThrow('storageBlocked')
  await store.close()
  const reopened = await f.open(outside)
  expect(await reopened.get('cleanup')).toBe(2)
})

it('recovers one exact synced candidate slot temporary without promoting an arbitrary journal tail', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  fault.slot = true
  await expect(
    store.prepare([{ key: 'slot-recovery', value: 'original' }], required(store.prefix), f.signal),
  ).rejects.toThrow('slot publication failure')
  fault.slot = false
  await store.close()
  const reopened = await f.open()
  expect(reopened.pending?.next.sequence).toBe(2)
  await f.publish(reopened)
  expect(await reopened.get('slot-recovery')).toBe('original')
  await reopened.close()
  expect(await (await f.open()).get('slot-recovery')).toBe('original')
})

it('quarantines a disappearing entry during locked measurement instead of admitting a partial byte total', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  await store.close()
  const unknown = join(f.directory, 'preserved-unknown')
  writePrivateFileSync(unknown, 'x'.repeat(4096))
  fault.measure = unknown
  const budget = createUsageStorageBudget()
  await expect(f.open(f.outside, budget)).rejects.toThrow('entry disappeared during inventory')
  expect(budget.account(f.directory).used).toBeGreaterThanOrEqual(4096)
  expect(() => budget.account('other').reserve(1, true)).toThrow('storageBlocked')
  expect((await readFile(unknown)).length).toBe(4096)
})

it('fences an aborted preparation before starting its authoritative catalog append', async () => {
  const f = await fixture(),
    store = await f.open()
  await f.publish(store)
  const file = join(f.directory, 'catalog-v1-0000000001.jsonl'),
    before = await readFile(file)
  const abort = new AbortController()
  fault.beforeAppend = () => abort.abort(Error('cancel before append'))
  await expect(
    store.prepare([{ key: 'cancelled', value: 1 }], required(store.prefix), abort.signal),
  ).rejects.toThrow('cancel before append')
  fault.beforeAppend = undefined
  expect((await readFile(file)).equals(before)).toBe(true)
  await store.close()
  const reopened = await f.open()
  expect(reopened.pending).toBeUndefined()
  expect(await reopened.get('cancelled')).toBeUndefined()
})
