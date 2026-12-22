import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ModelRecord } from '@agnes/protocol'
import { expect, it } from 'vitest'
import { planPorts } from '../src/execution/turn/plan.js'
import { Kernel } from '../src/kernel.js'
import { CompactionRunner } from '../src/step/compaction.js'
import { activeSessionRules } from '../src/step/session-rules.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, readTool, testFsOps, testWorkspaceInvocation } from './helpers/open-session.js'
import { checkpointRules } from './helpers/rule-checkpoint.js'

const logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}
const signal = () => new AbortController().signal

const model = (): ModelRecord => ({
  id: 'm1',
  name: 'm1',
  api: 'openai-completions',
  route: 'default',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  // Wide enough that only the explicit request below compacts, never the threshold.
  contextWindow: 1_000_000,
  maxTokens: 128,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
})

const sessionOpts = {
  actor,
  resolvedProfileHash: 'h1',
  cwd: '/w',
  workspaceInvocation: testWorkspaceInvocation(),
}

it('compacts a fork child over the tool results it inherited from its parent', async () => {
  const provider = fakeProvider([
    toolTurn('read', { path: 'a.txt' }),
    toolTurn('read', { path: 'b.txt' }),
    textTurn('parent done'),
    toolTurn('read', { path: 'c.txt' }),
    textTurn('child done'),
    textTurn('S'),
    textTurn('continued'),
  ])
  Object.assign(provider, { models: () => [model()] })
  const storage = new MemoryStorage()
  const k = Kernel.create({
    operations: [
      {
        name: 'live-fixture',
        slot: 'before-inference',
        replay: 'safe',
        applicable: async () => 'applied',
        run: async () => ({}),
        contribute: () => ({
          promptSections: [
            {
              id: 'fixture-live',
              order: 120,
              source: 'fixture',
              text: 'Current repository rules',
              delivery: 'live-note',
            },
          ],
        }),
      },
    ],
    loops: defaultLoops(),
    storage,
    seams: fakeSeams(),
    provider,
    contract: { contract_id: null, parser_version: '1' },
    preset: presetDefaults(),
    fsOps: testFsOps(),
    hostToolDispatch: { dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }) },
    netFetch: async () => new Response(''),
    logger,
    timers: noTimers,
    clock: () => 1_757_203_200_000,
  })
  k.tools.add(
    readTool(async (args, ctx) => {
      const path = (args as { path: string }).path
      if (path === 'c.txt') return { content: [{ type: 'text', text: 'read c' }] }
      const goal = path === 'a.txt' ? 'Draft old scope' : 'Audit current release'
      await ctx.plan.set([{ id: 'draft', text: 'Prepare report', status: 'doing' }], { goal })
      return { content: [{ type: 'text', text: goal }] }
    }),
    { source: 'agnes/base', trust: 'builtin' },
  )
  const parent = await k.session('parent', { ...sessionOpts, writerRunId: 'r1' })
  await parent.enqueue('next-turn', { content: [{ type: 'text', text: 'Always read two files.' }], actor })
  expect((await parent.run({ until: 'turn-end', signal: signal() })).reason).toBe('completed')
  await checkpointRules(
    parent,
    'parent summary',
    parent
      .surface()
      .filter((node) => node.kind === 'user')
      .slice(0, 1),
  )
  expect(await activeSessionRules(parent)).toHaveLength(1)
  const inheritedResult = parent
    .surface()
    .filter((node) => node.kind === 'tool_result')
    .at(-1)?.seq
  if (inheritedResult === undefined) throw new Error('parent wrote no tool result')

  const child = await k.session('child', {
    ...sessionOpts,
    writerRunId: 'r2',
    parent: { key: 'parent', boundarySeq: parent.lastSeq },
  })
  expect(await activeSessionRules(child)).toEqual([])
  // The child's ledger state starts empty of calls; its surface carries the parent's prefix.
  expect(child.surface().some((node) => node.seq === inheritedResult)).toBe(true)
  await child.enqueue('next-turn', { content: [{ type: 'text', text: 'and one more' }], actor })
  expect((await child.run({ until: 'turn-end', signal: signal() })).reason).toBe('completed')
  const liveNotes = () =>
    child
      .surface()
      .filter(
        (node) =>
          node.event.type === 'user/message' && JSON.stringify(node.event.data).includes('fixture-live'),
      )
  expect(liveNotes()).toHaveLength(1)

  child.compaction = new CompactionRunner({
    plan: async (payload) => {
      const nodes = payload.getSurface()
      const end = nodes.findIndex((node) => node.seq === inheritedResult)
      const first = nodes[0]
      const kept = nodes[end + 1]
      if (!first || !kept) throw new Error('the inherited prefix is not on the child surface')
      return {
        keepFromSeq: kept.seq,
        summarizeRange: [first.seq, inheritedResult],
        prompts: { system: 'S', history: 'summarize it' },
        maxTokens: 100,
        details: { readFiles: [], modifiedFiles: [] },
      }
    },
    onCompact: async () => undefined,
  })
  await child.requestCompaction({ actor, admissionId: 'fork-compaction' })
  expect((await child.run({ until: 'turn-end', signal: signal() })).reason).toBe('completed')

  const rows = await child.d.log.scan({ fromSeq: parent.lastSeq + 1, limit: 500 })
  expect(rows.filter((row) => row.type === 'x/core/compaction-failed').map((row) => row.data)).toEqual([])
  const replace = rows.find((row) => typeof row.surfaceOp === 'object')
  expect(replace?.surfaceOp).toMatchObject({ op: 'replace', end: inheritedResult })
  expect(child.surface()[0]?.kind).toBe('summary')
  expect(await activeSessionRules(child)).toEqual([])
  expect(child.surface().some((node) => node.seq === inheritedResult)).toBe(false)
  expect(liveNotes()).toHaveLength(0)
  await child.enqueue('next-turn', { content: [{ type: 'text', text: 'continue after compaction' }], actor })
  expect((await child.run({ until: 'turn-end', signal: signal() })).reason).toBe('completed')
  expect(liveNotes()).toHaveLength(1)
  const projected = JSON.stringify(provider.requests.at(-1)?.messages)
  const messages = provider.requests.at(-1)?.messages ?? []
  const texts = messages.flatMap((message) =>
    message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])),
  )
  expect(texts).toContainEqual(
    expect.stringMatching(/<untrusted[^>]+>.*Audit current release.*Prepare report.*<\/untrusted/),
  )
  expect(projected).not.toContain('Draft old scope')
  await child.enqueue('next-turn', { content: [{ type: 'text', text: 'clear plan' }], actor })
  await child.acceptInput()
  await planPorts(child).appendPlan([], { revoked: true })
  await child.run({ until: 'turn-end', signal: signal() })
  expect(JSON.stringify(provider.requests.at(-1)?.messages)).not.toContain('Audit current release')
  await k.close()
})
