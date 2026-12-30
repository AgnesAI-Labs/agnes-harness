import { describe, expect, it } from 'vitest'
import type { ContainerMemory } from '../src/container-memory.js'
import { containerLimitsLine, createOomNotice, withOomLines } from '../src/oom-notice.js'
import { oneShotScript, PersistentShell } from '../src/persistent-shell.js'

// What the model is told when
// the kernel kills a process at the container's memory limit, and when a wait is cut short.

const GB = 2 ** 30
function fake(limitBytes = 8 * GB, kills = 0) {
  const state = { kills, now: 1_000_000 }
  const memory: ContainerMemory = { limitBytes, oomKills: () => state.kills }
  return { state, memory, now: () => state.now }
}
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

describe('oom notice: the line', () => {
  it('says nothing while the kernel has killed nothing', () => {
    const { memory, now } = fake()
    expect(createOomNotice(memory, { now }).of('a').take()).toBeUndefined()
  })

  it('reports a kill during a foreground command with the time into that command', () => {
    const { state, memory, now } = fake()
    const notice = createOomNotice(memory, { now }).of('a')
    const startedAt = state.now
    state.kills = 1
    state.now += 250_000
    expect(notice.take({ startedAt, seenAt: startedAt + 245_000 })).toBe(
      "[container memory limit reached: the kernel killed 1 process in this container 245s after this command started. The container's memory limit is 8.0 GB (cgroup); free and /proc/meminfo show the host's memory instead.]",
    )
  })

  it('uses the time of the report when the command ended before the kill was seen', () => {
    const { state, memory, now } = fake(2 * GB)
    const notice = createOomNotice(memory, { now }).of('a')
    const startedAt = state.now
    state.kills = 2
    state.now += 3_400
    expect(notice.take({ startedAt })).toBe(
      "[container memory limit reached: the kernel killed 2 processes in this container 3s after this command started. The container's memory limit is 2.0 GB (cgroup); free and /proc/meminfo show the host's memory instead.]",
    )
  })

  it('reports a kill outside a foreground command with how recent it is and the running total', () => {
    const { state, memory, now } = fake()
    const notice = createOomNotice(memory, { now }).of('a')
    state.kills = 1
    state.now += 41_200
    expect(notice.take()).toBe(
      "[container memory limit reached: the kernel killed 1 process in this container within the last 42s (1 so far). The container's memory limit is 8.0 GB (cgroup); free and /proc/meminfo show the host's memory instead.]",
    )
  })

  it('reports each kill once, and later kills with a new total', () => {
    const { state, memory, now } = fake()
    const notice = createOomNotice(memory, { now }).of('a')
    state.kills = 1
    state.now += 10_000
    expect(notice.take()).toContain('killed 1 process in this container within the last 10s (1 so far)')
    state.now += 60_000
    expect(notice.take()).toBeUndefined()
    state.kills = 3
    state.now += 5_000
    expect(notice.take()).toContain('killed 2 processes in this container within the last 5s (3 so far)')
    expect(notice.take()).toBeUndefined()
  })

  it('does not count kills that happened before it was created', () => {
    const { state, memory, now } = fake(8 * GB, 7)
    const notice = createOomNotice(memory, { now }).of('a')
    expect(notice.take()).toBeUndefined()
    state.kills = 8
    state.now += 1_000
    expect(notice.take()).toContain('killed 1 process in this container within the last 1s (1 so far)')
  })

  it('reports a kill to each session by itself, and not to one that lets it pass', () => {
    const { state, memory, now } = fake()
    const notice = createOomNotice(memory, { now })
    const [a, b, c] = [notice.of('a'), notice.of('b'), notice.of('c')]
    state.kills = 1
    state.now += 1_000
    c.pass()
    expect(b.take()).toContain('(1 so far)')
    expect(a.take({ startedAt: state.now - 1_000 })).toContain('1s after this command started')
    for (const session of [a, b, c]) expect(session.take()).toBeUndefined()
    state.kills = 2
    state.now += 1_000
    expect(b.take()).toContain('(2 so far)')
    // What a session let pass is not its own, so it is not in its total either.
    expect(c.take()).toContain('killed 1 process in this container within the last 1s (1 so far)')
  })

  it('a kill already reported in a command result is not reported again elsewhere', () => {
    const { state, memory, now } = fake()
    const notice = createOomNotice(memory, { now }).of('a')
    const startedAt = state.now
    state.kills = 1
    state.now += 2_000
    expect(notice.take({ startedAt })).toContain('2s after this command started')
    expect(notice.take()).toBeUndefined()
  })
})

describe('oom notice: watching a wait', () => {
  it('fires a grace period after the kill count first rises', async () => {
    const { state, memory } = fake()
    const notice = createOomNotice(memory, { pollMs: 5, graceMs: 80 }).of('a')
    const watch = notice.watch()
    await sleep(30)
    expect(watch.fired()).toBe(false)
    state.kills = 1
    const rose = Date.now()
    await sleep(40)
    // Seen by a poll, but still inside the grace period.
    expect(watch.seenAt()).toBeGreaterThanOrEqual(rose)
    expect(watch.fired()).toBe(false)
    await watch.hit
    expect(watch.fired()).toBe(true)
    expect(Date.now() - rose).toBeGreaterThanOrEqual(75)
    watch.stop()
  })

  it('does not fire when nothing is killed', async () => {
    const { memory } = fake()
    const watch = createOomNotice(memory, { pollMs: 5, graceMs: 10 }).of('a').watch()
    await sleep(60)
    expect(watch.fired()).toBe(false)
    expect(watch.seenAt()).toBeUndefined()
    watch.stop()
  })

  it('does not fire for kills that happened before the watch began', async () => {
    const { state, memory } = fake()
    const notice = createOomNotice(memory, { pollMs: 5, graceMs: 10 }).of('a')
    state.kills = 4
    const watch = notice.watch()
    await sleep(60)
    expect(watch.fired()).toBe(false)
    watch.stop()
  })

  it('never fires once stopped, even inside the grace period', async () => {
    const { state, memory } = fake()
    const watch = createOomNotice(memory, { pollMs: 5, graceMs: 60 }).of('a').watch()
    state.kills = 1
    await sleep(25)
    expect(watch.seenAt()).toBeDefined()
    watch.stop()
    const outcome = await Promise.race([watch.hit.then(() => 'fired'), sleep(120).then(() => 'quiet')])
    expect(outcome).toBe('quiet')
    expect(watch.fired()).toBe(false)
  })
})

describe('container limits line', () => {
  const host = { memoryBytes: 31294 * 2 ** 20, cpus: 8 }

  it('states the memory limit and the CPU quota beside what the usual tools report', () => {
    expect(containerLimitsLine({ limitBytes: 2 * GB, cpus: 1 }, host)).toBe(
      'Container limits (cgroup): memory 2.0 GB, 1 CPU. free and nproc report the host (30.6 GB, 8 CPUs), not these limits.',
    )
    expect(containerLimitsLine({ limitBytes: 8 * GB, cpus: 4 }, host)).toBe(
      'Container limits (cgroup): memory 8.0 GB, 4 CPUs. free and nproc report the host (30.6 GB, 8 CPUs), not these limits.',
    )
  })

  it('writes a fractional quota with one decimal', () => {
    expect(containerLimitsLine({ limitBytes: 2 * GB, cpus: 0.5 }, host)).toContain('memory 2.0 GB, 0.5 CPUs.')
  })

  it('states the memory limit alone when there is no CPU quota', () => {
    expect(containerLimitsLine({ limitBytes: 2 * GB }, host)).toBe(
      'Container limits (cgroup): memory 2.0 GB. free reports the host (30.6 GB), not this limit.',
    )
  })
})

describe('oom_score_adj prelude in the shell scripts', () => {
  const PRELUDE = '{ echo 1000 > /proc/self/oom_score_adj; } 2>/dev/null\n'

  it('is the first line of a one-shot script, and absent without a readable limit', () => {
    const plain = oneShotScript('echo hi', 'M:')
    expect(oneShotScript('echo hi', 'M:', PRELUDE)).toBe(PRELUDE + plain)
    expect(plain.startsWith('trap ')).toBe(true)
    expect(plain).not.toContain('oom_score_adj')
  })

  it('runs once, when the session shell is first used', async () => {
    const written: string[] = []
    const fakeProcess = {
      exited: new Promise<never>(() => {}),
      onOutput: () => () => {},
      write: async (text: string) => {
        written.push(text)
      },
    }
    const shell = new PersistentShell(fakeProcess as never, 'bash', PRELUDE)
    void shell
      .run(
        'echo one',
        undefined,
        () => {},
        () => {},
      )
      .catch(() => {})
    await sleep(5)
    expect(written[0]?.startsWith(`${PRELUDE}exec 8>&1 9>&2\n`)).toBe(true)
    // A second command in the same interpreter does not repeat it.
    ;(shell as unknown as { busy: boolean }).busy = false
    void shell
      .run(
        'echo two',
        undefined,
        () => {},
        () => {},
      )
      .catch(() => {})
    await sleep(5)
    expect(written[1]).not.toContain('oom_score_adj')
    const bare: string[] = []
    const other = new PersistentShell(
      { ...fakeProcess, write: async (text: string) => void bare.push(text) } as never,
      'bash',
    )
    void other
      .run(
        'echo one',
        undefined,
        () => {},
        () => {},
      )
      .catch(() => {})
    await sleep(5)
    expect(bare[0]?.startsWith('exec 8>&1 9>&2\n')).toBe(true)
  })
})

describe('withOomLines', () => {
  const joined = (result: { content: ReadonlyArray<unknown> }) =>
    result.content.map((block) => (block as { text: string }).text).join('')

  it('starts the lines on a line of their own: a tool result reaches the model with its blocks joined end to end', () => {
    const result = { content: [{ type: 'text' as const, text: 'out\n\n[exit 0]' }], details: { exitCode: 0 } }
    const out = withOomLines(result, ['[first]', undefined, '[second]'])
    expect(joined(out)).toBe('out\n\n[exit 0]\n[first]\n[second]')
    expect(out.content[0]).toBe(result.content[0])
    expect(out.details).toBe(result.details)
  })

  it('returns the result itself when there is no line to add', () => {
    const result = { content: [{ type: 'text' as const, text: 'out' }] }
    expect(withOomLines(result, [undefined])).toBe(result)
    expect(withOomLines(result, [])).toBe(result)
  })
})
