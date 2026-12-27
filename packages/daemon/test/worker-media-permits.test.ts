import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { Duplex } from 'node:stream'
import { expect, it } from 'vitest'
import { encodeFrame } from '../src/supervisor/framing.js'
import { WorkerLink } from '../src/supervisor/worker-link.js'
import {
  bindWorkerRequests,
  type MediaWorker,
  WorkerMediaPermits,
} from '../src/supervisor/worker-media-permits.js'

const owner = (generation: number, sessionKey = 's') => ({
  generation,
  sessionKey,
  exited: new AbortController().signal,
})
const image = { data: 'eA==' }
const signal = new AbortController().signal
const read = async () => image

it.each(['link close', 'worker exit'] as const)(
  'samples the live root channel through same-key reopen and invalidates it on %s',
  async (stop) => {
    let requestId: string | undefined
    const socket = new Duplex({
      read() {},
      write(chunk: Buffer, _encoding, complete) {
        requestId = JSON.parse(chunk.toString()).requestId
        complete()
      },
    })
    const link = new WorkerLink(socket, { onEvent() {}, async onRequest() {} })
    const processEvents = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null })
    const child = processEvents as unknown as ChildProcess
    const key = 'root'
    const reply = (result: unknown) =>
      socket.push(encodeFrame({ kind: 'reply', requestId, sessionKey: key, result }))
    const open = async () => {
      const channel = link.session(key, {
        binding: {
          version: 1,
          sessionKey: key,
          workspaceId: 'a'.repeat(64),
          revision: 1,
          canonicalRoot: '/work',
        },
      })
      reply({ sessionKey: key, writerRunId: 'writer', generation: 1, lastSeq: 0 })
      await channel.hello
      return channel
    }
    try {
      socket.push(
        encodeFrame({
          kind: 'hello',
          token: 'test',
          workerKey: '@shared',
          workerKind: 'session',
          workerGeneration: 1,
          profileHash: 'test',
          artifactMedia: 1,
        }),
      )
      link.admit(await link.hello)
      const first = await open()
      const initial = { link, child, generation: 1, channels: new Map([[key, first]]) }
      let slot = initial
      const dispatch = bindWorkerRequests(
        link,
        () => slot,
        async (_key, _frame, _signal, _shared, media) => media,
      )
      const worker = (await dispatch(
        { kind: 'request', method: 'artifact-media-read', sessionKey: key, requestId: 'w1', params: {} },
        signal,
        true,
      )) as MediaWorker
      expect(worker.channel?.(key)).toBe(first)
      expect(worker.channel?.('root/child')).toBeUndefined()
      const closed = first.closeSession()
      expect(worker.hosts(key)).toBe(true)
      expect(worker.channel?.(key)).toBeUndefined()
      reply(null)
      await closed
      const reopened = await open()
      slot.channels.set(key, reopened)
      expect(worker.channel?.(key)).toBe(reopened)
      slot = { ...initial }
      expect(worker.channel?.(key)).toBeUndefined()
      slot = initial
      if (stop === 'link close') link.close('retired')
      else processEvents.emit('exit')
      expect(worker.exited.aborted).toBe(stop === 'worker exit')
      expect(worker.channel?.(key)).toBeUndefined()
    } finally {
      link.close('test complete')
      socket.destroy()
    }
  },
)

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
