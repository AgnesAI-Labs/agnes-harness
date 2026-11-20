import { AsyncLocalStorage } from 'node:async_hooks'
import { MemorySessionPrincipalOwnership } from '@agnes/daemon-foundation/storage/session-ownership'
import { expect, it } from 'vitest'
import { createObserverChildOperators } from '../src/supervisor/observer-child-operators.js'
import { createPolicyChildAccess } from '../src/supervisor/observer-policy-child.js'
import { createPolicyCommand } from '../src/supervisor/observer-policy-command.js'

const incarnation = 'a'.repeat(64)
const live = (id: string, parent: string, value = incarnation) => ({
  version: 1,
  childSessionId: id,
  parentSessionId: parent,
  creationId: `${parent}:main:t1:1`,
  kind: 'spawn',
  boundarySeq: 7,
  childIncarnation: value,
})
function fixture(enabled = true, drained: () => Promise<unknown> = () => Promise.resolve()) {
  const ownership = new MemorySessionPrincipalOwnership()
  ownership.bindNew('parent', 'owner')
  ownership.activateNew('parent', 'owner')
  const worker = { link: {}, generation: 1 }
  let captured: typeof worker | undefined = worker,
    transport = false
  const lookups: string[] = []
  const replies = new Map<string, unknown>([
    ['parent/c', live('parent/c', 'parent')],
    ['parent/c/g', live('parent/c/g', 'parent/c')],
  ])
  const options = {
    state: { sessionOwnership: ownership },
    pool: { businessWorker: () => captured },
    otlp: {},
    // null: the Worker answered that the Host has no such live child; a throw: no answer (transport).
    child: async (id: string) => {
      lookups.push(id)
      if (transport) throw Error('worker link closed')
      return replies.has(id) ? replies.get(id) : null
    },
  }
  const state = { policy: { channels: { otlp: { enabled } } }, ack: { worker, host: 'h'.repeat(64) } }
  const access = createPolicyChildAccess({
    options: options as never,
    live: state as never,
    operators: createObserverChildOperators(ownership, { drained }),
  })
  return {
    ownership,
    access,
    lookups,
    replies,
    dropWorker: () => {
      captured = undefined
    },
    transport: (value: boolean) => {
      transport = value
    },
  }
}
const signal = new AbortController().signal

it('A3/I-7 takes the child branch only for OTLP owner cases of a live child whose parent the caller owns', async () => {
  const f = fixture()
  for (const scope of [
    { method: 'get' },
    { method: 'enrollContinuation' },
    { method: 'activate', channel: 'otlp' as const },
    { method: 'revoke', channel: 'otlp' as const },
  ])
    expect(await f.access.guard('parent/c', 'owner', scope, signal)).toBe(true)
  f.lookups.length = 0
  for (const scope of [
    undefined,
    { method: 'activate', channel: 'usage' as const },
    { method: 'activate', channel: 'trajectory' as const },
    { method: 'revoke', channel: 'usage' as const },
    { method: 'configure', channel: 'otlp' as const },
    { method: 'rebuildLocal' },
    { method: 'observability' },
    { method: 'enrollPolicy' },
  ])
    expect(await f.access.guard('parent/c', 'owner', scope, signal)).toBe(false)
  // Refused cases never ask the Worker.
  expect(f.lookups).toEqual([])
  expect(await f.access.guard('parent/c', 'someone-else', { method: 'get' }, signal)).toBe(false)
  // M11: grandchildren are unsupported; their parent has no ordinary owner.
  expect(await f.access.guard('parent/c/g', 'owner', { method: 'get' }, signal)).toBe(false)
  // Not live: refused.
  expect(await f.access.guard('parent/gone', 'owner', { method: 'get' }, signal)).toBe(false)
  // A1: no captured Worker means no lookup at all (never acquires one).
  f.lookups.length = 0
  f.dropWorker()
  expect(await f.access.guard('parent/c', 'owner', { method: 'get' }, signal)).toBe(false)
  expect(f.lookups).toEqual([])
})

it('C6/§16.8 runs no child lookup while channel 1 is off, and none for an id with any ordinary row', async () => {
  const off = fixture(false)
  expect(await off.access.guard('parent/c', 'owner', { method: 'get' }, signal)).toBe(false)
  expect(off.lookups).toEqual([])
  const on = fixture()
  on.ownership.bindNew('parent/c', 'owner')
  expect(await on.access.guard('parent/c', 'owner', { method: 'get' }, signal)).toBe(false)
  expect(on.lookups).toEqual([])
})

it('A2/A6 registers on begin, retries exactly, and drops an entry whose child became another object', async () => {
  let release!: () => void
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const f = fixture(true, () => held)
  const first = await f.access.begin('parent/c', 'owner', signal)
  expect(first.target).toEqual({ parentId: 'parent', childIncarnation: incarnation })
  expect((await f.access.begin('parent/c', 'owner', signal)).identity).toEqual(first.identity)
  expect(f.access.current('parent/c', 'owner')).toBe(true)
  expect(f.access.current('parent/c', 'someone-else')).toBe(false)
  // A replacement child object (new incarnation) needs a new entry; the old one is removed after drain.
  f.replies.set('parent/c', live('parent/c', 'parent', 'b'.repeat(64)))
  await expect(f.access.begin('parent/c', 'owner', signal)).rejects.toThrow('observerAuthorityDenied')
  expect(f.access.current('parent/c', 'owner')).toBe(false)
  await new Promise((resolve) => setImmediate(resolve))
  await expect(f.access.begin('parent/c', 'owner', signal)).rejects.toThrow('observerAuthorityDenied')
  release()
  await new Promise((resolve) => setImmediate(resolve))
  expect((await f.access.begin('parent/c', 'owner', signal)).target.childIncarnation).toBe('b'.repeat(64))
})

it('A5 sends a child command through the existing parent session only, keyed and bound to the child', async () => {
  const worker = { link: {}, generation: 1 }
  const budgets: string[] = [],
    opened: string[] = [],
    frames: unknown[] = []
  let parent: unknown
  const live: Record<string, unknown> = {
    policy: { policyNamespaceId: 'n'.repeat(64), revision: 1 },
    ack: { worker, host: 'h'.repeat(64) },
    overrideEpoch: 0,
  }
  const options = {
    signal,
    pool: { businessWorker: () => worker, waitForGenerationExit: () => new Promise(() => {}) },
    withSourceBudget: (id: string, _signal: AbortSignal, work: (signal: AbortSignal) => Promise<unknown>) => {
      budgets.push(id)
      return work(signal)
    },
    session: async (id: string) => {
      opened.push(id)
      throw Error('cold open')
    },
    existing: async (id: string) => (id === 'parent' ? parent : undefined),
  }
  const access = new AsyncLocalStorage<
    (context: unknown, write: boolean, id?: string) => Promise<{ readOnly: boolean }>
  >()
  const fenced: unknown[] = []
  const command = createPolicyCommand(
    options as never,
    live as never,
    () => ({ credential: { kind: 'local' }, principal: 'owner' }),
    (channels, id) => fenced.push([channels, id]),
    access as never,
  )
  const run = () =>
    access.run(
      async () => ({ readOnly: false }),
      () =>
        command('parent/c', 'installRules', { rulesVersion: 'v1' }, {}, false, {
          parentId: 'parent',
          childIncarnation: incarnation,
        }),
    )
  // The parent is not hosted by the captured Worker: refused, nothing opened.
  await expect(run()).rejects.toThrow('observerAuthorityDenied')
  expect(opened).toEqual([])
  parent = {
    observerCommand: async (
      _operation: string,
      _input: unknown,
      _credential: unknown,
      _signal: AbortSignal,
      onDispatch: (runId: string, execution: { drained: Promise<void> }) => void,
      target: unknown,
    ) => {
      onDispatch('observer:run', { drained: Promise.resolve() })
      frames.push({
        target,
        ownerCommand: structuredClone({ ...(live.ownerCommand as object), recheck: undefined }),
      })
      return 'ok'
    },
  }
  await expect(run()).resolves.toBe('ok')
  expect(opened).toEqual([])
  expect(budgets).toEqual(['parent/c', 'parent/c'])
  expect(frames).toEqual([
    {
      target: { sessionId: 'parent/c', childIncarnation: incarnation },
      ownerCommand: expect.objectContaining({ id: 'parent/c', via: 'parent', operation: 'installRules' }),
    },
  ])
  expect(live.ownerCommand).toBeUndefined()
  // A local rebuild can never target a child.
  await expect(
    access.run(
      async () => ({ readOnly: false }),
      () =>
        command('parent/c', 'rebuildLocal', {}, {}, true, {
          parentId: 'parent',
          childIncarnation: incarnation,
        }),
    ),
  ).rejects.toThrow('observerAuthorityDenied')
})

it('M-3 keeps the entry on a transport failure and refuses the operation; only a Host refusal removes it', async () => {
  const f = fixture()
  await f.access.begin('parent/c', 'owner', signal)
  f.transport(true)
  expect(await f.access.guard('parent/c', 'owner', { method: 'get' }, signal)).toBe(false)
  await expect(f.access.begin('parent/c', 'owner', signal)).rejects.toThrow('worker link closed')
  await expect(f.access.live('parent/c', signal)).rejects.toThrow('worker link closed')
  await new Promise((resolve) => setImmediate(resolve))
  expect(f.access.current('parent/c', 'owner')).toBe(true)
  f.transport(false)
  f.replies.delete('parent/c')
  expect(await f.access.guard('parent/c', 'owner', { method: 'get' }, signal)).toBe(false)
  expect(f.access.current('parent/c', 'owner')).toBe(false)
})

it('I-2 reports an operated child reconciled only while it is the same live child', async () => {
  const f = fixture()
  // Without an operator entry nothing is asked.
  expect(await f.access.live('parent/c', signal)).toBe(false)
  expect(f.lookups).toEqual([])
  await f.access.begin('parent/c', 'owner', signal)
  expect(await f.access.live('parent/c', signal)).toBe(true)
  // A replacement object (another incarnation) is not the operated child: its entry ends.
  f.replies.set('parent/c', live('parent/c', 'parent', 'b'.repeat(64)))
  expect(await f.access.live('parent/c', signal)).toBe(false)
  expect(f.access.current('parent/c', 'owner')).toBe(false)
  // A dead child: refused, entry gone.
  const g = fixture()
  await g.access.begin('parent/c', 'owner', signal)
  g.replies.delete('parent/c')
  expect(await g.access.live('parent/c', signal)).toBe(false)
  expect(g.access.current('parent/c', 'owner')).toBe(false)
})
