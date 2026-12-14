import {
  allocateTaskId,
  assertChildAgentAllowed,
  CoreError,
  childTaskId,
  formatSpawnBudgetRefusal,
  IN_PROCESS_CHILD_PROVIDER_ID,
  isTaskId,
  taskChildKey,
} from '@agnes/core'
import type { ChildAgentListing, ToolContext, ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'

export const AGENT_TOOL_NAME = 'agent'

const ACTIVE = new Set<string>(['starting', 'running', 'waiting_approval'])

/** How a child that is not running ended, in the words the task notice uses. */
function ended(status: string): string {
  return status === 'idle'
    ? 'completed'
    : status === 'interrupted' || status === 'cancelled'
      ? 'stopped'
      : status
}

function fail(text: string, code?: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true, ...(code ? { details: { code } } : {}) }
}

/** The session's own child agents, each under its task id. */
async function children(ctx: ToolContext): Promise<{ id: string; child: ChildAgentListing }[]> {
  const listed = (await ctx.subagent.list?.()) ?? []
  return listed
    .filter((child) => child.providerId === IN_PROCESS_CHILD_PROVIDER_ID)
    .map((child) => ({ id: childTaskId(ctx.session.key, child.id), child }))
}

function limitRefusal(error: CoreError): ToolResult {
  const limit = error.detail?.limit
  const text = error.message.includes('fan-out limit')
    ? `${typeof limit === 'number' ? `${limit} child agents are` : 'The most child agents allowed are'} already running, which is the limit; wait for one to end, then start this one.`
    : `A child agent cannot be started here (${error.message}); do this task yourself.`
  return fail(text, error.code)
}

async function start(task: string, ctx: ToolContext): Promise<ToolResult> {
  try {
    assertChildAgentAllowed(ctx.session.key, { providerId: IN_PROCESS_CHILD_PROVIDER_ID })
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  let spawned: Awaited<ReturnType<ToolContext['subagent']['spawn']>>
  try {
    spawned = await ctx.subagent.spawn(task, {
      isolation: 'shared',
      resident: true,
      toolFilter: { deny: [AGENT_TOOL_NAME] },
    })
  } catch (error) {
    const budget = formatSpawnBudgetRefusal(error)
    if (budget) return budget
    if (error instanceof CoreError && error.code === 'E_CHILD_LIMIT') return limitRefusal(error)
    throw error
  }
  const id = allocateTaskId(ctx.session.key, spawned.childKey)
  const details = {
    taskId: id,
    childKey: spawned.childKey,
    ...(spawned.dispatchSeq !== undefined && spawned.laneId !== undefined && spawned.toolUseId !== undefined
      ? { dispatchSeq: spawned.dispatchSeq, laneId: spawned.laneId, toolUseId: spawned.toolUseId }
      : {}),
  }
  return {
    content: [
      {
        type: 'text',
        text: `started child agent ${id}. Its result will be delivered when it ends; continue with other work or finish your message.`,
      },
    ],
    details,
    structured: details,
  }
}

async function followUp(id: string, task: string, ctx: ToolContext): Promise<ToolResult> {
  const known = await children(ctx)
  const target = known.find((entry) => entry.id === id)
  if (!target) {
    if (isTaskId(ctx.session.key, id))
      return fail(`${id} is a command, not a child agent; id takes the task id of a child agent.`)
    const ids = known.map((entry) => entry.id).join(', ')
    return fail(
      ids
        ? `There is no child agent ${id}. Child agents in this session: ${ids}.`
        : `There is no child agent ${id}; this session has started none. Omit id to start one.`,
    )
  }
  const { child } = target
  const running = ACTIVE.has(child.status)
  if (!running && !child.continuable)
    return fail(
      `${id} ended as ${ended(child.status)} and cannot be resumed; omit id to start a new child agent.`,
    )
  if (!ctx.subagent.sendMessage) return fail('Follow-up messages to a child agent are unavailable here.')
  try {
    await ctx.subagent.sendMessage(child.id, task, ctx.signal)
  } catch (error) {
    if (!(error instanceof CoreError)) throw error
    if (error.code === 'E_CHILD_LIMIT') return limitRefusal(error)
    return fail(`The message did not reach ${id} (${error.message}); omit id to start a new child agent.`)
  }
  const details = { taskId: id, childKey: child.id }
  return {
    content: [
      { type: 'text', text: running ? `delivered to ${id} (running)` : `resumed ${id} with this message` },
    ],
    details,
    structured: details,
  }
}

export const agentTool = defineTool({
  name: AGENT_TOOL_NAME,
  description:
    'Start a child agent on a task. The child runs as a background task with its own context and the same tools except this one. It sees nothing of this conversation, so write the task as a complete brief: the goal, what is already known, and what to return. It works in the same directory as you, so do not give two children overlapping files to change. Its final message is delivered to you in full when it ends. Pass id to send a follow-up to a child you started earlier; a child that has ended resumes with its context intact.',
  parameters: Type.Object(
    {
      task: Type.String({
        minLength: 1,
        description: 'What the child should do, or the follow-up message when id is given.',
      }),
      id: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'Task id of an existing child. Sends task to that child instead of starting a new one.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true,
    replay: 'never',
    deferLoading: false,
    requiresApproval: 'never',
  },
  execute: (args, ctx) => (args.id === undefined ? start(args.task, ctx) : followUp(args.id, args.task, ctx)),
})

/** The child agents of this session that are still running, for a tool that names what can be stopped. */
export async function runningChildAgents(ctx: ToolContext): Promise<{ id: string; task: string }[]> {
  return (await children(ctx))
    .filter((entry) => ACTIVE.has(entry.child.status))
    .map((entry) => ({ id: entry.id, task: entry.child.label ?? '' }))
}

/**
 * Stops the current step of a child agent for the `stop` tool and returns what `stop` reports: the
 * result of the task. The child keeps its context and resumes on a follow-up with the same id.
 * Undefined when the id does not name a child agent of this session.
 */
export async function stopChildAgent(ctx: ToolContext, id: string): Promise<string | undefined> {
  const childKey = taskChildKey(ctx.session.key, id)
  if (childKey === undefined) return undefined
  const status = async () => (await children(ctx)).find((entry) => entry.id === id)?.child.status
  const before = await status()
  if (before === undefined) return undefined
  if (!ACTIVE.has(before)) return `${id} had already ended (${ended(before)})`
  const interrupted = await ctx.subagent.interrupt?.(childKey).catch((error: unknown) => {
    if (error instanceof CoreError) return { accepted: false }
    throw error
  })
  let resumable = true
  if (!interrupted?.accepted) {
    const now = await status()
    if (now !== undefined && !ACTIVE.has(now)) return `${id} had already ended (${ended(now)})`
    // Nothing to interrupt yet (it is starting or waiting on an approval): end the child instead.
    await ctx.subagent.cancel(childKey)
    resumable = false
  }
  // Reading the result here also withdraws a notice still queued for it: stop is the one report.
  const result = await ctx.subagent.collect(childKey, { wait: false })
  const steps = result.stepsUsed === undefined ? '' : ` after ${result.stepsUsed} steps`
  const head = `stopped ${id} (child agent)${steps}${resumable ? '' : '; it cannot be resumed'}`
  return result.text?.trim() ? `${head}\n${result.text}` : head
}
