import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BASE_SEAM_PROVIDERS } from '@agnes/base'
import { fakeSeamInit } from '@agnes/base/testkit'
import {
  checkServiceDef,
  type PersistenceMetadataNamespace,
  type ProfileManagedInit,
  type ServiceDef,
} from '@agnes/extension-api'
import * as sdk from '@agnes/sdk'
import { createOwnedStore } from '@agnes/sdk/owned-store'
import { describe, expect, it, vi } from 'vitest'
import {
  attachmentSnapshots,
  BatchEngine,
  BatchService,
  batchPlugin,
  createBatchPlugin,
  type Input,
  type Json,
  Repository,
  startManagedBatch,
} from '../src/index.js'
import { startProfileBatch } from '../src/runtime.js'
import { FakeExecutor, id, inputs, spec, testStore } from './fakes.js'

const unused = () => {
  throw new Error('unused')
}
const skippedInput: Input = {
  name: 'synthetic.unsupported',
  digest: '0'.repeat(64),
  size: 0,
  skip: 'unsupported_type',
}
const batchId = (ordinal: number) => `b${ordinal.toString(16).padStart(12, '0')}`

describe('batch plugin connector', () => {
  it('captures two real inputs and lets a recovered driver settle the immutable snapshots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agh-batch-plugin-unit-'))
    const database = new DatabaseSync(':memory:')
    let cleanup: (() => Promise<unknown>) | undefined
    try {
      const root = await realpath(dir)
      await mkdir(join(root, 'inputs'))
      await writeFile(join(root, 'inputs/a.txt'), 'alpha')
      await writeFile(join(root, 'inputs/b.txt'), 'beta')
      const namespaces = new Map<string, PersistenceMetadataNamespace>()
      const getNamespace = (name: string): PersistenceMetadataNamespace => {
        const existing = namespaces.get(name)
        if (existing) return existing
        let values = new Map<string, unknown>()
        const namespace: PersistenceMetadataNamespace = {
          get: (key) => structuredClone(values.get(key)),
          set: (key, value) => {
            values.set(key, structuredClone(value))
          },
          delete: (key) => {
            values.delete(key)
          },
          entries: () => [...values].map(([key, value]) => ({ key, value: structuredClone(value) })),
          transaction(work) {
            const before = structuredClone(values)
            try {
              return work()
            } catch (e) {
              values = before
              throw e
            }
          },
        }
        namespaces.set(name, namespace)
        return namespace
      }
      const init = fakeSeamInit()
      init.adapters.storage.namespace = getNamespace
      const seam = await BASE_SEAM_PROVIDERS.artifacts.create(init, init.signal)
      const store = createOwnedStore(database, 'profile:synthetic/batch'),
        executor = new FakeExecutor()
      const artifacts = attachmentSnapshots(
        seam.attachments,
        async ({ batch, name }) => ({ sessionKey: `child:${batch}:${name}`, lane: 'main' }),
        init.signal,
      )
      executor.reply = (request) => ({
        state: 'completed',
        charged: 0.1,
        inputRead: true,
        text: String(request.input.size),
      })
      const binding = {
        workspaceRoot: root,
        engine: new BatchEngine(new Repository(store), executor),
        artifacts,
        signal: new AbortController().signal,
      }
      const service = new BatchService(binding)
      await service.start({ id, dir: 'inputs', spec })
      await expect(service.start({ id, dir: 'inputs', spec })).resolves.toMatchObject({
        id,
        status: 'running',
      })
      expect((await seam.attachments!.pendingRoots()).roots).toHaveLength(2)
      await expect(
        artifacts.put(new TextEncoder().encode('wrong original'), {
          batch: id,
          digest: '0'.repeat(64),
          name: 'bad.txt',
        }),
      ).rejects.toMatchObject({ code: 'E_BATCH_ATTACHMENT_RECEIPT' })
      expect((await seam.attachments!.pendingRoots()).roots).toHaveLength(2)
      await writeFile(join(root, 'inputs/a.txt'), 'changed after snapshot')
      const captured = await binding.engine.repo.page(id)
      expect(new TextDecoder().decode(await seam.get(captured[0]!.input.artifact!))).toBe('alpha')
      const first = captured[0]!.input
      expect(
        await seam.attachments!.authorize(
          { sessionKey: 'other-child', lane: 'main' },
          { id: first.receipt!.id, artifact: first.artifact! },
          init.signal,
        ),
      ).toBe(false)
      expect((await seam.attachments!.pendingRoots()).roots).toHaveLength(2)
      const lifetime = new AbortController()
      let shutdown:
        | Parameters<import('@agnes/extension-api').ManagedServiceRuntime['onShutdown']>[0]
        | undefined
      const managed = await startManagedBatch(
        {
          instanceId: 'batch:synthetic',
          incarnation: 'incarnation:1',
          scopeId: 'profile:synthetic',
          listeners: {},
          store,
          signal: lifetime.signal,
          onShutdown(fn) {
            shutdown = fn
          },
          async ready(info) {
            expect(shutdown).toBeTypeOf('function')
            expect(info).toEqual({ apiVersion: '1.0.0', listeners: [] })
          },
        },
        { workspaceRoot: root, artifacts, executor },
      )
      cleanup = () => managed.stop('exit', AbortSignal.timeout(100))
      const recovered = managed.service
      executor.loseReply = true
      await expect(managed.tick()).rejects.toThrow('lost response')
      await managed.tick()
      expect(await recovered.status(id)).toMatchObject({ status: 'completed', spent: 0.2 })
      expect((await recovered.results(id)).items.map((item) => item.output)).toEqual([
        { text: '5' },
        { text: '4' },
      ])
      await managed.tick()
      expect(executor.executions).toBe(2)
      await symlink(join(root, 'inputs/a.txt'), join(root, 'inputs/z.txt'))
      await expect(service.start({ id: 'b000000000001', dir: 'inputs', spec })).rejects.toMatchObject({
        code: 'E_BATCH_SYMLINK',
      })
      expect((await seam.attachments!.pendingRoots()).roots).toHaveLength(2)
      lifetime.abort('disable')
      await expect(shutdown!('disable', new AbortController().signal)).resolves.toEqual({ state: 'settled' })
      await expect(recovered.start({ id, dir: 'inputs', spec })).rejects.toBe('disable')
    } finally {
      await cleanup?.()
      database.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('advances more than one manifest page even when an earlier tick rejects', async () => {
    const database = new DatabaseSync(':memory:')
    try {
      const store = createOwnedStore(database, 'profile:pagination/batch')
      const executor = new FakeExecutor()
      const engine = new BatchEngine(new Repository(store), executor)
      for (let ordinal = 0; ordinal < 101; ordinal++) {
        const batch = batchId(ordinal)
        await engine.begin(batch, spec, [
          {
            ...inputs[0]!,
            receipt: { id: `receipt:${batch}`, scope: { sessionKey: batch, lane: 'main' } },
          },
        ])
      }
      const service = new BatchService({
        engine,
        workspaceRoot: '/',
        signal: new AbortController().signal,
        artifacts: {
          async put() {
            throw new Error('unused')
          },
        },
      })
      executor.loseReply = true
      await expect(service.tick()).rejects.toThrow('lost response')
      expect(await service.status(batchId(100))).toMatchObject({ status: 'completed', successes: 1 })
      expect(executor.executions).toBe(101)
      await service.tick()
      expect(await service.status(batchId(0))).toMatchObject({ status: 'completed', successes: 1 })
      expect(executor.executions).toBe(101)
    } finally {
      database.close()
    }
  })
  it('leaves a refused publication pending while publishing later batches', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'agh-batch-publication-')))
    const engine = new BatchEngine(new Repository(testStore()), new FakeExecutor())
    const service = new BatchService({
      engine,
      workspaceRoot: root,
      signal: new AbortController().signal,
      artifacts: { put: unused },
    })
    try {
      await mkdir(join(root, 'blocked'))
      await writeFile(join(root, 'blocked/batch.json'), '{}')
      await engine.begin(batchId(0), { ...spec, out: 'blocked' }, [skippedInput])
      await engine.begin(batchId(1), { ...spec, out: 'ready' }, [skippedInput])
      await expect(service.tick()).rejects.toMatchObject({ code: 'E_BATCH_EXPORT_EXISTS' })
      expect(await readFile(join(root, 'blocked/batch.json'), 'utf8')).toBe('{}')
      expect(await service.status(batchId(1))).toMatchObject({ status: 'completed' })
      expect(JSON.parse(await readFile(join(root, 'ready/progress.json'), 'utf8'))).toMatchObject({
        id: batchId(1),
      })
      await expect(service.tick()).rejects.toMatchObject({ code: 'E_BATCH_EXPORT_EXISTS' })
      await rm(join(root, 'blocked'), { recursive: true })
      await service.tick()
      expect(JSON.parse(await readFile(join(root, 'blocked/progress.json'), 'utf8'))).toMatchObject({
        id: batchId(0),
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it('stops advancing independent batches when the driver aborts', async () => {
    const controller = new AbortController()
    const executor = new FakeExecutor()
    const engine = new BatchEngine(new Repository(testStore()), executor)
    const service = new BatchService({
      engine,
      workspaceRoot: '/',
      signal: controller.signal,
      artifacts: { put: unused },
    })
    const reason = new Error('driver stopped')
    executor.loseReply = true
    executor.reply = () => {
      controller.abort(reason)
      return { state: 'running' }
    }
    await engine.begin(batchId(0), spec, inputs)
    await engine.begin(batchId(1), spec, inputs)
    await expect(service.tick()).rejects.toBe(reason)
    expect(await service.status(batchId(1))).toMatchObject({ status: 'running', next: 1 })
    expect(executor.executions).toBe(1)
  })
  it('skips unchanged profile history and rediscovers work after writes and reopening SQLite', async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'agh-batch-idle-')))
    const workspaceRoot = join(dir, 'workspace')
    const ownedArea = join(dir, 'owned')
    const metadata = new Map<string, Json>()
    const config = { workspaceRoot, ownedArea, socketPath: join(dir, 'unused.sock') }
    const scanned = vi.fn()
    let afterDiscovery: (() => Promise<unknown>) | undefined
    const client = vi.spyOn(sdk, 'createClient').mockReturnValue({
      initialize: async () => {},
      close: async () => {},
    } as unknown as sdk.NodeClient)
    const factory = vi.spyOn(sdk, 'createOwnedStore').mockImplementation((...args) => {
      const store = createOwnedStore(...args)
      const scan = store.scan
      store.scan = async (input) => {
        scanned(input)
        const page = await scan(input)
        if (!page.nextCursor) await afterDiscovery?.()
        return page
      }
      return store
    })
    let stop: Parameters<ProfileManagedInit['onShutdown']>[0] | undefined
    const start = () =>
      startProfileBatch({
        config,
        signal: new AbortController().signal,
        listeners: {},
        assertCurrent() {},
        ready() {},
        onShutdown(handler) {
          stop = handler
        },
        store: {
          get: (key) => metadata.get(key),
          set: (key, value) => void metadata.set(key, value),
          delete: unused,
          scan: unused,
          transaction: (work) => work(),
        },
        get wakes() {
          return unused()
        },
        get sessions() {
          return unused()
        },
        get channels() {
          return unused()
        },
        get models() {
          return unused()
        },
      })
    let other: DatabaseSync | undefined
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await mkdir(join(workspaceRoot, 'inputs'), { recursive: true })
      await writeFile(join(workspaceRoot, 'inputs/a.unsupported'), 'synthetic')
      let service = await start()
      other = new DatabaseSync(join(ownedArea, String(metadata.get('batch-owner')), 'batch.sqlite'))
      const externalExecutor = new FakeExecutor()
      const external = new BatchEngine(new Repository(createOwnedStore(other, 'batch')), externalExecutor)
      for (let ordinal = 0; ordinal < 101; ordinal++) {
        const history = batchId(ordinal)
        await external.begin(history, spec, [skippedInput])
        await external.tick(history)
      }
      await service.tick()
      expect(scanned).toHaveBeenCalledTimes(2)
      for (let tick = 0; tick < 3; tick++) await service.tick()
      expect(scanned).toHaveBeenCalledTimes(2)

      const local = batchId(101)
      await service.start({ id: local, dir: 'inputs', spec })
      await service.tick()
      expect(await service.status(local)).toMatchObject({ status: 'completed', skipped: 1 })
      await service.tick()
      scanned.mockClear()
      await service.tick()
      expect(scanned).not.toHaveBeenCalled()

      const pending = batchId(102)
      const output = join(workspaceRoot, 'external')
      await mkdir(output)
      await writeFile(join(output, 'batch.json'), '{}')
      await external.begin(pending, { ...spec, out: 'external' }, [skippedInput])
      await external.tick(pending)
      await expect(service.tick()).rejects.toMatchObject({ code: 'E_BATCH_EXPORT_EXISTS' })
      scanned.mockClear()
      await expect(service.tick()).rejects.toMatchObject({ code: 'E_BATCH_EXPORT_EXISTS' })
      expect(scanned).toHaveBeenCalledTimes(2)
      await rm(output, { recursive: true })
      await service.tick()
      expect(JSON.parse(await readFile(join(output, 'progress.json'), 'utf8'))).toMatchObject({
        id: pending,
      })
      await service.tick()
      scanned.mockClear()
      await service.tick()
      expect(scanned).not.toHaveBeenCalled()

      await expect(stop?.('exit')).resolves.toEqual({ state: 'settled' })
      stop = undefined
      expect(scanned).toHaveBeenCalledTimes(2)
      service = await start()
      scanned.mockClear()
      await service.tick()
      expect(scanned).toHaveBeenCalledTimes(2)
      await service.tick()
      expect(scanned).toHaveBeenCalledTimes(2)

      // A commit after the last page was read must not make the older discovery reusable.
      const late = batchId(103)
      const trigger = batchId(104)
      await external.begin(trigger, spec, [skippedInput])
      await external.tick(trigger)
      afterDiscovery = () => external.begin(late, spec, [skippedInput])
      await service.tick()
      afterDiscovery = undefined
      expect(await service.status(late)).toMatchObject({ status: 'running' })
      await service.tick()
      expect(await service.status(late)).toMatchObject({ status: 'completed' })

      const interrupted = batchId(105)
      await external.begin(interrupted, { ...spec, itemTimeoutMs: 60_000 }, inputs.slice(0, 1))
      externalExecutor.loseReply = true
      await expect(external.tick(interrupted)).rejects.toThrow('lost response')
      await service.tick()
      expect(await service.status(interrupted)).toMatchObject({ status: 'unknown', reserved: 1 })
      scanned.mockClear()
      await service.tick()
      expect(scanned).toHaveBeenCalledTimes(2)
      expect(await service.status(interrupted)).toMatchObject({ status: 'unknown', reserved: 1 })
    } finally {
      await stop?.('exit')
      other?.close()
      factory.mockRestore()
      client.mockRestore()
      vi.useRealTimers()
      await rm(dir, { recursive: true, force: true })
    }
  })
  it.each([false, true])(
    'settles disable billing or preserves unknown at deadline (hung=%s)',
    async (hung) => {
      const store = testStore(),
        executor = new FakeExecutor()
      executor.reply = () => ({ state: 'running', charged: 0.2 })
      const engine = new BatchEngine(new Repository(store), executor)
      await engine.begin(id, spec, inputs)
      await engine.tick(id)
      let shutdown!: Parameters<import('@agnes/extension-api').ManagedServiceRuntime['onShutdown']>[0]
      const managed = await startManagedBatch(
        {
          instanceId: 'batch:test',
          incarnation: 'one',
          scopeId: 'profile:test',
          listeners: {},
          store,
          signal: new AbortController().signal,
          onShutdown(fn) {
            shutdown = fn
          },
          async ready() {},
        },
        {
          executor,
          workspaceRoot: '/',
          artifacts: {
            async put() {
              throw new Error('unused')
            },
          },
        },
      )
      const deadline = new AbortController()
      if (hung) executor.cancel = async () => new Promise(() => {})
      const stopped = shutdown('disable', deadline.signal)
      if (hung) deadline.abort()
      await expect(stopped).resolves.toEqual({ state: hung ? 'unknown' : 'settled' })
      await expect(managed.service.start({ id, dir: '.', spec })).rejects.toMatchObject({
        code: 'E_BATCH_STOPPING',
      })
      expect(await engine.repo.status(id)).toMatchObject({
        spent: 0.4,
        reserved: hung ? 1.6 : 0,
        ...(hung ? {} : { status: 'cancelled' }),
      })
    },
  )
  it('registers valid query/effect definitions, cleans up partial registration, and installs the public-session managed connector', () => {
    const active = new Map<string, ServiceDef>()
    const plugin = createBatchPlugin(async () => {
      throw new Error('no invocation')
    })
    const dispose = plugin.apply({
      services: {
        register(def) {
          expect(checkServiceDef(def)).toEqual({ ok: true })
          active.set(def.name, def)
          return () => {
            active.delete(def.name)
          }
        },
      },
    })
    expect(active.get('batch.start')?.kind).toBe('effect')
    expect(active.get('batch.status')?.kind).toBe('query')
    dispose()
    expect(active.size).toBe(0)
    expect(() =>
      plugin.apply({
        services: {
          register(def) {
            if (def.name === 'batch.results') throw new Error('registration refused')
            active.set(def.name, def)
            return () => {
              active.delete(def.name)
            }
          },
        },
      }),
    ).toThrow('registration refused')
    expect(active.size).toBe(0)
    let managedId = ''
    const installed = batchPlugin.apply({
      services: {
        register: (def) => {
          active.set(def.name, def)
          return () => {
            active.delete(def.name)
          }
        },
      },
      profileRuntime: {
        async connectProducer() {
          throw new Error('no producer grant')
        },
        register(definition) {
          managedId = definition.id
          return {
            async get() {
              throw new Error('not invoked')
            },
          }
        },
        streams: {
          register() {
            throw new Error('no streams')
          },
        },
      },
    })
    expect(managedId).toBe('batchWorker')
    expect(active.has('batch.start')).toBe(true)
    installed()
    expect(() =>
      attachmentSnapshots(
        undefined,
        async () => ({ sessionKey: 's', lane: 'main' }),
        new AbortController().signal,
      ),
    ).toThrow('E_BATCH_ATTACHMENT_STORE_REQUIRED')
  })
})
