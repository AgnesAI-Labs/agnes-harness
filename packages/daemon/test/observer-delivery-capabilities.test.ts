import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { expect, it } from 'vitest'
import {
  createObserverDeliveryClient,
  neverIssuedDeliveryWrite,
} from '../src/supervisor/observer-delivery-capabilities.js'
import { waitForWorkerExit } from '../src/supervisor/worker-process-exit.js'

it('reconciles an uncertain sequence on the pinned link before allowing another command', async () => {
  let incarnation = 'a'.repeat(64),
    sequence = 0,
    loseReply = true
  const calls: string[] = []
  const link = {
    alive: true,
    command: async (method: string, input: any) => {
      calls.push(method)
      if (method === 'observer.delivery.inspect') return { incarnation, sequence }
      if (method === 'observer.delivery.reconcile') {
        incarnation = 'b'.repeat(64)
        sequence = 0
        return { incarnation, sequence }
      }
      expect(input.incarnation).toBe(incarnation)
      expect(input.sequence).toBe(sequence++)
      if (loseReply) {
        loseReply = false
        throw Error('lost reply')
      }
      return { seq: 10 }
    },
  }
  const owner = { workerKey: '@shared', generation: 1, link }
  const client = createObserverDeliveryClient(
    { businessWorker: () => owner, waitForGenerationExit: () => new Promise<boolean>(() => {}) } as any,
    'daemon',
  )
  await expect(
    client.execute({ id: 's', nonce: 'c'.repeat(64) } as any, new AbortController().signal),
  ).rejects.toThrow('lost reply')
  expect(
    await client.execute({ id: 's', nonce: 'd'.repeat(64) } as any, new AbortController().signal),
  ).toEqual({ seq: 10 })
  expect(calls).toEqual([
    'observer.delivery.inspect',
    'observer.delivery',
    'observer.delivery.reconcile',
    'observer.delivery',
  ])
  await client.close()
})
it.each(['inspect', 'delivery'] as const)(
  'does not claim drain from a lost original %s before definitive process exit',
  async (stage) => {
    let exit!: (value: boolean) => void
    const processExit = new Promise<boolean>((resolve) => {
      exit = resolve
    })
    const link = {
      alive: true,
      command: async (method: string) => {
        if (stage !== 'inspect' && method === 'observer.delivery.inspect')
          return { incarnation: 'a'.repeat(64), sequence: 0 }
        link.alive = false
        throw Error('link lost')
      },
    }
    const owner = { workerKey: '@shared', generation: 1, link }
    const client = createObserverDeliveryClient(
      { businessWorker: () => owner, waitForGenerationExit: () => processExit } as never,
      'daemon',
    )
    let settled = false
    const work = client
      .execute({ id: 's', nonce: 'c'.repeat(64) } as never, new AbortController().signal)
      .catch(() => {
        settled = true
      })
    for (let n = 0; n < 8; n++) await Promise.resolve()
    expect(settled).toBe(false)
    exit(true)
    await work
    expect(settled).toBe(true)
    await client.close()
  },
)

it('shares one definitive exit future for a generation across delivery owners', async () => {
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcess
  const original = waitForWorkerExit(child)
  for (let index = 0; index < 20; index++) expect(waitForWorkerExit(child)).toBe(original)
  expect(child.listenerCount('exit')).toBe(1)
  child.emit('exit', 0)
  expect(await original).toBe(true)
  expect(child.listenerCount('exit')).toBe(0)
})

it('retains the owned delivery obligation when a captured exit proof resolves false', async () => {
  const owner = {
    workerKey: '@shared',
    generation: 1,
    link: {
      command: async (method: string) => {
        if (method === 'observer.delivery.inspect') return { incarnation: 'a'.repeat(64), sequence: 0 }
        throw Error('lost original reply')
      },
    },
  }
  const client = createObserverDeliveryClient(
    { businessWorker: () => owner, waitForGenerationExit: async () => false } as never,
    'daemon',
  )
  const work = client.executeOwned({ id: 's', nonce: 'c'.repeat(64) } as never, new AbortController().signal)
  void work.result.catch(() => undefined)
  let drained = false
  void work.drained.then(() => {
    drained = true
  })
  for (let n = 0; n < 16; n++) await Promise.resolve()
  expect(drained).toBe(false) // No live OS resource in this fixture; the unknown promise deliberately stays charged.
})

it('credits only the same original client unused write after its genuine failed inspect reply drains', async () => {
  const link = {
    command: async (_method: string, _input: unknown, options: { onReply?(): void }) => {
      options.onReply?.()
      throw Error('inspect refused')
    },
  }
  const owner = { generation: 1, link }
  const pool = { businessWorker: () => owner, waitForGenerationExit: async () => false }
  const first = createObserverDeliveryClient(pool as never, 'daemon'),
    foreign = createObserverDeliveryClient(pool as never, 'daemon')
  const work = first.executeOwned({ id: 's', nonce: 'a'.repeat(64) } as never, new AbortController().signal)
  expect(neverIssuedDeliveryWrite(first, work)).toBe(false)
  await expect(work.result).rejects.toThrow('inspect refused')
  await work.drained
  expect(neverIssuedDeliveryWrite(first, work)).toBe(true)
  expect(neverIssuedDeliveryWrite(foreign, work)).toBe(false)
  expect(neverIssuedDeliveryWrite({ ...first }, work)).toBe(false)
  expect(neverIssuedDeliveryWrite(first, { ...work })).toBe(false)
  await first.close()
  await foreign.close()
})
