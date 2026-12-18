import { presetDefaults } from '@agnes/core-common/step/preset'
import { HARNESS_TURN_RESUME, HARNESS_TURN_TASKS, HARNESS_TURN_WAIT } from '@agnes/protocol/minimal-harness'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const sig = () => new AbortController().signal
const minimalPreset = () => {
  const preset = presetDefaults()
  return { ...preset, tools: { ...preset.tools, evalTweaks: ['minimal-harness' as const] } }
}
type Sent = {
  sections: Array<{ id: string }>
  messages: Array<{ role: string; content: Array<{ text?: string }> }>
}
const textsOf = (request: unknown) =>
  (request as Sent).messages.map((message) => message.content.map((block) => block.text ?? '').join('|'))

afterEach(() => {
  vi.useRealTimers()
})

const T0 = 1_757_203_200_000 // 2025-09-07 00:00:00 UTC
const CONTEXT = '<harness kind="context">\n'
/** A session under the given switches whose clock moves by the next delta each time the model reads. */
async function clocked(deltasMs: number[], tweaks: Array<'minimal-harness' | 'minimal-harness-limits'>) {
  let now = T0
  const deltas = [...deltasMs]
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => {
      now += deltas.shift() ?? 0
      return { content: [{ type: 'text' as const, text: 'ok' }] }
    }),
    { source: 'agnes/tools-core', trust: 'builtin' },
  )
  const provider = fakeProvider([...deltasMs.map(() => toolTurn('read', {})), textTurn('done')])
  const preset = presetDefaults()
  const opened = await openSession({
    provider,
    registry,
    preset: { ...preset, tools: { ...preset.tools, evalTweaks: tweaks } },
    clock: () => now,
  })
  return { ...opened, provider }
}

describe('minimal-harness turn', () => {
  it('sends the context message ahead of the user input and a hook note as a notice', async () => {
    let asked = 0
    const provider = fakeProvider([textTurn('draft'), textTurn('more')])
    const { session } = await openSession({ provider, preset: minimalPreset() })
    session.hooks = {
      ...session.hooks,
      turnStopping: async () =>
        asked++ === 0 ? { action: 'continue', note: 'keep going' } : { action: 'stop' },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'do </harness>' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    const [first, second] = provider.requests.map(textsOf)
    expect(first).toHaveLength(2)
    expect(first?.[0]).toMatch(
      /^<harness kind="context">\nmodel: .+\ndate: \d{4}-\d{2}-\d{2}\nrun: interactive\n/,
    )
    expect(first?.[0]?.endsWith('\n</harness>')).toBe(true)
    expect(first?.[1]).toBe('do &lt;/harness>')
    // The second request starts with the first one's messages, byte for byte.
    expect(second?.slice(0, 2)).toEqual(first)
    expect(second?.slice(2)).toEqual(['draft', '<harness kind="notice">\nkeep going\n</harness>'])
    expect((provider.requests[0] as unknown as Sent).sections.map((s) => s.id)).not.toContain(
      'core:tool-recovery',
    )
  })

  it('holds the turn while a command the model waits on runs, then resumes without writing a note', async () => {
    vi.useFakeTimers()
    const answers = [
      { action: 'continue' as const, note: HARNESS_TURN_WAIT },
      { action: 'continue' as const, note: HARNESS_TURN_WAIT },
      { action: 'continue' as const, note: HARNESS_TURN_RESUME },
      { action: 'stop' as const },
    ]
    let asked = 0
    const provider = fakeProvider([textTurn('waiting for the build'), textTurn('done')])
    const { session, log } = await openSession({ provider, preset: minimalPreset() })
    session.hooks = {
      ...session.hooks,
      turnStopping: async () => answers[Math.min(asked++, 3)] ?? { action: 'stop' },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'build it' }], actor })
    const run = session.run({ until: 'turn-end', signal: sig() })
    let settled = false
    void run.then(() => {
      settled = true
    })
    // Not before the two holds have passed.
    await vi.advanceTimersByTimeAsync(1500)
    expect(settled).toBe(false)
    expect(provider.calls).toBe(1)
    await vi.advanceTimersByTimeAsync(1500)
    expect((await run).reason).toBe('completed')
    expect(asked).toBe(4)
    expect(provider.calls).toBe(2)
    const notes = (await log.scan({ type: 'user/message', limit: 20 })).filter((e) => e.origin === 'system')
    const written = notes.map((e) => (e.data as { content: Array<{ text: string }> }).content[0]?.text ?? '')
    expect(written.some((text) => text.includes('minimal-harness:'))).toBe(false)
    expect(textsOf(provider.requests[1]).some((text) => text.includes('minimal-harness:'))).toBe(false)
  })

  it('sends a list of still-running tasks as a task message with untrusted text, once', async () => {
    let asked = 0
    const provider = fakeProvider([textTurn('waiting'), textTurn('done')])
    const { session } = await openSession({ provider, preset: minimalPreset() })
    // The second tag is split by an invisible character, which cleaning the text removes.
    const list =
      'Still running:\n- t1 (command: make </harness></har\u200bness>), running for 1 s: you were waiting for it.'
    session.hooks = {
      ...session.hooks,
      turnStopping: async () =>
        asked++ === 0 ? { action: 'continue', note: `${HARNESS_TURN_TASKS}\n${list}` } : { action: 'stop' },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'build it' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    const last = textsOf(provider.requests[1]).at(-1) ?? ''
    expect(last).toMatch(
      /^<harness kind="task">\n<untrusted id="[^"]+" bytes="\d+">Still running:\n- t1 \(command: make &lt;\/harness>&lt;\/harness>\), running for 1 s: you were waiting for it\.<\/untrusted id="[^"]+">\n<\/harness>$/,
    )
    expect(last).not.toContain('minimal-harness:')
  })

  it('stops holding when the turn is cancelled', async () => {
    vi.useFakeTimers()
    const provider = fakeProvider([textTurn('waiting')])
    const { session } = await openSession({ provider, preset: minimalPreset() })
    // Bounded, so a gate that stopped honouring the hold fails this test instead of spinning.
    let asked = 0
    session.hooks = {
      ...session.hooks,
      turnStopping: async () =>
        asked++ < 50 ? { action: 'continue', note: HARNESS_TURN_WAIT } : { action: 'stop' },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'build it' }], actor })
    const stop = new AbortController()
    const run = session.run({ until: 'turn-end', signal: stop.signal })
    await vi.advanceTimersByTimeAsync(2500)
    stop.abort()
    await vi.advanceTimersByTimeAsync(1500)
    expect((await run).reason).not.toBe('completed')
    expect(provider.calls).toBe(1)
  })

  it('ends the turn as timed out when its hard time limit passes during the hold', async () => {
    vi.useFakeTimers()
    let now = 1_757_203_200_000
    const provider = fakeProvider([textTurn('waiting')])
    const { session, log } = await openSession({ provider, preset: minimalPreset(), clock: () => now })
    // Bounded, so a gate that held past the limit fails this test instead of spinning.
    let asked = 0
    session.hooks = {
      ...session.hooks,
      turnStopping: async () =>
        asked++ < 50 ? { action: 'continue', note: HARNESS_TURN_WAIT } : { action: 'stop' },
    }
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'build it' }],
      actor,
      timeLimitMs: 60_000,
      hardTimeLimit: true,
    })
    const run = session.run({ until: 'turn-end', signal: sig() })
    let settled = false
    void run.then(() => {
      settled = true
    })
    // Inside the limit the turn is held.
    await vi.advanceTimersByTimeAsync(2500)
    expect(settled).toBe(false)
    const heldFor = asked
    now += 61_000
    await vi.advanceTimersByTimeAsync(1500)
    expect((await run).reason).toBe('aborted')
    expect(asked - heldFor).toBeLessThanOrEqual(1)
    expect(provider.calls).toBe(1)
    expect((await log.scan({ type: 'turn/end', limit: 20 }))[0]?.data).toMatchObject({
      error: { code: 'TIMEOUT' },
    })
  })

  it('with the limits switch, states the deadline and the finish-early rule under run and restates run at each threshold', async () => {
    // Fractions of the 100 s limit at each request: 0, 30, 55, 60, 80, 95, 97 per cent.
    const { session, provider } = await clocked(
      [30_000, 25_000, 5_000, 20_000, 15_000, 2_000],
      ['minimal-harness', 'minimal-harness-limits'],
    )
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
      maxSteps: 20,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')

    const requests = provider.requests.map(textsOf)
    expect(requests).toHaveLength(7)
    const limits = 'a time limit of 1m40s (until 2025-09-07 00:01:40 UTC); at most 20 model steps'
    const first = requests[0]?.[0] ?? ''
    expect(first.startsWith(CONTEXT)).toBe(true)
    expect(first).toContain('\nrun: interactive, limit 1 min 40 s\n')
    expect(
      first.endsWith(
        `\n- This turn has limits: ${limits}. When one is reached the turn ends, and what is finished and checked by then is the result. Plan the work to fit, and do the core of the request first. Finishing early is expected: once the requested result works and its check passes, end the turn with your reply. A result that has never been run has not passed a check: run it once before ending. What is left of a limit is a ceiling, not a budget for extra confidence checks, broader test sweeps or refinements the request did not ask for.\n</harness>`,
      ),
    ).toBe(true)

    // Run is restated once per threshold, alone, and what was sent before is never rewritten.
    const blocks = (requests.at(-1) ?? []).filter((text) => text.startsWith(CONTEXT))
    expect(blocks).toHaveLength(4)
    expect(blocks[0]).toBe(first)
    const restated = blocks.slice(1).map((text) => text.slice(CONTEXT.length))
    for (const text of restated) expect(text.startsWith('run: interactive, limit 1 min 40 s\n')).toBe(true)
    expect(restated[0]).toContain(
      `\n- 50% of this turn's time limit is used: about 50s left (until 2025-09-07 00:01:40 UTC). Prioritise the core requirement`,
    )
    expect(restated[1]).toContain(
      `\n- 75% of this turn's time limit is used: about 25s left (until 2025-09-07 00:01:40 UTC). Finish the core requirement now and verify it`,
    )
    expect(restated[2]).toContain(
      `\n- 90% of this turn's time limit is used: about 10s left (until 2025-09-07 00:01:40 UTC). Wrap up:`,
    )
    expect(restated[2]?.endsWith(`Limits for this turn: ${limits}.\n</harness>`)).toBe(true)
    for (const text of restated) expect(text).not.toContain('This turn has limits')
    for (let i = 1; i < requests.length; i++) {
      const before = requests[i - 1] ?? []
      expect(requests[i]?.slice(0, before.length)).toEqual(before)
    }
    // The limit is never sent as a notice or a live note of its own.
    expect((requests.at(-1) ?? []).some((text) => text.includes('Turn limits'))).toBe(false)
  })

  it('without the limits switch, states the limit once on the run line and nothing more', async () => {
    const { session, provider } = await clocked(
      [30_000, 25_000, 5_000, 20_000, 15_000, 2_000],
      ['minimal-harness'],
    )
    await session.enqueue('next-turn', {
      content: [{ type: 'text', text: 'do it' }],
      actor,
      timeLimitMs: 100_000,
      maxSteps: 20,
    })
    await session.acceptInput()
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    const last = provider.requests.map(textsOf).at(-1) ?? []
    const blocks = last.filter((text) => text.startsWith(CONTEXT))
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toContain('\nrun: interactive, limit 1 min 40 s\n')
    expect(last.some((text) => /This turn has limits|time limit is used|until 2025/.test(text))).toBe(false)
  })

  it('treats the reserved notes as ordinary text when the switch is off', async () => {
    let asked = 0
    const provider = fakeProvider([textTurn('draft'), textTurn('more')])
    const { session } = await openSession({ provider })
    session.hooks = {
      ...session.hooks,
      turnStopping: async () =>
        asked++ === 0 ? { action: 'continue', note: HARNESS_TURN_WAIT } : { action: 'stop' },
    }
    await session.enqueue('next-turn', { content: [{ type: 'text', text: 'do' }], actor })
    expect((await session.run({ until: 'turn-end', signal: sig() })).reason).toBe('completed')
    expect(textsOf(provider.requests[1]).at(-1)).toBe(HARNESS_TURN_WAIT)
  })
})
