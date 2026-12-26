/// <reference lib="es2024.promise" />
import { MemoryJournal } from '@agnes/daemon-foundation/local/ports'
import { CommandQueue } from '@agnes/daemon-rpc/local/command-queue'
import { executeJournaledEffect } from '@agnes/daemon-rpc/local/methods/extensions'
import type { AdditiveServiceAdmission, ResolvedProfile } from '@agnes/host'
import { rpcError } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { workerClientServices, workerProfileServices } from '../src/supervisor/service-worker.js'

const target = { extension: 'plugin/0123456789abcdef', service: 'reports.read' }
const proof = {
  ...target,
  profile: 'default',
  packageId: '@fixture/reports',
  rowId: 'web:fixture-reports',
  bindingDigest: 'a'.repeat(64),
  integrity: `sha256-${'b'.repeat(64)}`,
  backendRows: ['ext:fixture/reports'],
}
const credential = { kind: 'local' }

it.each(['call', 'receipt'] as const)(
  'refuses a scoped %s if approval ends during worker acquisition',
  async (kind) => {
    const acquired = Promise.withResolvers<void>()
    const workerCommands: string[] = []
    const pool = {
      acquireSharedWorker: async () => {
        await acquired.promise
        return {
          command: async (method: string) => {
            workerCommands.push(method)
            return kind === 'call' ? { output: 'ready' } : { operationId: 'old', state: 'completed' }
          },
        }
      },
    }
    const runtime = workerProfileServices(pool as never)
    let approved = true
    const additive: AdditiveServiceAdmission = {
      proof,
      async revalidate() {
        if (!approved) throw rpcError('CAPABILITY_DENIED')
      },
    }
    const signal = new AbortController().signal
    const call =
      kind === 'call'
        ? runtime.callAdditive({ ...target, input: {} }, credential, signal, additive)
        : runtime.readAdditiveOperation({ ...target, operationId: 'old' }, credential, signal, additive)
    const denied = expect(call).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    approved = false
    acquired.resolve()
    await denied
    expect(workerCommands).toEqual([])
    if (kind === 'call')
      await expect(runtime.call({ ...target, input: {} }, credential)).resolves.toEqual({ output: 'ready' })
    else
      await expect(runtime.readOperation({ ...target, operationId: 'old' }, credential)).resolves.toEqual({
        operationId: 'old',
        state: 'completed',
      })
  },
)

it('preserves completed effect replay and abandons a denied queued effect before sending it to the worker', async () => {
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const queued = Promise.withResolvers<void>()
  const workerEffects: string[] = []
  const pool = {
    acquireSharedWorker: async () => ({
      alive: true,
      command: async (_method: string, params: { call: { commandId: string } }) => {
        const id = params.call.commandId
        workerEffects.push(id)
        if (id === 'active') {
          entered.resolve()
          await finish.promise
        }
        return { output: id }
      },
    }),
  }
  const worker = workerClientServices(pool as never, () => ({ name: 'default' }) as ResolvedProfile)
  const journal = new MemoryJournal(() => 0)
  const commandQueue = new CommandQueue(undefined, (depth) => {
    if (depth === 2) queued.resolve()
  })
  let approved = true
  const additive: AdditiveServiceAdmission = {
    proof,
    async revalidate() {
      if (!approved) throw rpcError('CAPABILITY_DENIED')
    },
  }
  const signal = new AbortController().signal
  const invoke = (commandId: string) =>
    executeJournaledEffect({
      commandQueue,
      journal,
      params: { ...target, sessionId: 'session', commandId, input: {} },
      credential,
      signal,
      serviceId: 'report',
      identity: { principalId: 'person', clientId: 'workbench', sessionId: 'scope:session', commandId },
      bindingKind: 'client-module.effect',
      callService: (params, principal, cancel, admission) =>
        worker.callAdditiveService(params, principal, cancel, admission, additive),
    })
  try {
    const running = invoke('active')
    await entered.promise
    const denied = expect(invoke('queued')).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    await queued.promise
    approved = false
    finish.resolve()
    await expect(running).resolves.toEqual({ output: 'active' })
    await denied
    await expect(invoke('active')).resolves.toEqual({ output: 'active' })
    expect(workerEffects).toEqual(['active'])
    approved = true
    await expect(invoke('queued')).resolves.toEqual({ output: 'queued' })
    expect(workerEffects).toEqual(['active', 'queued'])
  } finally {
    finish.resolve()
    await commandQueue.close()
  }
})
