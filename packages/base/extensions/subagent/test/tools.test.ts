import {
  allocateTaskId,
  CoreError,
  createWorkspaceInvocationPort,
  forgetTaskIds,
  Kernel,
  MemoryStorage,
  presetDefaults,
  resetChildAgentAllowlists,
  setChildAgentAllowlist,
} from '@agnes/core'
import {
  actor,
  defaultLoops,
  fakeProvider,
  fakeSeams,
  fencedFs,
  noTimers,
  type Script,
  sent,
  testFsPolicy,
  textTurn,
  usage,
} from '@agnes/core/testkit'
import {
  type ChildAgentListing,
  type ChildStatus,
  checkToolDef,
  defaultToolPolicy,
  type ToolContext,
} from '@agnes/extension-api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { agentTool, runningChildAgents, stopChildAgent } from '../src/index.js'

afterEach(() => {
  forgetTaskIds()
  resetChildAgentAllowlists()
})

type Child = { status: ChildAgentListing['status']; continuable?: boolean; label?: string; text?: string }

/** A session whose children live in `kids`; every call a tool makes on them is recorded. */
function context(kids: Record<string, Child> = {}) {
  const ctx = fakeToolContext()
  const calls = {
    spawn: [] as Array<[string, Parameters<ToolContext['subagent']['spawn']>[1]]>,
    sent: [] as Array<[string, string]>,
    interrupted: [] as string[],
    cancelled: [] as string[],
    collected: [] as string[],
  }
  const handlers: {
    spawn?: ToolContext['subagent']['spawn']
    sendMessage?: NonNullable<ToolContext['subagent']['sendMessage']>
    interrupt?: NonNullable<ToolContext['subagent']['interrupt']>
  } = {}
  const subagent: ToolContext['subagent'] = {
    fork: async () => '',
    async spawn(task, options) {
      calls.spawn.push([task, options])
      if (handlers.spawn) return handlers.spawn(task, options)
      const childKey = `child-${calls.spawn.length}`
      kids[childKey] = { status: 'running', continuable: true, label: task }
      return { childKey }
    },
    async collect(childKey) {
      calls.collected.push(childKey)
      const kid = kids[childKey]
      return {
        childKey,
        status: kid?.status ?? 'running',
        stepsUsed: 9,
        ...(kid?.text ? { text: kid.text } : {}),
      } as ChildStatus
    },
    async cancel(childKey) {
      calls.cancelled.push(childKey)
      const kid = kids[childKey]
      if (kid) kid.status = 'cancelled'
      return { childKey, status: 'cancelled' }
    },
    resume: async (childKey) => ({ childKey }),
    list: async () =>
      Object.entries(kids).map(([id, kid]) => ({
        id,
        providerId: 'in-process',
        status: kid.status,
        continuable: kid.continuable ?? false,
        ...(kid.label ? { label: kid.label } : {}),
      })),
    async sendMessage(childKey, text, signal) {
      calls.sent.push([childKey, text])
      return handlers.sendMessage ? handlers.sendMessage(childKey, text, signal) : { messageId: 'm1' }
    },
    async interrupt(childKey) {
      calls.interrupted.push(childKey)
      if (handlers.interrupt) return handlers.interrupt(childKey)
      const kid = kids[childKey]
      if (kid) kid.status = 'interrupted'
      return { accepted: true }
    },
  }
  ;(ctx as unknown as { subagent: ToolContext['subagent'] }).subagent = subagent
  return { ctx, calls, handlers, kids }
}

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text ?? '').join('')

describe('agent', () => {
  it('is one complete tool with exactly task and id', () => {
    expect(checkToolDef(agentTool)).toEqual({ ok: true })
    expect(agentTool.name).toBe('agent')
    expect(agentTool.meta.deferLoading).toBe(false)
    const schema = agentTool.parameters as unknown as {
      required: string[]
      properties: Record<string, { description: string }>
    }
    expect(Object.keys(schema.properties)).toEqual(['task', 'id'])
    expect(schema.required).toEqual(['task'])
    expect(schema.properties.task?.description).toBe(
      'What the child should do, or the follow-up message when id is given.',
    )
    expect(schema.properties.id?.description).toBe(
      'Task id of an existing child. Sends task to that child instead of starting a new one.',
    )
    expect(agentTool.description).toBe(
      'Start a child agent on a task. The child runs as a background task with its own context and the same tools except this one. It sees nothing of this conversation, so write the task as a complete brief: the goal, what is already known, and what to return. It works in the same directory as you, so do not give two children overlapping files to change. Its final message is delivered to you in full when it ends. Pass id to send a follow-up to a child you started earlier; a child that has ended resumes with its context intact.',
    )
  })

  it('is not held for approval in a turn that read untrusted output', () => {
    const decision = defaultToolPolicy.decide(
      {
        call: { name: 'agent' },
        policy: { requiresApproval: 'never', isDestructive: false, isReadOnly: false },
        tainted: true,
        approvalMode: 'on',
        fullAccess: false,
      } as unknown as Parameters<typeof defaultToolPolicy.decide>[0],
      new AbortController().signal,
    )
    expect(decision).toMatchObject({ effect: 'allow' })
  })

  it('starts a child in the shared directory without this tool and returns its task id', async () => {
    const { ctx, calls } = context()
    const command = allocateTaskId(ctx.session.key)
    const result = await agentTool.execute({ task: 'map the routes' }, ctx)
    expect(command).toBe('t1')
    expect(text(result)).toBe(
      'started child agent t2. Its result will be delivered when it ends; continue with other work or finish your message.',
    )
    expect(result.structured).toMatchObject({ taskId: 't2', childKey: 'child-1' })
    expect(calls.spawn).toEqual([
      ['map the routes', { isolation: 'shared', resident: true, toolFilter: { deny: ['agent'] } }],
    ])
  })

  it('delivers a follow-up to a running child and resumes one that has ended', async () => {
    const { ctx, calls, kids } = context()
    await agentTool.execute({ task: 'first' }, ctx)
    expect(text(await agentTool.execute({ task: 'also check b', id: 't1' }, ctx))).toBe(
      'delivered to t1 (running)',
    )
    ;(kids['child-1'] as Child).status = 'idle'
    expect(text(await agentTool.execute({ task: 'now c', id: 't1' }, ctx))).toBe(
      'resumed t1 with this message',
    )
    expect(calls.sent).toEqual([
      ['child-1', 'also check b'],
      ['child-1', 'now c'],
    ])
    expect(calls.spawn).toHaveLength(1)
  })

  it('names the child agents when the id is unknown, and says when the id is a command', async () => {
    const { ctx, calls } = context()
    const none = await agentTool.execute({ task: 'x', id: 't7' }, ctx)
    expect(none.isError).toBe(true)
    expect(text(none)).toBe(
      'There is no child agent t7; this session has started none. Omit id to start one.',
    )
    await agentTool.execute({ task: 'first' }, ctx)
    const command = allocateTaskId(ctx.session.key)
    await agentTool.execute({ task: 'second' }, ctx)
    expect(text(await agentTool.execute({ task: 'x', id: 't7' }, ctx))).toBe(
      'There is no child agent t7. Child agents in this session: t1, t3.',
    )
    const wrongKind = await agentTool.execute({ task: 'x', id: command }, ctx)
    expect(wrongKind.isError).toBe(true)
    expect(text(wrongKind)).toBe('t2 is a command, not a child agent; id takes the task id of a child agent.')
    expect(calls.sent).toEqual([])
  })

  it('says a failed child cannot be resumed instead of messaging it', async () => {
    const { ctx, calls, kids } = context()
    await agentTool.execute({ task: 'first' }, ctx)
    kids['child-1'] = { status: 'failed', continuable: false }
    const result = await agentTool.execute({ task: 'again', id: 't1' }, ctx)
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('t1 ended as failed and cannot be resumed; omit id to start a new child agent.')
    expect(calls.sent).toEqual([])
  })

  it('states the limit when too many children are running', async () => {
    const { ctx, handlers } = context()
    handlers.spawn = async () => {
      throw new CoreError('E_CHILD_LIMIT', 'fan-out limit 4 reached for parent', { limit: 4, active: 4 })
    }
    const result = await agentTool.execute({ task: 'fifth' }, ctx)
    expect(result.isError).toBe(true)
    expect(text(result)).toBe(
      '4 child agents are already running, which is the limit; wait for one to end, then start this one.',
    )
    expect(await runningChildAgents(ctx)).toEqual([])
  })

  it('refuses to start a child the session allowlist excludes', async () => {
    const { ctx, calls } = context()
    setChildAgentAllowlist(ctx.session.key, { providers: [] })
    const result = await agentTool.execute({ task: 'x' }, ctx)
    expect(result.isError).toBe(true)
    expect(calls.spawn).toEqual([])
  })
})

describe('stopping a child agent', () => {
  it('stops the running step, reports what the child wrote, and leaves it resumable', async () => {
    const { ctx, calls, kids } = context()
    await agentTool.execute({ task: 'long job' }, ctx)
    ;(kids['child-1'] as Child).text = 'found two of three'
    expect(await runningChildAgents(ctx)).toEqual([{ id: 't1', task: 'long job' }])
    expect(await stopChildAgent(ctx, 't1')).toBe('stopped t1 (child agent) after 9 steps\nfound two of three')
    expect(calls.interrupted).toEqual(['child-1'])
    expect(calls.cancelled).toEqual([])
    expect(await runningChildAgents(ctx)).toEqual([])
    ;(kids['child-1'] as Child).continuable = true
    expect(text(await agentTool.execute({ task: 'finish it', id: 't1' }, ctx))).toBe(
      'resumed t1 with this message',
    )
  })

  it('is idempotent on a child that has ended and ignores ids that are not children', async () => {
    const { ctx, calls, kids } = context()
    await agentTool.execute({ task: 'quick' }, ctx)
    ;(kids['child-1'] as Child).status = 'idle'
    expect(await stopChildAgent(ctx, 't1')).toBe('t1 had already ended (completed)')
    expect(await stopChildAgent(ctx, allocateTaskId(ctx.session.key))).toBeUndefined()
    expect(await stopChildAgent(ctx, 't9')).toBeUndefined()
    expect(calls.interrupted).toEqual([])
    expect(calls.collected).toEqual([])
  })

  it('ends a child that has no step to interrupt and says it cannot be resumed', async () => {
    const { ctx, calls, handlers, kids } = context()
    await agentTool.execute({ task: 'needs approval' }, ctx)
    ;(kids['child-1'] as Child).status = 'waiting_approval'
    handlers.interrupt = async () => ({ accepted: false })
    expect(await stopChildAgent(ctx, 't1')).toBe(
      'stopped t1 (child agent) after 9 steps; it cannot be resumed',
    )
    expect(calls.cancelled).toEqual(['child-1'])
  })
})

function childKernel(infer: ReturnType<typeof fakeProvider>['infer']) {
  const storage = new MemoryStorage()
  const silentLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }
  const fsOps = fencedFs(
    {
      read: async () => new Uint8Array(),
      write: async () => undefined,
      list: async () => [],
      stat: async () => ({ kind: 'file' as const, size: 0, mtimeMs: 0 }),
    },
    testFsPolicy('/w'),
  )
  const k = Kernel.create({
    loops: defaultLoops(),
    storage,
    seams: fakeSeams(),
    provider: Object.assign(
      { infer },
      {
        models: () => [
          {
            id: 'm1',
            name: 'm1',
            api: 'openai-completions' as const,
            route: 'default',
            baseUrl: 'https://example.invalid/v1',
            reasoning: false,
            input: ['text' as const],
            cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 128,
            toolCallFormats: ['native' as const],
            thinkingReplay: 'native' as const,
            contract_id: null,
          },
        ],
      },
    ),
    contract: { contract_id: null, parser_version: '1' },
    preset: { ...presetDefaults(), treeBudgetCredits: 100, generationLimit: 1, maxFanOut: 4 },
    fsOps,
    netFetch: async () => new Response(''),
    logger: silentLog,
    timers: noTimers,
    clock: () => 1_757_203_200_000,
  })
  return { k, fsOps }
}

const callAgent = (args: { task: string; id?: string }): Script => [
  sent(),
  { type: 'toolcall_end', via: 'native', call: { toolUseId: '', name: 'agent', args, ordinal: 0 } },
  usage(),
  { type: 'done', reason: 'toolUse' },
]

describe('agent on a real kernel', () => {
  it('delivers the whole final message, keeps the tool from the child, and resumes it with its context', async () => {
    const report = `FIRST ${'finding '.repeat(1000)}END-OF-FIRST`
    const parentProvider = fakeProvider([
      callAgent({ task: 'survey the repo' }),
      textTurn('waiting for the child'),
      callAgent({ task: 'now list the tests', id: 't1' }),
      textTurn('waiting again'),
      textTurn('all done'),
    ])
    const childProvider = fakeProvider([textTurn(report), textTurn('SECOND answer')])
    const seen = { parent: [] as string[], child: [] as string[], childTools: [] as string[][] }
    const { k, fsOps } = childKernel(async function* (req, options) {
      const body = JSON.stringify(req)
      if (req.sessionKey === 'parent') {
        seen.parent.push(body)
        yield* parentProvider.infer(req, options)
        return
      }
      seen.child.push(body)
      seen.childTools.push((req.tools ?? []).map((tool: { name: string }) => tool.name))
      yield* childProvider.infer(req, options)
    })
    try {
      k.tools.add(agentTool, { source: 'agnes/subagent', trust: 'builtin' })
      const seams = fakeSeams()
      const parent = await k.session('parent', {
        workspaceInvocation: createWorkspaceInvocationPort(() => ({
          source: {
            root: '/w',
            fs: fsOps,
            ready: async () => ({ confine: async (argv) => [...argv] }),
            hookSnapshot: async () => ({ workspaceDigest: 'test', policyRevision: 'test', hooks: [] }),
            hookSandbox: seams.sandbox,
            approval: seams.approval,
            checkpoint: seams.checkpoint,
          },
          release() {},
        })),
        actor,
        resolvedProfileHash: 'h1',
        cwd: '/w',
        writerRunId: 'r1',
      })
      const turn = () => parent.run({ until: 'turn-end', signal: new AbortController().signal })
      const noticeQueued = () =>
        vi.waitFor(
          () => expect((parent.latest('inbox') as { items?: unknown[] } | undefined)?.items?.length).toBe(1),
          { timeout: 4000 },
        )
      await parent.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'delegate' }] })
      await turn()
      const [started] = await parent.scan({ type: 'tool/result', limit: 1 })
      expect(JSON.stringify(started?.data)).toContain('started child agent t1.')
      expect(seen.childTools[0]).not.toContain('agent')

      await noticeQueued()
      await turn()
      const delivered = seen.parent[2] ?? ''
      expect(delivered).toContain(
        '<harness kind=\\"task\\" id=\\"t1\\" status=\\"completed\\" steps=\\"1\\">',
      )
      expect(delivered).toContain(report)
      expect(delivered).not.toContain('subagent_collect')
      const results = await parent.scan({ type: 'tool/result', limit: 5 })
      expect(JSON.stringify(results[1]?.data)).toContain('resumed t1 with this message')

      await noticeQueued()
      await turn()
      expect(seen.parent[4]).toContain('SECOND answer')
      expect(seen.child[1]).toContain('survey the repo')
      expect(seen.child[1]).toContain('now list the tests')
    } finally {
      await k.close()
    }
  })
})
