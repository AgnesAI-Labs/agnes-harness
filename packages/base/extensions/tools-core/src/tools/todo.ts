import { createHash } from 'node:crypto'
import type { PlanItem, ToolResult } from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import { TodoParams } from './schemas.js'

// The tool's parameter schema is the model-visible face and is hashed into the prompt, so it keeps
// the three names models are used to; the ledger register the plan lands in is frozen on the
// protocol's four. This table is the whole of the translation, and `blocked` is deliberately
// missing from the model's side - whether work is blocked is a judgement about the world that the
// operator and the kernel make.
const STATUS: Record<'pending' | 'in_progress' | 'completed', PlanItem['status']> = {
  pending: 'todo',
  in_progress: 'doing',
  completed: 'done',
}

const ID_CHARS = 12

function digest(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, ID_CHARS)
}

export const todoTool = defineTool({
  name: 'todo',
  description:
    'Manage the active plan and its ordered revision history. Use get to inspect, replace with items and an optional goal and revision reason, or revoke with a reason. Keep exactly one item in_progress; mark items completed as you finish them. Sending the whole list each time is expected - it replaces the plan rather than adding to it.',
  parameters: TodoParams,
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: false,
    isOpenWorld: false,
    replay: 'idempotent',
    costHint: {},
    deferLoading: false,
    requiresApproval: 'never',
  },
  async execute(args, ctx): Promise<ToolResult> {
    // Derived from the wording, so an item keeps its id when the list is reordered. A positional id
    // renamed every task on every call, and the plan register is replaced whole - so anything
    // downstream following progress by id would see the entire plan turn over each time.
    const action = args.action ?? 'replace'
    if (
      action === 'replace'
        ? !args.items?.length
        : args.items !== undefined ||
          args.goal !== undefined ||
          (action === 'get' && args.reason !== undefined)
    )
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Supply items for replace, no arguments for get, or an optional reason for revoke.',
          },
        ],
      }
    if (action === 'get' && !ctx.plan.history)
      return { isError: true, content: [{ type: 'text', text: 'This host does not expose plan history.' }] }
    const used = new Set<string>()
    const items: PlanItem[] = (args.items ?? []).map((it) => {
      let id = digest(it.content)
      // Two items worded the same would otherwise share an id, and one of them would be invisible
      // to anything keyed on it. The salt is the count so far, so the answer is still the same for
      // the same list.
      for (let n = 1; used.has(id); n++) id = digest(`${it.content}#${n}`)
      used.add(id)
      return { id, text: it.content, status: STATUS[it.status] }
    })
    if (action !== 'get')
      await ctx.plan.set(items, {
        ...(args.goal ? { goal: args.goal } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
        ...(action === 'revoke' ? { revoked: true } : {}),
      })
    const history = await ctx.plan.history?.(action === 'get')
    const latest = history?.at(-1)
    const state = history && {
      active: latest?.status === 'active' ? latest.goal : null,
      history,
    }

    const done = items.filter((i) => i.status === 'done').length
    const doing = items.filter((i) => i.status === 'doing').length
    return {
      ...(state ? { structured: state } : {}),
      content: [
        ...(state ? [{ type: 'text' as const, text: JSON.stringify(state) }] : []),
        ...(action === 'replace'
          ? [
              {
                type: 'text' as const,
                text: `plan updated: ${items.length} items (${done} done, ${doing} in progress)`,
              },
            ]
          : []),
      ],
    }
  },
})

/** Both names address the same session plan register. */
export const updatePlanTool = defineTool({ ...todoTool, name: 'update_plan' })
