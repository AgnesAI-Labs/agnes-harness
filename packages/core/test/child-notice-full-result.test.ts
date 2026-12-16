import { requireChildControl } from '@agnes/core-child-control/child/store'
import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import type { ModelRecord, Provider, SystemInput } from '@agnes/protocol'
import { describe, expect, it, vi } from 'vitest'
import { waitForChildHandoff } from '../src/child/passive-handoff.js'
import { Kernel } from '../src/kernel.js'
import { defaultLoops } from '../testkit/loops.js'
import { fakeProvider, textTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, noTimers, testFsOps } from './helpers/open-session.js'

const model: ModelRecord = {
  id: 'm1',
  name: 'm1',
  api: 'openai-completions',
  route: 'default',
  baseUrl: 'https://example.invalid/v1',
  reasoning: false,
  input: ['text'],
  cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65536,
  maxTokens: 128,
  toolCallFormats: ['native'],
  thinkingReplay: 'native',
  contract_id: null,
}
const logger = { debug() {}, info() {}, warn() {}, error() {} }
const sessionOpts = { actor, resolvedProfileHash: 'h1', cwd: '/w', writerRunId: 'r1' }
const unattended = {
  ...actor,
  attrs: { ...actor.attrs, interaction: 'unattended', unattendedApproval: 'refuse' },
}

function kernel(provider: Provider, storage = new MemoryStorage(), reminders = false) {
  const preset = presetDefaults()
  return Kernel.create({
    loops: defaultLoops(),
    storage,
    seams: fakeSeams(),
    provider,
    contract: { contract_id: null, parser_version: '1' },
    preset: {
      ...preset,
      model: { ...preset.model, ...(reminders ? { context: 'reminder' as const } : {}) },
      treeBudgetCredits: 100,
      generationLimit: 1,
      maxFanOut: 4,
    },
    fsOps: testFsOps(),
    netFetch: async () => new Response(''),
    logger,
    timers: noTimers,
    clock: () => 1_757_203_200_000,
  })
}

type Parent = Awaited<ReturnType<ReturnType<typeof kernel>['session']>>

/** The lean tool set as core sees it: the session offers `agent`. */
function offerAgent(parent: Parent) {
  const tools = parent.currentTools.bind(parent)
  vi.spyOn(parent, 'currentTools').mockImplementation(() => {
    const registry = tools()
    const resolve = registry.resolve.bind(registry)
    registry.resolve = ((name: string) =>
      name === 'agent' ? ({ name } as ReturnType<typeof resolve>) : resolve(name)) as typeof registry.resolve
    return registry
  })
}

const provider = (steps: string[]) =>
  Object.assign(fakeProvider(steps.map(textTurn)), { models: () => [model] })
const queued = (parent: Parent) =>
  (
    parent.latest('inbox') as
      | { items: { target: string; content: { text?: string }[]; system?: SystemInput }[] }
      | undefined
  )?.items ?? []

describe('a child notice for a parent on the lean tool set', () => {
  const result = `findings\n${'r'.repeat(6000)}\nend of findings`

  it('carries the whole result to an idle parent and keeps the summary within its limit', async () => {
    const k = kernel(provider([result]))
    try {
      const parent = await k.session('parent', sessionOpts)
      offerAgent(parent)
      const child = await parent.d.children.create({
        parent: parent.key,
        cwd: '/w',
        input: 'look',
        resident: true,
        parentEffectId: 'spawn',
      })
      await child.run('look')
      const [item] = queued(parent)
      expect(item?.target).toBe('next-turn')
      expect(item?.content[0]?.text).toContain(result)
      expect(item?.system?.summary.length).toBeLessThanOrEqual(2048)
    } finally {
      await k.close()
    }
  })

  it('leaves every other parent the shortened summary', async () => {
    const k = kernel(provider([result]))
    try {
      const parent = await k.session('parent', sessionOpts)
      const child = await parent.d.children.create({
        parent: parent.key,
        cwd: '/w',
        input: 'look',
        resident: true,
        parentEffectId: 'spawn',
      })
      await child.run('look')
      const [item] = queued(parent)
      expect(item?.content[0]?.text).toBe(item?.system?.summary)
      expect(item?.content[0]?.text).toContain('Call subagent_collect')
    } finally {
      await k.close()
    }
  })

  it.each([
    ['while the parent works', result],
    ['as the parent ends its message', result],
    ['as the parent ends its message', 'short\nend of findings'],
  ])('delivers the whole result once inside the unattended turn (%s)', async (when, result) => {
    {
      const early = when === 'while the parent works'
      const steps = early ? [result, 'waiting', 'final answer'] : ['waiting', result, 'final answer']
      const model = provider(steps)
      const k = kernel(model, new MemoryStorage(), true)
      try {
        const parent = await k.session('parent', sessionOpts)
        offerAgent(parent)
        await parent.enqueue('next-turn', { actor: unattended, content: [{ type: 'text', text: 'go' }] })
        await parent.acceptInput()
        const child = await parent.d.children.create({
          parent: parent.key,
          cwd: '/w',
          input: 'look',
          resident: true,
          parentEffectId: 'spawn',
          dispatchSeq: parent.lastSeq,
        })
        if (early) {
          await child.run('look')
          expect(queued(parent)[0]?.target).toBe('next-step')
        }
        const turn = parent.run({ until: 'turn-end', signal: new AbortController().signal })
        if (!early) {
          await vi.waitFor(async () =>
            expect(await parent.scan({ type: 'assistant/message', limit: 1 })).toHaveLength(1),
          )
          await child.run('look')
        }
        expect((await turn).reason).toBe('completed')
        expect(await parent.scan({ type: 'turn/end', limit: 10 })).toHaveLength(1)
        const notes = (await parent.scan({ type: 'user/message', limit: 10 })).filter(
          (row) => (row.data as { system?: SystemInput }).system?.source === 'agnes/child',
        )
        expect(notes).toHaveLength(1)
        expect(JSON.stringify(notes[0]?.data)).toContain('end of findings')
        expect(queued(parent)).toEqual([])
        // The model reads the child's text once, without the notice's summary and data beside it.
        const sentLast = JSON.stringify(model.requests.at(-1)?.messages)
        expect(sentLast.split('end of findings')).toHaveLength(2)
        expect(sentLast).not.toContain('agnes/child')
      } finally {
        await k.close()
      }
    }
  })
})

it('does not report a child whose tool call was approved at once as waiting for approval', async () => {
  const storage = new MemoryStorage()
  const k = kernel(provider(['unused']), storage)
  try {
    const parent = await k.session('parent', sessionOpts)
    await parent.enqueue('next-turn', { actor: unattended, content: [{ type: 'text', text: 'go' }] })
    await parent.acceptInput()
    const child = await parent.d.children.create({
      parent: parent.key,
      cwd: '/w',
      input: 'work',
      parentEffectId: 'bg',
    })
    const store = requireChildControl(storage)
    const move = async (state: 'running' | 'waiting_approval' | 'paused') => {
      const row = (await store.lookupByKey(child.key))!
      expect(await store.casState(child.key, row.stateRevision, state)).toBe(true)
    }
    await move('running')
    // What a policy that answers by itself does around each tool call.
    await move('waiting_approval')
    const gate = waitForChildHandoff(parent)
    await new Promise((resolve) => setTimeout(resolve, 50))
    await move('running')
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(queued(parent)).toEqual([])
    await move('paused')
    expect(await gate).toBe('claimed')
    const states = (await parent.scan({ type: 'user/message', limit: 10 }))
      .map((row) => (row.data as { system?: SystemInput }).system)
      .flatMap((system) => (system?.type === 'child-state' ? [(system.data as { state: string }).state] : []))
    expect(states).toEqual(['paused'])
  } finally {
    await k.close()
  }
})
