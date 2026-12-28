import { expect, it } from 'vitest'
import { turnImagePolicy } from '../src/execution/turn/image-policy.js'
import { fixture } from './helpers/context-pipeline.js'
import { actor } from './helpers/open-session.js'

// Admission compares these requests with the window by an upper bound of their input.
it.each([
  { name: 'a structured compaction', summary: 'structured-sync', held: true },
  { name: 'a price', summary: 'legacy', priced: true, held: true },
  { name: 'a hard budget', summary: 'legacy', cap: 5, held: true },
  { name: 'none of them', summary: 'legacy', held: false },
] as const)('counts the text of an image request by its bound with $name', async (c) => {
  const { session, provider } = await fixture(undefined, { summary: c.summary })
  if (!('priced' in c)) delete provider.catalogPricing
  await session.enqueue('next-turn', {
    actor,
    content: [{ type: 'text', text: 'go' }],
    ...('cap' in c ? { budget: c.cap, hardBudget: true } : {}),
  } as never)
  let held: boolean | undefined
  const infer = provider.infer.bind(provider)
  provider.infer = async function* (wire, transport) {
    const [model] = provider.models()
    const policy = await turnImagePolicy(session, session.turn as never, {
      model,
      slot: 'primary',
      attempt: 0,
      offered: [],
      requiredImageSeqs: undefined,
      imageIndices: new Map(),
    })
    held = policy.heldToWindow
    yield* infer(wire, transport)
  }
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(held).toBe(c.held)
})
