import { createMemoryAudit } from '@agnes/host-infrastructure/audit'
import { describe, expect, it } from 'vitest'
import type { Assembled } from '../src/runtime/assemble/assemble.js'
import { closeHost, Rollback } from '../src/runtime/lifecycle/lifecycle.js'
import { sessionHostRoutes } from '../src/runtime/lifecycle/session-host-routes.js'

describe('Rollback', () => {
  // The close order is the one claim the audit trail cannot make: `host.closed` being the last line
  // written says nothing about which layer came down first. The stack is what decides it, so the
  // order is observed here rather than inferred from a log.
  it('unwinds in the reverse of the order things were pushed', async () => {
    const r = new Rollback()
    const done: string[] = []
    for (const label of ['adapters', 'seams', 'kernel']) r.push(label, () => void done.push(label))
    expect(await r.unwind()).toEqual([])
    expect(done).toEqual(['kernel', 'seams', 'adapters'])
  })
  it('drains the stack as it runs, so a second unwind is a no-op', async () => {
    const r = new Rollback()
    let n = 0
    r.push('a', () => {
      n++
    })
    await r.unwind()
    await r.unwind()
    expect(n).toBe(1)
  })
  it('reports a failing teardown by label and still runs the layers under it', async () => {
    const r = new Rollback()
    const done: string[] = []
    r.push('under', () => void done.push('under'))
    r.push('broken', () => {
      throw new Error('teardown refused')
    })
    expect(await r.unwind()).toEqual(['broken'])
    expect(done).toEqual(['under'])
  })
  // A teardown that never settles strands everything below it just as thoroughly as one that throws,
  // and that is how a forced close used to leave the sqlite handle and the exec children open.
  it('bounds each entry, so one that never settles does not strand the layers under it', async () => {
    const r = new Rollback()
    const done: string[] = []
    r.push('under', () => void done.push('under'))
    r.push('hangs', () => new Promise<void>(() => {}))
    const t0 = Date.now()
    expect(await r.unwind({ timeoutMs: 20 })).toEqual(['hangs'])
    expect(done).toEqual(['under'])
    expect(Date.now() - t0).toBeLessThan(2000)
  })
  it('waits indefinitely when no deadline is given, which is the assembly-failure path', async () => {
    const r = new Rollback()
    let settled = false
    r.push('slow', async () => {
      await new Promise((res) => setTimeout(res, 30))
      settled = true
    })
    expect(await r.unwind()).toEqual([])
    expect(settled).toBe(true)
  })
})

describe('closeHost', () => {
  it('drains background child retirement before storage teardown without delaying sibling close', async () => {
    const events: string[] = []
    let release!: () => void
    const background = new Promise<void>((resolve) => {
      release = resolve
    })
    const rollback = new Rollback()
    rollback.push('storage', () => {
      events.push('storage:close')
    })
    const closing = closeHost(
      { rollback, ordinaryReconciliation: { close: async () => undefined } } as Assembled,
      new Set([
        {
          close: async () => {
            events.push('session:close')
          },
        },
      ]),
      { timeoutMs: 1000, audit: createMemoryAudit(), backgroundDrains: [background] },
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(events).toEqual(['session:close'])
    release()
    await closing
    expect(events).toEqual(['session:close', 'storage:close'])
  })

  it('records a failed background drain while still releasing storage', async () => {
    const audit = createMemoryAudit()
    const rollback = new Rollback()
    let released = false
    rollback.push('storage', () => {
      released = true
    })
    await closeHost(
      { rollback, ordinaryReconciliation: { close: async () => undefined } } as Assembled,
      new Set(),
      { timeoutMs: 1000, audit, backgroundDrains: [Promise.reject(new Error('drain failed'))] },
    )
    expect(released).toBe(true)
    expect(audit.events.at(-1)).toMatchObject({
      kind: 'host.closed',
      detail: { failed: ['background-drain'] },
    })
  })

  it('keeps storage open after the shutdown deadline until child retirement settles', async () => {
    const audit = createMemoryAudit()
    const rollback = new Rollback()
    let released = false
    let finish!: () => void
    const background = new Promise<void>((resolve) => {
      finish = resolve
    })
    rollback.push('storage', () => {
      released = true
    })
    await closeHost(
      { rollback, ordinaryReconciliation: { close: async () => undefined } } as Assembled,
      new Set(),
      { timeoutMs: 1, audit, backgroundDrains: [background] },
    )
    expect(released).toBe(false)
    expect(audit.events.some((event) => event.kind === 'host.closed')).toBe(false)
    finish()
    await expect.poll(() => released).toBe(true)
    expect(audit.events.at(-1)).toMatchObject({ kind: 'host.closed', detail: { forced: true } })
  })

  it('seals and drains ordinary reconciliation before unwinding the plugin tree', async () => {
    const events: string[] = []
    let releaseReconcile!: () => void
    const inFlight = new Promise<void>((resolve) => {
      releaseReconcile = resolve
    })
    const rollback = new Rollback()
    rollback.push('ordinary-plugin-tree', () => {
      events.push('tree:close')
    })
    const reconciliation = {
      close: () => {
        events.push('reconcile:close')
        return inFlight.then(() => {
          events.push('reconcile:settled')
        })
      },
    }
    const audit = createMemoryAudit()

    const closing = closeHost({ rollback, ordinaryReconciliation: reconciliation } as Assembled, new Set(), {
      timeoutMs: 100,
      audit,
    })
    await Promise.resolve()
    expect(events).toEqual(['reconcile:close'])

    releaseReconcile()
    await closing
    expect(events).toEqual(['reconcile:close', 'reconcile:settled', 'tree:close'])
  })

  it('starts every session close concurrently and tears down only after a forced drain later settles', async () => {
    const rollback = new Rollback()
    const closed: string[] = []
    rollback.push('shared', () => void closed.push('shared'))
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const started: string[] = []
    const sessions = new Set([
      {
        async close() {
          started.push('held')
          await held
          closed.push('held')
        },
      },
      {
        async close() {
          started.push('ready')
          closed.push('ready')
        },
      },
    ])
    const audit = createMemoryAudit()
    await closeHost(
      { rollback, ordinaryReconciliation: { close: async () => undefined } } as Assembled,
      sessions,
      { timeoutMs: 20, audit },
    )

    expect(started).toEqual(['held', 'ready'])
    expect(closed).toEqual(['ready'])
    expect(audit.events.some((event) => event.kind === 'host.closed')).toBe(false)

    release()
    await expect.poll(() => closed).toEqual(['ready', 'held', 'shared'])
    expect(audit.events.at(-1)).toMatchObject({ kind: 'host.closed', detail: { forced: true } })
  })

  it('bounds a stuck reconcile wait and postpones rollback until that drain settles', async () => {
    const rollback = new Rollback()
    const events: string[] = []
    rollback.push('ordinary-plugin-tree', () => void events.push('tree:close'))
    let release!: () => void
    const reconciliation = new Promise<void>((resolve) => {
      release = resolve
    })
    const audit = createMemoryAudit()

    await closeHost(
      {
        rollback,
        ordinaryReconciliation: { close: () => reconciliation.then(() => void events.push('reconciled')) },
      } as Assembled,
      new Set(),
      { timeoutMs: 1, audit },
    )
    expect(events).toEqual([])
    expect(audit.events.some((event) => event.kind === 'host.closed')).toBe(false)

    release()
    await expect.poll(() => events).toEqual(['reconciled', 'tree:close'])
    expect(audit.events.at(-1)).toMatchObject({ kind: 'host.closed', detail: { forced: true } })
  })
})

it('retains an Observer facade lease until original-owner close drains across a cold owner transition', async () => {
  let release!: () => void
  const drain = new Promise<void>((resolve) => {
    release = resolve
  })
  let live = 0,
    peak = 0,
    entered!: () => void
  const closing = new Promise<void>((resolve) => {
    entered = resolve
  })
  const make = (name: string) => ({
    kernel: {},
    observerBackend: async (
      _id: string | undefined,
      operation: string,
      input: unknown,
      actualSignal: AbortSignal,
      scope?: unknown,
    ) => {
      if (operation === 'otlp.prepare.local') return { scope, signal: actualSignal }
      if (operation === 'snapshot.open') {
        live++
        peak = Math.max(peak, live)
        return { supported: true, leaseId: name }
      }
      if ((input as { leaseId: string }).leaseId !== name) throw Error('wrong owner')
      if (operation === 'snapshot.close') {
        if (name === 'cold') {
          entered()
          await drain
        }
        live--
      }
      return {}
    },
  })
  let owner = make('cold')
  const route = sessionHostRoutes(
    () => owner as never,
    () => owner as never,
    () => owner as never,
  ).observerBackend!
  const signal = new AbortController().signal
  const originalScope = Object.freeze({
    signal,
    destinationKey: 'a'.repeat(64),
    beforeSend: () => true,
    authorizeSend: async () => {},
  })
  const prepared = (await route('s', 'otlp.prepare.local', {}, signal, originalScope)) as {
    scope?: unknown
    signal?: unknown
  }
  expect(prepared.scope).toBe(originalScope)
  expect(prepared.signal).toBe(originalScope.signal)
  const lease = (await route('s', 'snapshot.open', { toSeq: 1 }, signal)) as { leaseId: string }
  owner = make('opened')
  const close = route('s', 'snapshot.close', lease, signal)
  await closing
  try {
    await expect(route('s', 'snapshot.open', { toSeq: 1 }, signal)).rejects.toThrow('observerSnapshotBusy')
    expect(live).toBe(1)
  } finally {
    release()
    await close
  }
  expect(live).toBe(0)
  const next = await route('s', 'snapshot.open', { toSeq: 1 }, signal)
  await route('s', 'snapshot.close', next, signal)
  expect(live).toBe(0)
  expect(peak).toBe(1)
})
