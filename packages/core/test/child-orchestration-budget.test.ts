import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { capToMicrocredits } from '@agnes/core-child-control/child/credits'
import { requireChildControl } from '@agnes/core-child-control/child/store'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { CreateDelegatedChildInput } from '@agnes/extension-api'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  childPromptBinding,
  childPromptSections,
  compactChildHandoff,
  RESULT_DELIVERY_GUIDANCE,
} from '../src/child/child-prompt-budget.js'
import { recoverChildCompletions } from '../src/child/completion-notice.js'
import {
  ChildNoticeCoalescer,
  completionBatch,
  deliverCoalescedChildCompletion,
  pollWaitMetadata,
} from '../src/child/notice-coalescer.js'
import {
  ChildAdmissionGuard,
  computeRemainingTreeCredits,
  formatSpawnBudgetRefusal,
} from '../src/child/tree-admission.js'
import {
  checkUncertainRetryFence,
  listUncertainEffects,
  recordUncertainEffect,
  restoreUncertainEffectFence,
} from '../src/execution/turn/unknown-outcome-fence.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool, writeTool } from './helpers/open-session.js'

const cleanup: (() => void | Promise<void>)[] = []
afterEach(async () => {
  vi.useRealTimers()
  while (cleanup.length) await cleanup.pop()?.()
})

async function budgetStore(backend: 'memory' | 'sqlite', cap: number, fanOut = 8) {
  const sqlite = () => {
    const dir = mkdtempSync(join(tmpdir(), 'item07-budget-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const storage = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
    cleanup.push(() => storage.close())
    return storage
  }
  const storage = backend === 'sqlite' ? sqlite() : new MemoryStorage()
  await storage.open('parent', { writerRunId: 'writer', ttlMs: 10_000 })
  const store = requireChildControl(storage)
  await store.ensureRootScope('root', capToMicrocredits(cap))
  const input = (id: string, budget: number | null) => childInput(cap, id, budget)
  const nestedInput = (
    id: string,
    parentKey: string,
    budget: number | null,
    generationDepth: number,
    maxFanOut = fanOut,
  ): CreateDelegatedChildInput => ({
    ...input(id, budget),
    parentKey,
    childKey: `${parentKey}/${id}`,
    generationDepth,
    generationLimit: 4,
    maxFanOut,
  })
  return { store, input, nestedInput }
}

function childInput(cap: number, id: string, budget: number | null): CreateDelegatedChildInput {
  return {
    childKey: `parent/${id}`,
    creationId: id,
    attemptId: `attempt/${id}`,
    parentKey: 'parent',
    boundarySeq: 0,
    kind: 'spawn',
    rootTaskId: 'root',
    runtimeOwnerSessionKey: 'parent',
    generationDepth: 1,
    generationLimit: 3,
    maxFanOut: 4,
    inputHash: 'task',
    inputText: 'work',
    cwd: '/w',
    actorId: 'owner',
    isolation: 'shared',
    workspaceId: `ws/${id}`,
    treeCapMicro: capToMicrocredits(cap),
    childCapMicro: budget === null ? null : capToMicrocredits(budget),
    writerRunId: 'writer',
  }
}

describe.each(['memory', 'sqlite'] as const)('%s child admission', (backend) => {
  it.each([
    [3, 2],
    [15, 10],
  ])('admits one of three concurrent requests under a %i-credit tree', async (cap, budget) => {
    const { store, input } = await budgetStore(backend, cap)
    const outcomes = await Promise.allSettled(
      ['a', 'b', 'c'].map((id) => ChildAdmissionGuard.reserve(store, input(id, budget))),
    )
    const winners = outcomes.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
    expect(winners).toHaveLength(1)
    expect(await store.listByRoot('root')).toHaveLength(1)
    for (const result of outcomes) {
      if (result.status === 'rejected')
        expect(formatSpawnBudgetRefusal(result.reason)).toMatchObject({
          isError: true,
          details: { code: 'E_BUDGET', remainingCredits: cap - budget, requestedCredits: budget },
        })
    }
    expect(await computeRemainingTreeCredits(store, 'root')).toBe(cap - budget)
    await winners[0]?.release()
    expect(await computeRemainingTreeCredits(store, 'root')).toBe(cap)
  })

  it.each(['completed', 'cancelled', 'failed'] as const)(
    'returns only unspent cap when a child is %s',
    async (state) => {
      const { store, input } = await budgetStore(backend, 3)
      const guard = await ChildAdmissionGuard.reserve(store, input('a', 2))
      await guard.bind(async (r) => {
        expect(await store.commitCreatingChild({ ...r, expectedRevision: r.creationRevision })).toBe(true)
      })
      guard.commit()
      await guard.release()
      const reservation = await store.reserve({
        rootTaskId: 'root',
        scopeIds: guard.record.ancestorScopeIds,
        qMicro: 500_000n,
        effectId: 'charge',
        requestHash: 'h',
        writerGeneration: 1,
      })
      if (!reservation.ok) throw new Error('expected child spend reservation')
      expect(await computeRemainingTreeCredits(store, 'root')).toBe(1)
      await store.settleOrigin({
        permitId: reservation.permitId,
        originSessionKey: guard.record.childKey,
        originCostSeq: 1,
        actualMicro: 250_000n,
        complete: true,
        creditSource: 'estimated',
      })
      expect(await computeRemainingTreeCredits(store, 'root')).toBe(1)
      expect(await store.casState(guard.record.childKey, guard.record.stateRevision, state)).toBe(true)
      expect(await computeRemainingTreeCredits(store, 'root')).toBe(2.75)
      await (await ChildAdmissionGuard.reserve(store, input('replacement', 2.75))).release()
    },
  )

  it.each(['throw', 'abort'])('releases the only slot and cap after %s during bind', async (failure) => {
    const { store, input } = await budgetStore(backend, 1)
    const req = { ...input('a', 1), maxFanOut: 1 }
    const first = await ChildAdmissionGuard.reserve(store, req)
    const observer = await ChildAdmissionGuard.reserve(store, req)
    await observer.release()
    await expect(
      ChildAdmissionGuard.reserve(store, { ...input('b', 1), maxFanOut: 1 }),
    ).rejects.toMatchObject({
      code: 'E_CHILD_LIMIT',
      detail: { limit: expect.any(Number), active: expect.any(Number), activeChildKeys: expect.any(Array) },
    })
    const controller = new AbortController()
    await expect(
      first.bind(async () => {
        if (failure === 'throw') throw new Error(failure)
        controller.abort(new Error('abort'))
      }, controller.signal),
    ).rejects.toThrow(failure)
    await Promise.all([first.release(), first.release()])
    expect(await store.lookupByKey(req.childKey)).toMatchObject({
      state: 'failed',
      creationPhase: 'cancelled',
    })
    await (await ChildAdmissionGuard.reserve(store, { ...input('b', 1), maxFanOut: 1 })).release()
  })

  it('accounts for unbounded children and keeps their floor out of spend', async () => {
    const { store, input } = await budgetStore(backend, 3)
    const first = await ChildAdmissionGuard.reserve(store, input('unbounded', null))
    const duplicate = { ...input('another', null), workspaceId: 'ws/unbounded' }
    await expect(store.createDelegatedChild(duplicate)).rejects.toThrow()
    expect(await store.lookupByKey(duplicate.childKey)).toBeNull()
    expect((await store.workspace(duplicate.workspaceId))?.childKey).toBe(first.record.childKey)
    expect(await computeRemainingTreeCredits(store, 'root', 4)).toBe(2.25)
    await expect(ChildAdmissionGuard.reserve(store, input('too-big', 3))).rejects.toMatchObject({
      code: 'E_BUDGET',
    })
    await first.release()
    expect(await computeRemainingTreeCredits(store, 'root', 4)).toBe(3)
  })

  it('sub-allocates nested child budgets from the delegating parent cap without double-counting ancestors', async () => {
    const { store, nestedInput } = await budgetStore(backend, 10)

    const c1 = await ChildAdmissionGuard.reserve(store, nestedInput('c1', 'parent', 10, 1))
    expect(await computeRemainingTreeCredits(store, 'root', 8)).toBe(0)
    expect(await computeRemainingTreeCredits(store, 'root', 8, c1.record.childKey)).toBe(10)
    await expect(ChildAdmissionGuard.reserve(store, nestedInput('c2', 'parent', 1, 1))).rejects.toMatchObject(
      { code: 'E_BUDGET', detail: { remainingCredits: 0, requestedCredits: 1 } },
    )

    const g1 = await ChildAdmissionGuard.reserve(store, nestedInput('g1', c1.record.childKey, 1, 2))
    await store.ensureRootScope('other', capToMicrocredits(10))
    await expect(
      ChildAdmissionGuard.reserve(store, {
        ...nestedInput('foreign', g1.record.childKey, 1, 3),
        rootTaskId: 'other',
      }),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 0 } })
    expect(await computeRemainingTreeCredits(store, 'root', 8, c1.record.childKey)).toBe(9)
    expect(await computeRemainingTreeCredits(store, 'root', 8, g1.record.childKey)).toBe(1)

    const gg1 = await ChildAdmissionGuard.reserve(store, nestedInput('gg1', g1.record.childKey, 1, 3))
    expect(await computeRemainingTreeCredits(store, 'root', 8, g1.record.childKey)).toBe(0)
    await expect(
      ChildAdmissionGuard.reserve(store, nestedInput('gg2', g1.record.childKey, 0.5, 3)),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 0, requestedCredits: 0.5 } })

    const g2 = await ChildAdmissionGuard.reserve(store, nestedInput('g2', c1.record.childKey, 9, 2))
    expect(await computeRemainingTreeCredits(store, 'root', 8, c1.record.childKey)).toBe(0)
    await expect(
      ChildAdmissionGuard.reserve(store, nestedInput('g3', c1.record.childKey, 1, 2)),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 0, requestedCredits: 1 } })

    await gg1.release()
    await g2.release()
    await g1.release()
    await c1.release()
  })

  it('enforces outer ancestor spend alongside nested sibling reservations', async () => {
    const { store, nestedInput } = await budgetStore(backend, 10)

    const c1 = await ChildAdmissionGuard.reserve(store, nestedInput('c1', 'parent', 10, 1))
    const g1 = await ChildAdmissionGuard.reserve(store, nestedInput('g1', c1.record.childKey, 4, 2))
    const rootSpend = await store.reserve({
      rootTaskId: 'root',
      scopeIds: ['root:root'],
      qMicro: capToMicrocredits(3),
      effectId: 'root-turn',
      requestHash: 'root-h',
      writerGeneration: 1,
    })
    if (!rootSpend.ok) throw new Error('expected root spend reservation')
    await store.settleOrigin({
      permitId: rootSpend.permitId,
      originSessionKey: 'parent',
      originCostSeq: 1,
      actualMicro: capToMicrocredits(3),
      complete: true,
      creditSource: 'estimated',
    })

    expect(await computeRemainingTreeCredits(store, 'root', 8, c1.record.childKey)).toBe(3)
    await expect(
      ChildAdmissionGuard.reserve(store, nestedInput('g2-over', c1.record.childKey, 5, 2)),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 3, requestedCredits: 5 } })

    const g2 = await ChildAdmissionGuard.reserve(store, nestedInput('g2-fit', c1.record.childKey, 3, 2))
    expect(await computeRemainingTreeCredits(store, 'root', 8, c1.record.childKey)).toBe(0)
    await g2.release()
    const scopeIds = g1.record.ancestorScopeIds
    const request = {
      rootTaskId: 'root',
      scopeIds,
      qMicro: capToMicrocredits(3),
      effectId: 'grandchild-turn',
      requestHash: 'grandchild',
      writerGeneration: 1,
    }
    for (const invalid of [
      [],
      [...scopeIds, g1.record.budgetScopeId],
      ['root:root', g1.record.budgetScopeId],
    ]) {
      await expect(store.reserve({ ...request, scopeIds: invalid })).resolves.toMatchObject({
        ok: false,
        reason: 'invalid',
      })
    }
    const permit = await store.reserve(request)
    if (!permit.ok) throw new Error('expected grandchild spend reservation')
    const origin = {
      permitId: permit.permitId,
      originSessionKey: g1.record.childKey,
      originCostSeq: 1,
      complete: true,
      creditSource: 'estimated' as const,
    }
    await expect(store.settleOrigin({ ...origin, actualMicro: -1n })).rejects.toMatchObject({
      code: 'E_BUDGET',
    })
    expect(await store.scopeForChild(g1.record.childKey)).toMatchObject({
      heldMicro: request.qMicro,
      settledMicro: 0n,
    })
    expect(await computeRemainingTreeCredits(store, 'root', 8, g1.record.childKey)).toBe(1)
    await expect(store.settleOrigin({ ...origin, actualMicro: capToMicrocredits(5) })).rejects.toMatchObject({
      code: 'E_BUDGET',
    })
    expect(await computeRemainingTreeCredits(store, 'root', 8, g1.record.childKey)).toBe(0)
    expect(await computeRemainingTreeCredits(store, 'root', 8, c1.record.childKey)).toBe(2)
    await g1.release()
    await c1.release()
  })

  it('uses the immediate enclosing scope floor for unbounded grandchildren', async () => {
    const { store, nestedInput } = await budgetStore(backend, 10, 4)

    const c1 = await ChildAdmissionGuard.reserve(store, nestedInput('c1', 'parent', 0.5, 1))
    const c2 = await ChildAdmissionGuard.reserve(store, nestedInput('c2', 'parent', 9.5, 1))
    const g1 = await ChildAdmissionGuard.reserve(store, nestedInput('g1', c1.record.childKey, null, 2))
    expect(await computeRemainingTreeCredits(store, 'root', 4, c1.record.childKey)).toBe(0.375)
    await expect(
      ChildAdmissionGuard.reserve(store, nestedInput('g2-over', c1.record.childKey, 0.5, 2)),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 0.375, requestedCredits: 0.5 } })
    const g2 = await ChildAdmissionGuard.reserve(store, nestedInput('g2-fit', c1.record.childKey, 0.375, 2))
    await g2.release()
    await g1.release()
    await c2.release()
    await c1.release()
  })

  it('preserves surviving paused grandchild reservations after their parent completes', async () => {
    const { store, nestedInput } = await budgetStore(backend, 10)

    const c1 = await ChildAdmissionGuard.reserve(store, nestedInput('c1', 'parent', 10, 1))
    await c1.bind(async (r) => {
      expect(await store.commitCreatingChild({ ...r, expectedRevision: r.creationRevision })).toBe(true)
    })
    const g = await ChildAdmissionGuard.reserve(store, nestedInput('g', c1.record.childKey, 6, 2))
    await g.bind(async (r) => {
      expect(await store.commitCreatingChild({ ...r, expectedRevision: r.creationRevision })).toBe(true)
    })
    const gLive = await store.lookupByKey(g.record.childKey)
    expect(gLive).not.toBeNull()
    if (!gLive) return
    expect(await store.casState(gLive.childKey, gLive.stateRevision, 'paused')).toBe(true)
    const c1Live = await store.lookupByKey(c1.record.childKey)
    expect(c1Live).not.toBeNull()
    if (!c1Live) return
    expect(await store.casState(c1Live.childKey, c1Live.stateRevision, 'completed')).toBe(true)

    expect(await computeRemainingTreeCredits(store, 'root', 8)).toBe(4)
    await expect(
      ChildAdmissionGuard.reserve(store, nestedInput('c2-over', 'parent', 10, 1)),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 4, requestedCredits: 10 } })

    const c2 = await ChildAdmissionGuard.reserve(store, nestedInput('c2-fit', 'parent', 4, 1))
    expect(await computeRemainingTreeCredits(store, 'root', 8)).toBe(0)
    await c2.release()

    const retained = await ChildAdmissionGuard.reserve(
      store,
      nestedInput('retained', g.record.childKey, null, 3),
    )
    await retained.bind(async (r) => {
      expect(await store.commitCreatingChild({ ...r, expectedRevision: r.creationRevision })).toBe(true)
    })
    expect(await store.casState(retained.record.childKey, retained.record.stateRevision, 'idle')).toBe(true)
    const gPaused = await store.lookupByKey(g.record.childKey)
    expect(gPaused).not.toBeNull()
    if (!gPaused) return
    expect(await store.casState(gPaused.childKey, gPaused.stateRevision, 'completed')).toBe(true)
    expect(await computeRemainingTreeCredits(store, 'root', 8)).toBe(9.25)
    const sibling = await ChildAdmissionGuard.reserve(store, nestedInput('sibling', 'parent', 7, 1))
    expect(await computeRemainingTreeCredits(store, 'root', 8, retained.record.childKey)).toBe(2.25)
    const nested = await ChildAdmissionGuard.reserve(
      store,
      nestedInput('nested', retained.record.childKey, 2.25, 4),
    )
    expect(await computeRemainingTreeCredits(store, 'root', 8)).toBe(0)
    await nested.release()
    const idle = await store.lookupByKey(retained.record.childKey)
    if (!idle) throw new Error('expected idle child')
    expect(await store.casState(idle.childKey, idle.stateRevision, 'completed')).toBe(true)
    await sibling.release()
    expect(await computeRemainingTreeCredits(store, 'root', 8)).toBe(10)
  })

  it('keeps each unbounded child granted floor immutable across narrower role fan-out callers', async () => {
    const { store, nestedInput } = await budgetStore(backend, 4)

    const c = await ChildAdmissionGuard.reserve(store, nestedInput('c', 'parent', 4, 1, 8))
    const u = await ChildAdmissionGuard.reserve(store, nestedInput('u', c.record.childKey, null, 2, 8))
    expect(u.record.unboundedFloorMicro).toBe(500_000n)
    Reflect.set(u.record, 'unboundedFloorMicro', 0n)
    expect((await store.lookupByKey(u.record.childKey))?.unboundedFloorMicro).toBe(500_000n)
    const v = await ChildAdmissionGuard.reserve(store, nestedInput('v', u.record.childKey, null, 3, 4))
    expect(v.record.unboundedFloorMicro).toBe(1_000_000n)

    expect(await computeRemainingTreeCredits(store, 'root', 8, c.record.childKey)).toBe(2.5)
    await expect(
      ChildAdmissionGuard.reserve(store, nestedInput('sib-over', c.record.childKey, 3, 2, 8)),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 2.5, requestedCredits: 3 } })

    const sib = await ChildAdmissionGuard.reserve(store, nestedInput('sib-fit', c.record.childKey, 2.5, 2, 8))
    expect(await computeRemainingTreeCredits(store, 'root', 8, c.record.childKey)).toBe(0)
    await sib.release()
    await v.release()
    await u.release()
    await c.release()
  })
})

it('serializes concurrent nested admissions across separate SQLite connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'item07-nested-race-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const s1 = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  const s2 = createSqliteStorage({ file: join(dir, 'sessions.db'), tablesDir: join(dir, 'tables') })
  cleanup.push(
    () => s1.close(),
    () => s2.close(),
  )
  await s1.open('parent', { writerRunId: 'w1', ttlMs: 10_000 })
  const store1 = requireChildControl(s1)
  const store2 = requireChildControl(s2)
  await store1.ensureRootScope('root', capToMicrocredits(10))
  const c1 = await ChildAdmissionGuard.reserve(store1, {
    ...childInput(10, 'c1', 10),
    maxFanOut: 8,
  })
  const makeGrand = (id: string): CreateDelegatedChildInput => ({
    ...childInput(10, id, 6),
    childKey: `${c1.record.childKey}/${id}`,
    parentKey: c1.record.childKey,
    generationDepth: 2,
    maxFanOut: 8,
  })
  const outcomes = await Promise.allSettled([
    ChildAdmissionGuard.reserve(store1, makeGrand('g1')),
    ChildAdmissionGuard.reserve(store2, makeGrand('g2')),
  ])
  const winners = outcomes.flatMap((o) => (o.status === 'fulfilled' ? [o.value] : []))
  const losers = outcomes.flatMap((o) => (o.status === 'rejected' ? [o.reason] : []))
  expect(winners).toHaveLength(1)
  expect(losers).toHaveLength(1)
  expect(losers[0]).toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 4, requestedCredits: 6 } })
  for (const w of winners) await w.release()
  // Both connections opened before the optional floor table existed. A failed first insert rolls back its DDL too.
  const shared = { ...makeGrand('shared'), childCapMicro: null, maxFanOut: 16 }
  await expect(store1.createDelegatedChild({ ...shared, workspaceId: 'ws/c1' })).rejects.toThrow(
    /UNIQUE constraint failed: child_workspaces.workspace_id/,
  )
  expect(await store2.lookupByKey(shared.childKey)).toBeNull()
  expect(s2.coreTableNames()).not.toContain('child_unbounded_floors')
  const [first, second] = await Promise.all([
    store1.createDelegatedChild(shared),
    store2.createDelegatedChild({ ...makeGrand('second'), childCapMicro: null }),
  ])
  expect([first.status, second.status]).toEqual(['created', 'created'])
  expect((await store2.lookupByKey(shared.childKey))?.unboundedFloorMicro).toBe(625_000n)
  expect(await computeRemainingTreeCredits(store1, 'root', 8, c1.record.childKey)).toBe(8.375)

  // Older stores persisted only the child identity. No later caller knows that child's original fan-out.
  const legacy = new DatabaseSync(join(dir, 'sessions.db'))
  try {
    legacy.exec('DROP TABLE child_unbounded_floors')
    expect(await computeRemainingTreeCredits(store1, 'root', 16, c1.record.childKey)).toBe(8)
    await expect(
      ChildAdmissionGuard.reserve(store2, {
        ...makeGrand('legacy-over'),
        childCapMicro: 8_100_000n,
        maxFanOut: 16,
      }),
    ).rejects.toMatchObject({ code: 'E_BUDGET', detail: { remainingCredits: 8 } })
    // Older SQLite writers could persist a negative settlement. It cannot fund another admission.
    legacy.prepare("UPDATE budget_scopes SET settled_micro = '-1000000' WHERE scope_id = ?").run('root:root')
    await expect(ChildAdmissionGuard.reserve(store2, makeGrand('negative'))).rejects.toMatchObject({
      code: 'E_BUDGET',
      detail: { remainingCredits: 0 },
    })
  } finally {
    legacy.close()
  }
  await c1.release()
})

const mutation = {
  toolUseId: 'u1',
  name: 'payment_charge',
  args: { paymentId: 'p1', amount: 15 },
  resolvedPolicy: { isReadOnly: false, replay: 'never' },
}
async function fenceSession(storage = new MemoryStorage(), key = 'test') {
  const { session } = await openSession({ key, storage, provider: fakeProvider([]) })
  cleanup.push(() => session.close())
  return session
}

describe('uncertain outcomes', () => {
  it('matches canonical arguments only for the same tool when no transaction key exists', async () => {
    const s = await fenceSession()
    await recordUncertainEffect(s, { ...mutation, args: { path: 'note', body: 'a' } }, 'effect1')
    const retry = { ...mutation, args: { body: 'a', path: 'note' }, toolUseId: 'u2' }
    expect((await checkUncertainRetryFence(s, retry))?.code).toBe('E_VERIFICATION_REQUIRED')
    expect(await checkUncertainRetryFence(s, { ...retry, name: 'independent' })).toBeUndefined()
    expect(
      await checkUncertainRetryFence(s, { ...retry, args: { path: 'other', body: 'a' } }),
    ).toBeUndefined()
  })

  it.each(['idempotencyKey', 'orderId', 'paymentId', 'transactionId'])(
    'retains the same %s across restarts without blocking a different transaction',
    async (key) => {
      const storage = new MemoryStorage()
      const s = await fenceSession(storage)
      await recordUncertainEffect(s, { ...mutation, args: { [key]: 'first' } }, 'effect1')
      await s.close()
      const resumed = await fenceSession(storage)
      const retry = {
        ...mutation,
        toolUseId: 'u2',
        name: 'second_gateway',
        args: { [key]: 'first', amount: 42 },
      }
      expect((await checkUncertainRetryFence(resumed, retry))?.code).toBe('E_VERIFICATION_REQUIRED')
      expect(
        await checkUncertainRetryFence(resumed, { ...retry, args: { [key]: 'second', amount: 42 } }),
      ).toBeUndefined()
    },
  )

  it('blocks repeat writes across tool, target reference and replay policy changes', async () => {
    const s = await fenceSession()
    expect(await checkUncertainRetryFence(s, mutation)).toBeUndefined()
    await recordUncertainEffect(s, mutation, 'effect1')
    await recordUncertainEffect(s, mutation, 'effect1')
    expect(await s.scan({ type: 'x/core/uncertain-effect-fence', limit: 100 })).toHaveLength(1)
    for (const changed of [
      { args: { amount: 15, paymentId: 'p1' } },
      { args: { paymentId: 'p1', amount: 16 } },
      { name: 'other_gateway', args: { paymentId: 'p1', window: 'new', lease: 'new' } },
      { resolvedPolicy: { isReadOnly: false, replay: 'idempotent' } },
      { resolvedPolicy: { isReadOnly: true, isDestructive: true, replay: 'safe' } },
    ]) {
      expect(await checkUncertainRetryFence(s, { ...mutation, ...changed, toolUseId: 'u2' })).toMatchObject({
        code: 'E_VERIFICATION_REQUIRED',
      })
    }
    for (const changed of [
      { args: { paymentId: 'p2', amount: 15 } },
      { name: 'write_note', args: { path: 'other.txt' } },
    ])
      expect(await checkUncertainRetryFence(s, { ...mutation, ...changed, toolUseId: 'u3' })).toBeUndefined()
    expect(await listUncertainEffects(s)).toMatchObject([
      { toolName: mutation.name, effectId: 'effect1', argsHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ])
  })

  it.each([
    { path: 'reports/payments' },
    { path: 'reports/payments/q1' },
    { paymentId: 'p1' },
    { paymentId: 'p2' },
    {},
  ])('keeps a real failed write fenced after a successful read of %j', async (readArgs) => {
    const storage = new MemoryStorage()
    const registry = new ToolRegistry()
    const write = vi.fn(async (input) => {
      if (input.paymentId === 'p1') throw new Error('connection lost after send')
      return { content: [{ type: 'text' as const, text: 'independent write' }] }
    })
    const read = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
    registry.add(writeTool(write), { source: 'test', trust: 'builtin' })
    registry.add(readTool(read), { source: 'test', trust: 'builtin' })
    const args = { paymentId: 'p1', path: 'reports/payments/q1' }
    const ask = vi.fn(async () => ({ ticket: 'T1', expiresAt: '2099-01-01T00:00:00Z' }))
    const { session, log } = await openSession({
      storage,
      registry,
      provider: fakeProvider([
        toolTurn('write_note', args),
        toolTurn('read', readArgs),
        toolTurn('write_note', { paymentId: 'p2' }),
        toolTurn('write_note', args),
        textTurn('done'),
      ]),
      seams: fakeSeams({ approval: { ask } }),
    })
    cleanup.push(() => session.close())
    await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'run' }] })
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      'completed',
    )
    expect(write.mock.calls.map(([input]) => input.paymentId)).toEqual(['p1', 'p2'])
    expect(read).toHaveBeenCalledTimes(1)
    expect(ask).not.toHaveBeenCalled()
    expect(await session.decisions.list()).toEqual([])
    expect((await log.scan({ type: 'tool/result', limit: 100 })).map((row) => row.data)).toMatchObject([
      { code: 'TOOL_OUTCOME_UNKNOWN' },
      { content: [{ text: 'ok' }] },
      { content: [{ text: 'independent write' }] },
      { code: 'E_VERIFICATION_REQUIRED' },
    ])
    await session.close()
    const retry = { ...mutation, name: 'write_note', args }
    expect((await checkUncertainRetryFence(await fenceSession(storage, 'k'), retry))?.code).toBe(
      'E_VERIFICATION_REQUIRED',
    )
  })

  it.each(['pending', 'verified', 'happened', 'not-happened'] as const)(
    'restores the pending effect despite legacy %s history and isolates sessions',
    async (answer) => {
      const storage = new MemoryStorage()
      const s = await fenceSession(storage)
      await recordUncertainEffect(s, mutation, 'effect1')
      if (answer !== 'pending') {
        const change =
          answer === 'verified'
            ? { kind: 'verified', verifiedByToolUseId: 'read' }
            : { kind: 'human', answer }
        await s.append([
          s.ev(
            'x/core/uncertain-effect-fence',
            { ...change, sessionKey: s.key, toolUseId: 'u1' },
            { ignorable: true },
          ),
        ])
      }
      await s.close()
      const resumed = await fenceSession(storage)
      await restoreUncertainEffectFence(resumed)
      expect((await checkUncertainRetryFence(resumed, mutation))?.code).toBe('E_VERIFICATION_REQUIRED')
      expect(await listUncertainEffects(resumed)).toMatchObject([{ toolUseId: 'u1', effectId: 'effect1' }])
      expect(await checkUncertainRetryFence(await fenceSession(storage, 'other'), mutation)).toBeUndefined()
    },
  )
})

function notice(id: number) {
  return {
    childKey: `p/${id}`,
    commandId: `command-${id}`,
    resultSeq: id + 10,
    system: {
      source: 'agnes/child',
      type: 'child-completed',
      data: { result: `closing-${id}`, status: 'completed' },
      summary: `closing-${id}`,
    },
  }
}

function queue(options = {}) {
  vi.useFakeTimers()
  const controller = new AbortController()
  const owner = { parentKey: 'p', parentEpoch: controller.signal }
  const wakes: ReturnType<typeof completionBatch>[] = []
  const q = new ChildNoticeCoalescer(
    owner,
    async (entries) => {
      wakes.push(completionBatch(entries))
    },
    options,
  )
  return { q, wakes, owner, controller }
}

describe('background completion notices', () => {
  it('coalesces three completions, deduplicates command IDs and flushes as the last child goes idle', async () => {
    const { q, wakes, owner } = queue()
    const deliveries = [q.enqueue(owner, notice(1)), q.enqueue(owner, notice(1))]
    vi.advanceTimersByTime(45)
    const second = notice(2)
    const capsule = JSON.stringify({
      artifact: 'a'.repeat(700),
      build: 'passed',
      test: 'green',
      ref: 'release',
    })
    second.system.data.result = capsule
    deliveries.push(q.enqueue(owner, { ...second, handoffOnly: true }))
    expect(wakes).toHaveLength(0)
    deliveries.push(q.enqueue(owner, { ...notice(3), omitClosingText: true }, true))
    expect(wakes).toHaveLength(1)
    expect(wakes[0]).toMatchObject({
      type: 'child-batch-completed',
      presentation: { kind: 'child-completed', status: 'completed' },
      data: {
        children: [1, 2, 3].map((i) => ({
          childKey: `p/${i}`,
          commandId: `command-${i}`,
          resultSeq: i + 10,
          ...(i === 2 ? { handoff: capsule } : {}),
        })),
      },
    })
    expect(JSON.stringify(wakes)).not.toContain('closing-3')
    await Promise.all(deliveries)
  })

  it('delivers concurrent durable completions to one actual inbox item and deduplicates regrouped retries', async () => {
    const storage = new MemoryStorage()
    const parent = await fenceSession(storage, 'parent')
    await storage.ensureRootScope('root', capToMicrocredits(3))
    const records = await Promise.all(
      ['a', 'b', 'c'].map(async (key) => {
        const guard = await ChildAdmissionGuard.reserve(storage, {
          ...childInput(3, key, 1),
          creationId: `parent:main:background:${key}`,
        })
        return guard.bind(async (row) => {
          await storage.commitCreatingChild({ ...row, expectedRevision: row.creationRevision })
          await storage.casState(row.childKey, row.stateRevision, 'completed')
          return row
        })
      }),
    )
    const deliver = (r: (typeof records)[number]) => deliverCoalescedChildCompletion(parent, r, 'completed')
    await Promise.all(records.map(deliver))
    for (const r of records) await deliver(r)
    await recoverChildCompletions(parent)
    const inbox = parent.latest('inbox') as {
      items: { system: { data: { children: { childKey: string }[] } } }[]
    }
    expect(inbox.items).toHaveLength(1)
    expect(inbox.items[0]?.system.data.children.map((c) => c.childKey).sort()).toEqual([
      'parent/a',
      'parent/b',
      'parent/c',
    ])
  })

  it('honors the quiet window, hard deadline and zero-window mode', async () => {
    const { q, owner, wakes } = queue()
    const deliveries = [q.enqueue(owner, notice(1))]
    vi.advanceTimersByTime(100)
    deliveries.push(q.enqueue(owner, notice(2)))
    vi.advanceTimersByTime(120)
    deliveries.push(q.enqueue(owner, notice(3)))
    vi.advanceTimersByTime(79)
    expect(wakes).toHaveLength(0)
    vi.advanceTimersByTime(1)
    expect(wakes).toHaveLength(1)
    deliveries.push(q.enqueue(owner, notice(4)))
    vi.advanceTimersByTime(150)
    expect(wakes).toHaveLength(2)
    await Promise.all(deliveries)
    const immediate = queue({ coalesceWindowMs: 0 })
    await immediate.q.enqueue(immediate.owner, notice(1))
    expect(immediate.wakes).toHaveLength(1)
    expect([0, 1, 2, 3, 4, 5].map((i) => pollWaitMetadata(i).suggestedWaitMs)).toEqual([
      5000, 10000, 30000, 60000, 300000, 300000,
    ])
  })

  it('drops stale epochs at flush and ignores a foreign owner', async () => {
    const { q, owner, controller, wakes } = queue()
    const delivery = q.enqueue(owner, notice(1))
    await q.enqueue({ ...owner, parentKey: 'elsewhere' }, notice(2), true)
    await q.enqueue({ ...owner, parentEpoch: new AbortController().signal }, notice(3), true)
    controller.abort()
    vi.advanceTimersByTime(150)
    await delivery
    expect(wakes).toEqual([])
  })
})

it('slims the shipped spawn prompt, preserves role and safety text, and bounds the structured handoff', () => {
  const sections = ['persona', 'channel-style', 'tools-available', 'coding-doctrine'].map((id, order) => ({
    id,
    order,
    source: id === 'tools-available' ? '@agnes/code' : `@agnes/code/prompts/${id}.md`,
    text: readFileSync(new URL(`../../code/prompts/${id}.md`, import.meta.url), 'utf8'),
  }))
  const role = {
    id: 'role',
    order: 10,
    source: 'deployment',
    text: 'Only inspect tickets. Never send a message.',
  }
  const tools = { id: 'tools:sdk', order: 150, source: '@agnes/code', text: 'ticket_get(id)' }
  sections.push(role, tools)
  const full = sections.map((s) => s.text).join('\n')
  const slim = childPromptBinding('spawn')?.provider.compose({}, sections) ?? []
  expect(slim).toEqual(expect.arrayContaining([role, tools, sections[3]]))
  const text = slim.map((s) => s.text).join('\n')
  expect(text.length).toBeLessThan(full.length * 0.6)
  expect(text).toContain(RESULT_DELIVERY_GUIDANCE)
  expect(childPromptSections('fork', sections)).toEqual(sections)
  const compact = compactChildHandoff('f'.repeat(3000), ['p'.repeat(250), '/verified'], 'r'.repeat(2000))
  expect(compact).toMatchObject({ verifiedPaths: ['/verified'], truncated: true })
  expect(JSON.stringify(compact).length).toBeLessThan(1200)
})
