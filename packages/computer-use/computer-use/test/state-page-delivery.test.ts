import { readFileSync } from 'node:fs'
import { ToolRegistry } from '@agnes/core'
import { actor, type Script, testModelRecord, textTurn, toolTurn } from '@agnes/core/testkit'
import { fixture } from '@agnes/core/testkit/context-pipeline'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { MethodCall } from '@agnes/cua-contract'
import { expect, it } from 'vitest'
import { nativePeer } from '../../cua/test/native-peer.js'
import { createToolDefinition } from '../src/plugin.js'
import { session, signal } from './fixtures/mac-windows.js'

const page = JSON.parse(readFileSync(new URL('./fixtures/state-page.json', import.meta.url), 'utf8'))
const read = (cursor?: string) => ({
  method: 'getState',
  params: { appHandle: 'app', windowId: 'window', ...(cursor && { cursor }) },
})
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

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
