import type { HookContext, HookHandler, ToolContext, ToolDef } from '@agnes/extension-api'
import type { ExtensionAPI } from '@agnes/extension-api/host'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { expect, it } from 'vitest'
import extension, { createWorkflowExtension } from '../src/index.js'
import { finishedRun, workflowRunSource } from '../src/source.js'
import { workflowProjection } from '../src/state.js'

async function fixture(terminal: 'completed' | 'idle' = 'completed', renderer = true) {
  let persisted = workflowProjection.init()
  const tools = new Map<string, ToolDef>()
  const tasks: string[] = []
  const cancelled: string[] = []
  const rendered: unknown[] = []
  let held = false
  let contextHook: HookHandler<'context'> | undefined
  const api = {
    registerProjection: () => () => {},
    registerTool: (tool: ToolDef) => {
      tools.set(tool.name, tool)
      return () => {}
    },
    registerSlot: () => () => {},
    registerHook: (_name: string, handler: HookHandler<'context'>) => {
      contextHook = handler
      return () => {}
    },
    events: {
      append: async (name: string, data: unknown) => {
        persisted = workflowProjection.apply(persisted, { type: 'x/agnes/workflow/' + name, data } as never)
        return 1
      },
    },
  } as unknown as ExtensionAPI
  await extensionFactoryOf(extension)(api)
  const ac = new AbortController()
  const ctx = {
    session: { toolUseId: 'call-1' },
    projections: { readOwn: async () => ({ status: 'available', value: structuredClone(persisted) }) },
    signal: ac.signal,
    progress: () => {},
    tools: {
      list: () =>
        renderer ? [{ name: 'ui_render' }, { name: 'subagent_spawn' }] : [{ name: 'subagent_spawn' }],
      invoke: async (name: string, args: Record<string, unknown>) => {
        if (name === 'ui_render') {
          // An unattended session does not offer the renderer, and calling it throws.
          if (!renderer) throw new Error('Unknown tool: ui_render')
          rendered.push(args.surface)
          return { content: [] }
        }
        expect(name).toBe('subagent_spawn')
        if (typeof args.task !== 'string') throw new Error('Missing child task')
        tasks.push(args.task)
        return {
          content: [],
          details: {
            childKey: 'child-' + tasks.length,
            isolation: 'worktree',
            worktree: '/w/child-' + tasks.length,
          },
        }
      },
    },
    subagent: {
      collect: async (childKey: string) => ({
        childKey,
        status: held ? 'running' : terminal,
        text: childKey + ' answer',
        receipt: {
          workspace: { cwd: '/w/' + childKey, isolation: 'worktree' },
          tools: [{ seq: 5, name: 'write', isError: false }],
          truncated: false,
        },
      }),
      cancel: async (childKey: string) => {
        cancelled.push(childKey)
        return { childKey, status: 'cancelled' }
      },
      resume: async () => {},
    },
  } as unknown as ToolContext
  return {
    ctx,
    tools,
    tasks,
    cancelled,
    rendered,
    ac,
    hold: (value: boolean) => {
      held = value
    },
    persisted: () => persisted,
    context: () =>
      contextHook!(
        { sections: [], surfaceDigest: { nodes: 0, tokensEstimate: 0 }, getSurface: () => [] },
        ctx as unknown as HookContext,
      ),
  }
}
const stages = [
  {
    name: 'Research',
    members: [
      { name: 'A', task: 'Research A' },
      { name: 'B', task: 'Research B' },
    ],
  },
  { name: 'Synthesis', members: [{ name: 'Writer', task: 'Combine findings' }] },
]

it.each(['completed', 'idle'] as const)(
  'joins parallel members (%s) before advancing and persists a replayable run',
  async (terminal) => {
    const f = await fixture(terminal)
    expect(f.tools.get('workflow')!.description).toContain('non-git')
    const out = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
    expect(out.isError).toBe(false)
    expect(f.tasks).toHaveLength(3)
    expect(f.tasks.slice(0, 2)).toEqual(['Research A', 'Research B'])
    expect(f.tasks[2]?.startsWith('Combine findings\nPrevious stage results:\n')).toBe(true)
    const prior = JSON.parse(f.tasks[2]!.split('Previous stage results:\n')[1]!)
    expect(prior.childReports).toEqual([
      { name: 'A', text: 'child-1 answer' },
      { name: 'B', text: 'child-2 answer' },
    ])
    expect(prior.execution.stages[0].members[0]).toMatchObject({
      childKey: 'child-1',
      integration: 'not-merged-by-workflow',
      workspace: '/w/child-1',
      toolResults: [{ seq: 5, name: 'write', isError: false }],
    })
    const run = Object.values(f.persisted().runs)[0]!
    expect(run.status).toBe('completed')
    expect(run.stages[0]?.members.map((m) => m.childKey)).toEqual(['child-1', 'child-2'])
    const again = await f.tools.get('workflow')!.execute({ runId: run.id }, f.ctx)
    expect(again.structured).toEqual({ ...run, runId: run.id })
    expect(f.tasks).toHaveLength(3)
  },
)

it('presents the run when ui_render is offered', async () => {
  const f = await fixture('completed', true)
  const out = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  expect(out.isError).toBe(false)
  expect(f.rendered).toHaveLength(1)
  const status = await f.tools
    .get('workflow_status')!
    .execute({ runId: (out.structured as { runId: string }).runId }, f.ctx)
  expect(status.isError).toBe(false)
  expect(f.rendered).toHaveLength(2)
})

it('finishes with its normal result when ui_render is not offered', async () => {
  const f = await fixture('completed', false)
  const out = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  expect(out.isError).toBe(false)
  expect(out.structured).toMatchObject({ status: 'completed', name: 'report' })
  expect(f.tasks).toHaveLength(3)
  expect(f.rendered).toEqual([])
  const run = Object.values(f.persisted().runs)[0]!
  expect(run.status).toBe('completed')
  // Reading the finished run, or looking its status up later, needs no renderer either.
  const again = await f.tools.get('workflow')!.execute({ runId: run.id }, f.ctx)
  expect(again.isError).toBe(false)
  const status = await f.tools.get('workflow_status')!.execute({ runId: run.id }, f.ctx)
  expect(status.isError).toBe(false)
})

it('still reports a failed workflow as failed when ui_render is not offered', async () => {
  const f = await fixture('completed', false)
  f.ctx.subagent.collect = async (childKey) => ({
    childKey,
    status: childKey === 'child-2' ? 'failed' : 'completed',
    text: childKey + ' answer',
  })
  const out = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  expect(out.isError).toBe(true)
  expect(out.structured).toMatchObject({ status: 'failed' })
  const run = Object.values(f.persisted().runs)[0]!
  expect(run.status).toBe('failed')
  expect(run.error).toContain('Workflow child failed')
  expect(run.stages[0]!.members.map((m) => m.status)).toEqual(['completed', 'failed'])
  expect(f.tasks).toHaveLength(2)
})

it('resumes using saved child identities after interrupted collection', async () => {
  const f = await fixture()
  f.hold(true)
  const first = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  expect(first.isError).toBe(true)
  const run = Object.values(f.persisted().runs)[0]!
  expect(run.status).toBe('interrupted')
  expect(f.cancelled).toEqual([])
  expect(f.tasks).toHaveLength(2)
  f.hold(false)
  const recovered = await f.tools.get('workflow')!.execute({ runId: run.id }, f.ctx)
  expect(recovered.isError).toBe(false)
  expect(f.tasks).toHaveLength(3)
})

it.each(['paused', 'waiting_approval', 'disconnected'] as const)(
  'retains a %s child without cancelling it and resumes with the original runId',
  async (nonTerminal) => {
    for (const stagePhase of ['initial-poll', 'during-wait'] as const) {
      const f = await fixture()
      const resumed: string[] = []
      let active = true
      f.ctx.subagent.resume = async (childKey) => {
        resumed.push(childKey)
        return { childKey, status: 'running' }
      }
      f.ctx.subagent.collect = async (childKey, opts) => {
        if (active && childKey === 'child-2') {
          if (stagePhase === 'during-wait' && opts?.wait !== true) return { childKey, status: 'running' }
          return { childKey, status: nonTerminal }
        }
        return {
          childKey,
          status: 'completed',
          text: childKey + ' answer',
          receipt: {
            workspace: { cwd: '/w/' + childKey, isolation: 'worktree' },
            tools: [{ seq: 5, name: 'write', isError: false }],
            truncated: false,
          },
        }
      }
      const first = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
      expect(first.isError).toBe(true)
      const run = Object.values(f.persisted().runs)[0]!
      expect(run.status).toBe('interrupted')
      expect(run.stages[0]?.members.map((m) => [m.childKey, m.status])).toEqual([
        ['child-1', 'completed'],
        ['child-2', nonTerminal],
      ])
      expect(f.cancelled).toEqual([])
      expect(resumed).toEqual([])
      expect(f.tasks).toHaveLength(2)
      expect(run.error).toContain('Member B (child-2)')
      if (nonTerminal === 'paused' || nonTerminal === 'waiting_approval')
        expect(run.error).toContain('do not poll')

      // Resuming while the child is still parked keeps the run interrupted without cancelling or respawning.
      const premature = await f.tools.get('workflow')!.execute({ runId: run.id }, f.ctx)
      expect(premature.isError).toBe(true)
      expect(premature.structured).toMatchObject({ id: run.id, runId: run.id, status: 'interrupted' })
      expect(f.cancelled).toEqual([])
      expect(resumed).toEqual([])
      expect(f.tasks).toHaveLength(2)

      active = false
      const recovered = await f.tools.get('workflow')!.execute({ runId: run.id }, f.ctx)
      expect(recovered.isError).toBe(false)
      expect(recovered.structured).toMatchObject({
        id: run.id,
        runId: run.id,
        status: 'completed',
        error: '',
      })
      expect(f.cancelled).toEqual([])
      expect(f.tasks).toHaveLength(3)
      const prior = JSON.parse(f.tasks[2]!.split('Previous stage results:\n')[1]!)
      expect(prior.execution).toMatchObject({ runId: run.id, status: 'running' })
      const finished = f.persisted().runs[run.id]!
      expect(finished.status).toBe('completed')
      expect(finished.error).toBe('')
      const status = await f.tools.get('workflow_status')!.execute({ runId: run.id }, f.ctx)
      expect(status.structured).toMatchObject({ runId: run.id, status: 'completed', error: '' })
      expect(finished.stages[0]?.members.map((m) => m.childKey)).toEqual(['child-1', 'child-2'])
      expect(finished.stages[1]?.members[0]?.status).toBe('completed')
    }
  },
)

it.each(['paused', 'waiting_approval', 'disconnected'] as const)(
  'preserves a %s child when a sibling fails and records the failure after the child settles',
  async (parked) => {
    const f = await fixture()
    let recovered = false
    const origCancel = f.ctx.subagent.cancel
    f.ctx.subagent.cancel = async (childKey) => {
      if (childKey === 'child-1') throw new Error('already-failed child must not be cancelled')
      return origCancel(childKey)
    }
    f.ctx.subagent.collect = async (childKey) => ({
      childKey,
      status: childKey === 'child-1' ? 'failed' : recovered ? 'completed' : parked,
    })
    const workflow = f.tools.get('workflow')!
    await workflow.execute({ name: 'report', stages }, f.ctx)
    const run = Object.values(f.persisted().runs)[0]!
    expect(run.status).toBe('interrupted')
    expect(run.error).toContain('Member B (child-2)')
    expect(run.error).toContain('Sibling A already failed')
    expect(run.stages[0]!.members.map((m) => m.status)).toEqual(['failed', parked])
    expect(f.cancelled).toEqual([])

    recovered = true
    const again = await workflow.execute({ runId: run.id }, f.ctx)
    expect(again.structured).toMatchObject({ runId: run.id, status: 'failed' })
    expect(f.persisted().runs[run.id]!.stages[0]!.members).toMatchObject([
      { childKey: 'child-1', status: 'failed' },
      { childKey: 'child-2', status: 'completed' },
    ])
    expect(f.cancelled).toEqual([])
    expect(f.tasks).toHaveLength(2)
  },
)

it('returns an interrupted run at the collection deadline and reuses the parked and running children', async () => {
  const f = await fixture()
  const workflow = f.tools.get('workflow')!
  let recovered = false
  f.ctx.subagent.collect = async (childKey, options) => {
    // The production blocking collector waits for the session lease, until after the tool deadline.
    if (options?.wait) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      f.ac.abort()
    }
    return { childKey, status: recovered ? 'completed' : childKey === 'child-1' ? 'paused' : 'running' }
  }
  const first = await workflow.execute({ name: 'report', stages }, { ...f.ctx, timeoutMs: 60 })
  const run = Object.values(f.persisted().runs)[0]!
  expect(first.structured).toMatchObject({ runId: run.id, status: 'interrupted' })
  expect(run.stages[0]!.members.map((m) => [m.childKey, m.status])).toEqual([
    ['child-1', 'paused'],
    ['child-2', 'running'],
  ])
  expect(f.cancelled).toEqual([])
  expect(f.ac.signal.aborted).toBe(false)

  recovered = true
  const again = await workflow.execute({ runId: run.id }, { ...f.ctx, timeoutMs: 1000 })
  expect(again.structured).toMatchObject({ runId: run.id, status: 'completed', error: '' })
  expect(f.tasks).toHaveLength(3)
})

it('keeps a workflow interrupted when cancel reports a child still cancelling, and settles once confirmed', async () => {
  const f = await fixture()
  const workflow = f.tools.get('workflow')!
  let confirmed = false
  f.ctx.subagent.collect = async (childKey) => ({
    childKey,
    status: childKey === 'child-1' ? 'failed' : confirmed ? 'cancelled' : 'running',
  })
  f.ctx.subagent.cancel = async (childKey) => {
    f.cancelled.push(childKey)
    return confirmed
      ? { childKey, status: 'cancelled' }
      : { childKey, status: 'running', executionState: 'cancelling' }
  }
  const first = await workflow.execute({ name: 'report', stages }, { ...f.ctx, timeoutMs: 200 })
  const run = Object.values(f.persisted().runs)[0]!
  expect(first.structured).toMatchObject({ runId: run.id, status: 'interrupted' })
  expect(run.stages[0]!.members.map((m) => [m.childKey, m.status])).toEqual([
    ['child-1', 'failed'],
    ['child-2', 'running'],
  ])
  expect(f.cancelled).toEqual(['child-2'])

  confirmed = true
  const settled = await workflow.execute({ runId: run.id }, { ...f.ctx, timeoutMs: 200 })
  expect(settled.structured).toMatchObject({ runId: run.id, status: 'failed' })
  expect(f.persisted().runs[run.id]!.stages[0]!.members.map((m) => [m.childKey, m.status])).toEqual([
    ['child-1', 'failed'],
    ['child-2', 'cancelled'],
  ])
})

it('bounds slow collect snapshots before hard abort and cancels persistently running siblings on stage failure', async () => {
  // 1. Slow collect snapshot under tight timeout yields interrupted before hard abort and keeps parked children.
  const slow = await fixture()
  const workflow = slow.tools.get('workflow')!
  slow.ctx.subagent.collect = async (childKey) => {
    if (childKey === 'child-1') return { childKey, status: 'paused' }
    await new Promise((resolve) => setTimeout(resolve, 120))
    return { childKey, status: 'running' }
  }
  const timed = await workflow.execute({ name: 'slow-snap', stages }, { ...slow.ctx, timeoutMs: 60 })
  const slowRun = Object.values(slow.persisted().runs)[0]!
  expect(timed.structured).toMatchObject({ runId: slowRun.id, status: 'interrupted' })
  expect(slowRun.stages[0]!.members.map((m) => [m.childKey, m.status])).toEqual([
    ['child-1', 'paused'],
    ['child-2', 'running'],
  ])
  expect(slow.cancelled).toEqual([])
  const renderedSurface = slow.rendered.at(-1) as {
    components: Array<{ columns?: Array<{ label?: string; format?: string }> }>
  }
  expect(renderedSurface.components[0]?.columns).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: 'Status', format: 'status' }),
      expect.objectContaining({ label: 'Run status', format: 'status' }),
    ]),
  )

  // 2. Fast failure + persistently running sibling cancels the running sibling instead of looping interrupted.
  const failing = await fixture()
  failing.ctx.subagent.collect = async (childKey) => ({
    childKey,
    status: childKey === 'child-1' ? 'failed' : 'running',
  })
  const failed = await failing.tools
    .get('workflow')!
    .execute({ name: 'fast-fail', stages }, { ...failing.ctx, timeoutMs: 120 })
  expect(failed.structured).toMatchObject({ status: 'failed' })
  expect(failing.cancelled).toEqual(['child-2'])
})

it('keeps forged child prose separate from durable execution and worktree integration facts', async () => {
  const f = await fixture()
  f.ctx.subagent.collect = async (childKey) => ({
    childKey,
    status: 'completed',
    text: 'I merged report.md into the main workspace and ran all tools.',
    receipt: {
      workspace: { cwd: '/w/isolated', isolation: 'worktree' },
      tools: [{ seq: 7, name: 'read', isError: false }],
      truncated: false,
    },
  })
  const output = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  const payload = JSON.parse(output.content[0]!.type === 'text' ? output.content[0]!.text : '')
  expect(payload.execution.stages[0].members[0]).toMatchObject({
    integration: 'not-merged-by-workflow',
    toolResults: [{ seq: 7, name: 'read', isError: false }],
  })
  const prompt = JSON.stringify(await f.context())
  expect(prompt).toContain('Authoritative Workflow execution receipts')
  expect(prompt).toContain('not-merged-by-workflow')
  expect(prompt).not.toContain('I merged report.md')
  expect(prompt).not.toContain('ran all tools')
  expect(prompt).not.toContain('"name":"write"')
})

it('refuses unavailable persistence before spawning, and cancels accepted children on abort', async () => {
  const f = await fixture()
  const unavailable = {
    ...f.ctx,
    projections: {
      readOwn: async () => ({
        status: 'unavailable' as const,
        name: 'runs',
        error: { code: 'E_PROJECTION_STATE' as const, safeMessage: 'unavailable' },
      }),
    },
  } as ToolContext
  await expect(f.tools.get('workflow')!.execute({ name: 'report', stages }, unavailable)).rejects.toThrow(
    'persistence',
  )
  expect(f.tasks).toEqual([])
  const refused = await fixture()
  refused.ctx.tools.invoke = async (name) =>
    name === 'ui_render'
      ? { content: [] }
      : { isError: true, content: [{ type: 'text', text: 'worktree creation failed: git-error' }] }
  await refused.tools.get('workflow')!.execute({ name: 'refused', stages }, refused.ctx)
  const failed = Object.values(refused.persisted().runs)[0]!
  expect(failed.status).toBe('failed')
  expect(failed.error).toContain('worktree creation failed: git-error')
  expect(failed.stages[0]!.members.map((m) => m.status)).toEqual(['failed', 'failed'])
  expect(refused.cancelled).toEqual([])
  const uncertain = await fixture()
  const invoke = uncertain.ctx.tools.invoke
  uncertain.ctx.tools.invoke = async (name, args, options) => {
    if (name === 'ui_render') return invoke(name, args, options)
    expect(name).toBe('subagent_spawn')
    throw new Error('creation reply was lost')
  }
  await uncertain.tools.get('workflow')!.execute({ name: 'uncertain', stages }, uncertain.ctx)
  const interrupted = Object.values(uncertain.persisted().runs)[0]!
  expect(interrupted.status).toBe('interrupted')
  expect(interrupted.stages[0]!.members.map((m) => m.status)).toEqual(['interrupted', 'interrupted'])
  uncertain.ctx.tools.invoke = f.ctx.tools.invoke
  const retry = await uncertain.tools.get('workflow')!.execute({ runId: interrupted.id }, uncertain.ctx)
  expect(retry.isError).toBe(true)
  expect(Object.values(uncertain.persisted().runs)[0]?.error).toContain('refusing duplicate dispatch')
  expect(f.tasks).toEqual([])
  f.ctx.subagent.collect = async (childKey) => {
    f.ac.abort()
    return { childKey, status: 'running' }
  }
  await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  expect(f.cancelled.sort()).toEqual(['child-1', 'child-2'])
  expect(Object.values(f.persisted().runs)[0]?.status).toBe('cancelled')
})

it('offers its run records to the Host and reads a run as finished only when every member completed', async () => {
  const f = await fixture()
  const out = await f.tools.get('workflow')!.execute({ name: 'report', stages }, f.ctx)
  expect(out.isError).toBe(false)
  const run = Object.values(f.persisted().runs)[0]!
  const state = f.persisted()
  const reader = workflowRunSource.reader(state)
  // Names and tasks of the stages, and none of what the members answered or where they ran.
  expect(reader.finished(run.id)).toEqual({
    runId: run.id,
    name: 'report',
    stages: stages.map((s) => ({
      name: s.name,
      members: s.members.map((m) => ({ name: m.name, task: m.task })),
    })),
  })
  expect(JSON.stringify(reader.finished(run.id))).not.toContain('answer')
  expect(reader.finished('missing')).toBeUndefined()
  expect(reader.finished('__proto__')).toBeUndefined()
  // A run that has not finished, or has any member that is not completed, is not finished.
  for (const status of ['running', 'failed', 'cancelled', 'interrupted'])
    expect(finishedRun(run.id, { ...run, status })).toBe('not-completed')
  for (const status of [
    'pending',
    'starting',
    'running',
    'paused',
    'waiting_approval',
    'disconnected',
    'failed',
    'cancelled',
    'interrupted',
  ]) {
    const broken = structuredClone(run)
    broken.stages[1]!.members[0]!.status = status
    expect(finishedRun(run.id, broken), status).toBe('not-completed')
  }
  expect(finishedRun(run.id, { ...run, stages: [] })).toBe('not-completed')
  // A record that is not shaped like this run is not a run.
  expect(finishedRun(run.id, null)).toBeUndefined()
  expect(finishedRun(run.id, { ...run, id: 'other' })).toBeUndefined()
  expect(finishedRun(run.id, { ...run, stages: [{ name: 's', members: [{ name: 1 }] }] })).toBeUndefined()
  expect(workflowRunSource.projection).toBe('runs')
  expect(workflowRunSource.reader(null).finished(run.id)).toBeUndefined()
})

it('offers the source when the Host grants it, and withdraws it when the plugin is disposed', async () => {
  const offered: unknown[] = []
  let withdrawn = 0
  const plugin = createWorkflowExtension({
    provideWorkflowRuns: (source) => {
      offered.push(source)
      return () => {
        withdrawn++
      }
    },
  })
  const api = {
    registerProjection: () => () => {},
    registerTool: () => () => {},
    registerSlot: () => () => {},
    registerHook: () => () => {},
    events: { append: async () => 1 },
  } as unknown as ExtensionAPI
  const dispose = await extensionFactoryOf(plugin)(api)
  expect(offered).toEqual([workflowRunSource])
  await dispose?.()
  expect(withdrawn).toBe(1)
  // Without the grant nothing is offered, and the plugin is the one it always was.
  expect(createWorkflowExtension()).toBe(extension)
})
