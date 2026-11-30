import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { ChildStatus, ToolContext, WorkflowRunSource } from '@agnes/extension-api'
import { type Context, defineAgnesPlugin, defineTool } from '@agnes/plugin-runtime'
import { Type } from '@sinclair/typebox'
import { renderInteractionSurface, tableSurface } from '../../../src/interaction-surfaces.js'
import { WORKFLOW_RECEIPT_RULE, workflowReceipts } from './receipts.js'
import { workflowRunSource } from './source.js'
import { type Run, type State, workflowProjection } from './state.js'

const member = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 128 }),
    task: Type.String({ minLength: 1, maxLength: 8192 }),
  },
  { additionalProperties: false },
)
const stages = Type.Array(
  Type.Object(
    {
      name: Type.String({ minLength: 1, maxLength: 128 }),
      members: Type.Array(member, { minItems: 1, maxItems: 4 }),
    },
    { additionalProperties: false },
  ),
  { minItems: 1, maxItems: 16 },
)

const meta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: false,
  isOpenWorld: true,
  replay: 'never' as const,

  deferLoading: 'auto' as const,
  requiresApproval: 'never' as const,
}

const PARKED_CHILD_STATUSES = new Set(['paused', 'waiting_approval', 'disconnected'])
const NON_TERMINAL_CHILD_STATUSES = new Set([...PARKED_CHILD_STATUSES, 'starting', 'running', 'interrupted'])
const WAIT_MESSAGE = 'Child is still running; resume this workflow by runId'

function nonTerminalMessage(status: string, member?: { name: string; childKey: string }): string {
  const target = member?.childKey ? `Member ${member.name} (${member.childKey})` : 'Child'
  if (status === 'paused')
    return `${target} is paused; do not poll in a loop — resume this workflow by runId after resuming the child`
  if (status === 'waiting_approval')
    return `${target} is waiting for approval; do not poll in a loop — resume this workflow by runId after handling approval`
  if (status === 'disconnected')
    return `${target} is temporarily disconnected; resume this workflow by runId once reconnected`
  if (status === 'interrupted') return `${target} is interrupted; resume this workflow by runId`
  return member?.childKey ? `${target} is still running; resume this workflow by runId` : WAIT_MESSAGE
}

async function collectChild(ctx: ToolContext, childKey: string, deadline?: number): Promise<ChildStatus> {
  let child = await ctx.subagent.collect(childKey, { wait: false })
  const interrupted = child.status === 'interrupted'
  if (interrupted && (deadline === undefined || performance.now() < deadline)) {
    ctx.signal.throwIfAborted()
    await ctx.subagent.resume(childKey)
    if (deadline !== undefined) child = await ctx.subagent.collect(childKey, { wait: false })
  }
  if (deadline === undefined) {
    return interrupted || child.status === 'starting' || child.status === 'running'
      ? ctx.subagent.collect(childKey, { wait: true })
      : child
  }
  // Blocking collection waits against the session lease, which can outlast this tool call.
  while (child.status === 'starting' || child.status === 'running') {
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    await delay(Math.min(20, remaining), undefined, { signal: ctx.signal })
    child = await ctx.subagent.collect(childKey, { wait: false })
  }
  return child
}

async function state(ctx: ToolContext): Promise<State> {
  const read = await ctx.projections.readOwn<State>('runs')
  if (read.status !== 'available') throw new Error('Workflow persistence is unavailable')
  return read.value
}

const result = (run: Run) => ({
  content: [
    {
      type: 'text' as const,
      text: JSON.stringify({
        ...run,
        runId: run.id,
        execution: workflowReceipts(run),
        evidenceRule: WORKFLOW_RECEIPT_RULE,
      }),
    },
  ],
  structured: { ...run, runId: run.id },
  isError: run.status !== 'completed',
})

async function renderRun(ctx: ToolContext, run: Run) {
  // An unattended session does not offer ui_render; the run is already recorded, so skip the display.
  if (!ctx.tools.list().some((tool) => tool.name === 'ui_render')) return
  await renderInteractionSurface(
    ctx,
    tableSurface(
      ctx.session.toolUseId,
      run.name,
      ['Stage', 'Member', 'Status', 'Child session', 'Run status', 'Run id', 'Integration'],
      run.stages.flatMap((s) =>
        s.members.map((m) => [
          s.name,
          m.name,
          m.status,
          m.childKey,
          run.status,
          run.id,
          (m.receipt?.workspace.isolation ?? m.isolation) === 'worktree'
            ? 'not-merged-by-workflow'
            : (m.receipt?.workspace.isolation ?? m.isolation) === 'shared'
              ? 'shared-workspace'
              : 'unverified',
        ]),
      ),
    ),
  )
}

const workflowPlugin = defineAgnesPlugin({
  inject: ['tools', 'hooks', 'projections', 'eventLog'],
  apply(plugin: Context) {
    const disposers = [plugin.projections.register(workflowProjection)]
    disposers.push(
      plugin.hooks.register('context', async (_payload, ctx) => {
        const read = await ctx.projections.readOwn<State>('runs')
        if (read.status !== 'available') return {}
        const runs = Object.values(read.value.runs).slice(-8)
        if (!runs.length) return {}
        return {
          refreshOnRequest: true,
          sections: [
            {
              id: 'workflow:receipts',
              order: 113,
              content: WORKFLOW_RECEIPT_RULE + '\n' + JSON.stringify(runs.map(workflowReceipts)),
              delivery: 'live-note',
            },
          ],
        }
      }),
    )
    disposers.push(
      plugin.tools.register(
        defineTool({
          name: 'workflow',
          description:
            'Run sequential stages of parallel children; later stages receive prior results. Members need name and task, not invented roles. Isolation follows subagent_spawn: worktree, or shared in non-git folders. Supply name and stages to start, or runId to resume. A failed stage stops the run; workflow_status inspects it.',
          parameters: Type.Object(
            {
              runId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
              name: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
              stages: Type.Optional(stages),
            },
            { additionalProperties: false },
          ),
          meta,
          async execute(args, ctx) {
            const deadline = Number.isFinite(ctx.timeoutMs)
              ? performance.now() + Math.max(0, ctx.timeoutMs - Math.min(2000, ctx.timeoutMs / 4))
              : undefined
            const waitExpired = () => deadline !== undefined && performance.now() >= deadline
            const previous = await state(ctx)
            let run = args.runId ? previous.runs[args.runId] : undefined
            if (args.runId && !run) throw new Error('Unknown workflow run')
            if (run && (args.stages || args.name))
              throw new Error('Resume uses the saved workflow definition')
            if (!run) {
              if (!args.stages || !args.name) throw new Error('A new workflow needs name and stages')
              if (new Set(args.stages.map((s) => s.name)).size !== args.stages.length)
                throw new Error('Stage names must be unique')
              if (args.stages.some((s) => new Set(s.members.map((m) => m.name)).size !== s.members.length))
                throw new Error('Member names must be unique within a stage')
              if (new TextEncoder().encode(JSON.stringify(args.stages)).byteLength > 32768)
                throw new Error('Workflow definition is too large')
              if (
                Object.keys(previous.runs).length >= 64 ||
                new TextEncoder().encode(JSON.stringify(previous)).byteLength > 120000
              )
                throw new Error('Workflow run budget exceeded')
              run = {
                id: randomUUID(),
                name: args.name,
                toolUseId: ctx.session.toolUseId,
                status: 'running',
                error: '',
                stages: args.stages.map((s) => ({
                  name: s.name,
                  members: s.members.map((m) => ({
                    ...m,
                    status: 'pending',
                    childKey: '',
                    text: '',
                  })),
                })),
              }
            } else run = structuredClone(run)
            if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') {
              await renderRun(ctx, run)
              return result(run)
            }
            const current = run
            // Serialize immutable snapshots so parallel completions cannot reorder persisted state.
            let persistenceFailed = false
            let writes = Promise.resolve()
            const save = () => {
              const snapshot = structuredClone(current)
              writes = writes
                .then(async () => {
                  await plugin.eventLog.append('run', snapshot)
                })
                .catch((error) => {
                  persistenceFailed = true
                  throw error
                })
              return writes
            }
            current.status = 'running'
            current.error = ''
            current.toolUseId = ctx.session.toolUseId
            await save()
            try {
              let input = ''
              for (const stage of current.stages) {
                ctx.signal.throwIfAborted()
                if (waitExpired()) throw new Error('Workflow wait limit reached; resume by runId')
                ctx.progress('Workflow ' + current.name + ': ' + stage.name)
                const settled = await Promise.allSettled(
                  stage.members.map(async (m) => {
                    if (m.status === 'completed') return
                    if (['starting', 'interrupted'].includes(m.status) && !m.childKey)
                      throw new Error(
                        'Interrupted child creation requires reconciliation; refusing duplicate dispatch',
                      )
                    if (m.status === 'failed' || m.status === 'cancelled')
                      throw new Error('A workflow member failed')
                    if (!m.childKey) {
                      m.status = 'starting'
                      await save()
                      // Use the official child tool: it enforces preset depth/fan-out and worktree policy.
                      const spawned = await ctx.tools.invoke(
                        'subagent_spawn',
                        { task: m.task + (input ? '\nPrevious stage results:\n' + input : '') },
                        { signal: ctx.signal },
                      )
                      if (spawned.isError) {
                        m.status = 'failed'
                        m.text = spawned.content
                          .flatMap((c) => (c.type === 'text' ? [c.text] : []))
                          .join('\n')
                          .slice(0, 1024)
                        await save()
                        throw new Error(m.text || 'Child creation refused')
                      }
                      if (
                        !spawned.details ||
                        typeof spawned.details !== 'object' ||
                        Array.isArray(spawned.details) ||
                        typeof spawned.details.childKey !== 'string'
                      )
                        throw new Error('Child creation reply is incomplete; reconciliation required')
                      m.childKey = spawned.details.childKey
                      if (spawned.details.isolation === 'worktree' || spawned.details.isolation === 'shared')
                        m.isolation = spawned.details.isolation
                      if (typeof spawned.details.worktree === 'string') m.worktree = spawned.details.worktree
                      m.status = 'running'
                      await save()
                    }
                    const child = await collectChild(ctx, m.childKey, deadline)
                    ctx.signal.throwIfAborted()
                    if (NON_TERMINAL_CHILD_STATUSES.has(child.status)) {
                      if (m.status !== child.status) {
                        m.status = child.status
                        await save()
                      }
                      throw new Error(nonTerminalMessage(child.status, m))
                    }
                    m.status =
                      child.status === 'completed' || child.status === 'idle' ? 'completed' : 'failed'
                    m.text = new TextDecoder().decode(
                      new TextEncoder().encode(child.text ?? '').subarray(0, 1024),
                    )
                    if (child.receipt) m.receipt = structuredClone(child.receipt)
                    await save()
                    if (m.status !== 'completed') throw new Error('Workflow child failed')
                  }),
                )
                ctx.signal.throwIfAborted()
                const failed = settled.find((s) => s.status === 'rejected')
                if (failed?.status === 'rejected') throw failed.reason
                input = JSON.stringify({
                  execution: workflowReceipts(current),
                  childReports: stage.members.map((m) => ({ name: m.name, text: m.text })),
                  evidenceRule: WORKFLOW_RECEIPT_RULE,
                })
              }
              current.status = 'completed'
            } catch (error) {
              current.error = error instanceof Error ? error.message.slice(0, 512) : 'Workflow failed'
              for (const stage of current.stages)
                for (const member of stage.members)
                  if (member.status === 'starting' && !member.childKey) member.status = 'interrupted'
              const pending = current.stages
                .flatMap((s) => s.members)
                .filter((m) => m.status !== 'completed' && m.childKey)
              const cancellable = pending.filter((m) => m.status !== 'failed' && m.status !== 'cancelled')
              const parked = pending.filter((m) => PARKED_CHILD_STATUSES.has(m.status))
              const failedMembers = current.stages
                .flatMap((s) => s.members)
                .filter((m) => m.status === 'failed')
              if (ctx.signal.aborted || persistenceFailed) {
                const cancelled = await Promise.allSettled(
                  cancellable.map((m) => ctx.subagent.cancel(m.childKey)),
                )
                cancelled.forEach((outcome, i) => {
                  if (outcome.status === 'fulfilled') cancellable[i]!.status = 'cancelled'
                })
                current.status = cancelled.some((c) => c.status === 'rejected') ? 'interrupted' : 'cancelled'
              } else if (parked.length > 0 || waitExpired()) {
                current.status = 'interrupted'
                if (parked.length > 0) {
                  const base = parked.map((m) => nonTerminalMessage(m.status, m)).join('; ')
                  const siblingFailure = failedMembers.length
                    ? ` Sibling ${failedMembers.map((m) => m.name).join(', ')} already failed, so resuming by runId after recovery will collect parked results and then settle the run as failed.`
                    : ''
                  current.error = `${base}${siblingFailure}`.slice(0, 512)
                }
              } else if (failedMembers.length > 0) {
                const cancelled = await Promise.allSettled(
                  cancellable.map((m) => ctx.subagent.cancel(m.childKey)),
                )
                cancelled.forEach((outcome, i) => {
                  const m = cancellable[i]
                  if (outcome.status === 'fulfilled' && m) m.status = 'cancelled'
                })
                current.status = cancelled.some((c) => c.status === 'rejected') ? 'interrupted' : 'failed'
              } else current.status = 'interrupted'
            }
            await save()
            await renderRun(ctx, current)
            return result(current)
          },
        }),
      ),
    )
    disposers.push(
      plugin.tools.register(
        defineTool({
          name: 'workflow_status',
          description: 'Read a durable workflow run and its stage/member/child session state.',
          parameters: Type.Object(
            { runId: Type.String({ minLength: 1, maxLength: 128 }) },
            { additionalProperties: false },
          ),
          meta: { ...meta, isReadOnly: true, isOpenWorld: false, replay: 'safe' },
          async execute(args, ctx) {
            const run = (await state(ctx)).runs[args.runId]
            if (!run) throw new Error('Unknown workflow run')
            await plugin.eventLog.append('view', { runId: run.id, toolUseId: ctx.session.toolUseId })
            await renderRun(ctx, run)
            return { ...result(run), isError: false }
          },
        }),
      ),
    )
    return () => {
      for (const dispose of disposers.reverse()) dispose()
    }
  },
})

export default workflowPlugin

export type WorkflowExtensionDeps = {
  /**
   * Offers the workflow runs of a session to the Host as the `runs` projection and its reader, so a
   * finished run can be kept as a skill; granted to this plugin only. Returns what withdraws the offer.
   */
  provideWorkflowRuns?: (source: WorkflowRunSource) => () => void
}

/** The workflow plugin, with its run records offered to the Host when the Host grants it. */
export function createWorkflowExtension(deps: WorkflowExtensionDeps = {}) {
  const offer = deps.provideWorkflowRuns
  if (!offer) return workflowPlugin
  return defineAgnesPlugin({
    inject: ['tools', 'hooks', 'projections', 'eventLog'],
    apply(plugin: Context) {
      const stop = workflowPlugin.apply(plugin)
      const withdraw = offer(workflowRunSource)
      return () => {
        withdraw()
        if (typeof stop === 'function') stop()
      }
    },
  })
}
