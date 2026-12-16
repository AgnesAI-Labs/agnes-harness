import {
  assertChildAgentAllowed,
  CoreError,
  formatSpawnBudgetRefusal,
  IN_PROCESS_CHILD_PROVIDER_ID,
} from '@agnes/core'
import type { ChildAgentToolFilter, ToolContext, ToolDef, ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { DEFAULT_CHILD_TOOL_FILTER, type SubagentDeps } from './tools.js'

export const AGENT_TOOL_NAME = 'agent'

/** The job registry lists a child agent under this prefix, so the id given here is one `stop` takes. */
const CHILD_ID_PREFIX = 'child:'

const ACTIVE = new Set(['starting', 'running', 'waiting_approval'])

const parameters = Type.Object(
  {
    task: Type.String({
      minLength: 1,
      description: 'What the child should do, or the follow-up message when id is given.',
    }),
    id: Type.Optional(
      Type.String({
        minLength: 1,
        description: 'Task id of an existing child. Sends task to that child instead of starting a new one.',
      }),
    ),
  },
  { additionalProperties: false },
)

/** The standard child denials and the deployment's filter, with this tool denied so a child starts no child. */
function childToolFilter(deps: SubagentDeps): ChildAgentToolFilter {
  const deny = new Set([
    ...(DEFAULT_CHILD_TOOL_FILTER.deny ?? []),
    ...(deps.toolFilter?.deny ?? []),
    AGENT_TOOL_NAME,
  ])
  return { ...(deps.toolFilter?.allow ? { allow: deps.toolFilter.allow } : {}), deny: [...deny] }
}

function fail(text: string, code?: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true, ...(code ? { details: { code } } : {}) }
}

async function start(deps: SubagentDeps, task: string, ctx: ToolContext): Promise<ToolResult> {
  try {
    assertChildAgentAllowed(ctx.session.key, { providerId: IN_PROCESS_CHILD_PROVIDER_ID })
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  if (ctx.session.generationDepth + 1 > deps.limits.maxDepth)
    return fail('A child agent cannot be started here; do this task yourself.')
  const running = ((await ctx.subagent.list?.()) ?? []).filter((child) => ACTIVE.has(child.status)).length
  if (running >= deps.limits.maxFanOut)
    return fail(
      `${running} child agents are already running, which is the limit; wait for one to end, then start this one.`,
      'E_CHILD_LIMIT',
    )
  let spawned: Awaited<ReturnType<ToolContext['subagent']['spawn']>>
  try {
    spawned = await ctx.subagent.spawn(task, {
      isolation: 'shared',
      resident: true,
      toolFilter: childToolFilter(deps),
    })
  } catch (error) {
    const budget = formatSpawnBudgetRefusal(error)
    if (budget) return budget
    if (error instanceof CoreError && error.code === 'E_CHILD_LIMIT')
      return fail(`A child agent cannot be started now (${error.message}).`, error.code)
    throw error
  }
  const id = `${CHILD_ID_PREFIX}${spawned.childKey}`
  const details = { id, childKey: spawned.childKey }
  return {
    content: [
      {
        type: 'text',
        text: `started child agent ${id}. Its result is delivered to you when it ends: keep working, or end your message to wait for it. Do not sleep or poll for it.`,
      },
    ],
    details,
    structured: details,
  }
}

async function followUp(id: string, task: string, ctx: ToolContext): Promise<ToolResult> {
  const children = (await ctx.subagent.list?.()) ?? []
  // The notice that delivers a child's result names it by its bare key, so that form is taken too.
  const childKey = id.startsWith(CHILD_ID_PREFIX) ? id.slice(CHILD_ID_PREFIX.length) : id
  const child = children.find((entry) => entry.id === childKey)
  if (!child) {
    if (!id.startsWith(CHILD_ID_PREFIX))
      return fail(`${id} is not a child agent; id takes the id this tool returned when it started a child.`)
    const ids = children.map((entry) => `${CHILD_ID_PREFIX}${entry.id}`).join(', ')
    return fail(
      ids
        ? `There is no child agent ${id}. Child agents in this session: ${ids}.`
        : `There is no child agent ${id}; this session has started none. Omit id to start one.`,
    )
  }
  const taskId = `${CHILD_ID_PREFIX}${childKey}`
  const running = ACTIVE.has(child.status)
  const ended = `${taskId} has ended (${child.status}) and cannot be resumed; omit id to start a new child agent.`
  if (!running && !child.continuable) return fail(ended)
  if (!ctx.subagent.sendMessage) return fail('Follow-up messages to a child agent are unavailable here.')
  try {
    await ctx.subagent.sendMessage(childKey, task, ctx.signal)
  } catch (error) {
    if (!(error instanceof CoreError)) throw error
    if (error.code === 'E_UNSUPPORTED' || error.code === 'E_CHILD_NOT_FOUND') return fail(ended, error.code)
    return fail(
      `The message did not reach ${taskId} (${error.message}); omit id to start a new child agent.`,
      error.code,
    )
  }
  const details = { id: taskId, childKey }
  return {
    content: [
      {
        type: 'text',
        text: running
          ? `delivered to ${taskId} (running)`
          : `resumed ${taskId} with this message. Its result is delivered to you when it ends.`,
      },
    ],
    details,
    structured: details,
  }
}

/** The lean variant's one child-agent tool: start a background child, or message one started earlier. */
export function agentTool(deps: SubagentDeps): ToolDef<typeof parameters> {
  return defineTool({
    name: AGENT_TOOL_NAME,
    description:
      'Start a child agent on a task. The child runs as a background task with its own context and the same tools except this one. It sees nothing of this conversation, so write the task as a complete brief: the goal, what is already known, and what to return. It works in the same directory as you, so do not give two children overlapping files to change. Its final message is delivered to you in full when it ends: before your next step if you are still working, otherwise once you have ended your message. To wait for a child, end your message; do not sleep or poll. Pass id to send a follow-up to a child you started earlier; a child that has ended resumes with its context intact.',
    parameters,
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'never',
      deferLoading: false,
      requiresApproval: 'never',
    },
    execute: (args, ctx) =>
      args.id === undefined ? start(deps, args.task, ctx) : followUp(args.id, args.task, ctx),
  })
}
