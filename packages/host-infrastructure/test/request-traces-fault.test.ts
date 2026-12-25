import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { expect, it, vi } from 'vitest'
import { RequestTraceStore } from '../src/request-traces.js'

const fault = vi.hoisted(() => ({
  partial: '',
  delayed: '',
  wait: Promise.resolve(),
  partialWritten: () => {},
  failCommitAfter: '',
  commitPending: false,
  commitEntered: () => {},
  commitWait: Promise.resolve(),
  failCleanupAfter: '',
  leftover: '',
}))
vi.mock('@agnes/host-common/configuration-lock', async (original) => {
  const locking = await original<typeof import('@agnes/host-common/configuration-lock')>()
  return {
    ...locking,
    withConfigurationLock<T>(file: string, action: () => Promise<T>) {
      return locking.withConfigurationLock(file, async () => {
        const result = await action()
        if (fault.commitPending) {
          fault.commitPending = false
          fault.commitEntered()
          await fault.commitWait
          throw new Error('synthetic lock commit failure')
        }
        return result
      })
    },
  }
})
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async stat(...args: Parameters<typeof fs.stat>) {
      if (fault.delayed && String(args[0]).endsWith(fault.delayed)) {
        await fault.wait
        // Let the failed writer's catch/finally complete before this sibling asks for capacity.
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
      return fs.stat(...args)
    },
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      if (fault.partial && String(args[0]).endsWith(fault.partial)) {
        fault.partial = ''
        await fs.writeFile(args[0], 'x'.repeat(5000), args[2])
        fault.partialWritten()
        throw new Error('synthetic partial write failure')
      }
      if (fault.failCommitAfter && String(args[1]).includes(fault.failCommitAfter)) {
        fault.failCommitAfter = ''
        fault.commitPending = true
      }
      if (fault.failCleanupAfter && String(args[1]).includes(fault.failCleanupAfter)) {
        fault.failCleanupAfter = ''
        fault.leftover = String(args[0])
      }
      return fs.writeFile(...args)
    },
    async unlink(...args: Parameters<typeof fs.unlink>) {
      if (fault.leftover === String(args[0])) {
        fault.leftover = ''
        await fs.writeFile(args[0], 'x'.repeat(10_000), { mode: 0o600, flag: 'wx' })
        throw Object.assign(new Error('synthetic temporary cleanup failure'), { code: 'EACCES' })
      }
      return fs.unlink(...args)
    },
  }
})

const request = {
  kind: 'inference' as const,
  sessionKey: 'synthetic',
  slot: 'primary' as const,
  route: 'synthetic',
  model: 'synthetic',
  contractId: null,
  derivedHash: 'a'.repeat(64),
  system: 'synthetic',
  tools: [],
  messages: [],
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

it('accounts for partial-write remnants before a sibling admission and recovers on the next transaction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-trace-write-fault-'))
  const totalBytes = 12 * 1024
  let release = () => {}
  let drained: Promise<unknown> | undefined
  const bytes = async (dir: string) =>
    (await Promise.all((await readdir(dir)).map(async (name) => (await stat(join(dir, name))).size))).reduce(
      (a, b) => a + b,
      0,
    )
  try {
    const store = new RequestTraceStore(root, 'fault', {
      callBytes: 128 * 1024,
      totalBytes,
      calls: 16,
      ttlMs: 60000,
    })
    const first = await store.begin(request)
    const partialFile = `${hash(JSON.stringify('a'.repeat(7000)))}.blob.json`
    fault.partial = partialFile
    fault.delayed = `${hash(JSON.stringify('b'.repeat(7300)))}.blob.json`
    fault.wait = new Promise<void>((resolve) => {
      release = resolve
    })
    const partialWritten = new Promise<void>((resolve) => {
      fault.partialWritten = resolve
    })
    const boundary = store.get('synthetic')
    let settled = false
    const broken = first.wire({ system: 'a'.repeat(7000), tools: 'b'.repeat(7300) }).finally(() => {
      settled = true
    })
    const queued = store.begin({ ...request, system: 'c'.repeat(7000) })
    drained = Promise.allSettled([boundary, broken, queued])
    await partialWritten
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)
    release()
    await expect(broken).rejects.toThrow('synthetic partial write failure')
    fault.delayed = ''
    const dir = join(root, 'model-requests', hash('fault'))
    const refused = await queued
    expect((await store.get('synthetic', refused.id)).snapshot).toBeNull()
    expect((await stat(join(dir, partialFile))).size).toBe(5000)
    expect(await bytes(dir)).toBeLessThanOrEqual(totalBytes)
    expect(await store.clear('synthetic', first.id)).toBe(true)
    const next = await store.begin(request)
    await next.finish()
    expect((await store.get('synthetic', next.id)).snapshot?.system).toBe('synthetic')
    expect(await bytes(dir)).toBeLessThanOrEqual(totalBytes)
  } finally {
    fault.partial = ''
    fault.delayed = ''
    release()
    await drained
    await rm(root, { recursive: true, force: true })
  }
})

it('settles executed writes after lock release and reconciles the remainder without replay after lock failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-trace-lock-fault-'))
  const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
  let release = () => {}
  let drained: Promise<unknown> | undefined
  try {
    let now = Date.now()
    const store = new RequestTraceStore(root, 'fault', undefined, () => now++)
    fault.commitWait = new Promise<void>((resolve) => {
      release = resolve
    })
    const committing = new Promise<void>((resolve) => {
      fault.commitEntered = resolve
    })
    fault.failCommitAfter = 'fault-before-lock-commit'
    const boundary = store.get('synthetic')
    let settled = false
    const first = store.begin({ ...request, model: fault.failCommitAfter }).finally(() => {
      settled = true
    })
    const writes = [first, ...Array.from({ length: 4 }, () => store.begin(request))]
    const outcomes = Promise.allSettled(writes)
    drained = Promise.allSettled([boundary, outcomes])
    await committing
    expect(settled).toBe(false)
    const dir = join(root, 'model-requests', hash('fault'))
    const staged = await Promise.all(
      (await readdir(dir))
        .filter((name) => name.endsWith('.call.json'))
        .map(async (name) => [name, await readFile(join(dir, name), 'utf8')] as const),
    )
    expect(staged.length).toBeGreaterThan(0)
    release()
    const results = await outcomes
    expect(results[1]).toEqual({ status: 'rejected', reason: new Error('synthetic lock commit failure') })
    expect(results.slice(0, staged.length)).toEqual(
      staged.map(() => ({ status: 'rejected', reason: new Error('synthetic lock commit failure') })),
    )
    expect(results.slice(staged.length).map(({ status }) => status)).toEqual(
      Array.from({ length: writes.length - staged.length }, () => 'fulfilled'),
    )
    for (const [name, text] of staged) expect(await readFile(join(dir, name), 'utf8')).toBe(text)
    expect((await store.get('synthetic')).calls).toHaveLength(writes.length)
  } finally {
    fault.failCommitAfter = ''
    release()
    await drained
    clock.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('charges a temporary remnant after a successful replacement with failed cleanup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-trace-cleanup-fault-'))
  try {
    const store = new RequestTraceStore(root, 'fault', {
      callBytes: 128 * 1024,
      totalBytes: 16 * 1024,
      calls: 16,
      ttlMs: 60_000,
    })
    fault.failCleanupAfter = 'fault-before-cleanup'
    const system = 'd'.repeat(6500)
    const boundary = store.get('synthetic')
    const captured = store.begin({ ...request, model: fault.failCleanupAfter })
    const blocked = store.begin({ ...request, system })
    const [first, next] = await Promise.all([captured, blocked, boundary])
    expect((await store.get('synthetic')).calls?.map(({ id }) => id)).toEqual([first.id])
    const dir = join(root, 'model-requests', hash('fault'))
    const remnant = (await readdir(dir)).find((name) => name.startsWith(`${first.id}.call.json.`))
    if (!remnant) throw new Error('Expected interrupted replacement fixture')
    expect((await stat(join(dir, remnant))).size).toBe(10_000)
    await rm(join(dir, remnant))
    const recovered = await store.begin({ ...request, system })
    expect((await store.get('synthetic', recovered.id)).snapshot?.system.length).toBe(system.length)
    expect((await store.get('synthetic', next.id)).snapshot).toBeNull()
  } finally {
    fault.failCleanupAfter = ''
    fault.leftover = ''
    await rm(root, { recursive: true, force: true })
  }
})
