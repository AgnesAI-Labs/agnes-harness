import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { expect, it } from 'vitest'
import { createObserverDeliveryClient } from '../src/supervisor/observer-delivery-capabilities.js'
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
it('does not claim drain from a dead IPC link before the originally captured process exits', async () => {
  let exit!: (value: boolean) => void
  const processExit = new Promise<boolean>((resolve) => {
    exit = resolve
  })
  const link = {
    alive: true,
    command: async (method: string) => {
      if (method === 'observer.delivery.inspect') return { incarnation: 'a'.repeat(64), sequence: 0 }
      link.alive = false
      throw Error('link lost')
    },
  }
  const owner = { workerKey: '@shared', generation: 1, link }
  const client = createObserverDeliveryClient(
    { businessWorker: () => owner, waitForGenerationExit: () => processExit } as any,
    'daemon',
  )
  let settled = false
  const work = client
    .execute({ id: 's', nonce: 'c'.repeat(64) } as any, new AbortController().signal)
    .catch(() => {
      settled = true
    })
  for (let n = 0; n < 8; n++) await Promise.resolve()
  expect(settled).toBe(false)
  exit(true)
  await work
  expect(settled).toBe(true)
  await client.close()
})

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
