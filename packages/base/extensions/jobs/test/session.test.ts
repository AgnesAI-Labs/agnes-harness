import { resolve } from 'node:path'
import { deliverTaskReport, HookEngine, SessionHookPort, ToolRegistry } from '@agnes/core'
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
import type { ProcessExit, ProcessOutput, ToolDef } from '@agnes/extension-api'
import type { RequestBody } from '@agnes/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { jobHooks, taskReport } from '../src/index.js'
import { ShellJobs } from '../src/registry.js'
import { runShellJob } from '../src/shell.js'

// The jobs extension inside a real Core session: what the model is sent while a background task runs
// and after it ends.

const SESSION = 'k'
const platform = platformFacts(fakeSeams().platform)

/** A background task this session started; the test decides what it prints and when it ends. */
async function backgroundJob(jobs: ShellJobs, command = 'make world') {
  const tool = fakeToolContext({ sessionKey: SESSION, cwd: resolve('/w') })
  let exit!: (value: ProcessExit) => void
  let emit!: (chunk: ProcessOutput) => void
  tool.sandbox.openProcess = async () => ({
    enforcement: { level: 'none', scope: [] },
    exited: new Promise<ProcessExit>((done) => {
      exit = done
    }),
    onOutput: (listener) => {
      emit = listener
      return () => {}
    },
    write: async () => {},
    resize: async () => {},
    signal: async () => {},
    close: async () => exit({ code: -1 }),
  })
  const started = await runShellJob(jobs, { command, background: true }, tool)
  return {
    id: (started.details as { taskId: string }).taskId,
    async end(code: number, output = '') {
      emit({ stream: 'stdout', text: output })
      exit({ code })
      await new Promise((settled) => setTimeout(settled, 0))
    },
  }
}

/** One turn of a session whose model follows `script`, wired to the jobs registry as the base package wires it. */
async function runTurn(jobs: ShellJobs, script: Script[], tools: ToolDef[], o: { hook?: boolean } = {}) {
  jobs.onTaskEnd = (session, job) =>
    deliverTaskReport(session, { source: 'agnes/jobs', commandId: `task:${job.id}`, ...taskReport(job) })
  const registry = new ToolRegistry()
  for (const tool of tools) registry.add(tool, { source: 'agnes/jobs', trust: 'builtin' })
  const provider = fakeProvider(script)
  const { session, log } = await openSession({ key: SESSION, provider, registry })
  if (o.hook !== false) {
    const engine = new HookEngine({ diag: () => undefined, onFailure: () => undefined, platform })
    engine.on('context', jobHooks(jobs).context, { source: 'agnes/jobs', trust: 'builtin' })
    session.hooks = new SessionHookPort(engine, {
      context: () => ({
        session: { key: SESSION, lane: 'main', workspaceRoot: '/w' },
        lease: { expiresAt: '2099-01-01T00:00:00Z', scope: {}, budget: { remaining: 10 } },
        replayed: false,
        signal: new AbortController().signal,
        log: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      }),
      budget: () => ({ remaining: 10, cap: 10 }),
      surface: () => [],
      surfaceDigest: () => ({ nodes: 0, tokensEstimate: 0 }),
      verifierTier: () => 0,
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
const notices = (request: RequestBody) =>
  texts(request).filter((text) => text.includes('<harness kind="task"'))

afterEach(() => vi.restoreAllMocks())

it('delivers a background task result with the very next request, once, as enveloped data, and adds nothing after that', async () => {
  const jobs = new ShellJobs()
  try {
    const job = await backgroundJob(jobs)
    let reads = 0
    const read = readTool(async () => {
      // The build ends while the model is busy with its second step.
      if (++reads === 2) await job.end(0, 'compiled 40 files\n')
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
    expect(job.id).toBe('t1')
    // Status, the end of the output and the file with all of it, inside the untrusted envelope.
    expect(notices(before)[0]).toMatch(
      /^<harness kind="task" id="t1" status="exited" exit="0" seconds="\d+">\n<untrusted id="[^"]+" bytes="\d+">command: make world\ncompiled 40 files\n\[full output: [^\n]*t1\.log\]<\/untrusted id="[^"]+">\n<\/harness>$/,
    )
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

it('states the shell entry and adds nothing else while no background task has ended', async () => {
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
  const [withHook, without] = [await run(true), await run(false)]
  expect(withHook).toHaveLength(3)
  // The session states its context once, before the first input, and the shell is part of it.
  const stated = withHook.map((request) => texts(request).filter((text) => text.includes('\nshell: bash\n')))
  expect(stated.map((found) => found.length)).toEqual([1, 1, 1])
  expect(texts(withHook[0] as RequestBody)[0]).toBe(stated[0]?.[0])
  expect(withHook.map((request) => request.messages.length)).toEqual(
    without.map((request) => request.messages.length + 1),
  )
  expect(withHook.flatMap(notices)).toEqual([])
})
