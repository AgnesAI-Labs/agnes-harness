import {
  assertChildAgentAllowed,
  CoreError,
  childAgentAllowlist,
  childFailureSuffix,
  externalChild,
  externalChildren,
  formatSpawnBudgetRefusal,
  IN_PROCESS_CHILD_PROVIDER_ID,
  pollWaitMetadata,
} from '@agnes/core'
import type {
  ChildAgentAllowlistConfig,
  ChildAgentListing,
  ChildAgentToolFilter,
  ChildStatus,
  ToolContext,
  ToolDef,
  ToolResult,
} from '@agnes/extension-api'
import { defineTool } from '@agnes/plugin-runtime'
import type { JsonValue } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import type { WorktreeFinishResult, WorktreeManager } from './worktree.js'

export type SubagentLimits = {
  maxDepth: number
  maxFanOut: number
  isolation: 'worktree' | 'shared'
}

type ChildRecord = {
  polls?: number
  running: boolean
  worktree?: string
  cleanup?: Promise<WorktreeFinishResult>
  adoptedPending?: boolean
}

type SessionState = {
  pending: number
  reconciling: number
  children: Map<string, ChildRecord>
}

export type SubagentRuntime = {
  readonly sessions: Map<string, SessionState>
}

export type SubagentDeps = {
  limits: SubagentLimits
  worktrees: WorktreeManager
  /** Supply one explicitly when multiple tool instances must share lifecycle accounting. */
  runtime?: SubagentRuntime
  /**
   * Session child models and providers. Omitted means unrestricted.
   * An empty list refuses that kind. This is extension config, not a preset field.
   */
  allowlist?: ChildAgentAllowlistConfig
  toolFilter?: ChildAgentToolFilter
}

const DEFAULT_CHILD_TOOL_FILTER: ChildAgentToolFilter = {
  deny: [
    'schedule_create',
    'schedule_delete',
    'schedule_list',
    'schedule_update',
    'present',
    'ui_guide',
    'ui_render',
    'ui_update',
    'ui_close',
    'ask_user_question',
  ],
}

const implicitRuntimes = new WeakMap<SubagentDeps, SubagentRuntime>()

export function createSubagentRuntime(): SubagentRuntime {
  return { sessions: new Map() }
}

function runtimeOf(deps: SubagentDeps): SubagentRuntime {
  let runtime = deps.runtime ?? implicitRuntimes.get(deps)
  if (!runtime) {
    runtime = createSubagentRuntime()
    implicitRuntimes.set(deps, runtime)
  }
  return runtime
}

export function resetSubagentRuntime(deps: SubagentDeps): void {
  runtimeOf(deps).sessions.clear()
  implicitRuntimes.delete(deps)
}

function stateOf(runtime: SubagentRuntime, sessionKey: string): SessionState {
  let state = runtime.sessions.get(sessionKey)
  if (!state) {
    state = { pending: 0, reconciling: 0, children: new Map() }
    runtime.sessions.set(sessionKey, state)
  }
  return state
}

function prune(runtime: SubagentRuntime, sessionKey: string, state: SessionState): void {
  if (
    runtime.sessions.get(sessionKey) === state &&
    state.pending === 0 &&
    state.reconciling === 0 &&
    state.children.size === 0
  )
    runtime.sessions.delete(sessionKey)
}

const ACTIVE_STATES = new Set(
  'creating ready running waiting_approval recovery_pending cancelling'.split(' '),
)
const ACTIVE_STATUSES = new Set(['starting', 'running', 'waiting_approval'])

function isActiveChild(item: { status: string; executionState?: string }): boolean {
  return item.executionState !== undefined
    ? ACTIVE_STATES.has(item.executionState)
    : ACTIVE_STATUSES.has(item.status)
}

function isStartingChild(item: { status: string; executionState?: string }): boolean {
  return item.executionState !== undefined
    ? item.executionState === 'creating' || item.executionState === 'ready'
    : item.status === 'starting'
}

async function reconcileActiveChildren(state: SessionState, ctx: ToolContext): Promise<void> {
  if (!ctx.subagent.list) return
  const candidates = [...state.children.entries()].filter(([, rec]) => rec.running)
  const candidateKeys = new Set(candidates.map(([key]) => key))
  const listed = await ctx.subagent.list().catch(() => undefined)
  if (!listed) return
  const byId = new Map(listed.map((child) => [child.id, child]))
  for (const [key, rec] of candidates) {
    if (state.children.get(key) !== rec || !rec.running) continue
    const item = byId.get(key)
    if (!item || !isActiveChild(item)) {
      rec.running = false
      state.children.delete(key)
    } else if (rec.adoptedPending && state.pending === 0) delete rec.adoptedPending
  }
  for (const item of listed) {
    if (
      item.providerId !== IN_PROCESS_CHILD_PROVIDER_ID ||
      !isActiveChild(item) ||
      candidateKeys.has(item.id) ||
      state.children.has(item.id)
    )
      continue
    const adoptedPending = state.pending > 0 && isStartingChild(item)
    state.children.set(item.id, adoptedPending ? { running: true, adoptedPending: true } : { running: true })
  }
}

function active(state: SessionState): number {
  let owned = 0
  let adoptedPending = 0
  for (const child of state.children.values()) {
    if (!child.running) continue
    if (child.adoptedPending) adoptedPending += 1
    else owned += 1
  }
  return owned + Math.max(state.pending, adoptedPending)
}

function fail(text: string): ToolResult {
  return { content: [{ type: 'text', text }], isError: true }
}

/** The model argument Core refused before creating a child, said so the model can pick another. */
function modelRefusal(error: unknown, ctx: ToolContext): ToolResult | undefined {
  if (!(error instanceof CoreError) || error.code !== 'E_MODEL_UNKNOWN') return undefined
  const { model, route, reason } = error.detail ?? {}
  const named = typeof model === 'string' ? ` "${model}"` : ''
  const listed = ctx.tools.availability?.('list_subagent_models').status === 'offered'
  const text =
    typeof reason === 'string' && typeof route === 'string'
      ? `Model${named} cannot run a child here: its route ${route} ${reason === 'no-credential' ? 'has no credentials' : `is excluded (${reason})`}.${listed ? ' Call list_subagent_models for the models that can.' : ''}`
      : `Unknown model${named} for a child.${listed ? ' Call list_subagent_models for the models that can run one.' : ''}`
  return { ...fail(text), details: { code: error.code } }
}

function dispatchFields(
  child: Pick<ChildStatus, 'dispatchSeq' | 'laneId' | 'toolUseId'>,
): Record<string, JsonValue> {
  return child.dispatchSeq !== undefined && child.laneId !== undefined && child.toolUseId !== undefined
    ? { dispatchSeq: child.dispatchSeq, laneId: child.laneId, toolUseId: child.toolUseId }
    : {}
}

/** Why a failed child ended, for `details`; nothing for any other outcome. */
function failureDetails(status: ChildStatus): Record<string, JsonValue> {
  if (status.status !== 'failed') return {}
  return {
    ...(status.error ? { error: status.error } : {}),
    ...(status.stopReason ? { stopReason: status.stopReason } : {}),
  }
}

function allowChild(ctx: ToolContext, model?: string): ToolResult | undefined {
  try {
    assertChildAgentAllowed(ctx.session.key, {
      providerId: IN_PROCESS_CHILD_PROVIDER_ID,
      ...(model ? { model } : {}),
    })
    return undefined
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error))
  }
}

function missedChild(error: unknown): boolean {
  return error instanceof CoreError && (error.code === 'E_UNSUPPORTED' || error.code === 'E_CHILD_NOT_FOUND')
}

export function controlFailure(error: unknown): ToolResult {
  if (error instanceof CoreError) {
    const hint =
      error.code === 'E_CHILD_NOT_FOUND' ? ' Call subagent_list to inspect valid childKey handles.' : ''
    const details = { ...error.detail, code: error.code }
    return { ...fail(`${error.message}${hint}`), details, structured: details }
  }
  throw error
}

function validLimit(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0
}

function assertDeps(deps: SubagentDeps): void {
  if (!validLimit(deps.limits.maxDepth)) throw new Error('subagent maxDepth must be a non-negative integer')
  if (!validLimit(deps.limits.maxFanOut)) throw new Error('subagent maxFanOut must be a non-negative integer')
  if (deps.limits.isolation !== 'worktree' && deps.limits.isolation !== 'shared')
    throw new Error('subagent isolation must be worktree or shared')
}

async function rollbackWorktree(
  deps: SubagentDeps,
  ctx: ToolContext,
  worktree: string | undefined,
): Promise<void> {
  if (!worktree) return
  try {
    await deps.worktrees.finish(ctx, 'spawn-failed', worktree)
  } catch {
    ctx.log.warn('subagent worktree rollback failed', { worktree })
  }
}

const forkParameters = Type.Object(
  {
    question: Type.String({ minLength: 1 }),
    model: Type.Optional(Type.String({ minLength: 1 })),
    isolation: Type.Optional(Type.Union([Type.Literal('worktree'), Type.Literal('shared')])),
    budget: Type.Optional(Type.Integer({ minimum: 1 })),
    toolFilter: Type.Optional(
      Type.Object(
        {
          allow: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          deny: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

const forkDefinition: ToolDef<typeof forkParameters> = {
  name: 'subagent_fork',
  description:
    'Fork parent context into a background child. Results arrive by notice; end your turn instead of polling. Isolation defaults to worktree, or shared in non-git folders; explicit worktree fails if unavailable.',
  parameters: forkParameters,
  meta: {
    isReadOnly: false,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: true,
    replay: 'never',

    deferLoading: 'auto' as const,
    requiresApproval: 'never',
  },
  async execute(args, ctx) {
    if (args.question.length === 0) return fail('question must not be empty')
    const refused = allowChild(ctx, args.model)
    if (refused) return refused
    return subagentSpawnTool(standaloneForkDeps, true).execute({ ...args, task: args.question }, ctx)
  },
}

// Preserve the standalone tool's shared-cwd default. Official assembly supplies resolved
// isolation and worktree preparation through subagentForkToolWithDeps.
const standaloneForkDeps: SubagentDeps = {
  limits: { maxDepth: 1, maxFanOut: 16, isolation: 'shared' },
  worktrees: {
    async create() {
      throw new Error('worktree isolation requires the assembled subagent extension')
    },
    async finish() {
      throw new Error('standalone fork owns no worktrees')
    },
  },
}
export const subagentForkTool = defineTool(forkDefinition)

export function subagentForkToolWithDeps(deps: SubagentDeps): ToolDef<typeof forkParameters> {
  return defineTool({
    ...forkDefinition,
    execute: (args, ctx) => subagentSpawnTool(deps, true).execute({ ...args, task: args.question }, ctx),
  })
}

const spawnParameters = Type.Object(
  {
    task: Type.String({ minLength: 1 }),
    wait: Type.Optional(Type.Boolean()),
    role: Type.Optional(Type.String({ minLength: 1, maxLength: 384 })),
    model: Type.Optional(Type.String({ minLength: 1 })),
    isolation: Type.Optional(Type.Union([Type.Literal('worktree'), Type.Literal('shared')])),
    budget: Type.Optional(Type.Integer({ minimum: 1 })),
    toolFilter: Type.Optional(
      Type.Object(
        {
          allow: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          deny: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)

export function subagentSpawnTool(deps: SubagentDeps, fork = false): ToolDef<typeof spawnParameters> {
  assertDeps(deps)
  const definition: ToolDef<typeof spawnParameters> = {
    name: 'subagent_spawn',
    description:
      'Delegate a task to a continuable child. Only use role for a declared role by exact ref; otherwise omit it. Isolation defaults to worktree (roles: shared), with shared fallback in non-git folders; explicit worktree fails if unavailable. Use wait: true for findings now; otherwise results arrive by notice. Keep handles out of user replies.',
    parameters: spawnParameters,
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: true,
      replay: 'never',

      deferLoading: 'auto' as const,
      requiresApproval: 'never',
    },
    async execute(args, ctx) {
      if (args.task.length === 0) return fail('task must not be empty')
      if (args.role && (fork || args.model !== undefined))
        return fail('role cannot be combined with fork or model')
      if (args.budget !== undefined && (!Number.isSafeInteger(args.budget) || args.budget < 1))
        return fail('budget must be a positive integer')
      const refused = allowChild(ctx, args.model)
      if (refused) return refused
      if (ctx.session.generationDepth + 1 > deps.limits.maxDepth)
        return fail(`depth limit ${deps.limits.maxDepth} reached`)

      const runtime = runtimeOf(deps)
      const sessionKey = ctx.session.key
      const initialState = stateOf(runtime, sessionKey)
      initialState.reconciling += 1
      try {
        await reconcileActiveChildren(initialState, ctx)
      } finally {
        initialState.reconciling -= 1
        prune(runtime, sessionKey, initialState)
      }
      const state = stateOf(runtime, sessionKey)
      if (active(state) >= deps.limits.maxFanOut) {
        const activeCount = active(state)
        const activeChildKeys = [...state.children.entries()]
          .filter(([, rec]) => rec.running)
          .map(([key]) => key)
        prune(runtime, sessionKey, state)
        const details = {
          code: 'E_CHILD_LIMIT',
          limit: deps.limits.maxFanOut,
          active: activeCount,
          activeChildKeys,
        }
        return {
          ...fail(
            `fan-out limit ${deps.limits.maxFanOut} reached (${activeCount} active). Collect or wait for an active child with subagent_collect, or pause/cancel one, before spawning the next batch.`,
          ),
          details,
          structured: details,
        }
      }

      // Reserve one slot before workspace preparation, then promote pending -> running synchronously.
      state.pending += 1
      let pendingHeld = true
      let worktree: string | undefined
      let childKey: string | undefined
      let sharedNonGit = false
      let spawned: Awaited<ReturnType<ToolContext['subagent']['spawn']>>
      let committedRecord: ChildRecord | undefined
      try {
        const requested = args.isolation ?? (args.role ? 'shared' : deps.limits.isolation)
        if (requested === 'worktree' && !deps.worktrees.bind)
          return fail('worktree isolation requires a manager that binds the child working directory')
        if (requested === 'worktree') {
          const created = await deps.worktrees.create(ctx)
          if ('skipped' in created) {
            if (created.skipped !== 'not-git' || args.isolation !== undefined)
              return fail(
                `worktree creation failed: ${created.skipped}; request isolation: shared explicitly to share cwd`,
              )
            sharedNonGit = true
          } else worktree = created.path
        }
        const options = {
          ...(args.role === undefined ? {} : { role: args.role }),
          ...(args.model === undefined ? {} : { model: args.model }),
          ...(args.budget === undefined ? {} : { budget: args.budget }),
          isolation: worktree ? ('worktree' as const) : ('shared' as const),
          resident: true,
          ...(fork ? { fork: true } : {}),
          toolFilter: narrowFilter(narrowFilter(DEFAULT_CHILD_TOOL_FILTER, deps.toolFilter), args.toolFilter),
          ...(worktree ? { start: false as const } : {}),
        }
        spawned = await ctx.subagent.spawn(args.task, options)
        childKey = spawned.childKey
        const existing = childKey.length > 0 ? state.children.get(childKey) : undefined
        if (childKey.length === 0 || (existing && !existing.adoptedPending)) {
          await ctx.subagent.cancel(childKey)
          await rollbackWorktree(deps, ctx, worktree)
          return fail('subagent backend returned an invalid or duplicate child key')
        }
        committedRecord = { running: true, ...(worktree ? { worktree } : {}) }
        state.children.set(childKey, committedRecord)
        state.pending -= 1
        pendingHeld = false
        if (worktree) {
          await deps.worktrees.bind?.(childKey, worktree)
          await ctx.subagent.resume(childKey)
        }
      } catch (error) {
        try {
          if (childKey) await ctx.subagent.cancel(childKey)
          await rollbackWorktree(deps, ctx, worktree)
        } finally {
          if (committedRecord && childKey && state.children.get(childKey) === committedRecord) {
            committedRecord.running = false
            state.children.delete(childKey)
          }
        }
        // Core's admission limit refuses creation; failures after a child handle remain uncertain.
        const budget = !childKey && formatSpawnBudgetRefusal(error)
        if (budget) return budget
        if (!childKey && error instanceof CoreError && error.code === 'E_CHILD_LIMIT') {
          const hint = error.message.includes('fan-out limit')
            ? ' Collect or wait for an active child with subagent_collect, or pause/cancel one, before spawning the next batch.'
            : ''
          const { limit, active, activeChildKeys } = error.detail ?? {}
          const details = {
            code: error.code,
            ...(typeof limit === 'number' ? { limit } : {}),
            ...(typeof active === 'number' ? { active } : {}),
            ...(Array.isArray(activeChildKeys)
              ? { activeChildKeys: activeChildKeys.filter((key): key is string => typeof key === 'string') }
              : {}),
          }
          return { ...fail(`${error.message}${hint}`), details, structured: details }
        }
        // Core refuses an unusable model before it creates anything.
        const refusedModel = childKey ? undefined : modelRefusal(error, ctx)
        if (refusedModel) return refusedModel
        if (args.role && error instanceof Error) return fail(error.message)
        throw error
      } finally {
        if (pendingHeld) state.pending -= 1
        prune(runtime, sessionKey, state)
      }

      // Strict post-commit boundary: wait/collect/ACK errors never cancel the child or roll back its worktree.
      let collected: ChildStatus | undefined
      if (args.wait) {
        try {
          collected = await ctx.subagent.collect(spawned.childKey, { wait: true })
          if (collected.childKey !== spawned.childKey)
            throw new Error('subagent backend returned a mismatched child key')
        } catch (error) {
          const readError = error instanceof Error ? error.message : String(error)
          const details: Record<string, JsonValue> = {
            childKey: spawned.childKey,
            code: error instanceof CoreError ? error.code : 'E_STORAGE_FAULT',
            retryable: true,
            readError,
            isolation: worktree ? 'worktree' : 'shared',
            ...(worktree ? { worktree } : {}),
          }
          return {
            ...fail(
              `Delegated task ${spawned.childKey} was created, but reading its result failed (${readError}). Retry with subagent_collect.`,
            ),
            details,
            structured: details,
          }
        }
      }
      if (collected && !isActiveChild(collected)) {
        if (committedRecord) committedRecord.running = false
        if (state.children.get(spawned.childKey) === committedRecord) state.children.delete(spawned.childKey)
        prune(runtime, sessionKey, state)
      }
      const details: Record<string, JsonValue> = {
        childKey: spawned.childKey,
        ...dispatchFields(spawned),
        ...(spawned.role
          ? {
              role: spawned.role,
              task: args.task,
              status: collected?.status === 'idle' ? 'completed' : (collected?.status ?? 'running'),
            }
          : {}),
        isolation: worktree ? 'worktree' : 'shared',
      }
      if (worktree) details.worktree = worktree
      if (collected) Object.assign(details, failureDetails(collected))
      const followUp =
        ctx.tools.availability?.('subagent_list').status === 'offered'
          ? 'Use subagent_list for the handle if follow-up is needed'
          : 'Keep the task reference for follow-up'
      return {
        content: [
          {
            type: 'text',
            text:
              (sharedNonGit ? 'Child ran in the shared folder because it is not a git repository.\n' : '') +
              (collected
                ? `Delegated task ${collected.status}${collected.status === 'failed' ? childFailureSuffix(collected) : ''}.\n${collected.text ?? 'No findings returned.'}`
                : `Task delegated in the background. A completion notice will carry the findings. ${followUp}; do not repeat internal handles to the user.`),
          },
        ],
        details,
        structured: details,
        ...(collected?.status === 'failed' ? { isError: true } : {}),
      }
    },
  }
  return defineTool(definition)
}

function narrowFilter(parent?: ChildAgentToolFilter, child?: ChildAgentToolFilter): ChildAgentToolFilter {
  const allow =
    parent?.allow === undefined
      ? child?.allow
      : child?.allow === undefined
        ? parent.allow
        : parent.allow.filter((name) => child.allow?.includes(name))
  return {
    ...(allow === undefined ? {} : { allow }),
    deny: [...new Set([...(parent?.deny ?? []), ...(child?.deny ?? [])])],
  }
}

export const listSubagentModelsTool = defineTool({
  name: 'list_subagent_models',
  description: 'List models this parent may select for in-process children.',
  parameters: Type.Object({}, { additionalProperties: false }),
  meta: {
    isReadOnly: true,
    isDestructive: false,
    isConcurrencySafe: true,
    isOpenWorld: false,
    replay: 'safe',
    requiresApproval: 'never',

    deferLoading: 'auto' as const,
  },
  async execute(_args, ctx) {
    const allow = childAgentAllowlist(ctx.session.key)
    const models =
      allow?.providers && !allow.providers.includes(IN_PROCESS_CHILD_PROVIDER_ID)
        ? []
        : ((await ctx.subagent.models?.()) ?? []).filter(
            (model) =>
              allow?.models === undefined ||
              allow.models.includes(model.selector) ||
              allow.models.includes(model.id),
          )
    return { content: [{ type: 'text', text: JSON.stringify(models) }], details: { models } }
  },
})

const collectParameters = Type.Object(
  {
    childKey: Type.String({ minLength: 1 }),
    wait: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
)

export function subagentCollectTool(deps: SubagentDeps): ToolDef<typeof collectParameters> {
  assertDeps(deps)
  const definition: ToolDef<typeof collectParameters> = {
    name: 'subagent_collect',
    description:
      'Read the current or terminal result of a spawned child on demand. Do not poll: when a child finishes its turn or ends, the platform delivers a child-completed notice to this session.',
    parameters: collectParameters,
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',

      deferLoading: 'auto' as const,
      requiresApproval: 'never',
    },
    async execute(args, ctx) {
      if (args.childKey.length === 0) return fail('childKey must not be empty')
      let result: ChildStatus
      try {
        result = await ctx.subagent.collect(args.childKey, { wait: args.wait ?? true })
      } catch (error) {
        const ext = missedChild(error) ? externalChild(ctx.session.key, args.childKey)?.listing : undefined
        if (!ext) return controlFailure(error)
        const status = ext.status === 'starting' ? 'running' : ext.status
        result = { childKey: ext.id, status, ...(ext.text ? { text: ext.text } : {}) }
      }
      if (result.childKey !== args.childKey) return fail('subagent backend returned a mismatched child key')

      const runtime = runtimeOf(deps)
      const state = runtime.sessions.get(ctx.session.key)
      const record = state?.children.get(args.childKey)
      const details: Record<string, JsonValue> = {
        childKey: result.childKey,
        ...dispatchFields(result),
        status: result.status,
        ...failureDetails(result),
        ...(result.completionId === undefined ? {} : { completionId: result.completionId }),
        ...(result.completionSeq === undefined ? {} : { completionSeq: result.completionSeq }),
        ...(result.credits === undefined ? {} : { credits: result.credits }),
        ...(result.waitTimedOut ? { waitTimedOut: true } : {}),
      }

      if (result.status === 'running' && args.wait === false) {
        const polls = record?.polls ?? 0
        Object.assign(details, pollWaitMetadata(polls))
        if (record) record.polls = polls + 1
      } else if (record) delete record.polls

      if (!isActiveChild(result) && record) {
        record.running = false
        if (state?.children.get(args.childKey) === record) state.children.delete(args.childKey)
        if (state) prune(runtime, ctx.session.key, state)
      }

      // A failed or cancelled child says so ahead of anything it wrote; other results are the text.
      const reason = result.status === 'failed' ? childFailureSuffix(result) : ''
      const status = `child ${args.childKey}: ${result.status}${reason}${reason ? '.' : ''}`
      const prefix = result.status === 'failed' || result.status === 'cancelled'
      const text = prefix ? [status, result.text].filter(Boolean).join('\n') : (result.text ?? status)
      return {
        content: [{ type: 'text', text }],
        details,
        structured: details,
        ...(result.status === 'failed' ? { isError: true } : {}),
      }
    },
  }
  return defineTool(definition)
}

const cancelParameters = Type.Object(
  { childKey: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
)

export function subagentCancelTool(deps: SubagentDeps): ToolDef<typeof cancelParameters> {
  assertDeps(deps)
  const definition: ToolDef<typeof cancelParameters> = {
    name: 'subagent_cancel',
    description: 'Cancel a spawned child and its subtree. Idempotent; collect confirms the terminal state.',
    parameters: cancelParameters,
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'never',

      deferLoading: 'auto' as const,
      requiresApproval: 'never',
    },
    async execute(args, ctx) {
      if (args.childKey.length === 0) return fail('childKey must not be empty')
      try {
        const result = await ctx.subagent.cancel(args.childKey)
        const cancelling = result.executionState === 'cancelling' || result.status === 'running'
        const text = cancelling
          ? `cancelling ${result.childKey}: stop not yet confirmed; child remains cancelling`
          : `cancelled ${result.childKey}: ${result.status}`
        return {
          content: [{ type: 'text', text }],
          details: {
            childKey: result.childKey,
            status: result.status,
            ...(result.executionState ? { executionState: result.executionState } : {}),
          },
        }
      } catch (error) {
        return controlFailure(error)
      }
    },
  }
  return defineTool(definition)
}

const childKeyParameters = Type.Object(
  { childKey: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
)

const controlMeta = {
  isReadOnly: false,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'never' as const,

  deferLoading: 'auto' as const,
  requiresApproval: 'never' as const,
}

function listedChildren(
  local: readonly ChildAgentListing[],
  external: readonly ChildAgentListing[],
): ChildAgentListing[] {
  const seen = new Set(local.map((child) => child.id))
  return [...local, ...external.filter((child) => !seen.has(child.id))]
}

export const subagentListTool = defineTool({
  name: 'subagent_list',
  description:
    'List child agents and available application roles for this session. Continuable children accept follow-up messages.',
  parameters: Type.Object({}, { additionalProperties: false }),
  meta: { ...controlMeta, isReadOnly: true, replay: 'safe' },
  async execute(_args, ctx) {
    const roles = (await ctx.subagent.roles?.()) ?? []
    const local = (await ctx.subagent.list?.()) ?? []
    const external = externalChildren(ctx.session.key).map((child) => child.listing)
    const children = listedChildren(local, external)
    const listed =
      children.length === 0
        ? 'no child agents'
        : children
            .map(
              (child) =>
                `${child.id} ${child.status}${child.continuable ? ' continuable' : ''}${child.label ? ` — ${child.label}` : ''}`,
            )
            .join('\n')
    const available = roles.map(
      (role) =>
        `${role.ref}: ${[role.title.en, role.title['zh-CN']].filter(Boolean).join(' / ').slice(0, 100)}. ${role.description?.en.slice(0, 160) ?? ''}`,
    )
    const text = available.length
      ? `${listed}\nAvailable application roles:\n${available.join('\n')}`
      : listed
    return {
      content: [{ type: 'text', text }],
      details: {
        roles: roles.map((role) => ({ ...role })),
        children: children.map((child) => ({
          id: child.id,
          providerId: child.providerId,
          status: child.status,
          continuable: child.continuable,
          ...(child.label === undefined ? {} : { label: child.label }),
          ...(child.text === undefined ? {} : { text: child.text }),
        })),
      },
    }
  },
})

const sendParameters = Type.Object(
  {
    childKey: Type.String({ minLength: 1 }),
    text: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false },
)

async function deliverMessage(
  ctx: ToolContext,
  childKey: string,
  text: string,
): Promise<{ messageId: string }> {
  ctx.signal.throwIfAborted()
  let localError: unknown
  if (ctx.subagent.sendMessage) {
    try {
      return await ctx.subagent.sendMessage(childKey, text, ctx.signal)
    } catch (error) {
      if (!missedChild(error)) throw error
      localError = error
    }
  }
  const external = externalChild(ctx.session.key, childKey)
  if (!external) {
    if (localError instanceof CoreError && localError.code === 'E_UNSUPPORTED') throw localError
    throw new CoreError('E_CHILD_NOT_FOUND', `unknown child ${childKey}`, { childKey })
  }
  if (!external.sendMessage)
    throw new CoreError('E_UNSUPPORTED', `child ${childKey} is not continuable`, { childKey })
  return external.sendMessage(text, ctx.signal)
}

export const subagentSendMessageTool = defineTool({
  name: 'subagent_send_message',
  description: 'Deliver a follow-up to a continuable child. Returns when the message is accepted.',
  parameters: sendParameters,
  meta: controlMeta,
  async execute(args, ctx) {
    if (args.childKey.length === 0) return fail('childKey must not be empty')
    if (args.text.length === 0) return fail('text must not be empty')
    try {
      const sent = await deliverMessage(ctx, args.childKey, args.text)
      return {
        content: [{ type: 'text', text: `sent ${sent.messageId} to ${args.childKey}` }],
        details: { childKey: args.childKey, messageId: sent.messageId },
      }
    } catch (error) {
      return controlFailure(error)
    }
  },
})

async function interruptChild(ctx: ToolContext, childKey: string): Promise<{ accepted: boolean }> {
  let localError: unknown
  if (ctx.subagent.interrupt) {
    try {
      return await ctx.subagent.interrupt(childKey)
    } catch (error) {
      if (!missedChild(error)) throw error
      localError = error
    }
  }
  const external = externalChild(ctx.session.key, childKey)
  if (!external) {
    if (localError instanceof CoreError && localError.code === 'E_UNSUPPORTED') throw localError
    throw new CoreError('E_CHILD_NOT_FOUND', `unknown child ${childKey}`, { childKey })
  }
  if (!external.interrupt) return { accepted: false }
  return external.interrupt()
}

export const subagentInterruptTool = defineTool({
  name: 'subagent_interrupt',
  description: 'Stop the current turn of a continuable child and leave the child open.',
  parameters: childKeyParameters,
  meta: controlMeta,
  async execute(args, ctx) {
    if (args.childKey.length === 0) return fail('childKey must not be empty')
    try {
      const result = await interruptChild(ctx, args.childKey)
      return {
        content: [
          { type: 'text', text: result.accepted ? `interrupted ${args.childKey}` : `idle ${args.childKey}` },
        ],
        details: { childKey: args.childKey, accepted: result.accepted },
      }
    } catch (error) {
      return controlFailure(error)
    }
  },
})
