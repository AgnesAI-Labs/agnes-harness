import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Provider, RequestBody } from '@agnes/protocol'
import { expect, it } from 'vitest'
import {
  acquireContextTransport,
  configureContextQuota,
  contextTransportQuota,
} from '../../src/runtime/sessions/context-quota.js'

const requestFor = (id: string): RequestBody => ({
  kind: 'inference',
  sessionKey: `session-${id}`,
  slot: 'primary',
  route: 'local',
  model: 'fixture',
  contractId: null,
  derivedHash: 'a'.repeat(64),
  system: '',
  messages: [],
  tools: [],
})

type Deferred = { promise: Promise<void>; resolve: () => void; reject: (error: Error) => void }

function deferred(): Deferred {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function controlledProvider(
  quota: ReturnType<typeof contextTransportQuota>,
  hooks?: {
    transportSignals?: Map<string, AbortSignal>
    externalDrains?: Map<string, Deferred>
  },
) {
  let active = 0
  let maxActive = 0
  const entered: string[] = []
  const gates = new Map<string, Deferred>()
  const onEnterWaiters: Array<() => void> = []
  const notifyEnter = () => {
    for (const notify of onEnterWaiters.splice(0)) notify()
  }
  const source: Provider = {
    physicalSendGate: true,
    models: () => [],
    async *infer(wire, options) {
      const id = wire.sessionKey
      const drain = hooks?.externalDrains?.get(id) ?? deferred()
      const gate = deferred()
      gates.set(id, gate)
      const transportSignal = hooks?.transportSignals?.get(id)
      try {
        if (!options.beforePhysicalSend) throw new Error('missing beforePhysicalSend')
        const check = await options.beforePhysicalSend(
          { attemptId: id, route: wire.route, model: wire.model, sentHash: wire.derivedHash },
          transportSignal ? { drained: drain.promise, signal: transportSignal } : { drained: drain.promise },
        )
        check?.()
        active++
        if (active > maxActive) maxActive = active
        entered.push(id)
        notifyEnter()
        await gate.promise
        yield { type: 'done', reason: 'stop' }
      } finally {
        if (entered.includes(id)) active--
        if (!hooks?.externalDrains?.has(id)) drain.resolve()
      }
    },
  }
  const provider = quota.provider(source)
  const run = async (id: string, signal = new AbortController().signal) => {
    let sawDone = false
    for await (const event of provider.infer(requestFor(id), {
      signal,
      toolNames: [],
      beforePhysicalSend: async () => {},
    })) {
      if (event.type === 'done') sawDone = true
    }
    return sawDone
  }
  const waitForEntered = async (count: number) => {
    while (entered.length < count) {
      await new Promise<void>((resolve) => {
        onEnterWaiters.push(resolve)
      })
    }
  }
  const release = (id: string) => {
    gates.get(`session-${id}`)?.resolve()
  }
  return {
    run,
    release,
    waitForEntered,
    entered,
    active: () => active,
    maxActive: () => maxActive,
  }
}

it('default configureContextQuota runs at least 5 concurrent foreground inferences without skipped-busy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-quota-default-'))
  try {
    configureContextQuota(dir)
    const quota = contextTransportQuota(dir)
    const ctrl = controlledProvider(quota)
    const ids = ['parent', 'sub-1', 'sub-2', 'sub-3', 'sub-4', 'sub-5']
    const pending = ids.map((id) => ctrl.run(id))
    await ctrl.waitForEntered(ids.length)
    expect(ctrl.active()).toBe(ids.length)
    expect(ctrl.maxActive()).toBe(ids.length)
    for (const id of ids) ctrl.release(id)
    expect(await Promise.all(pending)).toEqual(ids.map(() => true))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('queues concurrent foreground inferences under tight concurrency, cancels waiters cleanly, and keeps sideCallQuota fail-fast', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agh-quota-queue-'))
  try {
    configureContextQuota(dir, 2)
    const quota = contextTransportQuota(dir)
    const transportAbort = new AbortController()
    const earlyDrain = deferred()
    earlyDrain.promise.catch(() => undefined)
    const ctrl = controlledProvider(quota, {
      transportSignals: new Map([['session-cancel-transport', transportAbort.signal]]),
      externalDrains: new Map([['session-cancel-drain', earlyDrain]]),
    })

    const ids = ['fg-1', 'fg-2', 'fg-3', 'fg-4', 'fg-5']
    const runs = ids.map((id) => ctrl.run(id))
    await ctrl.waitForEntered(2)
    expect(ctrl.active()).toBe(2)

    // Direct acquisition and sideCallQuota (background & foreground takeover) remain fail-fast.
    expect(() => acquireContextTransport(dir, 'foreground')).toThrow('skipped-busy')
    expect(() => acquireContextTransport(dir, 'background')).toThrow('skipped-busy')
    await expect(quota.sideCallQuota({ attemptId: 'bg-busy', effectId: 'side:c0:bg' })).rejects.toMatchObject(
      { code: 'skipped-busy' },
    )
    await expect(
      quota.sideCallQuota({ attemptId: 'fg-busy', effectId: 'primary:takeover' }),
    ).rejects.toMatchObject({ code: 'skipped-busy' })

    // Waiting foreground calls cancel promptly on options.signal, transport.signal, and early drained settlement.
    const optionsAbort = new AbortController()
    const cancelledByOptions = ctrl.run('cancel-options', optionsAbort.signal)
    const cancelledByTransport = ctrl.run('cancel-transport')
    const cancelledByDrain = ctrl.run('cancel-drain')
    await new Promise((resolve) => setTimeout(resolve, 15))

    optionsAbort.abort()
    transportAbort.abort()
    earlyDrain.reject(new Error('transport died before send'))

    await expect(cancelledByOptions).rejects.toThrow(/physical transport cancelled/)
    await expect(cancelledByTransport).rejects.toThrow(/physical transport cancelled/)
    await expect(cancelledByDrain).rejects.toThrow(/physical transport cancelled/)
    expect(ctrl.entered).not.toContain('session-cancel-options')
    expect(ctrl.entered).not.toContain('session-cancel-transport')
    expect(ctrl.entered).not.toContain('session-cancel-drain')

    // Release active calls as each wave enters; all 5 uncancelled foreground calls succeed.
    for (let i = 0; i < ids.length; i++) {
      await ctrl.waitForEntered(Math.min(ids.length, i + 2))
      const current = ctrl.entered[i]
      if (!current) throw new Error(`expected entered foreground call at index ${i}`)
      ctrl.release(current.slice('session-'.length))
    }
    expect(await Promise.all(runs)).toEqual(ids.map(() => true))
    expect(ctrl.maxActive()).toBe(2)

    // No slots leaked: both foreground and background permits are immediately available.
    const fg = acquireContextTransport(dir, 'foreground')
    const bg = acquireContextTransport(dir, 'background')
    bg()
    fg()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
