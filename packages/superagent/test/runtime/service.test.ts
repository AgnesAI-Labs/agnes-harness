// The managed service's hold of the process's hook state across generations: a generation that stops late leaves its
// successor's state alone, and the last stop leaves Superagent's sessions refused with their live notes, never unguarded.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProfileManagedInit } from '@agnes/extension-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { openStore } from '../../src/app/store.js'
import { SessionDelivery } from '../../src/runtime/delivery.js'
import { createHookStateHolder } from '../../src/runtime/hook-state.js'
import { closeGeneration, DATABASE_FILE, startService } from '../../src/runtime/index.js'
import { SessionRegistry } from '../../src/runtime/sessions.js'
import { fakeClient } from './fake-sdk.js'
import { ticket } from './helpers.js'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A generation's start: its grant over a fake client, and the shutdown it registers. */
function generation() {
  const stateDirectory = mkdtempSync(join(tmpdir(), 'superagent-service-'))
  dirs.push(stateDirectory)
  const shutdowns: ((reason: 'disable' | 'upgrade' | 'exit') => Promise<unknown>)[] = []
  const init = {
    bundledApp: {
      prepareSessionUpgrade: async () => {},
      stateDirectory,
      // The SDK client a grant carries, as the service checks it.
      client: {
        ...fakeClient().client,
        initialize: async () => {},
        close: async () => {},
        clientId: async () => 'superagent',
      },
      channels: { subscribe: () => () => {} },
      assertCurrent: () => {},
    },
    onShutdown: (handler: (typeof shutdowns)[number]) => shutdowns.push(handler),
    ready: () => {},
  } as unknown as ProfileManagedInit
  return { init, stateDirectory, shutdown: (reason: 'disable' | 'upgrade') => shutdowns[0]!(reason) }
}
const log = { warn: () => {} }
const settled = () => new Promise((resolve) => setImmediate(resolve))

describe('the service generations', () => {
  it("leave a newer generation's hook state to it, and leave Superagent's sessions refused after the last stop", async () => {
    const holder = createHookStateHolder()
    const first = generation()
    const second = generation()
    // The second generation's store knows the main session and its live note from an earlier run.
    const store = openStore(join(second.stateDirectory, DATABASE_FILE))
    new SessionRegistry(store).record({ kind: 'orchestrator' }, 'superagent:orchestrator')
    const registry = new SessionRegistry(store)
    registry.record({ kind: 'worker', ticketId: 'open' }, 'legacy-worker-without-prefix')
    store.tickets.save(
      ticket('open', {
        assignment: {
          state: 'ended',
          report: { state: 'failed', summary: 'Needs recovery', at: '2025-09-07T00:00:00.000Z' },
        },
      }),
    )
    const old = '2020-01-01T00:00:00.000Z'
    const recent = new Date().toISOString()
    for (const [id, by, at, state] of [
      ['ended', 'executor', old, 'ended'],
      ['completed', 'executor', recent, 'ended'],
      ['subscribed', 'executor', old, 'ended'],
      ['followed', 'executor', old, 'ended'],
      ['stopped', 'human', recent, 'ended'],
      ['running', 'executor', old, 'running'],
      ['pending', 'executor', old, 'pending'],
      ['undelivered', 'executor', old, 'ended'],
    ] as const) {
      registry.record({ kind: 'worker', ticketId: id }, `${id}-worker`)
      store.tickets.save(
        ticket(id, {
          assignment: { state },
          ended: { at, by, outcome: by === 'human' ? 'stopped' : 'completed' },
          ...(id === 'followed' ? { follows: [{ thread: 'chat:continuing', own: true }] } : {}),
          ...(id === 'undelivered'
            ? {
                inputs: [{ id: 'waiting', kind: 'text' as const, text: 'Follow up', at }],
                undelivered: ['waiting'],
              }
            : {}),
        }),
      )
    }
    store.threads.save({
      key: 'chat:continuing',
      ref: { source: 'chat', id: 'continuing' },
      createdAt: recent,
      subscriptions: ['subscribed'],
      correlated: [],
      pending: [],
      meta: {},
    })
    new SessionDelivery({ sessions: { handle: () => Promise.reject(new Error('unused')) }, store }).notify(
      'superagent:orchestrator',
      { content: 'Settings saved' },
    )
    store.close()

    await startService(first.init, holder, log)
    await settled()
    const service = await startService(second.init, holder, log)
    expect(new Set(service.upgradeSessionIds())).toEqual(
      new Set([
        'superagent:orchestrator',
        'legacy-worker-without-prefix',
        'completed-worker',
        'subscribed-worker',
        'followed-worker',
        'running-worker',
        'pending-worker',
        'undelivered-worker',
      ]),
    )
    await settled()
    const current = holder.get()
    // The first generation's stop finishes only now, after the second took over.
    await first.shutdown('upgrade')
    expect(holder.get()).toBe(current)

    await second.shutdown('disable')
    expect(() => service.upgradeSessionIds()).toThrow()
    const left = holder.get()
    const call = (sessionId: string) => left.guardTool({ sessionId, toolName: 'read', input: {} })
    expect(left.isSuperagentSession('superagent:orchestrator')).toBe(true)
    expect(call('superagent:orchestrator')).toMatch(/not running/)
    expect(left.promptSections('superagent:orchestrator')).toEqual({
      stable: [],
      liveNote: { id: 'superagent-notices', content: 'Settings saved' },
    })
    expect(left.isSuperagentSession('01OWNER')).toBe(false)
    expect(call('01OWNER')).toBeUndefined()
  })
})

describe("a generation's close", () => {
  it('closes the store even when leaving the stopped hook state fails', () => {
    const store = { close: vi.fn() }
    const hooks = {
      clear: () => {
        throw new Error('the store could not be read')
      },
    }
    expect(() => closeGeneration(hooks, store)).toThrow('the store could not be read')
    expect(store.close).toHaveBeenCalledOnce()
  })
})
