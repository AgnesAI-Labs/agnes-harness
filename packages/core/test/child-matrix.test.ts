import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { requireChildControl } from '@agnes/core-child-control/child/store'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { CoreError } from '@agnes/core-common/types'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { MemorySession, ToolDef, ToolMeta } from '@agnes/extension-api'
import type { ModelRecord } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { appendChildCost } from '../src/child/child-cost-summary.js'
import { KernelChildren } from '../src/child/factory.js'
import { toolMemoryPort } from '../src/execution/turn/memory-approval.js'
import { Kernel } from '../src/kernel.js'
import { mintFrom } from '../src/request/mint.js'
import { toProviderRequest } from '../src/request/to-provider.js'
import { noopHooks } from '../src/step/session.js'
import { requestTimeout } from '../src/step/time-limit.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, sent, sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import {
  actor,
  noTimers,
  shellTool,
  testFsOps,
  testWorkspaceInvocation,
  writeTool,
} from './helpers/open-session.js'

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const model = (): ModelRecord => ({
  id: 'm1',
  name: 'm1',
  api: 'openai-completions',
  route: 'default',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192,
  maxTokens: 128,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
})

function kernel(over: Partial<Parameters<typeof Kernel.create>[0]> = {}) {
  const provider = fakeProvider([textTurn('root'), textTurn('child')])
  Object.assign(provider, { models: () => [model()] })
  return Kernel.create({
    loops: defaultLoops(),
    storage: new MemoryStorage(),
    seams: fakeSeams(),
    provider,
    contract: { contract_id: null, parser_version: '1' },
    preset: { ...presetDefaults(), treeBudgetCredits: 10, generationLimit: 2, maxFanOut: 4 },
    fsOps: testFsOps(),
    netFetch: async () => new Response(''),
    logger,
    timers: noTimers,
    clock: () => 1_757_203_200_000,
    ...over,
  })
}

const sessionOpts = { actor, resolvedProfileHash: 'h1', cwd: '/w', writerRunId: 'r1' }

describe('tree budget on the live inference path', () => {
  it('binds the catalogue maxTokens into the permit and refuses a second 8-of-10 spend', async () => {
    const storage = new MemoryStorage()
    const expensiveTool = [
      sent(),
      {
        type: 'toolcall_end' as const,
        call: { toolUseId: '', name: 'delegate', args: {}, ordinal: 0 },
        via: 'native' as const,
      },
      {
        type: 'usage' as const,
        tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
        credits: 8,
        creditSource: 'estimated' as const,
      },
      { type: 'done' as const, reason: 'toolUse' as const },
    ]
    const provider = fakeProvider([expensiveTool, textTurn('after')])
    Object.assign(provider, { models: () => [model()] })
    const seams = fakeSeams({
      billing: { projected: async () => ({ credits: 8, creditSource: 'estimated' }) },
    })
    const k = kernel({
      storage,
      provider,
      seams,
    })
    let childError: unknown
    const box: { parent?: Awaited<ReturnType<Kernel['session']>> } = {}
    k.tools.add(
      {
        name: 'delegate',
        description: 'delegate',
        parameters: Type.Object({}),
        meta: {
          isReadOnly: false,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: true,
          replay: 'never',
          costHint: undefined,
          deferLoading: undefined,
          requiresApproval: undefined,
        },
        execute: async () => {
          const parent = box.parent
          if (!parent) return { content: [{ type: 'text', text: 'missing parent' }], isError: true }
          const child = await parent.d.children.create({
            parent: parent.key,
            cwd: '/w',
            input: 'more',
          })
          await child.run('more').catch((error: unknown) => {
            childError = error
          })
          return { content: [{ type: 'text', text: 'delegated' }] }
        },
      } as never,
      { source: 't', trust: 'builtin' },
    )
    const parent = await k.session('parent', {
      ...sessionOpts,
      workspaceInvocation: testWorkspaceInvocation(testFsOps(), seams),
    })
    box.parent = parent
    await parent.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
    await parent.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(provider.requests.some((req) => req.sampling?.maxTokens === 128)).toBe(true)
    expect(childError).toBeInstanceOf(CoreError)
    await k.close()
  })

  it('uses an independent tree budget handle for compaction', () => {
    const src = readFileSync(
      fileURLToPath(new URL('../src/execution/turn/compaction-summary.ts', import.meta.url)),
      'utf8',
    )
    expect(src.includes('reserveTreeBudgetHandle(')).toBe(true)
  })

  it('maps maxTokens onto the provider wire body', () => {
    const wire = toProviderRequest(
      mintFrom({
        kind: 'turn',
        model: { slot: 'primary', route: 'default', model: 'm1' },
        contractId: null,
        sections: [{ id: 's', order: 0, text: 'hi', source: 'test' }],
        messages: [{ role: 'user', seq: 1 as never, content: [{ type: 'text', text: 'q' }] }],
        tools: [],
        nonce: '0123456789abcdef0123456789abcdef',
        maxTokens: 128,
      }),
      { sessionKey: 'k', derivedHash: 'a'.repeat(64) },
    )
    expect(wire.sampling?.maxTokens).toBe(128)
  })
})

describe('reservation crash windows', () => {
  it('recovers an identical reservation identity without double holding and rejects rebinding', async () => {
    const storage = new MemoryStorage()
    await storage.ensureRootScope('root', 10_000_000n)
    const request = {
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 2_000_000n,
      effectId: 'effect-idempotent',
      requestHash: 'a'.repeat(64),
      writerGeneration: 1,
    }
    const [first, concurrent] = await Promise.all([storage.reserve(request), storage.reserve(request)])
    const sequential = await storage.reserve(request)
    expect(first).toMatchObject({ ok: true, existing: false, status: 'held' })
    expect(concurrent).toMatchObject({ ok: true, existing: true, status: 'held' })
    expect(sequential).toMatchObject({ ok: true, existing: true, status: 'held' })
    if (!first.ok || !concurrent.ok || !sequential.ok) return
    expect(concurrent.permitId).toBe(first.permitId)
    expect(sequential.permitId).toBe(first.permitId)
    expect((await storage.projectTree('root'))?.heldMicro).toBe(2_000_000n)
    await expect(
      storage.lookupReservationByIdentity('root', request.effectId, request.requestHash),
    ).resolves.toMatchObject({ permitId: first.permitId, status: 'held' })

    for (const conflict of [
      { ...request, requestHash: 'b'.repeat(64) },
      { ...request, qMicro: 3_000_000n },
      { ...request, scopeIds: ['root:other'] },
      { ...request, writerGeneration: 2 },
    ])
      await expect(storage.reserve(conflict)).resolves.toMatchObject({ ok: false, reason: 'invalid' })

    await storage.settleOrigin({
      permitId: first.permitId,
      originSessionKey: 's',
      originCostSeq: 1,
      actualMicro: null,
      complete: false,
      creditSource: 'unknown',
    })
    await expect(storage.reserve(request)).resolves.toMatchObject({
      ok: true,
      existing: true,
      status: 'unknown',
      permitId: first.permitId,
    })
  })

  it('releases an unused hold and keeps unknown spend from freeing the cap', async () => {
    const storage = new MemoryStorage()
    await storage.ensureRootScope('root', 10_000_000n)
    const first = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 8_000_000n,
      effectId: 'a',
      requestHash: 'default/m1/128',
      writerGeneration: 1,
    })
    expect(first.ok).toBe(true)
    if (!first.ok) return
    await storage.releaseReservation(first.permitId)
    const again = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 8_000_000n,
      effectId: 'b',
      requestHash: 'default/m1/128',
      writerGeneration: 1,
    })
    expect(again.ok).toBe(true)
    if (!again.ok) return
    await storage.settleOrigin({
      permitId: again.permitId,
      originSessionKey: 's',
      originCostSeq: 9,
      actualMicro: null,
      complete: false,
      creditSource: 'unknown',
    })
    const blocked = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 3_000_000n,
      effectId: 'c',
      requestHash: 'default/m1/128',
      writerGeneration: 1,
    })
    expect(blocked).toMatchObject({ ok: false, reason: 'cap' })
    expect((await storage.projectTree('root'))?.unknownHeld).toBe(true)
    await expect(
      storage.settleOrigin({
        permitId: again.permitId,
        originSessionKey: 's',
        originCostSeq: 9,
        actualMicro: 1_000_000n,
        complete: true,
        creditSource: 'estimated',
      }),
    ).rejects.toThrow('cost origin conflicts')
  })

  it('rejects a stale writer generation', async () => {
    const storage = new MemoryStorage()
    await storage.ensureRootScope('root', 10_000_000n)
    await storage.bumpWriterGeneration('root')
    await storage.bumpWriterGeneration('root')
    const stale = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 1n,
      effectId: 'old',
      requestHash: 'h',
      writerGeneration: 1,
    })
    expect(stale).toMatchObject({ ok: false, reason: 'invalid' })
    const live = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 1n,
      effectId: 'new',
      requestHash: 'h',
      writerGeneration: 3,
    })
    expect(live.ok).toBe(true)
    await expect(
      storage.reserve({
        rootTaskId: 'root',
        scopeIds: ['root:root'],
        qMicro: 1n,
        effectId: 'future',
        requestHash: 'h',
        writerGeneration: 4,
      }),
    ).resolves.toMatchObject({ ok: false, reason: 'invalid' })
  })

  it('binds a cost origin to exactly one permit and leaves a colliding hold untouched', async () => {
    const storage = new MemoryStorage()
    await storage.ensureRootScope('root', 10_000_000n)
    const first = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 2_000_000n,
      effectId: 'first',
      requestHash: 'a'.repeat(64),
      writerGeneration: 1,
    })
    const second = await storage.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: 3_000_000n,
      effectId: 'second',
      requestHash: 'b'.repeat(64),
      writerGeneration: 1,
    })
    if (!first.ok || !second.ok) throw new Error('expected reservations')
    const origin = { originSessionKey: 's', originCostSeq: 44 }
    await storage.settleOrigin({
      permitId: first.permitId,
      writerGeneration: 1,
      ...origin,
      actualMicro: 1_000_000n,
      complete: true,
      creditSource: 'estimated',
    })
    await expect(
      storage.settleOrigin({
        permitId: second.permitId,
        writerGeneration: 1,
        ...origin,
        actualMicro: 1_000_000n,
        complete: true,
        creditSource: 'estimated',
      }),
    ).rejects.toThrow('cost origin conflicts')
    await expect(storage.peekReservation(second.permitId)).resolves.toMatchObject({ status: 'held' })
    await expect(storage.projectTree('root')).resolves.toMatchObject({
      settledMicro: 1_000_000n,
      heldMicro: 3_000_000n,
    })
  })
})

describe('recovery descriptor and close reasons', () => {
  it('cancels a live child and its durable admission when the parent deadline expires', async () => {
    const storage = new MemoryStorage()
    let started!: () => void
    const entered = new Promise<void>((resolve) => {
      started = resolve
    })
    const provider = fakeProvider([])
    provider.models = () => [model()]
    provider.infer = async function* (req, { signal }) {
      yield sentFor(req)
      started()
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    const k = kernel({ storage, provider })
    try {
      const parent = await k.session('parent', sessionOpts)
      await parent.enqueue('next-turn', {
        actor,
        content: [{ type: 'text', text: 'go' }],
        hardTimeLimit: true,
        timeLimitMs: 1000,
      })
      await parent.acceptInput()
      const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'work' })
      const running = child.run('work')
      await entered
      const list = storage.listByParent.bind(storage)
      storage.listByParent = async (key) => {
        if (key === child.key) await new Promise((r) => setTimeout(r, 60))
        return list(key)
      }
      const stopped = expect(running).rejects.toThrow('child turn ended aborted')
      await requestTimeout(parent)
      await stopped
      const childRows = await storage.scan(child.key, { limit: 1000 })
      const { CORE_CHECKS } = await import('../../core-ledger/src/invariants/core-checks.js')
      const { initialState } = await import('../../core-ledger/src/reduce/state.js')
      const violations = CORE_CHECKS.find((c) => c.id === 'aborted-after-cancel')!.check(
        childRows,
        initialState(),
      )
      expect(violations).toEqual([])
      expect((await storage.lookupByKey(child.key))?.state).toBe('cancelled')
      expect(parent.op()?.control).toMatchObject({
        status: 'cancel_requested',
        by: { id: 'core:turn-deadline' },
      })
    } finally {
      await k.close()
    }
  })

  it('refuses unattended approval on a legacy reservation without policy evidence', async () => {
    const k = kernel()
    try {
      const parent = await k.session('parent', sessionOpts)
      const { childFirstInputActor } = await import('../src/step/opening-input.js')
      expect(
        (await childFirstInputActor(parent, parent, { boundarySeq: parent.lastSeq })).attrs,
      ).toMatchObject({
        interaction: 'unattended',
        unattendedApproval: 'refuse',
      })
    } finally {
      await k.close()
    }
  })
  it.each([false, true])(
    'keeps unattended refusal on a deferred reservation after the parent turn ends (cold factory %s)',
    async (cold) => {
      const storage = new MemoryStorage()
      const provider = fakeProvider([textTurn('done')])
      Object.assign(provider, { models: () => [model()] })
      const k = kernel({ storage, provider })
      try {
        const parent = await k.session('parent', sessionOpts)
        await parent.enqueue('next-turn', {
          actor: { ...actor, attrs: { interaction: 'unattended', unattendedApproval: 'refuse' } },
          content: [{ type: 'text', text: 'delegate' }],
        })
        await parent.acceptInput()
        const options = { parent: parent.key, cwd: '/w', input: 'deferred', start: false }
        const ensure = storage.ensureRootScope.bind(storage)
        let release!: () => void
        let enter!: () => void
        const waiting = new Promise<void>((resolve) => {
          enter = resolve
        })
        storage.ensureRootScope = async (...args) => {
          enter()
          await new Promise<void>((resolve) => {
            release = resolve
          })
          return ensure(...args)
        }
        const creating = parent.d.children.create(options)
        await waiting
        await parent.endTurn('completed')
        storage.ensureRootScope = ensure
        release()
        const deferred = await creating
        const handle = cold ? await new KernelChildren(k, () => parent).create(options) : deferred
        expect(handle.key).toBe(deferred.key)
        await handle.run('deferred')
        const rows = await storage.scan(deferred.key, { type: 'user/message', limit: 100 })
        expect(rows.find((row) => JSON.stringify(row.data).includes('deferred'))?.actor?.attrs).toMatchObject(
          {
            interaction: 'unattended',
            unattendedApproval: 'refuse',
          },
        )
      } finally {
        await k.close()
      }
    },
  )

  it('keeps the original cwd on the durable record and does not cancel spawn on dispose', async () => {
    const storage = new MemoryStorage()
    const k = kernel({ storage })
    const parent = await k.session('parent', sessionOpts)
    const child = await parent.d.children.createWithKind?.('spawn', {
      parent: parent.key,
      cwd: '/child-cwd',
      input: 'async',
    })
    if (!child) throw new Error('expected spawn handle')
    expect((await storage.lookupByKey(child.key))?.cwd).toBe('/child-cwd')
    await child.close()
    expect((await storage.lookupByKey(child.key))?.state).toBe('recovery_pending')
    expect((await storage.lookupByKey(child.key))?.cwd).toBe('/child-cwd')
    await k.close()
  })

  it('explicit cancel marks the durable record cancelled', async () => {
    const storage = new MemoryStorage()
    const k = kernel({ storage })
    const parent = await k.session('parent', sessionOpts)
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'x' })
    await child.cancel?.()
    expect((await storage.lookupByKey(child.key))?.state).toBe('cancelled')
    expect(await new KernelChildren(k, () => parent).humanControlState(child.key)).toMatchObject({
      status: 'cancelled',
      controls: { stop: false, continue: false },
      totalTokens: 0,
      durationMs: 0,
    })
    await k.close()
  })

  it.each([false, true])(
    'keeps repeated creationId and runtime-owned child controls (grandchild=%s)',
    async (grandchild) => {
      const storage = new MemoryStorage()
      const k = kernel({ storage })
      const parent = await k.session('parent', sessionOpts)
      await storage.ensureRootScope('root', 10_000_000n)
      const input = {
        childKey: 'parent/c1',
        parentKey: grandchild ? 'parent/middle' : 'parent',
        boundarySeq: 1 as const,
        creationId: 'parent:main:direct:1',
        kind: 'spawn' as const,
        rootTaskId: 'root',
        runtimeOwnerSessionKey: 'parent',
        generationDepth: grandchild ? 2 : 1,
        generationLimit: 2,
        maxFanOut: 4,
        inputHash: 'abc',
        inputText: 'async',
        cwd: '/w',
        actorId: 'u',
        isolation: 'shared' as const,
        workspaceId: 'ws1',
        treeCapMicro: 10_000_000n,
        childCapMicro: null,
        writerRunId: 'w',
      }
      if (grandchild) await storage.open('parent/middle', { writerRunId: 'r1', ttlMs: 1000 })
      const first = await storage.createDelegatedChild(input)
      const second = await storage.createDelegatedChild({
        ...input,
        childKey: 'parent/c2',
        workspaceId: 'ws2',
      })
      expect(first.status).toBe('created')
      expect(second.status).toBe('existing')
      if (second.status === 'existing') expect(second.record.childKey).toBe('parent/c1')
      try {
        const children = new KernelChildren(k, () => parent)
        expect((await children.list()).map((row) => row.id)).toEqual(grandchild ? [] : ['parent/c1'])
        await expect(children.humanControlState('parent/c1')).resolves.toMatchObject({
          id: 'parent/c1',
          providerId: 'in-process',
          status: 'starting',
          controls: { stop: false, continue: false },
        })
        await expect(children.humanControlState('foreign')).rejects.toMatchObject({
          code: 'E_CHILD_NOT_FOUND',
        })
      } finally {
        await k.close()
      }
    },
  )

  it('approves a child mutation before dispatch and never asks for a verdict or repeats it', async () => {
    const storage = new MemoryStorage()
    const provider = fakeProvider([
      toolTurn('write_note', {}),
      toolTurn('write_note', {}),
      textTurn('unconfirmed'),
    ])
    Object.assign(provider, { models: () => [model()] })
    const ask = vi.fn(fakeSeams().approval.ask)
    const seams = fakeSeams({ approval: { ask } })
    const k = kernel({ storage, provider, seams })
    const write = vi.fn(async () => {
      throw new Error('lost after send')
    })
    k.tools.add(writeTool(write), { source: 't', trust: 'builtin' })
    try {
      const fs = testFsOps()
      const parent = await k.session('parent', {
        ...sessionOpts,
        childWorkspaceRuntime: {
          reserve: async () => ({
            runtime: { fs, invocation: testWorkspaceInvocation(fs, seams) },
            commit: () => true,
            close: async () => undefined,
          }),
        },
      })
      const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'tool' })
      await child.run('tool')
      const results = await storage.scan(child.key, { type: 'tool/result', limit: 10 })
      expect(results.map((row) => row.data)).toMatchObject([
        { code: 'TOOL_OUTCOME_UNKNOWN', isError: true },
        { code: 'E_VERIFICATION_REQUIRED', isError: true },
      ])
      expect(write).toHaveBeenCalledTimes(1)
      expect(ask).toHaveBeenCalledTimes(1)
      const decisions = await storage.scan(child.key, { type: 'decision/state', limit: 10 })
      expect(
        new Set(decisions.map((row) => (row.data as { request: { owner: string } }).request.owner)),
      ).toEqual(new Set(['core/tool-permission']))
      const [marker] = await storage.scan(child.key, { type: 'x/core/uncertain-effect-fence', limit: 1 })
      const { entry } = marker!.data as { entry: { effectId: string } }
      expect(decisions.at(-1)?.data).toMatchObject({ consumption: { effectId: entry.effectId } })
      expect(await storage.scan(child.key, { type: 'effect/settled', limit: 10 })).toContainEqual(
        expect.objectContaining({
          data: expect.objectContaining({ effectId: entry.effectId, outcome: 'unknown' }),
        }),
      )
    } finally {
      await k.close()
    }
  })

  it('does not re-run a replay:never tool after abort', async () => {
    let runs = 0
    const k = kernel()
    k.tools.add(
      shellTool(async () => {
        runs += 1
        await new Promise(() => undefined)
        return { content: [{ type: 'text', text: 'never' }] }
      }),
      { source: 't', trust: 'builtin' },
    )
    const parent = await k.session('parent', sessionOpts)
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'tool' })
    const running = child.run('tool')
    await new Promise((resolve) => setTimeout(resolve, 20))
    await child.cancel?.()
    await running.catch(() => undefined)
    expect(runs).toBeLessThanOrEqual(1)
    await k.close()
  })
})

describe('old backend capability', () => {
  it('refuses a storage object without child control', () => {
    expect(() => requireChildControl({})).toThrow(CoreError)
  })
})

describe('parent close reasons and late approval', () => {
  it.each([
    { state: 'ready', cleanupFails: false },
    { state: 'idle', cleanupFails: false },
    { state: 'closed', cleanupFails: false },
    { state: 'idle', cleanupFails: true },
  ] as const)(
    'keeps spawn after turn completion and releases $state children on parent close (cleanupFails=$cleanupFails)',
    async ({ state, cleanupFails }) => {
      const storage = new MemoryStorage()
      const k = kernel({
        storage,
        ...(cleanupFails
          ? {
              hooksFactory: (session) => ({
                ...noopHooks,
                shutdown: async () => {
                  if (session.key !== 'parent') throw new Error('child cleanup failed')
                },
              }),
            }
          : {}),
      })
      const parent = await k.session('parent', sessionOpts)
      const child = await parent.d.children.createWithKind?.('spawn', {
        parent: parent.key,
        cwd: '/w',
        input: 'async',
        resident: true,
      })
      if (!child) throw new Error('expected spawn handle')
      await parent.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
      await parent.run({ until: 'turn-end', signal: new AbortController().signal })
      expect((await storage.lookupByKey(child.key))?.state).toBe('ready')
      if (state !== 'ready') await child.run('async')
      const childSession = k.get(child.key)
      if (!childSession) throw new Error('expected resident child session')
      if (state === 'closed') await child.close()
      try {
        expect((await storage.lookupByKey(child.key))?.state).toBe(state === 'closed' ? 'idle' : state)
        const expectedState = state === 'ready' ? 'cancelled' : 'idle'
        if (cleanupFails) await expect(parent.close()).rejects.toThrow('Child instance cleanup failed')
        else await parent.close()
        expect((await storage.lookupByKey(child.key))?.state).toBe(expectedState)
        expect(k.sessions.has(child.key)).toBe(false)
        expect(parent.d.children.get?.(child.key)).toBeUndefined()
        expect(childSession.closingOrClosed).toBe(true)
        expect(childSession.d.log.isClosed).toBe(true)
        expect(await parent.d.children.list?.()).toEqual([
          expect.objectContaining({
            id: child.key,
            status: expectedState,
            continuable: expectedState === 'idle',
          }),
        ])
        if (state !== 'ready')
          expect(await parent.d.children.inspect?.(child.key)).toMatchObject({ text: 'child' })
        await storage.open(child.key, { writerRunId: 'after-parent-close', ttlMs: 1000 })
        await storage.release(child.key, 'after-parent-close')
      } finally {
        if (cleanupFails) await expect(k.close()).rejects.toThrow('Child instance cleanup failed')
        else await k.close()
      }
      expect((await storage.lookupByKey(child.key))?.state).toBe(state === 'ready' ? 'cancelled' : 'idle')
    },
  )

  it('does not execute a tool when approval arrives after cancel', async () => {
    let allow: ((verdict: 'allowed-once') => void) | undefined
    let asked!: () => void
    const sawAsk = new Promise<void>((resolve) => {
      asked = resolve
    })
    let runs = 0
    const storage = new MemoryStorage()
    const provider = fakeProvider([toolTurn('shell', {})])
    Object.assign(provider, { models: () => [model()] })
    const k = kernel({
      storage,
      provider,
      seams: fakeSeams({
        approval: {
          ask: async () => {
            asked()
            return await new Promise<'allowed-once'>((resolve) => {
              allow = resolve
            })
          },
        },
      }),
    })
    k.tools.add(
      shellTool(async () => {
        runs += 1
        return { content: [{ type: 'text', text: 'ran' }] }
      }),
      { source: 't', trust: 'builtin' },
    )
    const parent = await k.session('parent', sessionOpts)
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'tool' })
    const running = child.run('tool')
    await sawAsk
    expect((await storage.lookupByKey(child.key))?.state).toBe('waiting_approval')
    await child.cancel?.()
    allow?.('allowed-once')
    await running.catch(() => undefined)
    expect(runs).toBe(0)
    expect((await storage.lookupByKey(child.key))?.state).toBe('cancelled')
    await k.close()
  })
})

describe('a delegated sub-agent with nobody to ask', () => {
  it('is refused as outside its fixed scope, with a reason of its own, and the tool does not run', async () => {
    let runs = 0
    const storage = new MemoryStorage()
    const provider = fakeProvider([toolTurn('shell', {}), textTurn('done')])
    Object.assign(provider, { models: () => [model()] })
    const k = kernel({
      storage,
      provider,
      seams: fakeSeams({ approval: { ask: async () => 'unavailable' } }),
    })
    k.tools.add(
      shellTool(async () => {
        runs += 1
        return { content: [{ type: 'text', text: 'ran' }] }
      }),
      { source: 't', trust: 'builtin' },
    )
    const parent = await k.session('parent', sessionOpts)
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'tool' })
    await child.run('tool')
    expect(runs).toBe(0)
    expect((await storage.scan(child.key, { type: 'decision/state', limit: 5 }))[0]?.data).toMatchObject({
      result: null,
    })
    const result = (await storage.scan(child.key, { type: 'tool/result', limit: 5 }))[0]?.data as {
      code: string
      content: Array<{ text: string }>
    }
    expect(result.code).toBe('APPROVAL_REJECTED')
    expect(result.content[0]?.text).toMatch(/sub-agent.*fixed permission scope.*do not retry/s)
    expect((await child.status()).receipt).toMatchObject({
      workspace: { cwd: '/w', isolation: 'shared' },
      tools: [{ name: 'shell', isError: true }],
      truncated: false,
    })
    // The handle can be gone: collection still reads the same child-local ledger evidence.
    expect((await parent.d.children.inspect?.(child.key))?.receipt).toMatchObject({
      tools: [{ name: 'shell', isError: true }],
    })
    await k.close()
  })
})

describe('a child of an unattended turn', () => {
  it.each([
    ['an unattended', true],
    ['an attended', false],
  ])('opened from %s turn, offers ask tools only when the parent turn could', async (_label, unattended) => {
    const storage = new MemoryStorage()
    const provider = fakeProvider([...(unattended ? [toolTurn('shell', {})] : []), textTurn('child done')])
    Object.assign(provider, { models: () => [model()] })
    const k = kernel({ storage, provider })
    const shell: ToolDef = shellTool()
    k.tools.add(shell, { source: 't', trust: 'builtin' })
    k.tools.add(
      { ...shell, name: 'ask_user', meta: { ...shell.meta, requiresUser: true } },
      { source: 't', trust: 'builtin' },
    )
    const parent = await k.session('parent', sessionOpts)
    await parent.enqueue('next-turn', {
      content: [{ type: 'text', text: 'delegate' }],
      actor: unattended
        ? { ...actor, attrs: { interaction: 'unattended', unattendedApproval: 'refuse' } }
        : actor,
    })
    await parent.acceptInput()
    parent.turn = null
    await parent.rehydrateTurn(parent.op()!)
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'work' })
    const session = k.sessions.get(child.key)
    if (!session) throw new Error('child session not open')
    await session.acceptInput()
    const op = session.op()
    if (!op) throw new Error('no accepted child turn')
    session.turn = null
    await session.rehydrateTurn(op)
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    if (unattended) {
      expect(await storage.scan(child.key, { type: 'x/core/unattended-refused', limit: 2 })).toHaveLength(1)
      expect((await storage.scan(child.key, { type: 'tool/result', limit: 2 }))[0]?.data).toMatchObject({
        isError: true,
        code: 'UNATTENDED_APPROVAL_REFUSED',
      })
    }
    const names = provider.requests[0]?.tools.map((tool) => tool.name)
    expect(names).toContain('shell')
    expect(names?.includes('ask_user')).toBe(!unattended)
    // The declaration sits on the child's own trigger row, so the child's recovery (and any child
    // it opens in turn) reads it without the parent.
    const trigger = (await storage.scan(child.key, { type: 'user/message', limit: 100 })).find((row) =>
      (row.data as { content?: { text?: string }[] }).content?.some((block) => block.text === 'work'),
    )
    expect(trigger?.actor?.attrs?.unattendedApproval).toBe(unattended ? 'refuse' : undefined)
    expect(trigger?.actor?.attrs?.interaction).toBe(unattended ? 'unattended' : undefined)
    const notes = provider.requests[0]?.messages
      .filter((message) => message.role === 'user')
      .flatMap((message) => message.content)
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .filter((text) => /^\[live context [a-f0-9]{64}\]\ncore:unattended-run\n/.test(text))
    if (unattended) {
      expect(notes).toEqual([expect.stringContaining('safe read-only inspection')])
    } else {
      expect(notes).toEqual([])
    }
    await k.close()
  })
})

describe('a descendant of a session opened with memory writes off', () => {
  it.each([
    ['memory writes off', true],
    ['the default opening input', false],
  ])('gets a memory port only when the root opening input allowed one (%s)', async (_label, off) => {
    const storage = new MemoryStorage()
    const k = kernel({ storage, memoryFor: () => ({}) as MemorySession })
    const parent = await k.session('parent', sessionOpts)
    await parent.enqueue('next-turn', {
      content: [{ type: 'text', text: 'delegate' }],
      actor: off ? { ...actor, attrs: { memoryWrites: 'off', experience: 'excluded' } } : actor,
    })
    await parent.acceptInput()
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'work' })
    const childSession = k.sessions.get(child.key)
    if (!childSession) throw new Error('child session not open')
    const grandchild = await childSession.d.children.create({ parent: child.key, cwd: '/w', input: 'more' })
    const fork = await parent.d.children.createWithKind?.('fork', {
      parent: parent.key,
      cwd: '/w',
      forkAt: parent.lastSeq,
      input: 'branch',
    })
    if (!fork) throw new Error('fork unavailable')
    const branch = k.sessions.get(fork.key)!
    await branch.acceptInput()
    const branchMessages = await branch.scan({ type: 'user/message', limit: 20 })
    expect(
      branchMessages.find((r) => JSON.stringify(r.data).includes('delegated child agent')),
    ).toMatchObject({ origin: 'system', trust: 'untrusted' })
    await branch.enqueue('next-step', {
      actor,
      kind: 'steer',
      content: [{ type: 'text', text: 'human update' }],
    })
    const inbox = branch.latest('inbox') as { items: { itemId: string }[] }
    await branch.controls.claim(inbox.items[0]!.itemId)
    expect((await branch.scan({ type: 'user/message', order: 'desc', limit: 1 }))[0]).toMatchObject({
      origin: 'principal',
      trust: 'trusted',
      data: { kind: 'steer' },
    })

    const tool: { name: string; meta: ToolMeta } = shellTool()
    for (const key of [parent.key, child.key, grandchild.key, fork.key]) {
      const session = k.sessions.get(key)
      if (!session) throw new Error(`session ${key} not open`)
      const port = await toolMemoryPort(session, tool, 0, new AbortController().signal)
      expect({ key, port: port !== undefined }).toEqual({ key, port: !off })
    }
    await k.close()
  })
})

describe('subagent cost isolation', () => {
  it('records subagent/cost without changing parent lastLedgerTokens', async () => {
    const k = kernel()
    const parent = await k.session('parent', sessionOpts)
    expect(parent.state.lastLedgerTokens).toBeNull()
    expect(parent.state.creditsUsed).toBe(0)
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'cost' })
    await child.run('cost')
    expect(await new KernelChildren(k, () => parent).humanControlState(child.key)).toMatchObject({
      totalTokens: 15,
      durationMs: 0,
      controls: { stop: false, continue: false },
    })
    expect(parent.state.lastLedgerTokens).toBeNull()
    expect(parent.state.creditsUsed).toBe(0)
    const rows = await parent.scan({ type: 'subagent/cost', limit: 5 })
    const [detail] = await parent.scan({ type: 'x/core/subagent-cost-detail', limit: 5 })
    expect(detail).toMatchObject({
      ignorable: true,
      data: {
        childKey: child.key,
        originSessionKey: child.key,
        settlementRevision: (rows[0]?.data as { settlementRevision: number } | undefined)?.settlementRevision,
        tokens: { input: 10, output: 5 },
        treeTokens: { input: 10, output: 5 },
      },
    })
    expect(rows[0]?.data).toMatchObject({
      settlementRevision: (await requireChildControl(parent.d.log.storage).lookupByKey(child.key))
        ?.stateRevision,
      childKey: child.key,
      originSessionKey: child.key,
      complete: true,
      credits: 1,
    })
    await k.close()
  })
})

it.each([undefined, 0])(
  'settles a failed accounting scan and repairs revision once with credits %s',
  async (credits) => {
    const k = kernel()
    try {
      const parent = await k.session('parent', sessionOpts)
      const child = await k.session('child', sessionOpts)
      await child.append([
        child.ev('cost/ledger', {
          purpose: 'inference',
          effectId: 'measured',
          model: 'm',
          tokens: { input: 2, output: 1, cacheRead: 0, cacheWrite: 0 },
          creditSource: 'estimated',
          ...(credits === undefined ? {} : { credits }),
        }),
      ])
      vi.spyOn(child, 'scan').mockRejectedValueOnce(new Error('accounting read interrupted'))
      await appendChildCost(parent, child, child.key, 3, true)
      expect((await parent.scan({ type: 'subagent/cost', toSeq: parent.lastSeq }))[0]?.data).toMatchObject({
        complete: false,
        creditSource: 'unknown',
      })
      await appendChildCost(parent, child, child.key, 3, true)
      await appendChildCost(parent, child, child.key, 3, true)
      const rows = await parent.scan({ type: 'subagent/cost', toSeq: parent.lastSeq })
      expect(rows).toHaveLength(2)
      const data = rows.at(-1)?.data
      expect(data).toMatchObject({
        complete: credits !== undefined,
        creditSource: credits === undefined ? 'unknown' : 'estimated',
      })
      if (credits === undefined) expect(data).not.toHaveProperty('credits')
      else expect(data).toHaveProperty('credits', 0)
      expect(await parent.scan({ type: 'x/core/subagent-cost-detail', toSeq: parent.lastSeq })).toHaveLength(
        1,
      )
    } finally {
      await k.close()
    }
  },
)

it('cancellation while final cost is committing', async () => {
  const storage = new MemoryStorage()
  const k = kernel({ storage })
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  try {
    const parent = await k.session('parent', sessionOpts)
    const handle = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'cost' })
    let started!: () => void
    const startedAt = new Promise<void>((r) => {
      started = r
    })
    const commit = storage.commit.bind(storage)
    vi.spyOn(storage, 'commit').mockImplementation(async (key, tx) => {
      if (key === handle.key && tx.events.some((row) => row.type === 'cost/ledger')) {
        started()
        await gate
      }
      return commit(key, tx)
    })
    const result = handle.run('cost').catch(() => undefined)
    await startedAt
    const cancelled = handle.cancel!()
    await vi.waitFor(async () =>
      expect((await requireChildControl(storage).lookupByKey(handle.key))?.state).toBe('cancelling'),
    )
    expect(await parent.scan({ type: 'subagent/cost', limit: 2 })).toEqual([])
    release()
    await cancelled
    await result
    const costs = await storage.scan(handle.key, { type: 'cost/ledger', limit: 20 })
    const details = await parent.scan({ type: 'x/core/subagent-cost-detail', limit: 20 })
    expect(costs.at(-1)?.data).toMatchObject({ tokens: { input: 10 } })
    expect(details.at(-1)?.data).toMatchObject({ treeTokens: { input: 10 } })
  } finally {
    release()
    await k.close()
  }
})
it('recovers a terminal child after two failed child scans', async () => {
  const storage = new MemoryStorage()
  const k = kernel({ storage })
  try {
    const parent = await k.session('parent', sessionOpts)
    const handle = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'cost' })
    const scan = storage.scan.bind(storage)
    let failures = 0
    vi.spyOn(storage, 'scan').mockImplementation(async (key, q) => {
      if (
        key === handle.key &&
        Array.isArray(q.type) &&
        q.type.includes('x/core/subagent-cost-detail') &&
        failures < 2
      ) {
        failures++
        throw new Error('accounting store briefly unavailable')
      }
      return scan(key, q)
    })
    await handle.run('cost')
    await new KernelChildren(k, () => parent).recover()
    const rows = await parent.scan({ type: 'subagent/cost', limit: 20 })
    const details = await parent.scan({ type: 'x/core/subagent-cost-detail', limit: 20 })
    expect(rows[0]?.data).toMatchObject({ creditSource: 'unknown', complete: false })
    expect(details).toHaveLength(1)
    expect(details[0]?.data).toMatchObject({ treeTokens: { input: 10 } })
    await new KernelChildren(k, () => parent).recover()
    expect(await parent.scan({ type: 'x/core/subagent-cost-detail', limit: 20 })).toEqual(details)
  } finally {
    await k.close()
  }
})

it('repairs a terminal child whose first parent settlement never committed', async () => {
  const storage = new MemoryStorage(),
    k = kernel({ storage })
  try {
    const parent = await k.session('parent', sessionOpts)
    const handle = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'cost' })
    const append = parent.d.log.append.bind(parent.d.log)
    const interrupt = vi.spyOn(parent.d.log, 'append').mockImplementation((events, ...args) => {
      if (events.some((row) => row.type === 'subagent/cost'))
        return Promise.reject(new Error('settlement write interrupted'))
      return append(events, ...args)
    })
    await expect(handle.run('cost')).rejects.toThrow()
    expect(await parent.scan({ type: 'subagent/cost', limit: 10 })).toHaveLength(0)
    // Simulate loss of the original writer while parent settlement persistence is unavailable.
    await k.close().catch(() => undefined)
    interrupt.mockRestore()
    const next = kernel({ storage })
    const reopened = await next.session('parent', sessionOpts)
    try {
      // Merely reopening a parent must repair the snapshot before a read-only usage RPC.
      const [record] = await reopened.scan({ type: 'subagent/cost', limit: 10 })
      expect(record?.data).toMatchObject({
        childKey: handle.key,
        settlementRevision: (await requireChildControl(storage).lookupByKey(handle.key))?.stateRevision,
      })
    } finally {
      await next.close()
    }
  } finally {
    vi.restoreAllMocks()
    await k.close().catch(() => undefined)
  }
})
