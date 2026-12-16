import { expect, it } from 'vitest'
import { WorkerMediaPermits } from '../src/supervisor/worker-media-permits.js'

const owner = (generation: number, sessionKey = 's') => ({
  generation,
  sessionKey,
  exited: new AbortController().signal,
})
const image = { data: 'eA==' }
const signal = new AbortController().signal
const read = async () => image

it('admits two workers, one original each, and four waiters, with generation and session scoped release', async () => {
  const pool = new WorkerMediaPermits()
  const first = owner(1)
  const stopped = new AbortController()
  const exit = new AbortController()
  const second = { ...owner(2), exited: exit.signal }
  await expect(pool.run(first, 'a', stopped.signal, read)).resolves.toEqual(image)
  const sameWorker = pool.run(owner(1, 'other'), 'b', signal, read)
  await expect(pool.run(second, 'a', signal, read)).resolves.toEqual(image)
  const queued = new AbortController()
  const cancelled = pool.run(owner(3), 'a', queued.signal, read)
  const next = pool.run(owner(4), 'a', signal, read)
  const last = pool.run(owner(5), 'a', signal, read)
  stopped.abort()
  pool.release(owner(1, 'other'), 'a')
  pool.release(owner(6), 'a')
  await expect(pool.run(owner(6), 'a', signal, read)).resolves.toBeUndefined()
  queued.abort()
  await expect(cancelled).resolves.toBeUndefined()
  exit.abort()
  await expect(next).resolves.toEqual(image)
  pool.release(first, 'a')
  await expect(sameWorker).resolves.toEqual(image)
  pool.release(owner(4), 'a')
  await expect(last).resolves.toEqual(image)
})

it('drains a cancelled load before readmission and recovers from failed reads and markers', async () => {
  const pool = new WorkerMediaPermits()
  const worker = owner(1)
  let started!: () => void
  let complete!: () => void
  const loading = new Promise<void>((resolve) => {
    started = resolve
  })
  const drain = new Promise<void>((resolve) => {
    complete = resolve
  })
  const pending = pool.run(worker, 'a', signal, async () => {
    started()
    await drain
    return image
  })
  await loading
  pool.release(worker, 'a')
  let drained = false
  const retry = pool.run(worker, 'b', signal, async () => {
    if (!drained) return image
    throw new Error('disk')
  })
  await Promise.resolve()
  drained = true
  complete()
  await expect(pending).resolves.toBeUndefined()
  await expect(retry).rejects.toThrow('disk')
  const marker = { tooLarge: true }
  await expect(pool.run(worker, 'c', signal, async () => marker)).resolves.toEqual(marker)
  await expect(pool.run(worker, 'd', signal, read)).resolves.toEqual(image)
})
