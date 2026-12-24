import { presetDefaults } from '@agnes/core-common/step/preset'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { expect, it } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

it.each([
  [1, false],
  [3, false],
  [1, true],
  [3, true],
] as const)('recovers a closing request once with %i attempts (deadline %s)', async (maxAttempts, soft) => {
  let now = Date.now()
  const clock = () => now
  const storage = new MemoryStorage()
  const preset = presetDefaults()
  preset.model.retry.maxAttempts = maxAttempts
  preset.treeBudgetCredits = 10
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => {
      if (soft) now += 2000
      return { content: [{ type: 'text', text: 'ok' }] }
    }),
    { source: 'test', trust: 'builtin' },
  )
  let enter!: () => void, leave!: () => void
  const entered = new Promise<void>((resolve) => {
      enter = resolve
    }),
    release = new Promise<void>((resolve) => {
      leave = resolve
    })
  let count = 0
  let last: unknown
  const provider = fakeProvider([])
  provider.infer = async function* (req) {
    last = req.messages.at(-1)
    yield sentFor(req)
    if (++count === 1) {
      yield* toolTurn('read', {}).slice(1)
      return
    }
    enter()
    await release
    yield* textTurn('finished').slice(1)
  }
  const first = await openSession({ provider, registry, preset, storage, clock })
  await first.session.enqueue('next-turn', {
    actor,
    content: [{ type: 'text', text: 'go' }],
    ...(soft ? { timeLimitMs: 1000 } : { maxSteps: 1, wrapUpOnMaxSteps: true }),
  })
  const pending = first.session.run({ until: 'turn-end', signal: new AbortController().signal })
  await entered
  // What the closing request told the model is on the ledger word for word, in the row that marks it.
  const [closing] = await first.log.scan({ type: 'x/core/closing-request', limit: 2 })
  const closingText = (closing?.data as { text?: string } | undefined)?.text
  expect(closingText).toMatch(/^End with a brief text summary/)
  expect(JSON.stringify(last)).toContain(closingText)
  const root = 'k:main:' + first.session.state.openTurn.get('main')!.startSeq
  await storage.clearWriterLease('k')
  void pending.catch(() => {})
  const secondProvider = fakeProvider([textTurn('replayed')])
  const second = await openSession({
    provider: secondProvider,
    registry,
    preset,
    storage,
    clock,
    writerRunId: 'reopened',
  })
  await second.session.resume()
  expect(await second.session.run({ until: 'turn-end', signal: new AbortController().signal })).toMatchObject(
    soft ? { reason: 'aborted', error: { code: 'TIMEOUT' } } : { reason: 'max_steps' },
  )
  expect(secondProvider.calls).toBe(0)
  expect(await storage.projectTree(root)).toMatchObject({ unknownHeld: true })
  await second.session.resume()
  expect(await second.log.scan({ type: 'effect/settled', limit: 100 })).toHaveLength(3)
  await second.session.close()
  leave()
  await pending.catch(() => {})
  await first.session.close().catch(() => {})
})
