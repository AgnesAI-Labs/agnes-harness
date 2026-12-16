import { CoreError } from '@agnes/core'
import { type ChildAgentListing, checkToolDef, type ToolContext, type ToolDef } from '@agnes/extension-api'
import { extensionFactoryOf } from '@agnes/plugin-runtime/bundled'
import { describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { agentTool } from '../src/agent-tool.js'
import { createSubagentExtension } from '../src/index.js'
import type { SubagentDeps } from '../src/tools.js'

function deps(lean?: boolean): SubagentDeps {
  return {
    limits: { maxDepth: 1, maxFanOut: 2, isolation: 'worktree' },
    worktrees: {
      async create() {
        throw new Error('the agent tool creates no worktree')
      },
      async finish() {
        throw new Error('the agent tool owns no worktree')
      },
    },
    ...(lean === undefined ? {} : { lean }),
  }
}

function listing(id: string, status: ChildAgentListing['status'], continuable = true): ChildAgentListing {
  return { id, providerId: 'in-process', status, continuable }
}

function context(
  children: ChildAgentListing[] = [],
  sendMessage?: NonNullable<ToolContext['subagent']['sendMessage']>,
) {
  const ctx = fakeToolContext()
  const spawned: Array<[string, Parameters<ToolContext['subagent']['spawn']>[1]]> = []
  const sent: Array<[string, string]> = []
  const subagent = {
    async spawn(task: string, options: Parameters<ToolContext['subagent']['spawn']>[1]) {
      spawned.push([task, options])
      return { childKey: `key-${spawned.length}` }
    },
    async list() {
      return children
    },
    async sendMessage(childKey: string, text: string, signal?: AbortSignal) {
      sent.push([childKey, text])
      return sendMessage ? sendMessage(childKey, text, signal) : { messageId: 'm1' }
    },
  } as unknown as ToolContext['subagent']
  ;(ctx as unknown as { subagent: ToolContext['subagent'] }).subagent = subagent
  return { ctx, spawned, sent }
}

function registered(d: SubagentDeps): string[] {
  const names: string[] = []
  extensionFactoryOf(createSubagentExtension(d))({
    registerTool(tool: ToolDef) {
      names.push(tool.name)
      return () => {}
    },
  } as never)
  return names
}

function text(result: Awaited<ReturnType<ReturnType<typeof agentTool>['execute']>>): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('')
}

describe('agent tool registration', () => {
  it('is the only child tool of the lean variant', () => {
    expect(registered(deps(true))).toEqual(['agent'])
  })

  it('is absent from the standard variant, which keeps its twelve tools', () => {
    const standard = [
      'subagent_fork',
      'subagent_spawn',
      'subagent_collect',
      'subagent_cancel',
      'subagent_list',
      'subagent_send_message',
      'subagent_interrupt',
      'subagent_pause',
      'subagent_resume',
      'subagent_close',
      'subagent_recap',
      'list_subagent_models',
    ]
    expect(registered(deps())).toEqual(standard)
    expect(registered(deps(false))).toEqual(standard)
  })

  it('publishes a complete definition with only task and id', () => {
    const tool = agentTool(deps(true))
    expect(checkToolDef(tool)).toEqual({ ok: true })
    expect(tool.parameters).toMatchObject({
      additionalProperties: false,
      required: ['task'],
      properties: { task: { type: 'string', minLength: 1 }, id: { type: 'string', minLength: 1 } },
    })
  })
})

describe('agent', () => {
  it('starts a shared child that cannot start children and returns its id at once', async () => {
    const { ctx, spawned } = context()
    const result = await agentTool(deps(true)).execute({ task: 'survey the parser' }, ctx)

    expect(result.isError).toBeUndefined()
    expect(text(result)).toContain('started child agent child:key-1.')
    expect(text(result)).toContain('reaches you after you end your message')
    expect(result.details).toEqual({ id: 'child:key-1', childKey: 'key-1' })
    expect(spawned).toHaveLength(1)
    expect(spawned[0]?.[0]).toBe('survey the parser')
    expect(spawned[0]?.[1]).toMatchObject({ isolation: 'shared' })
    expect(spawned[0]?.[1]?.toolFilter?.deny).toContain('agent')
  })

  it('refuses a start once the fan-out limit of running children is reached', async () => {
    const { ctx, spawned } = context([listing('a', 'running'), listing('b', 'starting')])
    const result = await agentTool(deps(true)).execute({ task: 'one more' }, ctx)

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('2 child agents are already running')
    expect(spawned).toEqual([])
  })

  it('sends a follow-up to a running child', async () => {
    const { ctx, sent, spawned } = context([listing('key-1', 'running')])
    const result = await agentTool(deps(true)).execute({ task: 'also check tests', id: 'child:key-1' }, ctx)

    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe('delivered to child:key-1 (running)')
    expect(sent).toEqual([['key-1', 'also check tests']])
    expect(spawned).toEqual([])
  })

  it('resumes an ended child, also when named by the bare key of its result notice', async () => {
    const { ctx, sent } = context([listing('key-1', 'idle')])
    const result = await agentTool(deps(true)).execute({ task: 'go on', id: 'key-1' }, ctx)

    expect(result.isError).toBeUndefined()
    expect(text(result)).toContain('resumed child:key-1 with this message')
    expect(sent).toEqual([['key-1', 'go on']])
  })

  it('reports an unknown id with the children that exist', async () => {
    const { ctx, sent } = context([listing('key-1', 'running')])
    const result = await agentTool(deps(true)).execute({ task: 'go on', id: 'child:nope' }, ctx)

    expect(result.isError).toBe(true)
    expect(text(result)).toBe(
      'There is no child agent child:nope. Child agents in this session: child:key-1.',
    )
    expect(sent).toEqual([])
  })

  it('reports an id that names something other than a child agent', async () => {
    const { ctx, sent } = context([listing('key-1', 'running')])
    const result = await agentTool(deps(true)).execute(
      { task: 'go on', id: '3f0c2a52-9d0e-4a55-9d0c-0c2d0b1f6a11' },
      ctx,
    )

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('is not a child agent')
    expect(sent).toEqual([])
  })

  it('reports a child that cannot be resumed', async () => {
    const ended = context([listing('key-1', 'failed', false)])
    const first = await agentTool(deps(true)).execute({ task: 'go on', id: 'child:key-1' }, ended.ctx)
    expect(first.isError).toBe(true)
    expect(text(first)).toContain('child:key-1 has ended (failed) and cannot be resumed')
    expect(ended.sent).toEqual([])

    const refused = context([listing('key-1', 'idle')], async (childKey) => {
      throw new CoreError('E_UNSUPPORTED', `child ${childKey} is completed and not continuable`)
    })
    const second = await agentTool(deps(true)).execute({ task: 'go on', id: 'child:key-1' }, refused.ctx)
    expect(second.isError).toBe(true)
    expect(text(second)).toContain('cannot be resumed')
  })
})
