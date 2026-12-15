import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHookState } from '../../src/runtime/hooks.js'
import { SessionRegistry } from '../../src/runtime/sessions.js'
import { tempStore, ticket } from './helpers.js'
import { hookHarness } from './hook-harness.js'

let temp: ReturnType<typeof tempStore>
beforeEach(() => {
  temp = tempStore()
})
afterEach(() => temp.close())

/** The owner's own sessions, including ones whose key looks like Superagent's but which the store never registered. */
const OWNER_SESSIONS = [
  '01HXOWNER',
  'superagent:orchestrator',
  'superagent:worker:t1',
  'superagent:worker:t1/01HXCHILD',
]
const notPromise = (value: unknown) =>
  expect(value instanceof Promise || typeof (value as { then?: unknown })?.then === 'function').toBe(false)

describe('hooks on sessions that are not Superagent sessions', () => {
  for (const state of ['not started', 'starting', 'stopped'] as const)
    it(`allow every tool and add no section while the service is ${state}, without waiting for it`, () => {
      const hooks = hookHarness()
      const registry = new SessionRegistry(temp.store)
      // Superagent's own sessions in this store have other ids than the owner's.
      registry.record({ kind: 'worker', ticketId: 't2' }, 'superagent:worker:t2')
      temp.store.tickets.save(ticket('t1', { state: 'ended' }))
      const deps = {
        registry,
        store: temp.store,
        unavailable: vi.fn(() => 'Superagent is starting'),
        prompt: { request: vi.fn(() => 'never') },
        liveNote: vi.fn(() => undefined),
      }
      if (state !== 'not started') hooks.cell.set(createHookState(deps))
      if (state === 'stopped') hooks.cell.clear()
      for (const key of OWNER_SESSIONS) {
        for (const tool of ['shell', 'read', 'orchestrator_report']) {
          const decision = hooks.toolCall(key, tool, { command: 'sleep 60', timeoutMs: 600_000 })
          notPromise(decision)
          expect(decision, `${key} ${tool}`).toEqual({ allow: true })
        }
        const context = hooks.context(key)
        notPromise(context)
        expect(context).toEqual({})
      }
      expect(deps.prompt.request).not.toHaveBeenCalled()
      expect(deps.liveNote).not.toHaveBeenCalled()
      if (state === 'starting') {
        // Superagent's own session is refused with the reason while the service is not ready, still synchronously.
        const refused = hooks.toolCall('superagent:worker:t2', 'shell', { command: 'ls' })
        notPromise(refused)
        expect(refused).toEqual({ allow: false, reason: 'Superagent is starting' })
        expect(hooks.context('superagent:worker:t2')).toEqual({})
      }
    })
})

describe("the ticket branch on a worker's gh pr create", () => {
  it('refuses another head in the worker session and its subagents, before gh runs, and leaves every other session alone', () => {
    const hooks = hookHarness()
    const registry = new SessionRegistry(temp.store)
    registry.record({ kind: 'orchestrator' }, 'superagent:orchestrator')
    registry.record({ kind: 'worker', ticketId: 't1' }, 'superagent:worker:t1')
    // The ticket's first own PR, which merged, came from agent/x.
    temp.store.tickets.save(
      ticket('t1', {
        execution: { name: 'x', directory: '/w/x', assignment: '' },
        follows: [{ thread: 'github:7', own: true, closed: { at: '', outcome: 'merged' } }],
      }),
    )
    temp.store.threads.save({
      key: 'github:7',
      ref: { source: 'github', id: '7' },
      createdAt: '',
      subscriptions: ['t1'],
      correlated: [],
      pending: [],
      meta: { number: 7, isPr: true, head: 'agent/x' },
    })
    hooks.cell.set(
      createHookState({
        registry,
        store: temp.store,
        unavailable: () => undefined,
        prompt: { request: () => 'section' },
        liveNote: () => undefined,
      }),
    )
    const other = { command: 'cd repo && gh pr create --head readme/agent/x --fill' }
    const windowsQuoted = { command: '& "C:\\Program Files\\GitHub CLI\\gh.exe" pr create --fill' }
    for (const key of ['superagent:worker:t1', 'superagent:worker:t1/01HXCHILD']) {
      expect(hooks.toolCall(key, 'shell', other), key).toEqual({
        allow: false,
        reason:
          "This ticket's PRs use branch agent/x; push your commits there and open the PR with gh pr create --head agent/x.",
      })
      expect(hooks.toolCall(key, 'shell', { command: 'gh pr create --fill' }), key).toEqual({
        allow: false,
        reason: "Open this ticket's PR with gh pr create --head agent/x.",
      })
      expect(hooks.toolCall(key, 'shell', windowsQuoted), key).toEqual({
        allow: false,
        reason: "Open this ticket's PR with gh pr create --head agent/x.",
      })
      expect(hooks.toolCall(key, 'shell', { command: 'gh pr create --head agent/x --fill' }), key).toEqual({
        allow: true,
      })
      // Only a shell command runs gh.
      expect(hooks.toolCall(key, 'read', other), key).toEqual({ allow: true })
    }
    // The main session, a session Superagent did not register and the owner's own session run it as they are.
    for (const key of ['superagent:orchestrator', 'superagent:worker:t2', '01HXOWNER'])
      expect(hooks.toolCall(key, 'shell', other), key).toEqual({ allow: true })
  })
})
