import { LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import { authGate } from '@agnes/daemon-rpc/local/auth'
import { requireSessionOwner } from '@agnes/daemon-rpc/local/methods/agnes'
import type { ManagedInputResult } from '@agnes/extension-api'
import { grantKey } from '@agnes/plugin-runtime/host'
import { type ManagedInputListResult, rpcError } from '@agnes/protocol'
import { afterEach, expect, it } from 'vitest'
import { RECOVERY_CONTINUATION_TEXT } from '../src/supervisor/managed-input-admission.js'
import type { OwnerInputAttention } from '../src/supervisor/managed-input-notes.js'
import {
  type ManagedInputReviewEngine,
  type ReceiptCommand,
  registerManagedInputReview,
  registerOwnerInputReview,
} from '../src/supervisor/managed-input-review.js'
import type { ManagedInputRow } from '../src/supervisor/managed-session-inputs.js'
import { ManagedSessionRecords } from '../src/supervisor/managed-session-records.js'
import { memoryTable } from './fixtures/fake-input-ports.js'

const SERVICE = 'ext:@example/companion/main'
const listMethod = '_agnes/v1/managedInput.list'
const countMethod = '_agnes/v1/managedInput.count'

function row(over: Partial<ManagedInputRow> = {}): ManagedInputRow {
  return {
    owner: SERVICE,
    sessionId: 's1',
    key: 'k1',
    bindingDigest: 'b'.repeat(64),
    actorOwner: SERVICE,
    receiptId: null,
    kind: 'recoveryContinuation',
    taskId: 'T-1',
    taskGeneration: 2,
    startKey: 'start-1',
    contentDigest: null,
    text: RECOVERY_CONTINUATION_TEXT,
    source: { turnEndSeq: 9 },
    state: 'recoveryUnknown',
    reason: 'recoveryUnverified',
    version: 3,
    itemCommandId: null,
    submittedSeq: null,
    consumedTurn: null,
    consumedSeq: null,
    history: [
      { version: 1, state: 'queued', reason: 'eligible', at: 1_000, by: 'platform' },
      { version: 2, state: 'recoveryUnknown', reason: 'recoveryUnverified', at: 2_000, by: 'platform' },
      { version: 3, state: 'recoveryUnknown', reason: 'recoveryUnverified', at: 3_000, by: 'platform' },
    ],
    createdAt: 1_000,
    updatedAt: 3_000,
    ...over,
  }
}

/** A stand-in for the owner input engine: one row, decisions move it the way the engine does. */
function fakeEngine(initial = row(), refuse?: string, attention: OwnerInputAttention[] = []) {
  let current = initial
  const decisions: unknown[] = []
  const engine: ManagedInputReviewEngine = {
    attention: (limit) => attention.slice(0, limit),
    review(sessionId, key) {
      if (sessionId !== current.sessionId || key !== current.key) return undefined
      return {
        input: structuredClone(current),
        binding: {
          taskId: current.taskId,
          taskGeneration: current.taskGeneration,
          startKey: current.startKey,
        },
      }
    },
    async decide(sessionId, key, decision, expectVersion) {
      decisions.push({ sessionId, key, decision, expectVersion })
      if (refuse) throw rpcError('SEMANTIC_REJECTED', { code: refuse })
      const [state, reason] =
        decision === 'deliver'
          ? (['enqueued', 'eligible'] as const)
          : decision === 'retain'
            ? (['retained', 'ownerRetained'] as const)
            : (['retained', 'ownerDiscarded'] as const)
      const version = current.version + 1
      current = {
        ...current,
        state,
        reason,
        version,
        history: [...current.history, { version, state, reason, at: 4_000, by: 'owner' }],
      }
      return {
        state,
        reason,
        version,
        inputId: key,
        reviewLocation: `/?session=${sessionId}&ownerInput=${key}`,
      } as ManagedInputResult
    },
  }
  return { engine, decisions, current: () => current }
}

type Listener = 'web' | 'unix'
const opened: LocalEndpoint[] = []
afterEach(async () => {
  for (const ep of opened.splice(0)) await ep.close()
})

function ownerGate(
  sessionPrincipal: (id: string) => string | undefined = (id) =>
    id === 'foreign' ? 'jwt:someone-else' : 'local',
) {
  return requireSessionOwner({
    sessionOwnership: {
      resolve(id: string) {
        const principalId = sessionPrincipal(id)
        return principalId === undefined ? undefined : { principalId }
      },
    } as never,
    registry: { get: () => ({}) } as never,
    workspaces: { sessionPath: () => undefined },
  })
}

async function setup(
  options: {
    attention?: OwnerInputAttention[]
    listener?: Listener
    clientId?: string
    engine?: ReturnType<typeof fakeEngine>
    parkedAll?: () => unknown
    receiptSession?: (owner: string) => string | undefined
    sessionPrincipal?: (id: string) => string | undefined
    register?: (ep: LocalEndpoint) => void
  } = {},
) {
  const fake = options.engine ?? fakeEngine(row(), undefined, options.attention)
  const receiptCalls: ReceiptCommand[] = []
  const ep = new LocalEndpoint({ clock: () => 0, principalId: 'local' })
  opened.push(ep)
  // The owner's browser page reaches the daemon through the local Web listener; every local program
  // (the CLI, a bundled app's SDK client) opens the Unix socket. Both present the local credential.
  const config =
    (options.listener ?? 'web') === 'web'
      ? { transport: 'ws' as const, localWeb: true }
      : { transport: 'unix' as const }
  ep.register(
    'initialize',
    authGate(ep, { config, nonces: { consume: () => true }, clock: () => 0 }, async (_params, cx) => {
      cx.conn.initialized = true
      return { protocolVersion: 1 }
    }),
  )
  await ep.handle({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      _meta: {
        'ai.agnes.harness': { clientId: options.clientId ?? 'web', auth: { kind: 'local' } },
      },
    },
  })
  if (options.register) options.register(ep)
  else
    registerManagedInputReview(ep, {
      engine: fake.engine,
      requireOwner: ownerGate(options.sessionPrincipal),
      receiptOwner: (sessionId) => (sessionId === 's1' ? SERVICE : undefined),
      receiptSession:
        options.receiptSession ??
        ((owner) => (owner === SERVICE ? 's1' : owner === 'foreign-owner' ? 'foreign' : undefined)),
      async receipts(command) {
        receiptCalls.push(command)
        if (command.op === 'parkedAll') {
          if (options.parkedAll) return options.parkedAll()
          return {
            receipts: ['ext:@example/gone/main', SERVICE, 'foreign-owner'].map((owner, index) => ({
              owner,
              receiptId: String(index).repeat(64),
              service: 'companion',
              kind: 'message',
              text: `parked ${index}`,
              at: '2026-11-14T00:00:00.000Z',
              attempts: 5,
            })),
          }
        }
        if (command.op === 'parked')
          return {
            receipts: [
              {
                receiptId: 'r'.repeat(64),
                service: 'companion',
                kind: 'message',
                text: 'are you there?',
                at: '2026-11-14T00:00:00.000Z',
                attempts: 5,
              },
            ],
          }
        return { receipt: command.op === 'redeliver' ? 'pending' : 'discarded' }
      },
    })
  let id = 1
  const call = async (method: string, params: unknown) => {
    const reply = (await ep.handle({ jsonrpc: '2.0', id: id++, method, params })) as {
      result?: unknown
      error?: { code: number; message: string; data: { code: string } & Record<string, unknown> }
    }
    return reply
  }
  return { ep, fake, receiptCalls, call }
}

const decideInput = (decision: 'deliver' | 'retain' | 'discard', version: number) => ({
  sessionId: 's1',
  target: { kind: 'input', key: 'k1', decision, version },
})

it("get returns text, source, binding, state, reason, version and history, plus the owner's parked receipts", async () => {
  const { call, receiptCalls } = await setup()
  const reply = await call('_agnes/v1/managedInput.get', { sessionId: 's1', key: 'k1' })
  expect(reply.error).toBeUndefined()
  expect(reply.result).toEqual({
    input: {
      key: 'k1',
      kind: 'recoveryContinuation',
      state: 'recoveryUnknown',
      reason: 'recoveryUnverified',
      version: 3,
      text: RECOVERY_CONTINUATION_TEXT,
      source: { turnEndSeq: 9 },
      binding: { taskId: 'T-1', taskGeneration: 2, startKey: 'start-1' },
      history: [
        { version: 1, state: 'queued', reason: 'eligible', at: '1970-01-01T00:00:01.000Z', by: 'platform' },
        {
          version: 2,
          state: 'recoveryUnknown',
          reason: 'recoveryUnverified',
          at: '1970-01-01T00:00:02.000Z',
          by: 'platform',
        },
        {
          version: 3,
          state: 'recoveryUnknown',
          reason: 'recoveryUnverified',
          at: '1970-01-01T00:00:03.000Z',
          by: 'platform',
        },
      ],
    },
    parkedReceipts: [
      {
        receiptId: 'r'.repeat(64),
        service: 'companion',
        kind: 'message',
        text: 'are you there?',
        at: '2026-11-14T00:00:00.000Z',
        attempts: 5,
      },
    ],
  })
  expect(receiptCalls).toEqual([{ op: 'parked', owner: SERVICE }])
  // A consumed input names the turn that took it; an unknown key reads as null with the receipts still listed.
  const consumed = await setup({
    engine: fakeEngine(row({ state: 'consumed', reason: 'eligible', consumedTurn: 7, consumedSeq: 41 })),
  })
  const read = await consumed.call('_agnes/v1/managedInput.get', { sessionId: 's1', key: 'k1' })
  expect(read.result).toMatchObject({ input: { state: 'consumed', turn: 7, seq: 41 } })
  const missing = await call('_agnes/v1/managedInput.get', { sessionId: 's1', key: 'other' })
  expect(missing.result).toMatchObject({ input: null, parkedReceipts: [{ attempts: 5 }] })
})

it('decide deliver, retain and discard return the new state and version', async () => {
  for (const [decision, state, version] of [
    ['deliver', 'enqueued', 4],
    ['retain', 'retained', 4],
    ['discard', 'retained', 4],
  ] as const) {
    const { call, fake } = await setup()
    const reply = await call('_agnes/v1/managedInput.decide', decideInput(decision, 3))
    expect(reply.error).toBeUndefined()
    expect(reply.result).toEqual({ state, version })
    expect(fake.decisions).toEqual([{ sessionId: 's1', key: 'k1', decision, expectVersion: 3 }])
  }
})

it('a stale version is refused with SEMANTIC_REJECTED VERSION_CHANGED', async () => {
  const { call, fake } = await setup()
  const reply = await call('_agnes/v1/managedInput.decide', decideInput('deliver', 2))
  expect(reply.error).toMatchObject({ message: 'SEMANTIC_REJECTED', data: { code: 'VERSION_CHANGED' } })
  expect(fake.decisions).toEqual([])
  expect(fake.current().version).toBe(3)
})

it("the engine's refusal codes reach the caller in data.code", async () => {
  for (const code of [
    'OWNER_INPUT_STALE',
    'OWNER_INPUT_FINAL',
    'OWNER_INPUT_UNKNOWN',
    'OWNER_INPUT_NO_TEXT',
    'OWNER_INPUT_SUBMITTED',
  ]) {
    const { call } = await setup({ engine: fakeEngine(row(), code) })
    const reply = await call('_agnes/v1/managedInput.decide', decideInput('deliver', 3))
    expect(reply.error).toMatchObject({ message: 'SEMANTIC_REJECTED', data: { code } })
  }
  // A key the engine does not know is refused before the engine is asked, with the engine's code.
  const { call, fake } = await setup()
  const missing = await call('_agnes/v1/managedInput.decide', {
    sessionId: 's1',
    target: { kind: 'input', key: 'other', decision: 'retain', version: 1 },
  })
  expect(missing.error).toMatchObject({ message: 'SEMANTIC_REJECTED', data: { code: 'OWNER_INPUT_UNKNOWN' } })
  expect(fake.decisions).toEqual([])
})

it('list shows every parked receipt and every input needing the owner, with no key known, to the owner page only', async () => {
  const attention: OwnerInputAttention[] = [
    { input: row({ kind: 'ownerMessage', state: 'needsOwner', reason: 'receiptUnknown', key: 'k1' }) },
    { input: row({ state: 'enqueued', reason: 'busy', key: 'k2', version: 2 }), held: 'gatesUnreadable' },
    {
      input: row({ state: 'queued', reason: 'eligible', key: 'k3', version: 1 }),
      held: 'admissionIncomplete',
    },
    { input: row({ sessionId: 'foreign', key: 'k4' }) },
  ]
  const { call, receiptCalls } = await setup({ attention })
  const reply = await call(listMethod, {})
  expect(reply.error).toBeUndefined()
  const at = new Date(3_000).toISOString()
  expect(reply.result).toEqual({
    inputs: [
      {
        sessionId: 's1',
        key: 'k1',
        kind: 'ownerMessage',
        state: 'needsOwner',
        reason: 'receiptUnknown',
        version: 3,
        at,
      },
      {
        sessionId: 's1',
        key: 'k2',
        kind: 'recoveryContinuation',
        state: 'enqueued',
        reason: 'busy',
        version: 2,
        at,
        held: 'gatesUnreadable',
      },
      {
        sessionId: 's1',
        key: 'k3',
        kind: 'recoveryContinuation',
        state: 'queued',
        reason: 'eligible',
        version: 1,
        at,
        held: 'admissionIncomplete',
      },
    ],
    // A receipt whose service has no session is listed without one; one held through a session of
    // someone else's is listed without that session.
    parkedReceipts: [0, 1, 2].map((index) => ({
      sessionId: index === 1 ? 's1' : null,
      receiptId: String(index).repeat(64),
      service: 'companion',
      kind: 'message',
      text: `parked ${index}`,
      at: '2026-11-14T00:00:00.000Z',
      attempts: 5,
    })),
  })
  expect(receiptCalls).toEqual([{ op: 'parkedAll', limit: 256 }])
  await expect(call(countMethod, {})).resolves.toMatchObject({ result: { count: 6 } })
  expect(receiptCalls).toEqual(Array(2).fill({ op: 'parkedAll', limit: 256 }))
  // The Unix socket is not the owner's page: refused before anything is read.
  const unix = await setup({ listener: 'unix', attention })
  for (const method of [listMethod, countMethod]) {
    const refused = await unix.call(method, {})
    expect(refused.error).toMatchObject({
      message: 'CAPABILITY_DENIED',
      data: { reason: 'owner web page required' },
    })
  }
  expect(unix.receiptCalls).toEqual([])
})

const parkedRow = (index: number) => ({
  owner: index % 3 === 0 ? 'foreign-owner' : index % 3 === 1 ? SERVICE : 'unknown-owner',
  receiptId: `receipt-${index}`,
  service: 'companion',
  kind: 'message',
  text: `parked ${index}`,
  at: '2026-11-14T00:00:00.000Z',
  attempts: 5,
})

function holdParked() {
  let markRequested!: () => void
  let release!: (value: unknown) => void
  const requested = new Promise<void>((resolve) => {
    markRequested = resolve
  })
  const result = new Promise<unknown>((resolve) => {
    release = resolve
  })
  return {
    requested,
    release,
    parkedAll: () => {
      markRequested()
      return result
    },
  }
}

it.each(
  [listMethod, countMethod].flatMap((method) =>
    (
      [
        'session owner',
        'Web credential',
        'connection close',
        'connection principal',
        'owner on Worker refusal',
      ] as const
    ).map((change) => ({ method, change })),
  ),
)('$method denies a change to $change while receipts are pending', async ({ method, change }) => {
  const parked = holdParked()
  let principal: string | undefined = 'local'
  const { ep, call, receiptCalls } = await setup({
    attention: [{ input: row() }],
    sessionPrincipal: () => principal,
    parkedAll: parked.parkedAll,
  })
  const pending = call(method, {})
  await parked.requested
  switch (change) {
    case 'session owner':
    case 'owner on Worker refusal':
      principal = undefined
      break
    case 'Web credential':
      ep.conn.credentialKind = 'jwt'
      break
    case 'connection close':
      await ep.close()
      break
    case 'connection principal':
      principal = 'jwt:replacement'
      ep.conn.initialized = false
      ep.establishPrincipal(principal)
      ep.conn.initialized = true
      break
  }
  parked.release(
    change === 'owner on Worker refusal'
      ? Promise.reject(rpcError('REQUEST_TIMEOUT'))
      : { receipts: [parkedRow(1)] },
  )
  const reply = await pending
  expect(reply).toMatchObject({
    error: { message: 'CAPABILITY_DENIED', data: { code: 'CAPABILITY_DENIED' } },
  })
  expect(reply).not.toHaveProperty('error.data.sessionId')
  expect(reply).not.toHaveProperty('result')
  expect(receiptCalls).toEqual([{ op: 'parkedAll', limit: 256 }])
})

it.each(
  [listMethod, countMethod].flatMap((method) =>
    (['attention owner', 'receipt session owner', 'receipt owner mapping', 'Web listener'] as const).map(
      (change) => ({ method, change }),
    ),
  ),
)('$method denies a change to $change at transport handoff', async ({ method, change }) => {
  const owners = new Set(['s1', 'receipt-session', 'other-receipt-session'])
  let mappedSession = 'receipt-session'
  const { ep, receiptCalls } = await setup({
    attention: [{ input: row() }],
    sessionPrincipal: (id) => (owners.has(id) ? 'local' : undefined),
    receiptSession: () => mappedSession,
    parkedAll: () => ({ receipts: [parkedRow(1)] }),
  })
  const response = await ep.handleForSend({ jsonrpc: '2.0', id: 1, method, params: {} })
  if (!response) throw new Error('expected a response before handoff')
  expect(response).toHaveProperty('result')
  switch (change) {
    case 'attention owner':
      owners.delete('s1')
      break
    case 'receipt session owner':
      owners.delete('receipt-session')
      break
    case 'receipt owner mapping':
      mappedSession = 'other-receipt-session'
      break
    case 'Web listener':
      ep.conn.localListener = 'unix'
      break
  }
  const reply = ep.beforeSend(response)
  expect(reply).toMatchObject({
    error: { message: 'CAPABILITY_DENIED', data: { code: 'CAPABILITY_DENIED' } },
  })
  expect(reply).not.toHaveProperty('result')
  expect(receiptCalls).toEqual([{ op: 'parkedAll', limit: 256 }])
})

it.each([listMethod, countMethod])('%s preserves selected rows when grants are added', async (method) => {
  const parked = holdParked()
  const owners = new Set(['s1'])
  const { ep } = await setup({
    attention: [{ input: row() }, { input: row({ sessionId: 'late', key: 'late-key' }) }],
    sessionPrincipal: (id) => (owners.has(id) ? 'local' : 'jwt:someone-else'),
    parkedAll: parked.parkedAll,
  })
  const pending = ep.handleForSend({ jsonrpc: '2.0', id: 1, method, params: {} })
  await parked.requested
  owners.add('late')
  parked.release({ receipts: [parkedRow(0), parkedRow(1)] })
  const response = await pending
  if (!response) throw new Error('expected a response before handoff')
  owners.add('foreign')
  const reply = ep.beforeSend(response)
  if (method === countMethod) expect(reply).toHaveProperty('result', { count: 3 })
  else {
    expect(reply).toMatchObject({
      result: { inputs: [{ key: 'k1' }], parkedReceipts: [{ sessionId: null }, { sessionId: 's1' }] },
    })
  }
})

it.each([
  { attentionRows: 0, receiptRows: 0, foreign: 0, count: 0 },
  { attentionRows: 256, receiptRows: 0, foreign: 0, count: 256 },
  { attentionRows: 256, receiptRows: 256, foreign: 0, count: 512 },
  { attentionRows: 260, receiptRows: 260, foreign: 2, count: 510 },
])('counts the bounded list with $count rows', async ({ attentionRows, receiptRows, foreign, count }) => {
  const attention = Array.from({ length: attentionRows }, (_, index) => ({
    input: row({ key: `key-${index}`, sessionId: index < foreign ? 'foreign' : 's1' }),
  }))
  // The engine stand-in over-returns to exercise the bound before owner filtering at the RPC.
  const fake = fakeEngine()
  fake.engine.attention = () => attention
  const { call, receiptCalls } = await setup({
    engine: fake,
    parkedAll: () => ({ receipts: Array.from({ length: receiptRows }, (_, index) => parkedRow(index)) }),
  })
  expect(await call(countMethod, {})).toMatchObject({ result: { count } })
  expect(receiptCalls).toEqual([{ op: 'parkedAll', limit: 256 }])
  const reply = await call(listMethod, {})
  expect(reply.error).toBeUndefined()
  const list = reply.result as ManagedInputListResult
  expect(list.inputs.map(({ key }) => key)).toEqual(
    attention.slice(foreign, 256).map(({ input }) => input.key),
  )
  expect(list.parkedReceipts.map(({ receiptId }) => receiptId)).toEqual(
    Array.from({ length: Math.min(receiptRows, 256) }, (_, index) => parkedRow(index).receiptId),
  )
  expect(list.inputs.length + list.parkedReceipts.length).toBe(count)
})

it('requires empty params for count and accepts omitted params', async () => {
  const { ep, call, receiptCalls } = await setup({ parkedAll: () => ({ receipts: [] }) })
  for (const params of [{ sessionId: 's1' }, [], 'owner', null])
    expect(await call(countMethod, params)).toMatchObject({ error: { message: 'INVALID_PARAMS' } })
  expect(receiptCalls).toEqual([])
  const omitted = await ep.handle({ jsonrpc: '2.0', id: 'omitted-params', method: countMethod })
  expect(omitted).toMatchObject({ result: { count: 0 } })
  await expect(call(listMethod, null)).resolves.toMatchObject({ result: { inputs: [], parkedReceipts: [] } })
})

it.each([
  { attention: [{ input: row({ version: 0 }) }], parkedAll: () => ({ receipts: [] }) },
  { attention: [], parkedAll: () => ({ receipts: [{ ...parkedRow(0), attempts: -1 }] }) },
])('refuses the same malformed list rows before projecting a count', async (options) => {
  const { call } = await setup(options)
  const list = await call(listMethod, {})
  const count = await call(countMethod, {})
  expect(list.error).toMatchObject({ message: 'INTERNAL_ERROR', data: { code: 'RESULT_INVALID' } })
  expect(count).toMatchObject({
    error: { message: 'INTERNAL_ERROR', data: { code: 'RESULT_INVALID', errors: list.error?.data.errors } },
  })
  expect(count.result).toBeUndefined()
})

it('propagates worker refusal and timeout, then reads again after recovery', async () => {
  const replies = [
    () => {
      throw rpcError('CAPABILITY_DENIED')
    },
    () => {
      throw rpcError('REQUEST_TIMEOUT')
    },
    () => ({ receipts: [parkedRow(0)] }),
  ]
  const { call } = await setup({ parkedAll: () => replies.shift()?.() })
  for (const message of ['CAPABILITY_DENIED', 'REQUEST_TIMEOUT']) {
    const reply = await call(countMethod, {})
    expect(reply.error).toMatchObject({ message })
    expect(reply.result).toBeUndefined()
  }
  expect((await call(countMethod, {})).result).toEqual({ count: 1 })
})

it('a caller that does not own the session is refused CAPABILITY_DENIED', async () => {
  const { call, fake, receiptCalls } = await setup()
  const read = await call('_agnes/v1/managedInput.get', { sessionId: 'foreign', key: 'k1' })
  expect(read.error).toMatchObject({ message: 'CAPABILITY_DENIED' })
  const decided = await call('_agnes/v1/managedInput.decide', {
    ...decideInput('deliver', 3),
    sessionId: 'foreign',
  })
  expect(decided.error).toMatchObject({ message: 'CAPABILITY_DENIED' })
  expect(fake.decisions).toEqual([])
  expect(receiptCalls).toEqual([])
})

it('bundled app owner client cannot decide owner inputs', async () => {
  // A bundled app's local SDK client holds the owner's local credential but comes in over the Unix
  // socket, not the owner's Web page: it may neither read nor decide, whatever client id it claims.
  for (const clientId of ['app:@example/companion', 'web']) {
    const { call, fake, receiptCalls } = await setup({ listener: 'unix', clientId })
    await expect(call(countMethod, {})).resolves.toMatchObject({ error: { message: 'CAPABILITY_DENIED' } })
    const read = await call('_agnes/v1/managedInput.get', { sessionId: 's1', key: 'k1' })
    expect(read.error).toMatchObject({
      message: 'CAPABILITY_DENIED',
      data: { reason: 'owner web page required' },
    })
    const decided = await call('_agnes/v1/managedInput.decide', decideInput('deliver', 3))
    expect(decided.error).toMatchObject({ message: 'CAPABILITY_DENIED' })
    const receipt = await call('_agnes/v1/managedInput.decide', {
      sessionId: 's1',
      target: { kind: 'receipt', receiptId: 'r'.repeat(64), decision: 'redeliver' },
    })
    expect(receipt.error).toMatchObject({ message: 'CAPABILITY_DENIED' })
    expect(fake.decisions).toEqual([])
    expect(receiptCalls).toEqual([])
  }
})

it('receipt redeliver and discard are routed to the worker', async () => {
  const { call, receiptCalls } = await setup()
  const receiptId = 'r'.repeat(64)
  const redeliver = await call('_agnes/v1/managedInput.decide', {
    sessionId: 's1',
    target: { kind: 'receipt', receiptId, decision: 'redeliver' },
  })
  expect(redeliver.result).toEqual({ receipt: 'pending' })
  const discard = await call('_agnes/v1/managedInput.decide', {
    sessionId: 's1',
    target: { kind: 'receipt', receiptId, decision: 'discard' },
  })
  expect(discard.result).toEqual({ receipt: 'discarded' })
  expect(receiptCalls).toEqual([
    { op: 'redeliver', owner: SERVICE, receiptId },
    { op: 'discard', owner: SERVICE, receiptId },
  ])
})

it('the daemon wiring reaches a parked receipt only through a session of the service that holds it', async () => {
  // Real session records: each managed session's owner is its service's grant key, which is also the
  // receipt store's owner. The worker stand-in keys parked receipts by owner, as the receipt store does.
  const records = new ManagedSessionRecords(memoryTable())
  const ownerA = grantKey('@example/a', 'plugin/aaaa')
  const ownerB = grantKey('@example/b', 'plugin/bbbb')
  const session = (sessionId: string, owner: string) =>
    records.insert({
      sessionId,
      owner,
      startKey: `start-${sessionId}`,
      bundle: '@example/x#worker',
      workspace: '/work',
      retention: 'task',
      permission: 'default',
      model: null,
      memoryWrites: false,
      skillInstalls: false,
    })
  session('sa', ownerA)
  session('sb', ownerB)
  const receiptId = 'a'.repeat(64)
  const parked = new Map([[`${ownerA}\u0000${receiptId}`, 'parked']])
  const commands: Record<string, unknown>[] = []
  const worker = {
    async command(_method: 'channels.receipts', params: Record<string, unknown>) {
      commands.push(params)
      const key = `${String(params.owner)}\u0000${String(params.receiptId)}`
      if (params.op === 'parked') return { receipts: [] }
      if (params.op === 'parkedAll')
        return {
          receipts: [...parked]
            .filter(([, state]) => state === 'parked')
            .map(([key]) => ({
              owner: key.split('\u0000')[0],
              receiptId: key.split('\u0000')[1],
              service: 'companion',
              kind: 'message',
              text: 'parked',
              at: '2026-11-14T00:00:00.000Z',
              attempts: 5,
            })),
        }
      if (parked.get(key) !== 'parked') throw rpcError('SEMANTIC_REJECTED', { code: 'RECEIPT_NOT_PARKED' })
      parked.set(key, 'pending')
      return { receipt: 'pending' }
    },
  }
  const { call } = await setup({
    register: (ep) =>
      registerOwnerInputReview(ep, {
        engine: fakeEngine().engine,
        records,
        requireOwner: ownerGate(),
        worker: async () => worker,
      }),
  })
  const decide = (sessionId: string) =>
    call('_agnes/v1/managedInput.decide', {
      sessionId,
      target: { kind: 'receipt', receiptId, decision: 'redeliver' },
    })
  // Without knowing any key, the owner's list names the receipt and a session of its own service.
  const listed = await call('_agnes/v1/managedInput.list', {})
  expect(listed.result).toMatchObject({ inputs: [], parkedReceipts: [{ sessionId: 'sa', receiptId }] })
  commands.length = 0
  // Through a session of package B the receipt of package A's service is not reachable.
  const refused = await decide('sb')
  expect(refused.error).toMatchObject({ message: 'SEMANTIC_REJECTED', data: { code: 'RECEIPT_NOT_PARKED' } })
  expect(parked.get(`${ownerA}\u0000${receiptId}`)).toBe('parked')
  // Through a session of package A it is redelivered.
  const accepted = await decide('sa')
  expect(accepted.result).toEqual({ receipt: 'pending' })
  expect(commands).toEqual([
    { op: 'redeliver', owner: ownerB, receiptId },
    { op: 'redeliver', owner: ownerA, receiptId },
  ])
  // A session the records do not hold, or one detached by a package removal, reaches no receipts at all.
  records.releasePackage('@example/a')
  const detachedSession = await decide('sa')
  expect(detachedSession.error).toMatchObject({ data: { code: 'RECEIPT_NOT_PARKED' } })
  const unknown = await decide('nope')
  expect(unknown.error).toMatchObject({ data: { code: 'RECEIPT_NOT_PARKED' } })
  expect(commands).toHaveLength(2)
})
