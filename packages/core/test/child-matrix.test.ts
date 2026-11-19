import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { requireChildControl } from '@agnes/core-child-control/child/store'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { CoreError } from '@agnes/core-common/types'
import { ToolRuntimeRegistry } from '@agnes/core-effects/effects/tool-providers'
import { createWorkspaceInvocationPort } from '@agnes/core-effects/workspace/runtime'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import {
  type ChildAgentService,
  type LoopContext,
  type LoopFactory,
  loopCheckpointCodec,
  type MemorySession,
  type ToolContext,
  type ToolDef,
  type ToolMeta,
} from '@agnes/extension-api'
import type { ModelRecord } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { KernelChildren } from '../src/child/factory.js'
import { bindChildAgentSession } from '../src/child/loop-port.js'
import { inProcessChildAgentProvider } from '../src/child/provider.js'
import { toolMemoryPort } from '../src/execution/turn/memory-approval.js'
import { Kernel } from '../src/kernel.js'
import {
  createObserverOriginBridge,
  type ObserverOriginRecovery,
  readObserverOwnBirth,
} from '../src/observer/origin.js'
import { mintFrom } from '../src/request/mint.js'
import { toProviderRequest } from '../src/request/to-provider.js'
import { noopHooks } from '../src/step/session.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, sent, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, shellTool, testFsOps, testWorkspaceInvocation } from './helpers/open-session.js'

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
        if (cleanupFails) await expect(parent.close()).rejects.toThrow('Child instance cleanup failed')
        else await parent.close()
        expect((await storage.lookupByKey(child.key))?.state).toBe('cancelled')
        expect(k.sessions.has(child.key)).toBe(false)
        expect(parent.d.children.get?.(child.key)).toBeUndefined()
        expect(childSession.closingOrClosed).toBe(true)
        expect(childSession.d.log.isClosed).toBe(true)
        expect(await parent.d.children.list?.()).toEqual([
          expect.objectContaining({ id: child.key, status: 'cancelled', continuable: false }),
        ])
        if (state !== 'ready')
          expect(await parent.d.children.inspect?.(child.key)).toMatchObject({ text: 'child' })
        await storage.open(child.key, { writerRunId: 'after-parent-close', ttlMs: 1000 })
        await storage.release(child.key, 'after-parent-close')
      } finally {
        if (cleanupFails) await expect(k.close()).rejects.toThrow('Child instance cleanup failed')
        else await k.close()
      }
      expect((await storage.lookupByKey(child.key))?.state).toBe('cancelled')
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
    const provider = fakeProvider([textTurn('child done')])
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
      actor: unattended ? { ...actor, attrs: { interaction: 'unattended' } } : actor,
    })
    await parent.acceptInput()
    const child = await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'work' })
    await child.run('work')
    const names = provider.requests[0]?.tools.map((tool) => tool.name)
    expect(names).toContain('shell')
    expect(names?.includes('ask_user')).toBe(!unattended)
    // The declaration sits on the child's own trigger row, so the child's recovery (and any child
    // it opens in turn) reads it without the parent.
    const [trigger] = await storage.scan(child.key, { type: 'user/message', limit: 1 })
    expect(trigger?.actor?.attrs?.interaction).toBe(unattended ? 'unattended' : undefined)
    expect(JSON.stringify(provider.requests[0]?.messages).includes('This run is unattended')).toBe(unattended)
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
    expect(rows[0]?.data).toMatchObject({
      childKey: child.key,
      originSessionKey: child.key,
      complete: true,
      credits: 1,
    })
    await k.close()
  })
})

describe('committed child origins', () => {
  it.each([false, true])(
    'records the real permit intent before default deferred child creation and preserves its logical first start (parked=%s)',
    async (parked) => {
      let now = 1_757_203_200_000
      const storage = new MemoryStorage({ clock: () => now })
      const provider = fakeProvider([toolTurn('delegate_origin', {}), textTurn('after'), textTurn('child')])
      Object.assign(provider, { models: () => [model()] })
      const originalCreate = storage.createDelegatedChild.bind(storage)
      const observed: unknown[] = []
      let issued: Readonly<import('@agnes/protocol').ObserverChildOrigin> | undefined
      storage.createDelegatedChild = async (input) => {
        observed.push(...(await storage.scan('parent', { type: 'x/observer/child-origin', toSeq: 1000 })))
        return originalCreate(input)
      }
      const observerOrigin = createObserverOriginBridge(
        async (parent, origin) => {
          issued = origin
          await parent.locked(async () => {
            const original = parent.append([
              parent.ev('x/observer/child-origin', origin, { ignorable: true }),
            ])
            try {
              // Even this trusted producer cannot consume one issued child binding twice concurrently.
              for (const data of [origin, structuredClone(origin)])
                await expect(
                  parent.d.log.append([parent.ev('x/observer/child-origin', data, { ignorable: true })]),
                ).rejects.toThrow('observerOriginIssuerRequired')
              await expect(
                parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
              ).rejects.toThrow('observerOriginIssuerRequired')
            } finally {
              await original
            }
          })
        },
        (session) => k.get(session.key) === session,
      )
      const seams = fakeSeams(
        parked
          ? {
              approval: {
                ask: async (request) => ({ ticket: 'origin-approval', expiresAt: request.deadline }),
              },
            }
          : {},
      )
      const k = kernel({
        storage,
        provider,
        seams,
        observerOrigin: { current: observerOrigin },
        clock: () => now,
      })
      let childKey: string | undefined
      k.tools.add(
        {
          name: 'delegate_origin',
          description: 'delegate',
          parameters: Type.Object({}),
          meta: {
            isReadOnly: false,
            isDestructive: false,
            isConcurrencySafe: true,
            isOpenWorld: true,
            replay: 'never',
            requiresApproval: parked ? 'always' : 'never',
          },
          execute: async (_args: unknown, ctx: ToolContext) => {
            childKey = (await ctx.subagent.spawn('later', { start: false, fork: true })).childKey
            return { content: [{ type: 'text', text: 'deferred' }] }
          },
        } as never,
        { source: 'test', trust: 'builtin' },
      )
      const parent = await k.session('parent', {
        ...sessionOpts,
        workspaceInvocation: testWorkspaceInvocation(testFsOps(), seams),
      })
      try {
        await parent.enqueue('next-turn', { content: [{ type: 'text', text: 'go' }], actor })
        const first = await parent.run({ until: 'turn-end', signal: new AbortController().signal })
        if (parked) {
          expect(first.reason).toBe('parked')
          now += 1000
          const pending = [...parent.state.registers.decisionStates.values()]
            .map((cell) => cell.value)
            .find((value) => !value.result)
          if (!pending) throw new Error('expected original decision')
          await parent.decisions.answer(
            {
              handle: pending.handle,
              revision: pending.revision,
              commandId: 'origin-allow',
              response: { option: 'allowed-once', value: null },
            },
            { actor, category: 'human', authorize: () => undefined },
          )
          await parent.run({ until: 'turn-end', signal: new AbortController().signal })
        }
        expect(childKey).toBeDefined()
        if (!childKey) throw new Error('expected deferred child key')
        const child = parent.d.children.get?.(childKey)
        if (!child) throw new Error('expected deferred child handle')
        expect(observed).toHaveLength(1)
        const [origin] = observed as { data: import('@agnes/protocol').ObserverChildOrigin }[]
        const rows = await storage.scan('parent', { toSeq: parent.lastSeq })
        const start = rows.find((row) => row.type === 'turn/start')
        const intent = rows.find(
          (row) => row.type === 'effect/intent' && (row.data as { kind?: string }).kind === 'tool',
        )
        const call = rows.find((row) => row.type === 'tool/call')
        if (!start || !intent || !call || !origin) throw new Error('expected committed origin sources')
        const integrity = await storage.scanIntegrity('parent', {
          fromSeq: intent.seq,
          toSeq: intent.seq,
          limit: 1,
        })
        expect(origin.data).toMatchObject({
          schemaVersion: 1,
          childSessionId: child.key,
          parentTurnStartSeq: start.seq,
          parentTurnStartedAt: start.ts,
          parentSourceCut: intent.seq,
          parentSourceDigest: integrity[0]?.integrity?.digest,
          parentIntentRecordedAt: intent.ts,
          source: {
            kind: 'tool',
            effectId: (intent.data as { effectId: string }).effectId,
            intentSeq: intent.seq,
            toolCallSeq: call.seq,
          },
        })
        expect((await storage.lookupByKey(child.key))?.creationPhase).toBe('deferred')
        const beforeCopy = parent.lastSeq
        for (const data of [issued, structuredClone(origin.data)]) {
          if (!data) throw Error('missing actual issued origin')
          await expect(
            parent.append([parent.ev('x/observer/child-origin', data, { ignorable: true })]),
          ).rejects.toThrow('observerOriginIssuerRequired')
          await expect(
            parent.d.log.append([parent.ev('x/observer/child-origin', data, { ignorable: true })]),
          ).rejects.toThrow('observerOriginIssuerRequired')
        }
        expect(parent.lastSeq).toBe(beforeCopy)
        expect(parent.d.log.faulted).toBe(false)

        await child.run('later')
        expect(
          await storage.scan('parent', { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
        ).toHaveLength(1)
      } finally {
        await k.close()
      }
    },
  )
})

it.each(['author-first', 'dispatch-first'] as const)(
  'keeps TOTAL64 charged through bounded reopen until both original promises drain (%s)',
  async (order) => {
    const storage = new MemoryStorage()
    const provider = fakeProvider([
      [
        sent(),
        ...Array.from({ length: 64 }, (_, ordinal) => ({
          type: 'toolcall_end' as const,
          call: { toolUseId: '', name: 'hold_origin', args: { mode: 'held', ordinal }, ordinal },
          via: 'native' as const,
        })),
        { type: 'done', reason: 'toolUse' },
      ],
      textTurn('after'),
    ])
    provider.models = () => [model()]
    let releaseAuthor!: () => void, releaseDispatch!: () => void, entered!: () => void
    const authorGate = new Promise<void>((resolve) => {
      releaseAuthor = resolve
    })
    const dispatchGate = new Promise<void>((resolve) => {
      releaseDispatch = resolve
    })
    const allEntered = new Promise<void>((resolve) => {
      entered = resolve
    })
    const originals: Promise<unknown>[] = []
    let authors = 0
    const runtimes = new ToolRuntimeRegistry()
    runtimes.register('fixture', {
      id: 'held',
      version: '1',
      create: () => ({
        execute(call, port, signal) {
          if ((call.args as { mode?: string }).mode !== 'held') return port.dispatch(call, signal)
          const author = port.dispatch(call, signal)
          originals.push(author.catch(() => undefined))
          const dispatch = (async () => {
            await dispatchGate
            return { content: [] }
          })()
          originals.push(dispatch)
          return dispatch
        },
        batch: async (calls, port, signal) => Promise.all(calls.map((call) => port.dispatch(call, signal))),
        cancel() {},
        dispose() {},
      }),
    })
    let recovery: ObserverOriginRecovery | undefined
    const observerOrigin = createObserverOriginBridge(
      async (parent, origin) => {
        await parent.locked(() =>
          parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
        )
      },
      (session) => k.get(session.key) === session,
      (port) => {
        recovery = port
      },
    )
    const preset = presetDefaults()
    const k = kernel({
      storage,
      provider,
      observerOrigin: { current: observerOrigin },
      toolRuntimes: runtimes,
      closeDrainMs: 1,
      preset: {
        ...preset,
        maxFanOut: 128,
        generationLimit: 2,
        tools: { ...preset.tools, runtime: 'held', maxParallel: 64 },
      },
    })
    k.tools.add(
      {
        name: 'hold_origin',
        description: 'hold',
        parameters: Type.Object({ mode: Type.String(), ordinal: Type.Optional(Type.Number()) }),
        meta: {
          isReadOnly: false,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: true,
          replay: 'never',
          requiresApproval: 'never',
        },
        execute: async (args: { mode: string; ordinal?: number }, context: ToolContext) => {
          await context.subagent.spawn(`${args.mode}-${args.ordinal ?? provider.calls}`, { start: false })
          if (args.mode === 'held') {
            if (++authors === 64) entered()
            await authorGate
          }
          return { content: [] }
        },
      } as never,
      { source: 'fixture', trust: 'builtin' },
    )
    let parent = await k.session('cap-parent', {
      ...sessionOpts,
      workspaceInvocation: testWorkspaceInvocation(),
    })
    const coverWritten = async () => {
      if (!recovery) throw Error('missing trusted producer recovery closure')
      const captured = parent
      const coverage = recovery.begin(captured, captured.lastSeq, 0, () => k.get(captured.key) === captured)
      for (const event of await storage.scan(parent.key, {
        type: 'x/observer/child-origin',
        toSeq: parent.lastSeq,
      })) {
        const data = event.data as import('@agnes/protocol').ObserverChildOrigin
        const [row] = await storage.scanIntegrity(parent.key, {
          fromSeq: event.seq,
          toSeq: event.seq,
          limit: 1,
        })
        if (!row?.integrity) throw Error('missing original normal commit integrity')
        expect(
          coverage.verify({
            originSeq: event.seq,
            originDigest: row.integrity.digest,
            childSessionId: data.childSessionId,
            creationId: data.creationId,
          }),
        ).toBe(true)
      }
      // Trusted synthetic producer completion, testing the Core quota rather than actual outside I/O.
      coverage.complete()
    }
    let running: Promise<unknown> | undefined
    try {
      await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'hold' }] })
      running = parent.run({ until: 'turn-end', signal: new AbortController().signal }).catch(() => undefined)
      await allEntered
      expect(
        await storage.scan('cap-parent', { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
      ).toHaveLength(63)
      if (order === 'author-first') {
        await coverWritten() // Witness first cannot credit either still-held original promise.
        releaseAuthor()
        await Promise.all(originals.filter((_value, index) => index % 2 === 0))
      } else {
        releaseDispatch()
        await running
      }
      vi.useFakeTimers()
      const closing = parent.close()
      await vi.advanceTimersByTimeAsync(10)
      await closing
      vi.useRealTimers()
      const probe = fakeProvider([toolTurn('hold_origin', { mode: 'probe' }), textTurn('after')])
      provider.infer = probe.infer.bind(probe)
      parent = await k.session('cap-parent', {
        ...sessionOpts,
        workspaceInvocation: testWorkspaceInvocation(),
      })
      await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'new' }] })
      expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(
        await storage.scan('cap-parent', { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
      ).toHaveLength(63)
      releaseAuthor()
      releaseDispatch()
      await Promise.all(originals)
      await running
      if (order === 'dispatch-first') {
        const unwitnessed = fakeProvider([
          toolTurn('hold_origin', { mode: 'unwitnessed' }),
          textTurn('after'),
        ])
        provider.infer = unwitnessed.infer.bind(unwitnessed)
        await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'await witness' }] })
        expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
        expect(
          await storage.scan(parent.key, { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
        ).toHaveLength(63)
        await coverWritten() // True original drain alone does not erase the outstanding attestations.
      }
      const later = fakeProvider([toolTurn('hold_origin', { mode: 'released' }), textTurn('after')])
      provider.infer = later.infer.bind(later)
      await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'released' }] })
      expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(
        await storage.scan('cap-parent', { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
      ).toHaveLength(64)
    } finally {
      releaseAuthor()
      releaseDispatch()
      await Promise.all(originals)
      await running
      vi.useRealTimers()
      await k.close()
    }
  },
)

it.each(['missing', 'copied', 'foreign', 'cold', 'direct'] as const)(
  'keeps child creation usable without an owning original association (%s)',
  async (mode) => {
    const storage = new MemoryStorage()
    if (mode === 'cold') {
      const original = kernel({ storage })
      await original.session('refused-parent', sessionOpts)
      await original.close()
    }
    const provider = fakeProvider([toolTurn('refused_origin', {}), textTurn('after')])
    provider.models = () => [model()]
    const bridge = createObserverOriginBridge(
      async (parent, origin) => {
        await parent.locked(() =>
          parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
        )
      },
      (session) => mode !== 'foreign' && k.get(session.key) === session,
    )
    const k = kernel({
      storage,
      provider,
      ...(mode === 'missing'
        ? {}
        : { observerOrigin: { current: mode === 'copied' ? structuredClone(bridge) : bridge } }),
    })
    let childKey: string | undefined
    k.tools.add(
      {
        name: 'refused_origin',
        description: 'delegate',
        parameters: Type.Object({}),
        meta: {
          isReadOnly: false,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: true,
          replay: 'never',
          requiresApproval: 'never',
        },
        execute: async (_args: unknown, context: ToolContext) => {
          childKey = (await context.subagent.spawn('usable', { start: false })).childKey
          return { content: [] }
        },
      } as never,
      { source: 'fixture', trust: 'builtin' },
    )
    const parent = await k.session('refused-parent', {
      ...sessionOpts,
      workspaceInvocation: testWorkspaceInvocation(),
    })
    try {
      if (mode === 'direct')
        childKey = (
          await parent.d.children.create({ parent: parent.key, cwd: '/w', input: 'direct', start: false })
        ).key
      else {
        await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
        expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
      }
      if (!childKey) throw new Error('expected ordinary child')
      expect(await storage.lookupByKey(childKey)).toMatchObject({ creationPhase: 'deferred' })
      expect(
        await storage.scan(parent.key, { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
      ).toEqual([])
      expect(parent.d.log.faulted).toBe(false)
    } finally {
      await k.close()
    }
  },
)

it('keeps an actual origin storage failure faulted rather than treating it as association refusal', async () => {
  const storage = new MemoryStorage()
  const commit = storage.commit.bind(storage)
  storage.commit = async (key, input) => {
    if (input.events.some((event) => event.type === 'x/observer/child-origin'))
      throw new Error('synthetic origin disk failure')
    return commit(key, input)
  }
  const provider = fakeProvider([toolTurn('fault_origin', {}), textTurn('after')])
  provider.models = () => [model()]
  const bridge = createObserverOriginBridge(
    async (parent, origin) => {
      await parent.locked(() =>
        parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
      )
    },
    (session) => k.get(session.key) === session,
  )
  const k = kernel({ storage, provider, observerOrigin: { current: bridge } })
  let childKey: string | undefined
  k.tools.add(
    {
      name: 'fault_origin',
      description: 'delegate',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'never',
      },
      execute: async (_args: unknown, context: ToolContext) => {
        childKey = (await context.subagent.spawn('failed', { start: false })).childKey
        return { content: [] }
      },
    } as never,
    { source: 'fixture', trust: 'builtin' },
  )
  const parent = await k.session('fault-parent', {
    ...sessionOpts,
    workspaceInvocation: testWorkspaceInvocation(),
  })
  try {
    await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    expect(await parent.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject({
      reason: 'error',
      error: { code: 'E_STORAGE_FAULT' },
    })
    expect(childKey).toBeUndefined()
    expect(parent.d.log.faulted).toBe(true)
    await expect(
      parent.append([parent.ev('x/fixture/progress', {}, { ignorable: true })]),
    ).rejects.toMatchObject({ code: 'E_STORAGE_FAULT' })
  } finally {
    await k.close().catch(() => undefined)
  }
})

it('shadows an outer capture when a nested direct dispatch has no matching normal receipt', async () => {
  const storage = new MemoryStorage()
  const provider = fakeProvider([toolTurn('outer_origin', {}), textTurn('after')])
  provider.models = () => [model()]
  const bridge = createObserverOriginBridge(
    async (parent, origin) => {
      await parent.locked(() =>
        parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
      )
    },
    (session) => k.get(session.key) === session,
  )
  const k = kernel({ storage, provider, observerOrigin: { current: bridge } })
  let parent: Awaited<ReturnType<Kernel['session']>>
  let associated: string | undefined, unassociated: string | undefined
  k.tools.add(
    {
      name: 'outer_origin',
      description: 'delegate',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'never',
      },
      execute: async (_args: unknown, context: ToolContext) => {
        const observation = await parent.executeTool(
          'direct',
          {},
          context,
          { effectId: 'unmatched-direct', startSeq: 12345 },
          async () => {
            unassociated = (await context.subagent.spawn('unassociated', { start: false })).childKey
            return { content: [] }
          },
          { executionDomain: 'workspace', attempt: 1 },
        )
        expect(observation.phase).toBe('responded')
        associated = (await context.subagent.spawn('associated', { start: false })).childKey
        return { content: [] }
      },
    } as never,
    { source: 'fixture', trust: 'builtin' },
  )
  parent = await k.session('nested-parent', {
    ...sessionOpts,
    workspaceInvocation: testWorkspaceInvocation(),
  })
  try {
    await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
    expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(unassociated).toBeDefined()
    expect(associated).toBeDefined()
    const origins = await storage.scan(parent.key, { type: 'x/observer/child-origin', toSeq: parent.lastSeq })
    expect(origins).toHaveLength(1)
    expect(origins[0]?.data).toMatchObject({ childSessionId: associated })
  } finally {
    await k.close()
  }
})

it('retains the original workspace dispatch before it can enter the author across bounded reopen', async () => {
  const storage = new MemoryStorage()
  const provider = fakeProvider([toolTurn('preinvoke_origin', { held: false }), textTurn('after')])
  provider.models = () => [model()]
  let releaseOriginal!: () => void,
    originalEntered!: () => void,
    releaseAuthors!: () => void,
    allAuthors!: () => void
  const originalGate = new Promise<void>((resolve) => {
    releaseOriginal = resolve
  })
  const originalReady = new Promise<void>((resolve) => {
    originalEntered = resolve
  })
  const authorGate = new Promise<void>((resolve) => {
    releaseAuthors = resolve
  })
  const authorsReady = new Promise<void>((resolve) => {
    allAuthors = resolve
  })
  const bridge = createObserverOriginBridge(
    async (parent, origin) => {
      await parent.locked(() =>
        parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
      )
    },
    (session) => k.get(session.key) === session,
  )
  const preset = presetDefaults()
  const k = kernel({
    storage,
    provider,
    observerOrigin: { current: bridge },
    closeDrainMs: 1,
    preset: { ...preset, maxFanOut: 128, tools: { ...preset.tools, maxParallel: 64 } },
  })
  let authors = 0
  k.tools.add(
    {
      name: 'preinvoke_origin',
      description: 'delegate',
      parameters: Type.Object({ held: Type.Boolean(), ordinal: Type.Optional(Type.Number()) }),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'never',
      },
      execute: async (args: { held: boolean; ordinal?: number }, context: ToolContext) => {
        await context.subagent.spawn(`held-${args.ordinal}`, { start: false })
        if (args.held) {
          if (++authors === 64) allAuthors()
          await authorGate
        }
        return { content: [] }
      },
    } as never,
    { source: 'fixture', trust: 'builtin' },
  )
  let intent = false
  const seams = fakeSeams()
  const workspace = createWorkspaceInvocationPort(() => ({
    source: {
      root: '/w',
      fs: testFsOps(),
      ready: async () => {
        if (intent) {
          originalEntered()
          await originalGate
        }
        return { confine: async (argv) => [...(await seams.sandbox.confine([...argv]))] }
      },
      hookSnapshot: async () => ({ workspaceDigest: 'test', policyRevision: 'test', hooks: [] }),
      hookSandbox: seams.sandbox,
      approval: seams.approval,
      checkpoint: seams.checkpoint,
    },
    release: () => undefined,
  }))
  let parent = await k.session('preinvoke-parent', { ...sessionOpts, workspaceInvocation: workspace })
  const off = parent.onAppended((events) => {
    if (
      events.some(
        (event) => event.type === 'effect/intent' && (event.data as { kind?: string }).kind === 'tool',
      )
    )
      intent = true
  })
  let running: Promise<unknown> | undefined, current: Promise<unknown> | undefined
  try {
    await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'old' }] })
    running = parent.run({ until: 'turn-end', signal: new AbortController().signal }).catch(() => undefined)
    await originalReady
    vi.useFakeTimers()
    const closing = parent.close()
    await vi.advanceTimersByTimeAsync(10)
    await closing
    vi.useRealTimers()
    const next = fakeProvider([
      [
        sent(),
        ...Array.from({ length: 64 }, (_, ordinal) => ({
          type: 'toolcall_end' as const,
          call: { toolUseId: '', name: 'preinvoke_origin', args: { held: true, ordinal }, ordinal },
          via: 'native' as const,
        })),
        { type: 'done', reason: 'toolUse' },
      ],
      textTurn('after'),
    ])
    provider.infer = next.infer.bind(next)
    parent = await k.session('preinvoke-parent', {
      ...sessionOpts,
      workspaceInvocation: testWorkspaceInvocation(),
    })
    await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'new' }] })
    current = parent.run({ until: 'turn-end', signal: new AbortController().signal })
    await authorsReady
    expect(
      await storage.scan(parent.key, { type: 'x/observer/child-origin', toSeq: parent.lastSeq }),
    ).toHaveLength(62)
    releaseOriginal()
    releaseAuthors()
    await running
    await current
  } finally {
    releaseOriginal()
    releaseAuthors()
    off()
    await running
    await current
    vi.useRealTimers()
    await k.close()
  }
})

it.each(['none', 'open', 'closed'] as const)(
  'captures the real loop receipt before default creation with step=%s',
  async (step) => {
    const storage = new MemoryStorage()
    const observed: import('@agnes/protocol').EventEnvelope[][] = []
    const create = storage.createDelegatedChild.bind(storage)
    storage.createDelegatedChild = async (input) => {
      observed.push(await storage.scan(input.parentKey, { type: 'x/observer/child-origin', toSeq: 10000 }))
      return create(input)
    }
    const loops = defaultLoops()
    const codec = loopCheckpointCodec(1, (value) => {
      if (value !== 'ready') throw Error('invalid checkpoint')
      return 'ready'
    })
    let childKey: string | undefined
    const driver = (ctx: LoopContext) => ({
      cancel() {},
      dispose() {},
      checkpoint: () => codec.encode('ready'),
      async step(signal: AbortSignal) {
        if (!(await ctx.input.accept())) return { outcome: 'idle' as const, phase: 'idle' as const }
        if (!ctx.sessionKey.includes('/')) {
          if (step !== 'none') await ctx.tools.execute({ name: 'marker', args: {} }, signal)
          if (step === 'closed') await ctx.turn.endStep()
          if (!ctx.children) throw Error('missing default child service')
          childKey = (await ctx.children.start('loop task', { invocationId: 'loop-one', fork: true })).id
        }
        await ctx.events.assistant(
          { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' },
          codec.encode('ready'),
        )
        await ctx.events.finish('completed')
        return { outcome: 'turn-ended' as const, phase: 'terminal' as const, reason: 'completed' as const }
      },
    })
    const loop: LoopFactory = {
      id: 'fixture.origin-loop',
      version: '1',
      capabilities: ['children', 'tools'],
      codec,
      create: driver,
      resume: driver,
    }
    loops.register('fixture', loop)
    const childProvider = inProcessChildAgentProvider()
    const service: ChildAgentService = {
      catalog: () => [],
      forSession: (parent) => bindChildAgentSession(service, parent),
      setSessionAllowlist() {},
      allowlist: () => undefined,
      start: (_id, task, options) => childProvider.start(task, options),
      list: (id) => childProvider.list?.(id) ?? Promise.resolve([]),
    }
    const bridge = createObserverOriginBridge(
      async (parent, origin) => {
        await parent.locked(() =>
          parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
        )
      },
      (session) => k.get(session.key) === session,
    )
    const k = kernel({
      storage,
      loops,
      observerOrigin: { current: bridge },
      loopChildren: (parent) => service.forSession(parent),
    })
    k.tools.add(
      {
        name: 'marker',
        description: 'marker',
        parameters: Type.Object({}),
        meta: {
          isReadOnly: true,
          isDestructive: false,
          isConcurrencySafe: true,
          isOpenWorld: false,
          replay: 'safe',
          requiresApproval: 'never',
        },
        execute: async () => ({ content: [] }),
      } as never,
      { source: 'fixture', trust: 'builtin' },
    )
    const parent = await k.session(`loop-source-${step}`, {
      ...sessionOpts,
      loop,
      workspaceInvocation: testWorkspaceInvocation(),
    })
    try {
      await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'go' }] })
      expect((await parent.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
        'completed',
      )
      expect(childKey).toBeDefined()
      expect(observed[0]).toHaveLength(1)
      const origin = observed[0]?.[0],
        rows = await storage.scan(parent.key, { toSeq: parent.lastSeq })
      const intent = rows.find(
        (row) => row.type === 'x/core/loop-child-start' && !(row.data as { childId?: string }).childId,
      )
      const start = rows.find((row) => row.type === 'turn/start')
      if (!intent || !start || !origin) throw Error('missing actual loop receipts')
      const integrity = await storage.scanIntegrity(parent.key, {
        fromSeq: intent.seq,
        toSeq: intent.seq,
        limit: 1,
      })
      const steps = rows.filter((row) => row.type === 'step/start')
      expect(origin.data).toMatchObject({
        schemaVersion: step === 'open' ? 1 : 2,
        childSessionId: childKey,
        parentStepStartSeq: step === 'open' ? steps[0]?.seq : null,
        parentTurnStartSeq: start.seq,
        parentTurnStartedAt: start.ts,
        parentSourceCut: intent.seq,
        parentSourceDigest: integrity[0]?.integrity?.digest,
        parentIntentRecordedAt: intent.ts,
        source: { kind: 'loop', invocationId: 'loop-one', intentSeq: intent.seq },
      })
      expect(steps).toHaveLength(step === 'none' ? 0 : 1)
    } finally {
      await k.close()
    }
  },
)

it('retains the real normal origin commit after close fences an already-admitted append', async () => {
  const storage = new MemoryStorage()
  const commit = storage.commit.bind(storage)
  let entered!: () => void, release!: () => void
  const admitted = new Promise<void>((resolve) => {
    entered = resolve
  })
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  storage.commit = async (key, input) => {
    if (input.events.some((event) => event.type === 'x/observer/child-origin')) {
      entered()
      await held
    }
    return commit(key, input)
  }
  const provider = fakeProvider([toolTurn('closing_origin', {}), textTurn('after')])
  provider.models = () => [model()]
  const bridge = createObserverOriginBridge(
    async (parent, origin) => {
      await parent.locked(() =>
        parent.append([parent.ev('x/observer/child-origin', origin, { ignorable: true })]),
      )
    },
    (session) => k.get(session.key) === session,
    () => {},
  )
  const k = kernel({ storage, provider, observerOrigin: { current: bridge } })
  k.tools.add(
    {
      name: 'closing_origin',
      description: 'defer',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
        replay: 'never',
        requiresApproval: 'never',
      },
      execute: async (_args: unknown, context: ToolContext) => {
        await context.subagent.spawn('later', { start: false })
        return { content: [] }
      },
    } as never,
    { source: 'fixture', trust: 'builtin' },
  )
  let parent = await k.session('closing-proof', {
    ...sessionOpts,
    workspaceInvocation: testWorkspaceInvocation(),
  })
  let running: Promise<unknown> | undefined, closing: Promise<void> | undefined
  try {
    await parent.enqueue('next-turn', {
      actor,
      content: [{ type: 'text', text: 'close after storage admission' }],
    })
    running = parent.run({ until: 'turn-end', signal: new AbortController().signal }).catch(() => undefined)
    await admitted
    closing = parent.close()
    release()
    await closing
    await running
    parent = await k.session(parent.key, { ...sessionOpts, workspaceInvocation: testWorkspaceInvocation() })
    const [origin] = await storage.scan(parent.key, {
      type: 'x/observer/child-origin',
      toSeq: parent.lastSeq,
    })
    if (!origin) throw Error('missing actual admitted commit')
    const [row] = await storage.scanIntegrity(parent.key, {
      fromSeq: origin.seq,
      toSeq: origin.seq,
      limit: 1,
    })
    if (!row?.integrity) throw Error('missing actual normal integrity')
    const data = origin.data as import('@agnes/protocol').ObserverChildOrigin
    const { verifyObserverChildOrigin } = await import('../src/observer/origin.js')
    expect(
      verifyObserverChildOrigin(bridge, parent, {
        originSeq: origin.seq,
        originDigest: row.integrity.digest,
        childSessionId: data.childSessionId,
        creationId: data.creationId,
      }),
    ).toBe(true)
    await parent.append([parent.ev('x/test/ordinary-progress', {}, { ignorable: true })])
    expect(parent.d.log.faulted).toBe(false)
  } finally {
    release()
    await closing
    await running
    await k.close()
  }
})

it.each(['callback', 'public-header', 'normal'] as const)(
  'requires the actual normal root commit before retaining birth provenance (%s)',
  async (mode) => {
    const storage = new MemoryStorage()
    let retained: object | undefined
    const bridge = createObserverOriginBridge(
      async () => {},
      (session) => k.get(session.key) === session,
      undefined,
      {
        register(_session, retain) {
          retained = retain()
        },
        lookup() {
          return retained
        },
      },
    )
    const open = SessionLogImpl.open
    let intercepted = false
    let header: Parameters<SessionLogImpl['append']>[0] | undefined
    const wrapper = vi.spyOn(SessionLogImpl, 'open').mockImplementation(async (options) => {
      const log = await open.call(SessionLogImpl, options)
      const append = log.append.bind(log)
      log.append = async (rows, opts) => {
        if (mode !== 'normal' && !intercepted && rows[0]?.type === 'session/start') {
          intercepted = true
          header = rows
          if (mode === 'callback')
            options.onAppended?.(
              [
                {
                  lane: 'main',
                  v: 1,
                  ...rows[0],
                  seq: 1,
                  ts: new Date(1757203200000).toISOString(),
                  id: '01K4JZ7T000000000000000000',
                } as never,
              ],
              { integrity: [{ seq: 1, digest: 'a'.repeat(64) } as never] },
            )
          return { firstSeq: 1, seqs: [1] }
        }
        return append(rows, opts)
      }
      return log
    })
    const k = kernel({ storage, observerOrigin: { current: bridge } })
    try {
      const session = await k.session('birth-root', sessionOpts)
      if (mode === 'normal') {
        expect(retained).toBeDefined()
        const [committed] = await storage.scanIntegrity(session.key, { fromSeq: 1, toSeq: 1, limit: 1 })
        expect(readObserverOwnBirth(bridge, session)).toEqual({
          lane: 'main',
          ownStartSeq: 1,
          ownStartDigest: committed?.integrity?.digest,
          parent: null,
        })
      } else {
        expect(intercepted).toBe(true)
        expect(session.lastSeq).toBe(0)
        expect(await storage.scan(session.key, { fromSeq: 1, limit: 64 })).toEqual([])
        expect(retained).toBeUndefined()
        expect(readObserverOwnBirth(bridge, session)).toBeUndefined()
        if (mode === 'public-header') {
          if (!header) throw Error('missing original intercepted header')
          await session.d.log.append(header)
          expect(session.lastSeq).toBeGreaterThan(0)
          expect(await storage.scan(session.key, { type: 'session/start', limit: 64 })).toHaveLength(1)
          expect(retained).toBeUndefined()
          expect(readObserverOwnBirth(bridge, session)).toBeUndefined()
        }
      }
    } finally {
      wrapper.mockRestore()
      await k.close()
    }
  },
)
