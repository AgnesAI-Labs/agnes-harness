import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { ToolRegistry } from '@agnes/core'
import { actor, type Script, testModelRecord, textTurn, toolTurn } from '@agnes/core/testkit'
import { fixture } from '@agnes/core/testkit/context-pipeline'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { createNativeProvider } from '@agnes/cua'
import type { CuaOperation } from '@agnes/cua/protocol'
import { nativePeer } from '@agnes/cua/testkit'
import type { MethodCall } from '@agnes/cua-contract'
import { syntheticDesktop } from '@agnes/cua-testkit'
import type { ComputerFrame } from '@agnes/extension-api/action-review'
import { expect, it } from 'vitest'
import { createToolDefinition } from '../src/plugin.js'
import { createDesktopMount } from '../src/runtime/session.js'
import { setup } from './fixtures/desktop.js'
import { png } from './fixtures/history.js'
import { session, signal } from './fixtures/windows.js'

const page = JSON.parse(readFileSync(new URL('./fixtures/state-page.json', import.meta.url), 'utf8'))
const read = (cursor?: string) => ({
  method: 'getState',
  params: { appHandle: 'app', windowId: 'window', ...(cursor && { cursor }) },
})
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

// S3 needs applicationMethods, including the window registry and delivered-frame
// check. Supply only the desktop ports and the other end of the authenticated lane.
function reviewedWindows(receive: (op: CuaOperation) => unknown) {
  const { origin, id } = setup()
  const { probe } = syntheticDesktop()
  const { capabilities } = probe.device
  const peer = nativePeer(probe.peer.spec, ({ payload }, reply) => {
    reply({ result: receive(JSON.parse((payload as MethodCall).request)) })
  })
  const unexpected = (): never => {
    throw Error('unexpected desktop action')
  }
  const confirmations: string[] = []
  const row = createDesktopMount('test', {
    platform: 'darwin',
    afterHandoff: () => true,
    async acquire({ options }) {
      return {
        target: probe.peer.spec,
        epoch: 0,
        capabilities,
        approval: options.candidate
          ? {
              mode: 'step',
              current: () => true,
              preflight: async () => {},
              grantRevision: () => 1,
              clipboard: () => false,
              launch: unexpected,
              async confirm(reason) {
                confirmations.push(reason)
                return true
              },
              handoffViewer: unexpected,
              releasePresenter: unexpected,
            }
          : undefined,
        inspect: () => ({
          ready: true,
          capabilities: probe.live,
          permissions: { accessibility: true, screenRecording: true },
          sessionLocked: false,
          inputIsolated: false,
        }),
        catalog: async () => [
          {
            name: 'Editor',
            bundle: 'example.editor',
            identity: 'a'.repeat(64),
            binding: 'b'.repeat(64),
            running: true,
            strong: true,
          },
        ],
        provider(authority) {
          return createNativeProvider('darwin', capabilities, async (spec, abort) => {
            const connection = await peer.dial(spec, abort)
            if (!connection.peer) throw Error('missing authenticated peer')
            probe.change({ connection: connection.peer.connection })
            return {
              ...connection,
              device: probe.device,
              async operate(lease, call, signal, view) {
                if (!authority.consumeMethod(lease, call)) throw Error('STALE_REVIEW')
                return connection.operate(lease, call, signal, view)
              },
            }
          })
        },
        history: () => ({
          current: () => undefined,
          record: unexpected,
          reserve() {},
          settle() {},
          close() {},
        }),
        feedback: () => ({ begin: async () => {}, end() {} }),
        handoffs: unexpected,
        control: unexpected,
        release() {},
      }
    },
  })(origin, { integrity: 'trusted', current: () => true })
  if (!row) throw Error('missing desktop mount')
  const { review, lifecycle } = row
  const frames: ComputerFrame[] = []
  const stage = Object.assign(
    async (frame: ComputerFrame) => {
      expect(frame.bytes).toEqual(png())
      frames.push(frame)
      frame.settle(true)
    },
    { maxEdge: 1024 },
  )
  const writes: string[] = []
  async function run(input: CuaOperation, beforeSend?: (operationId: string) => void) {
    const call = { ...id, generation: review.generation, toolUseId: randomUUID(), imageInput: true }
    const ready = await review.prepare(call, input, signal, { seq: 1, text: 'Inspect Editor and press Run' })
    if (!('reviewId' in ready)) return ready
    if (ready.kind === 'write' && input.method !== 'getApp') {
      expect(ready.approval).toBe('human_once')
      writes.push(ready.operationId)
    }
    const permit = await review.issuePermit(
      call,
      {
        ...ready,
        generation: call.generation,
        attempt: 1,
        authorizationId: randomUUID(),
        effectId: randomUUID(),
        intentSeq: '1',
        decisionId: randomUUID(),
      },
      signal,
    )
    const invocation = review.invocation(permit)
    expect(() => review.invocation(permit)).toThrow('STALE_REVIEW')
    beforeSend?.(ready.operationId)
    return invocation.invoke(call.toolUseId, input, signal, stage, undefined, 8192)
  }
  async function open() {
    await lifecycle.open(signal)
    const apps = await run({ method: 'listApps', params: {} })
    const first = Array.isArray(apps) ? apps[0] : undefined
    if (!first || typeof first !== 'object' || !('id' in first) || typeof first.id !== 'string')
      throw Error('missing application')
    expect(await run({ method: 'getApp', params: { selector: first.id } })).toMatchObject(app)
  }
  return { open, lifecycle, peer, run, frames, confirmations, writes }
}

const app = { appHandle: 'app' }
const list = { method: 'listWindows', params: app } as const
const target = { ...app, windowId: 'window' }
const button = { ...target, snapshotId: 'obs', elementId: 'row-2' }
const documentWindow = {
  windowId: target.windowId,
  title: 'Draft',
  appName: 'Editor',
  isOnScreen: true,
  onCurrentSpace: true,
  bounds: { x: 20, y: 40, width: 300, height: 200 },
}
const editor = { ...app, name: 'Editor', running: true }

it('rotates metadata independently of AX siblings and retires delivered coordinates on relist', async () => {
  let token = 'cg-1'
  const ax = structuredClone(documentWindow)
  const rows = () => [{ ...ax, windowId: token, metadataOnly: true }, ax]
  const received: CuaOperation[] = []
  const { open, lifecycle, run, frames, confirmations, writes, peer } = reviewedWindows((op) => {
    received.push(op)
    if (op.method === 'getApp') return editor
    if (op.method === 'listWindows') return rows()
    if (op.method === 'getState') {
      token = 'cg-2'
      return {
        ...op.params,
        snapshotId: 'limited',
        windows: rows(),
        tree: '',
        truncated: true,
        hasUnreadableElements: true,
      }
    }
    if (op.method === 'screenshot')
      return {
        windowId: ax.windowId,
        pixelWidth: 1,
        pixelHeight: 1,
        bounds: ax.bounds,
        coordinateSpace: 'screenshot-pixels',
        mimeType: 'image/png',
        data: png().toString('base64'),
      }
    throw Error('unexpected write')
  })
  try {
    await open()
    expect(await run(list)).toEqual(rows())
    const limited = { method: 'getState', params: { ...app, windowId: token } } as const
    expect(await run(limited)).toMatchObject({ windowId: 'cg-1', windows: rows(), tree: '' })
    expect(await run(limited)).toMatchObject({ kind: 'deny', code: 'STALE_TARGET' })
    for (const windowId of ['cg-1', 'cg-2']) {
      const code = windowId === 'cg-1' ? 'STALE_TARGET' : 'WINDOW_NOT_EXPOSED'
      const denied = { kind: 'deny', code }
      expect(await run({ method: 'invoke', params: { ...button, windowId } })).toMatchObject(denied)
      expect(await run({ method: 'screenshot', params: { ...app, windowId } })).toMatchObject(denied)
    }
    expect(confirmations).toEqual([])
    await run({ method: 'screenshot', params: target })
    expect(confirmations).toEqual(['readPixels', 'pixels'])
    expect(frames).toHaveLength(1)
    expect(frames[0]?.current()).toBe(true)
    const screenshot = peer.requests.at(-1)
    if (screenshot?.header.method !== 'operate') throw Error('missing screenshot operation')
    const after = (screenshot.payload as MethodCall).toolUseId
    ax.bounds.x += 60
    token = 'cg-3'
    expect(await run(list)).toEqual(rows())
    expect(frames[0]?.current()).toBe(false)
    await expect(run({ method: 'click', params: { ...target, x: 0, y: 0 } })).rejects.toThrow(
      'NATIVE_UNAVAILABLE',
    )
    await expect(
      run({ method: 'wait', params: { ...target, condition: 'pixels', after, timeoutMs: 100 } }),
    ).rejects.toMatchObject({ code: 'STALE_TARGET' })
    expect(received.map((op) => op.method)).toEqual([
      'getApp',
      'listWindows',
      'getState',
      'screenshot',
      'listWindows',
    ])
    // A later, structurally valid listing cannot turn a retired read token into an AX ID.
    ax.windowId = 'cg-1'
    await expect(run(list)).rejects.toMatchObject({ code: 'INVALID_RESULT' })
    expect(await run({ method: 'invoke', params: { ...button, windowId: 'cg-1' } })).toMatchObject({
      kind: 'deny',
      code: 'STALE_TARGET',
    })
    expect(writes).toEqual([])
  } finally {
    expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
  }
})

it.each([
  ['move', { x: 80 }],
  ['unrelated focus', { focus: 'third' }],
  ['replacement element', { element: 'replacement' }],
  ['navigation', { document: 2 }],
  ['modal sheet', { modal: true }],
  ['process replacement', { generation: 2 }],
  ['read-only AX root', { readOnly: true }],
] as const)(
  'checks a reviewed partial-tree button against the original receiver after %s',
  async (_, change) => {
    const live = {
      x: 20,
      focus: 'other',
      generation: 1,
      document: 1,
      element: 'original',
      modal: false,
      readOnly: false,
    }
    const effects = new Map([
      ['window', 0],
      ['other', 0],
      ['third', 0],
    ])
    const received: string[] = []
    let observed: typeof live | undefined
    const { open, lifecycle, run, peer, writes } = reviewedWindows((op) => {
      received.push(op.method)
      const windows = [...effects.keys()].map((windowId) => ({
        ...documentWindow,
        windowId,
        bounds: { ...documentWindow.bounds, x: windowId === target.windowId ? live.x : 20 },
      }))
      if (op.method === 'getApp') return editor
      if (op.method === 'listWindows') return windows
      if (op.method === 'getState') {
        const row = JSON.parse(page.tree)
        const count = effects.get(op.params.windowId ?? '')
        const snapshotId = observed ? 'readback' : page.snapshotId
        observed = { ...live }
        return {
          ...page,
          snapshotId,
          windows,
          focusedWindowId: live.focus,
          hasUnreadableElements: true,
          tree: JSON.stringify({
            ...row,
            label: 'Run ' + count,
            coverage: { ...row.coverage, unreadable: true, limits: ['depth'] },
          }),
        }
      }
      if (op.method === 'invoke') {
        const key = op.params.windowId ?? ''
        effects.set(key, (effects.get(key) ?? 0) + 1)
        return { dispatched: true }
      }
      throw Error('unexpected fallback')
    })
    try {
      await open()
      await run(list)
      const readTarget = { method: 'getState', params: target } as const
      expect(await run(readTarget)).toMatchObject({
        snapshotId: button.snapshotId,
        tree: expect.stringContaining('Run 0'),
        focusedWindowId: 'other',
        hasUnreadableElements: true,
      })
      const request = { method: 'invoke', params: button } as const
      const result = run(request, (operationId) => {
        // Inject the race after review. Only the simulated peer sees the live AX binding.
        if (!observed) throw Error('missing observation')
        Object.assign(live, change)
        if (live.readOnly || live.modal) peer.script.inject(operationId, 'DENIED')
        else if (
          live.generation !== observed.generation ||
          live.document !== observed.document ||
          live.element !== observed.element
        )
          peer.script.inject(operationId, 'STALE_TARGET')
      })
      const allowed = 'x' in change || 'focus' in change
      if (allowed) await expect(result).resolves.toEqual({ dispatched: true })
      else {
        const error = await result.catch((e) => e)
        expect(error).toBeInstanceOf(Error)
        expect(error.code).toBe('modal' in change || 'readOnly' in change ? 'DENIED' : 'STALE_TARGET')
        // A generic refusal alone does not attest to delivery. Count the simulated receiver below.
        expect(Object.isFrozen(error.details)).toBe(true)
        expect(error.details).toStrictEqual({
          connection: expect.any(String),
          operationId: writes[0],
          epoch: expect.any(Number),
          actionId: expect.any(String),
          effectId: expect.any(String),
        })
      }
      const calls = peer.requests
        .filter((r) => r.header.method === 'operate')
        .map((r) => r.payload as MethodCall)
      expect(calls.map((call) => JSON.parse(call.request)).slice(1)).toEqual([list, readTarget, request])
      expect(writes).toEqual([calls.at(-1)?.operationId])
      expect(peer.script.dispatches.filter((id) => writes.includes(id))).toEqual(allowed ? writes : [])
      // Never read the replacement process through the original app handle.
      if (!('generation' in change))
        expect(await run(readTarget)).toMatchObject({
          snapshotId: 'readback',
          tree: expect.stringContaining(allowed ? 'Run 1' : 'Run 0'),
          focusedWindowId: 'focus' in change ? 'third' : 'other',
          windows: expect.arrayContaining([
            expect.objectContaining({
              windowId: target.windowId,
              bounds: { ...documentWindow.bounds, x: live.x },
            }),
          ]),
        })
      expect(Object.fromEntries(effects)).toEqual({ window: allowed ? 1 : 0, other: 0, third: 0 })
      expect(received).toEqual([
        'getApp',
        'listWindows',
        'getState',
        ...(allowed ? ['invoke'] : []),
        ...('generation' in change ? [] : ['getState']),
      ])
    } finally {
      expect(await lifecycle.close('exit')).toEqual({ state: 'settled' })
    }
  },
)

// Exercise Core's real typed retention and the reviewed, authenticated work lane.
async function deliver(limit: number, outputs: unknown[], steps: Script[], window = 128000) {
  const { review, device, probe } = session('app')
  const calls: MethodCall[] = []
  const peer = nativePeer(device.target, ({ payload }, reply) => {
    calls.push(payload as MethodCall)
    reply({ result: outputs[calls.length - 1] })
  })
  const connection = await peer.dial(device.target, signal)
  if (!connection.peer) throw Error('missing authenticated peer')
  probe.change({ connection: connection.peer.connection })
  device.connection = { ...connection, device: probe.device }
  const registry = new ToolRegistry()
  registry.add(createToolDefinition('text', '2020-12', { platform: 'darwin', statePages: true }), {
    source: 'test/official',
    trust: 'trusted',
    packageIdentity: '@agnes/computer-use',
    packageVersion: '1',
    executionDomain: 'host-native-action',
    actionReview: {
      ...review,
      async prepare(id, ...rest) {
        const { session, actor, lane, definitionFingerprint } = id
        Object.assign(device.owner, { session, actor, lane, definitionFingerprint })
        return review.prepare(id, ...rest)
      },
    },
  })
  const preset = presetDefaults()
  try {
    const {
      session: core,
      log,
      fake,
      provider,
    } = await fixture([...steps, textTurn('done')], {
      deps: {
        registry,
        preset: {
          ...preset,
          tools: { ...preset.tools, outputMaxBytes: limit },
          model: { ...preset.model, contextWindow: { primary: window } },
        },
        hostToolDispatch: {
          dispatch: async () => {
            throw Error('missing physical gate')
          },
        },
        dispatchContextTool: async (input, authorize) => {
          const check = await authorize()
          check()
          return { phase: 'responded', result: await input.invoke() }
        },
      },
    })
    provider.models = () => [testModelRecord({ contextWindow: window })]
    await core.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Inspect this window.' }] })
    await core.acceptInput()
    for (const _step of steps) {
      await core.runInference()
      await core.runToolsPhase()
    }
    await core.runInference()
    const records = log.contextToolRetentions('main')
    const rows = await log.scan({ type: 'tool/result', limit: 10 })
    const request = fake.requests.at(-1)
    if (!request || !provider.count) throw Error('missing model request or token counter')
    const messages = request.messages.filter((m) => m.role === 'tool_result')
    const count = await provider.count(request, { signal })
    return { records, calls, rows, messages, tokens: count.tokens }
  } finally {
    await review.close()
    await connection.dispose()
  }
}

it('fits the Swift page exactly inside the final receipt and rejects a one-byte overflow', async () => {
  const step = () => toolTurn('computer_use', read())
  expect(bytes(page)).toBe(522)
  expect(bytes(JSON.stringify(page))).toBe(712)
  const full = await deliver(2048, [page], [step()])
  expect(full.rows[0]?.data).toMatchObject({ isError: false })
  if (!full.records[0]) throw Error('missing full receipt')
  const limit = full.records[0].deliveredBytes
  const exact = await deliver(limit, [page], [step()])
  expect.soft(exact.calls.map((c) => c.stateBytes)).toEqual([712])
  expect(exact.records[0]).toMatchObject({ deliveredBytes: limit, viewComplete: true })
  expect(bytes(exact.messages[0])).toBeLessThanOrEqual(limit)
  expect(exact.messages[0]?.content[0]).toMatchObject({ text: expect.stringContaining(JSON.stringify(page)) })
  const row = JSON.parse(page.tree)
  const summary = { ...page, tree: JSON.stringify({ ...row, label: '', summarized: true }) }
  const reduced = await deliver(limit - 1, [summary], [step()])
  expect(reduced.calls.map((c) => c.stateBytes)).toEqual([711])
  expect(reduced.records[0]).toMatchObject({ viewComplete: true })
  expect(reduced.messages[0]?.content[0]).toMatchObject({
    text: expect.stringContaining(JSON.stringify(summary)),
  })
  // A peer ignoring the smaller allowance must not return a clipped success.
  const overflow = await deliver(limit - 1, [page], [step()])
  expect.soft(overflow.calls.map((c) => c.stateBytes)).toEqual([711])
  expect.soft(overflow.rows[0]?.data).toMatchObject({ isError: true })
  expect(overflow.records[0]?.viewComplete).not.toBe(false)
  expect(JSON.stringify(overflow.messages)).not.toContain('row-2')
})

it('delivers the same snapshot through a repeated cursor and the last page without losing the tail', async () => {
  const positions = [2, 0, 1, 3, 4]
  const { nextCursor, ...base } = page
  const row = JSON.parse(page.tree)
  const pages = positions.map((position, offset) => ({
    ...base,
    tree: JSON.stringify({
      ...row,
      coverage: { ...row.coverage, offset },
      elementId: `row-${position}`,
      position,
    }),
    ...(offset < positions.length - 1 && { nextCursor: nextCursor.slice(0, -1) + (offset + 1) }),
  }))
  expect(pages[0]).toEqual(page)
  const offsets = [0, 1, 1, 2, 3, 4]
  const outputs = offsets.map((i) => pages[i])
  const steps = offsets.map((i) => toolTurn('computer_use', read(pages[i - 1]?.nextCursor)))
  const { calls, records, messages } = await deliver(1024, outputs, steps)
  expect(calls.map((c) => JSON.parse(c.request))).toEqual(offsets.map((i) => read(pages[i - 1]?.nextCursor)))
  expect(records.map((r) => r.viewComplete)).toEqual(outputs.map(() => true))
  expect(messages.map((m) => m.content[0])).toEqual(
    outputs.map((p) => expect.objectContaining({ text: expect.stringContaining(JSON.stringify(p)) })),
  )
})

it('preserves escaped application labels as JSON through the final untrusted wrapper', async () => {
  const label = '<|x|>\\"\n'.repeat(64) + '<untrusted'
  const tree = JSON.stringify({ ...JSON.parse(page.tree), label })
  const output = { ...page, tree }
  const { messages, records } = await deliver(8192, [output], [toolTurn('computer_use', read())])
  expect(records[0]?.viewComplete).toBe(true)
  const block = messages[0]?.content[0]
  if (block?.type !== 'text') throw Error('missing state')
  const body = block.text.slice(block.text.indexOf('>') + 1, block.text.lastIndexOf('</untrusted'))
  expect(JSON.parse(body)).toEqual(output)
})

it('does not dispatch a read without room for a text result', async () => {
  const { calls, rows } = await deliver(1, [page], [toolTurn('computer_use', read())])
  expect(calls).toHaveLength(0)
  expect(rows[0]?.data).toMatchObject({ isError: true })
})

it('budgets each read against the small model window and sibling calls', async () => {
  const batch = toolTurn('computer_use', read())
  const sibling = toolTurn('computer_use', read(), 1)[1]
  if (!sibling) throw Error('missing sibling call')
  batch.splice(2, 0, sibling)
  const { calls, records, messages, tokens } = await deliver(32768, [page, page], [batch], 16000)
  expect(tokens).toBeLessThan(16000)
  expect(calls).toHaveLength(2)
  for (const call of calls) {
    expect(call.stateBytes).toBeGreaterThanOrEqual(712)
    expect(call.stateBytes).toBeLessThan(8000)
  }
  expect(records.map((r) => r.viewComplete)).toEqual([true, true])
  expect(messages.map((m) => m.content[0])).toEqual([
    expect.objectContaining({ text: expect.stringContaining(JSON.stringify(page)) }),
    expect.objectContaining({ text: expect.stringContaining(JSON.stringify(page)) }),
  ])
})
