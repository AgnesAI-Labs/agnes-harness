import { chmodSync, linkSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createRuntime } from '@agnes/cua'
import { syntheticCall as call, proof, syntheticDesktop } from '@agnes/cua-testkit'
import { expect, it, onTestFinished } from 'vitest'
import { controlHandoff, type HandoffViewer, parkSession, viewerChoice } from './handoff-control.js'
import { afterHandoff, createSessionHandoffs } from './handoff-store.js'

const signal = new AbortController().signal
async function fixture(source?: { org: string; seq(tool: string): number | undefined }) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'handoff-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  const grant = { revision: 1, now: Date.now() }
  function open() {
    const h = createSessionHandoffs(
      home,
      () => grant.revision,
      () => grant.now,
      source,
    )
    onTestFinished(h.close)
    return h
  }
  const first = open()
  const { ports, helper } = syntheticDesktop()
  const service = createRuntime({ ...ports, ...first }, helper)
  const review = await service.prepare(
    call,
    { method: 'handoff', params: { appHandle: 'app', windowId: 'window', reason: 'login' } },
    signal,
  )
  if (review.kind !== 'handoff') throw Error(review.kind)
  const result = await service.invokeOnce(call, proof(review), signal)
  if (!('handoffId' in result)) throw Error('handoff')
  await service.close()
  first.close()
  return { home, id: result.handoffId, open, grant, store: open() }
}

// The Mac provider opens the owner-only POSIX handoff store before dispatch.
const posix = it.skipIf(typeof process.getuid !== 'function')

it.runIf(typeof process.getuid !== 'function')('refuses a handoff store without POSIX ownership', () => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'handoff-'))
  onTestFinished(() => rmSync(home, { recursive: true, force: true }))
  expect(() => createSessionHandoffs(home, () => 1)).toThrow('UNVERIFIED_HELPER')
})

posix('keeps the original input fence across restarts and rejects unsafe handoff storage', async () => {
  const owner = { ...call, org: 'org' }
  const { home, store, open } = await fixture({ org: owner.org, seq: () => 12 })
  store.close()
  const allowed = (seq: number) => afterHandoff(home, call.profile, owner, seq)
  expect(allowed(11)).toBe(false)
  expect(allowed(12)).toBe(false)
  expect(allowed(13)).toBe(true)
  expect(afterHandoff(home, call.profile, { ...owner, org: 'other' }, 12)).toBe(true)
  const empty = mkdtempSync(join(home, 'empty-'))
  expect(afterHandoff(empty, call.profile, owner, 13)).toBe(true)
  expect(() => afterHandoff(empty + '/.', call.profile, owner, 13)).toThrow('UNVERIFIED_HELPER')
  chmodSync(empty, 0o770)
  expect(() => afterHandoff(empty, call.profile, owner, 13)).toThrow('UNVERIFIED_HELPER')
  const dir = join(home, 'mac-handoffs')
  chmodSync(dir, 0o750)
  expect(() => allowed(13)).toThrow()
  chmodSync(dir, 0o700)
  linkSync(join(dir, 'state.sqlite'), join(home, 'linked.sqlite'))
  expect(open).toThrow('STALE_HANDOFF')
  expect(() => allowed(13)).toThrow('STALE_HANDOFF')
})

posix('persists one claim across connections and never replays an indeterminate wake', async () => {
  const { id, store, open } = await fixture()
  for (const change of [{ actor: 'other' }, { rootId: 'other' }, { generation: 'new' }, { lane: 'other' }])
    await expect(store.loadHandoff({ ...call, ...change }, id)).rejects.toThrow()
  const claims: string[] = []
  const notify = (port: typeof store) =>
    port.resolver(call, async (h) => {
      claims.push(h.continuationRef)
      throw Error('lost')
    })(id, 1, 'continue', signal)
  const results = await Promise.allSettled([notify(store), notify(open())])
  expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1)
  await expect(notify(open())).resolves.toEqual({ revision: 2, state: 'resuming' })
  expect(claims).toHaveLength(1)
  await expect(store.advance(call, id, 2, 0, 'completed')).resolves.toMatchObject({ state: 'completed' })
})

posix.each(['paused', 'cancelled', 'expired', 'revoked'] as const)(
  'fences late login notifications when %s',
  async (state) => {
    const { id, store, open, grant } = await fixture()
    const wake = store.resolver(call, async () => {
      throw Error('must not wake')
    })
    const pause = state === 'paused' ? store.advance(call, id, 1, 0, state) : undefined
    if (state === 'cancelled') await wake(id, 1, 'cancel', signal)
    if (state === 'expired') grant.now += 1800001
    if (state === 'revoked') grant.revision++
    const [view] = await Promise.all([wake(id, 1, 'continue', signal), pause])
    expect(view).toEqual({ state, revision: 2 })
    grant.revision = 1
    expect(await open().loadHandoff(call, id)).toMatchObject({ state, cancelEpoch: 1 })
    if (state === 'paused') {
      await expect(store.advance(call, id, 2, 0, 'waiting_for_user')).rejects.toThrow()
      const next = { ...call, cancelEpoch: 1 }
      await store.advance(next, id, 2, 1, 'waiting_for_user')
      expect(await wake(id, 3, 'continue', signal)).toMatchObject({ state: 'waiting_for_user' })
      const resolve = store.resolver(next, async () => {})
      expect(await resolve(id, 3, 'continue', signal)).toMatchObject({ state: 'resuming' })
    }
  },
)

posix('invalidates a claimed continuation during asynchronous rebinding', async () => {
  const { id, store, open } = await fixture()
  const wake = store.resolver(call, async (claim, abort, current) => {
    expect(await current()).toBe(true)
    await open().advance(call, id, claim.revision, 0, 'cancelled')
    expect(abort.aborted).toBe(true)
    expect(await current()).toBe(false)
  })
  expect(await wake(id, 1, 'continue', signal)).toMatchObject({ state: 'cancelled' })
})

posix('rejects injected login data, stale grants and aborted parks', async () => {
  const { id, store, grant } = await fixture()
  const h = { ...(await store.loadHandoff(call, id)), id: 'second' }
  const extra = { ...h, credentials: 'private' }
  await expect(store.park(call, extra, signal)).rejects.toThrow()
  await expect(store.park(call, h, AbortSignal.abort())).rejects.toThrow()
  grant.revision = 0
  await expect(store.park(call, h, signal)).rejects.toThrow()
  await expect(store.loadHandoff(call, h.id)).rejects.toThrow()
})

posix('extends only the live snapshot, fences the old deadline and cannot revive expiry', async () => {
  const { id, grant, store, open } = await fixture()
  const h = await store.loadHandoff(call, id)
  expect(() => store.extend(call, { ...h, expiresAt: new Date(grant.now).toISOString() })).toThrow()
  const updated = store.extend(call, h)
  expect(updated.revision).toBe(2)
  expect(Date.parse(updated.expiresAt) - Date.parse(h.expiresAt)).toBe(1800000)
  expect(() => open().extend(call, h)).toThrow()
  grant.now = Date.parse(h.expiresAt)
  expect((await open().loadHandoff(call, id)).state).toBe('waiting_for_user')
  grant.now = Date.parse(updated.expiresAt)
  expect(store.extend(call, updated)).toMatchObject({ state: 'expired', revision: 3, cancelEpoch: 1 })
  expect((await open().loadHandoff(call, id)).state).toBe('expired')
})

posix('stops a claimed read on concurrent pause and rejects the old control epoch', async () => {
  const { id, store, open } = await fixture()
  const other = open()
  const resolve = store.resolver(call, async (h, abort, current) => {
    await other.advance(call, id, h.revision, h.cancelEpoch, 'paused')
    expect(abort.aborted).toBe(true)
    expect(await current()).toBe(false)
  })
  expect(await resolve(id, 1, 'continue', signal)).toEqual({ revision: 3, state: 'paused' })
  expect(await resolve(id, 3, 'continue', signal)).toEqual({ revision: 3, state: 'paused' })
})

const interruptions = [
  'lost-exit',
  'wrong-app',
  'lost-initial-view',
  'lost-choice-view',
  'lost-recheck-view',
  'manual',
]
posix.each(interruptions)(
  'requires the old session to exit and the original view to stay current through handoff (%s)',
  async (scenario) => {
    const { store, id } = await fixture()
    const { appIdentity } = await store.loadHandoff(call, id)
    let released = false
    let exited = false
    let visible = scenario !== 'lost-initial-view'
    const parked = parkSession(store, call, id, signal, {
      org: 'org',
      toolUseId: call.toolUseId,
      appIdentity: scenario === 'wrong-app' ? 'other' : appIdentity,
      viewer: undefined,
      async release() {
        released = true
      },
      exited: setImmediate().then(() => {
        expect(released).toBe(true)
        if (scenario === 'lost-exit') throw Error('exit lost')
        exited = true
      }),
      async requireView() {
        if (!visible) throw Error('STALE_HANDOFF')
      },
      async choose() {
        expect(exited).toBe(true)
        expect(visible).toBe(true)
        expect(scenario).not.toBe('wrong-app')
        if (scenario === 'lost-choice-view') visible = false
        return 'recheck'
      },
      async confirm() {
        expect(visible).toBe(true)
        return true
      },
      async recheck() {
        if (scenario === 'lost-recheck-view') visible = false
        return 'manual'
      },
    })
    if (scenario === 'lost-exit') {
      await expect(parked).rejects.toThrow('CLEANUP_FAILED')
      expect((await store.loadHandoff(call, id)).state).toBe('cancelled')
      return
    }
    if (scenario === 'manual') {
      expect(await parked).toEqual({
        state: 'paused',
        next: 'manual',
        verification: {
          target: 'rebound',
          page: 'unknown',
          login: 'unknown',
          account: 'unknown',
          conversation: 'unknown',
          recipientKind: 'unknown',
          canSend: false,
        },
      })
    } else {
      expect(await parked).toEqual({ state: 'cancelled', next: 'stop' })
    }
  },
)

posix('scopes a live viewer to one tool and allows exactly one response per revision', async () => {
  const { store, id } = await fixture()
  type Source = Parameters<HandoffViewer>[1]
  const shown: Source[] = []
  let active = true
  const choose = viewerChoice(
    (scope, source) => {
      expect(scope).toMatchObject({ actor: call.actor, session: call.session, toolUseId: 'tool', org: 'org' })
      shown.push(source)
      return { lifetime: signal, current: () => active, dispose() {} }
    },
    'org',
    'tool',
  )
  let checks = 0
  const control = {
    choose,
    confirm: async () => true,
    recheck: async () => {
      checks++
      return 'reselect' as const
    },
  }
  const done = controlHandoff(store, call, id, control, signal)
  async function shownAt(index: number) {
    await expect.poll(() => shown.length).toBe(index + 1)
    const source = shown[index]
    if (!source) throw Error('missing viewer')
    return source
  }
  const first = await shownAt(0)
  await expect(first.request(2, 'cancel')).rejects.toThrow()
  await expect(first.request(1, 'continue')).rejects.toThrow()
  active = false
  await expect(first.request(1, 'recheck')).rejects.toThrow()
  active = true
  await first.request(1, 'pause')
  const second = await shownAt(1)
  expect(first.revoked.aborted).toBe(true)
  await expect(first.request(1, 'cancel')).rejects.toThrow()
  await second.request(2, 'continue')
  await expect(second.request(2, 'continue')).rejects.toThrow()
  expect(await done).toEqual({ state: 'paused', next: 'reselect' })
  expect(await controlHandoff(store, call, id, control, signal)).toEqual({ state: 'paused', next: 'stop' })
  expect(checks).toBe(1)
})

posix('does not attach a finding to a newer paused revision or replay the closed check', async () => {
  const { store, id, open } = await fixture()
  const peer = open()
  let probes = 0
  const control = {
    choose: async () => 'recheck' as const,
    confirm: async () => true,
    recheck: async () => {
      probes++
      return 'manual' as const
    },
  }
  const racing = {
    ...store,
    async advance(...args: Parameters<typeof store.advance>) {
      const row = await store.advance(...args)
      if (row.state === 'paused') peer.extend({ ...call, cancelEpoch: row.cancelEpoch }, row)
      return row
    },
  }
  const stopped = { state: 'paused', next: 'stop' }
  expect(await controlHandoff(racing, call, id, control, signal)).toEqual(stopped)
  expect(await controlHandoff(peer, call, id, control, signal)).toEqual(stopped)
  expect(probes).toBe(1)
})

posix('never probes after a cancellation commits while Desktop confirmation is pending', async () => {
  const { store, id, open } = await fixture()
  let observed = false
  const result = await controlHandoff(
    store,
    call,
    id,
    {
      choose: async () => 'recheck',
      confirm: async () => {
        await open().advance(call, id, 2, call.cancelEpoch, 'cancelled')
        return true
      },
      recheck: async () => {
        observed = true
        return 'reselect'
      },
    },
    signal,
  )
  expect(result).toEqual({ state: 'cancelled', next: 'stop' })
  expect(observed).toBe(false)
})

posix('discards a late notification when a viewer leaves the session', async () => {
  const { store, id } = await fixture()
  const life = new AbortController()
  const h = await store.loadHandoff(call, id)
  let response: Parameters<HandoffViewer>[1] | undefined
  const choose = viewerChoice(
    (_, source) => {
      response = source
      return { lifetime: life.signal, current: () => true, dispose() {} }
    },
    'org',
    'tool',
  )
  const waiting = choose(h, signal)
  life.abort()
  expect(await waiting).toBe('cancel')
  await expect(response?.request(1, 'recheck')).rejects.toThrow()
})
