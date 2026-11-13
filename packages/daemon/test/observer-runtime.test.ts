import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestHost } from '@agnes/host/testkit'
import type { ObserverGrant, ObserverProjectionRules } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { createSupervisorObserver } from '../src/supervisor/observer.js'
import { createObserverBackendClient } from '../src/supervisor/observer-backend-client.js'
import { observerLifecycle } from '../src/supervisor/observer-lifecycle.js'
import { observerPorts } from '../src/supervisor/observer-ports.js'

it('fences a real writer admission whose authenticated reply arrives after completed supervisor revocation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'observer-owner-'))
  const signal = new AbortController().signal
  const rules: ObserverProjectionRules = {
    rulesVersion: 'v1',
    schemaVersion: 1,
    canonicalizationVersion: 'jcs-utf8-lf-v1',
    accountingVersion: 'v1',
    classificationVersion: 'v1',
    timingVersion: 'v1',
    redactionVersion: 'v1',
    toolCategories: [],
  }
  let stream = '',
    release!: () => void,
    admitted!: () => void,
    starts = 0
  const waiting = new Promise<void>((resolve) => {
      admitted = resolve
    }),
    reply = new Promise<void>((resolve) => {
      release = resolve
    })
  const { host } = await createTestHost({
    dataDir: join(root, 'data'),
    workspaceRoot: root,
    disableSessionTitle: true,
    observer: {
      privateRoot: join(root, 'private-witness'),
      rules: () => rules,
      authorize: async () => ({
        actor: { id: 'owner', org: 'synthetic', role: 'owner', deptPath: [], attrs: {} },
        policy: {
          revision: 1,
          telemetryDisabled: false,
          destinations: [{ channel: 'usage', destinationId: 'synthetic' }],
        },
      }),
      continuity: {
        inspect: async () =>
          stream ? { state: 'continuous', continuityId: 'witness' } : { state: 'continuationRequired' },
        enroll: async (_id, value) => {
          stream = value
        },
        witness: async () => {},
      },
      integrityAt: async () => {
        throw Error('must use actual normalized source')
      },
      fenceRequests() {},
    },
  })
  let runtime: ReturnType<typeof createSupervisorObserver> | undefined
  try {
    const session = await host.createSession({ key: 's', cwd: root, skipBackgroundWriters: true })
    const credential = { kind: 'local' },
      context = { credential, signal }
    await host.observerCommand!('s', 'installRules', { rulesVersion: 'v1' }, context)
    const grant = (await host.observerCommand!(
      's',
      'activate',
      { channel: 'usage', destinationId: 'synthetic', expectedPolicyRevision: 1 },
      context,
    )) as ObserverGrant
    const remote = {
      observerCommand: async (
        operation: Parameters<NonNullable<typeof host.observerCommand>>[1],
        input: unknown,
        credential: unknown,
        signal: AbortSignal,
      ) => {
        const result = await host.observerCommand!('s', operation, input, { credential, signal })
        if (operation === 'admitRequest') {
          admitted()
          await reply
        }
        return result
      },
    }
    const link = {
      command: async (
        _method: string,
        params: {
          id?: string
          operation: Parameters<NonNullable<typeof host.observerBackend>>[1]
          input: unknown
        },
      ) => host.observerBackend!(params.id, params.operation, params.input, signal),
    }
    const pool = { acquireSharedWorker: async () => link, businessWorker: () => ({ generation: 1, link }) }
    const state = {
      lock: { owner: { generation: 'owner-generation' } },
      ownerHome: root,
      o: {
        config: { dataDir: join(root, 'data') },
        profile: { name: 'test' },
        profileDir: root,
        observerRequestAuthority: { current: () => grant, credential: async () => credential },
      },
    }
    runtime = createSupervisorObserver(state as never, pool as never, async () => remote as never)
    const pending = runtime.gate.admit('s', grant, signal, () => ++starts)
    await waiting
    const writer = observerPorts({
      authorize: async () => credential,
      session: async () => remote,
      fenceRequests: (id) => runtime!.gate.fence(id),
    })
    await writer.revoke('s', 'usage', 'synthetic', signal)
    expect(await session.scan({ type: 'x/observer/revoke', limit: 1 })).toHaveLength(1)
    release()
    await expect(pending).rejects.toThrow('observerRequestFenced')
    expect(starts).toBe(0)
  } finally {
    release?.()
    await runtime?.dispose()
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('bounds passive lifecycle work and closes with an uncooperative async exporter', async () => {
  let release!: () => void, entered!: () => void
  const ready = new Promise<void>((resolve) => {
    entered = resolve
  })
  const lifecycle = observerLifecycle({
    lifecycle: () => {
      entered()
      return new Promise<void>((resolve) => {
        release = resolve
      })
    },
  } as never)
  lifecycle.notify('daemon', 'start')
  await ready
  lifecycle.notify('worker', 'start')
  await lifecycle.close()
  release()
  const phases: string[] = []
  const readyToClose = observerLifecycle({
    lifecycle: (_kind: string, phase: string) => {
      phases.push(phase)
    },
  } as never)
  readyToClose.notify('daemon', 'stop')
  await readyToClose.close()
  expect(phases).toEqual(['stop'])
})

it('drops canceled snapshot replies and never closes an old lease through a replacement worker', async () => {
  const abort = new AbortController(),
    operations: string[] = []
  let release!: () => void,
    entered!: () => void,
    generation = 1
  const ready = new Promise<void>((resolve) => {
      entered = resolve
    }),
    held = new Promise<void>((resolve) => {
      release = resolve
    })
  const link = {
    command: async (_method: string, params: { operation?: string }) => {
      if (params.operation) operations.push(params.operation)
      if (params.operation === 'snapshot.open') {
        entered()
        await held
        return { supported: true, leaseId: 'lease' }
      }
      return {}
    },
  }
  const pool = {
    acquireSharedWorker: async () => {
      if (generation !== 1) throw Error('unexpected replacement acquisition')
      return link
    },
    businessWorker: () => ({ generation, link }),
  }
  const client = createObserverBackendClient(pool as never, new AbortController().signal)
  const opening = client.read.snapshot!('s', 1, abort.signal)
  const refused = expect(opening).rejects.toBeDefined()
  await ready
  abort.abort()
  release()
  await refused
  expect(operations).toContain('snapshot.close')
  const lease = await client.read.snapshot!('s', 1, new AbortController().signal)
  generation = 2
  await lease.close()
  expect(operations.filter((operation) => operation === 'snapshot.close')).toHaveLength(2)
  // Change owner in the microtask after the issuing RPC's final owner check, before
  // read.snapshot's awaiting continuation. The returned lease must never capture the new link.
  const routed: string[] = []
  let replyReady = false
  const original = {
    generation: 1,
    link: {
      command: async (_method: string, params: { operation: string }) => {
        routed.push(`old:${params.operation}`)
        if (params.operation === 'snapshot.open') {
          replyReady = true
          return { supported: true, leaseId: 'old' }
        }
        return {}
      },
    },
  }
  const replacement = {
    generation: 2,
    link: {
      command: async (_method: string, params: { operation: string }) => {
        routed.push(`new:${params.operation}`)
        throw Error('observerSnapshotUnavailable')
      },
    },
  }
  let current = original
  const racing = createObserverBackendClient(
    {
      acquireSharedWorker: async () => current.link,
      businessWorker: () => {
        if (replyReady) {
          replyReady = false
          queueMicrotask(() => {
            current = replacement
          })
        }
        return current
      },
    } as never,
    new AbortController().signal,
  )
  await expect(racing.read.snapshot!('s', 1, new AbortController().signal)).rejects.toThrow(
    'observerOwnerChanged',
  )
  expect(routed).toEqual(['old:snapshot.open', 'old:snapshot.close'])
})
