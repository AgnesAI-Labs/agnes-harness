import { resolve } from 'node:path'
import { HookEngine, SessionHookPort, ToolRegistry } from '@agnes/core'
import {
  actor,
  fakeProvider,
  fakeSeams,
  openSession,
  readTool,
  type Script,
  textTurn,
  toolTurn,
} from '@agnes/core/testkit'
import { platformFacts } from '@agnes/core-effects/effects/platform-facts'
import type { HookContext, ProcessExit, ToolDef } from '@agnes/extension-api'
import type { RequestBody } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { createJobTools, jobHooks } from '../src/index.js'
import { createOomNotice } from '../src/oom-notice.js'
import { ShellJobs } from '../src/registry.js'

// The jobs extension inside a real Core session: what the model is sent while a background job runs
// and after it ends, and what Core's own repeat reminder makes of polling it.

const SESSION = 'k'
const platform = platformFacts(fakeSeams().platform)

/** A background command this session started; the test decides when it ends. */
async function backgroundJob(jobs: ShellJobs, command = 'make world') {
  const tool = fakeToolContext({ sessionKey: SESSION, cwd: resolve('/w') })
  let exit!: (value: ProcessExit) => void
  tool.sandbox.openProcess = async () => ({
    enforcement: { level: 'none', scope: [] },
    exited: new Promise<ProcessExit>((done) => {
      exit = done
    }),
    onOutput: () => () => {},
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => exit({ code: -1 }),
  })
  const job = await jobs.start(command, tool.cwd, tool)
  return {
    id: job.id,
    async end(code: number) {
      exit({ code })
      await new Promise((settled) => setTimeout(settled, 0))
    },
  }
}

/** One turn of a session whose model follows `script`; the jobs context hook is registered unless told not to. */
async function runTurn(
  jobs: ShellJobs,
  script: Script[],
  tools: ToolDef[],
  o: {
    hook?: boolean
    limitsLine?: string
    unattended?: boolean
    during?: (call: number) => Promise<void>
  } = {},
) {
  const registry = new ToolRegistry()
  for (const tool of tools) registry.add(tool, { source: 'agnes/jobs', trust: 'builtin' })
  const provider = fakeProvider(script)
  const { infer } = provider
  // What happens while the model is writing: its request has gone out and its reply is not complete.
  if (o.during)
    provider.infer = async function* (request, ...rest) {
      await o.during!(provider.requests.length + 1)
      yield* infer(request, ...rest)
    }
  const { session, log } = await openSession({ key: SESSION, provider, registry })
  if (o.hook !== false) {
    const engine = new HookEngine({ diag: () => undefined, onFailure: () => undefined, platform })
    const hooks = jobHooks(jobs, o.limitsLine ? { limitsLine: o.limitsLine } : {})
    const source = { source: 'agnes/jobs', trust: 'builtin' } as const
    engine.on('context', hooks.context, source)
    engine.on('turn_stopping', hooks.turn_stopping, source)
    session.hooks = new SessionHookPort(engine, {
      context: () => ({
        session: { key: SESSION, lane: 'main', workspaceRoot: '/w' },
        lease: { expiresAt: '2099-01-01T00:00:00Z', scope: {}, budget: { remaining: 10 } },
        replayed: false,
        ...(o.unattended ? { unattended: true } : {}),
        signal: new AbortController().signal,
        log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      }),
      budget: () => ({ remaining: 10, cap: 10 }),
      surface: () => [],
      surfaceDigest: () => ({ nodes: 0, tokensEstimate: 0 }),
      verifierTier: () => 0,
      contextOverflow: () => undefined,
      compactPlanIgnored: () => undefined,
    })
  }
  await session.enqueue('next-turn', { content: [{ type: 'text', text: 'build it' }], actor })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  const results = (await log.scan({ type: 'tool/result', limit: 50 })).map((row) =>
    ((row.data as { content?: Array<{ text?: string }> }).content ?? []).map((b) => b.text ?? '').join(''),
  )
  return { requests: provider.requests, results, provider }
}

const texts = (request: RequestBody) =>
  request.messages.map((m) => (m.content as Array<{ text?: string }>).map((b) => b.text ?? '').join(''))
const notices = (request: RequestBody) => texts(request).filter((text) => text.includes('Jobs completed'))

afterEach(() => vi.restoreAllMocks())

it('tells the model a background job ended on the very next request, once, and adds nothing after that', async () => {
  const jobs = new ShellJobs()
  try {
    const job = await backgroundJob(jobs)
    let reads = 0
    const read = readTool(async () => {
      // The build ends while the model is busy with its second step.
      if (++reads === 2) await job.end(0)
      return { content: [{ type: 'text', text: `read ${reads}` }] }
    })
    const script = [
      toolTurn('read', { path: 'a' }),
      toolTurn('read', { path: 'b' }),
      toolTurn('read', { path: 'c' }),
    ]
    const { requests } = await runTurn(jobs, [...script, textTurn('done')], [read])
    expect(requests.map((request) => notices(request).length)).toEqual([0, 0, 1, 1])
    const [, , before, after] = requests as [RequestBody, RequestBody, RequestBody, RequestBody]
    expect(notices(before)[0]).toContain(`Jobs completed: ${job.id}: completed (exit 0)`)
    // The request after the notice is the one before it plus the step in between, byte for byte:
    // nothing is repeated, cleared or re-sent while no other job has ended.
    expect(after.system).toBe(before.system)
    expect(after.tools).toEqual(before.tools)
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(after.messages.slice(before.messages.length).map((m) => m.role)).toEqual([
      'assistant',
      'tool_result',
    ])
  } finally {
    await jobs.dispose()
  }
})

it.each([
  ['asks an unattended turn for one more reply', true, 3, true],
  ['reports the exit without recommending an absent job_output', true, 3, false],
  ['lets an attended turn end', false, 2, true],
] as const)(
  '%s when a job ended while the model wrote its answer',
  async (_name, unattended, count, offered) => {
    const jobs = new ShellJobs()
    try {
      const job = await backgroundJob(jobs)
      // The job ends while the second request, which ends the turn, is being answered.
      const during = async (call: number) => {
        if (call === 2) await job.end(3)
      }
      const script = [toolTurn('read', { path: 'a' }), textTurn('answer'), textTurn('answer with the result')]
      const tools = offered ? [readTool(), ...(createJobTools(jobs) as ToolDef[])] : [readTool()]
      const { requests } = await runTurn(jobs, script, tools, { unattended, during })
      expect(requests).toHaveLength(count)
      const about = requests.map((request) => texts(request).filter((text) => text.includes(job.id)))
      const advice = offered ? ' Read its output with job_output if your answer depends on it.' : ''
      const note = `Before you finish: this background job has ended since your last request: ${job.id}: failed (exit 3).${advice}`
      if (!offered) expect(about.flat().join('')).not.toContain('job_output')
      expect(about).toEqual([[], [], [expect.stringContaining(note)]].slice(0, count))
    } finally {
      await jobs.dispose()
    }
  },
)

it('sends the same requests as a session without the hook while no background job has ended', async () => {
  const run = async (hook: boolean) => {
    const jobs = new ShellJobs()
    try {
      await backgroundJob(jobs)
      const script = [toolTurn('read', { path: 'a' }), toolTurn('read', { path: 'b' }), textTurn('done')]
      return (await runTurn(jobs, script, [readTool()], { hook })).requests
    } finally {
      await jobs.dispose()
    }
  }
  // Tool use ids are minted at random per session, and the derived hash covers them.
  const comparable = (requests: RequestBody[]) =>
    requests.map((request) =>
      JSON.stringify({ ...request, derivedHash: '' }).replace(/"toolUseId":"[^"]*"/g, '"toolUseId":""'),
    )
  const [withHook, without] = [await run(true), await run(false)]
  expect(withHook).toHaveLength(3)
  expect(comparable(withHook)).toEqual(comparable(without))
})

it('never reminds the model about repeating itself while it polls a running job, but does once the job has ended', async () => {
  const jobs = new ShellJobs()
  try {
    let now = Date.parse('2026-11-09T08:00:00Z')
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const job = await backgroundJob(jobs)
    const [, output] = createJobTools(jobs) as ToolDef[] as [ToolDef, ToolDef]
    let polls = 0
    const poll = {
      ...output,
      // Each model step takes a few seconds; the job prints nothing new meanwhile.
      async execute(args: never, ctx: never) {
        now += 7_000
        if (++polls === 9) await job.end(0)
        return output.execute(args, ctx)
      },
    } as ToolDef
    const script = Array.from({ length: 11 }, () => toolTurn('job_output', { jobId: job.id }))
    const { results } = await runTurn(jobs, [...script, textTurn('done')], [poll])
    expect(results).toHaveLength(11)
    // Eight polls of the running job: every one says how long it has run, so none repeats another.
    expect(results.slice(0, 8).every((text) => text.includes('[running for '))).toBe(true)
    expect(results.slice(0, 8).filter((text) => text.includes('[Repeat'))).toEqual([])
    // The same call on the finished job, three times in a row with the same answer, is a loop.
    expect(results.slice(8).map((text) => text.includes('[Repeat'))).toEqual([false, false, true])
  } finally {
    await jobs.dispose()
  }
})

// The container limits line and the kill notice, as the model receives them.
const LIMITS =
  'Container limits (cgroup): memory 2.0 GB, 1 CPU. free and nproc report the host (30.6 GB, 8 CPUs), not these limits.'

it('states the container limits with the first request and never again', async () => {
  const jobs = new ShellJobs()
  try {
    const script = [toolTurn('read', { path: 'a' }), toolTurn('read', { path: 'b' }), textTurn('done')]
    const { requests } = await runTurn(jobs, script, [readTool()], { limitsLine: LIMITS })
    const stated = (request: RequestBody) => texts(request).filter((text) => text.includes(LIMITS))
    expect(requests.map((request) => stated(request).length)).toEqual([1, 1, 1])
    const [first, second, third] = requests as [RequestBody, RequestBody, RequestBody]
    // One short message of its own, after the fixed part of the request: the system text is the
    // same as in a session without the line.
    expect(stated(first)[0]).toMatch(
      /^\[live context [a-f0-9]{64}\]\njobs:container-limits\nContainer limits \(cgroup\): memory 2\.0 GB, 1 CPU\. /,
    )
    const plain = (await runTurn(new ShellJobs(), script, [readTool()])).requests[0] as RequestBody
    expect(first.system).toBe(plain.system)
    expect(first.messages).toHaveLength(plain.messages.length + 1)
    // Later requests add to the earlier one and change nothing in it, so the cached prefix holds.
    expect(second.messages.slice(0, first.messages.length)).toEqual(first.messages)
    expect(third.messages.slice(0, second.messages.length)).toEqual(second.messages)
  } finally {
    await jobs.dispose()
  }
})

it('tells the model about a kill no tool result reported on the next request, once', async () => {
  const jobs = new ShellJobs()
  const state = { kills: 0 }
  jobs.oom = createOomNotice({ limitBytes: 8 * 2 ** 30, oomKills: () => state.kills })
  try {
    // Something of this session's own is running, so the kill may be its.
    await backgroundJob(jobs)
    let reads = 0
    const read = readTool(async () => {
      // The kernel kills a background process while the model is busy with its second step.
      if (++reads === 2) state.kills = 1
      return { content: [{ type: 'text', text: `read ${reads}` }] }
    })
    const script = [
      toolTurn('read', { path: 'a' }),
      toolTurn('read', { path: 'b' }),
      toolTurn('read', { path: 'c' }),
    ]
    const { requests } = await runTurn(jobs, [...script, textTurn('done')], [read])
    const killed = (request: RequestBody) =>
      texts(request).filter((text) => text.includes('container memory limit reached'))
    expect(requests.map((request) => killed(request).length)).toEqual([0, 0, 1, 1])
    const [, , before, after] = requests as [RequestBody, RequestBody, RequestBody, RequestBody]
    expect(killed(before)[0]).toMatch(
      /^\[live context [a-f0-9]{64}\]\njobs:oom\n\[container memory limit reached: the kernel killed 1 process in this container within the last \d+s \(1 so far\)\. The container's memory limit is 8\.0 GB \(cgroup\); free and \/proc\/meminfo show the host's memory instead\.\]$/,
    )
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(after.messages.slice(before.messages.length).map((m) => m.role)).toEqual([
      'assistant',
      'tool_result',
    ])
  } finally {
    await jobs.dispose()
  }
})

it('leaves a kill to the sessions that run commands, whichever sends a request first', async () => {
  const jobs = new ShellJobs()
  const state = { kills: 0 }
  jobs.oom = createOomNotice({ limitBytes: 8 * 2 ** 30, oomKills: () => state.kills })
  const hooks = jobHooks(jobs)
  const next = async (key: string) => {
    const session = { key, lane: 'main', workspaceRoot: '/w' }
    const { sections = [] } = await hooks.context({} as never, { session } as unknown as HookContext)
    return sections.some((section) => section.id === 'jobs:oom')
  }
  try {
    await backgroundJob(jobs)
    expect([await next('idle'), await next(SESSION)]).toEqual([false, false])
    state.kills = 1
    // The idle session asks first and neither hears of the kill nor uses it up.
    expect([await next('idle'), await next(SESSION), await next('idle')]).toEqual([false, true, false])
  } finally {
    await jobs.dispose()
  }
})
