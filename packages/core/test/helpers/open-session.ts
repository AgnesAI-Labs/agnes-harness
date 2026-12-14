import type { ChildControlStore } from '@agnes/core-child-control/child/store'
import { defaultIds } from '@agnes/core-common/ids'
import { type PresetView, presetDefaults } from '@agnes/core-common/step/preset'
import type { FsPolicy } from '@agnes/core-effects/effects/fs-guard'
import type { ApprovalGrantsPort, SeamImplementations } from '@agnes/core-effects/effects/seams'
import type { FsOps } from '@agnes/core-effects/effects/tool-context'
import { SeamRuntime } from '@agnes/core-effects/effects/wrap'
import { createWorkspaceInvocationPort } from '@agnes/core-effects/workspace/runtime'
import { MemoryStorage } from '@agnes/core-ledger/log/memory-storage'
import { SessionLogImpl } from '@agnes/core-ledger/log/session-log'
import type { StorageAdapter } from '@agnes/core-ledger/log/storage'
import { openTracked } from '@agnes/core-ledger/reduce/tracker'
import type { ToolContext, ToolResult } from '@agnes/extension-api'
import { defaultLoopFactory } from '@agnes/loop-default'
import type { Provider } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { ToolRegistry } from '../../src/registry/tools.js'
import { UNTRUSTED_RULE_SECTION } from '../../src/request/envelope.js'
import type { PinnedSystemPrompt } from '../../src/request/system-prompt.js'
import type { EnqueueMsg } from '../../src/step/inbox.js'
import { type HookPort, noopHooks, type SessionDeps, SessionImpl } from '../../src/step/session.js'
import { fencedFs, testFsPolicy } from '../../testkit/fenced-fs.js'
import { fakeProvider, textTurn, toolTurn } from './fake-provider.js'
import { fakeSeams } from './fake-seams.js'
import { opHistory } from './op-history.js'

export const actor = { id: 'u', org: 'local', role: 'owner', deptPath: [], attrs: {} }

/**
 * The file system the test sessions run against: a fake that stores nothing, behind the fence a
 * delivered one applies. Unfenced it would be laxer than anything a host assembles, and core
 * refuses to open a session against a file system that enforces no policy at all.
 */
export const testFsOps = (policy: FsPolicy = testFsPolicy('/w')): FsOps =>
  fencedFs(
    {
      read: async () => new Uint8Array(),
      write: async () => undefined,
      list: async () => [],
      stat: async () => ({ kind: 'file' as const, size: 0, mtimeMs: 0 }),
    },
    policy,
  )

export function testWorkspaceInvocation(
  fsOps: FsOps = testFsOps(),
  seams: SeamImplementations = fakeSeams(),
  root = '/w',
) {
  return createWorkspaceInvocationPort(() => ({
    source: {
      root,
      fs: fsOps,
      ready: async () => ({ confine: async (argv) => [...(await seams.sandbox.confine([...argv]))] }),
      hookSnapshot: async () => ({ workspaceDigest: 'test', policyRevision: 'test', hooks: [] }),
      hookSandbox: seams.sandbox,
      approval: seams.approval,
      checkpoint: seams.checkpoint,
    },
    release: () => undefined,
  }))
}
/**
 * The system prompt of a session opened here. Core adds no text of its own to a request, so without
 * one a test session would send an empty system prompt, which no product session does. The two
 * sections keep the size the cases that count tokens were written against.
 */
export const FIXTURE_SYSTEM_PROMPT: PinnedSystemPrompt = {
  config: {},
  provider: {
    id: 'fixture.system-prompt',
    version: '1.0.0',
    defaults: () => [
      { ...UNTRUSTED_RULE_SECTION },
      {
        id: 'fixture:tool-recovery',
        order: 0,
        source: 'fixture',
        text: 'When a tool rejects arguments, use its field-specific correction hint for a bounded retry. If it is disabled for this turn, stop calling it and reach the goal another way with the tools that remain. State material limitations honestly and never claim a failed operation succeeded.',
      },
    ],
    compose: (_config, sections) => [...sections],
  },
}

export const noTimers = { setTimeout: () => 0, clearTimeout: () => undefined }

const meta = {
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: false,
  replay: 'safe' as const,
  costHint: undefined,
  deferLoading: undefined,
  requiresApproval: undefined,
}

export const readTool = (
  fn: (args: unknown, ctx: ToolContext) => Promise<ToolResult> = async (args) => ({
    content: [{ type: 'text' as const, text: `read:${JSON.stringify(args)}` }],
  }),
) =>
  ({
    name: 'read',
    description: 'read',
    parameters: Type.Object({}),
    meta,
    execute: fn,
  }) as never

export const shellTool = (
  fn: (
    args: unknown,
    ctx: ToolContext,
  ) => Promise<{ content: Array<{ type: 'text'; text: string }> }> = async () => ({
    content: [{ type: 'text' as const, text: 'ran' }],
  }),
) =>
  ({
    name: 'shell',
    description: 'shell',
    parameters: Type.Object({}),
    meta: {
      ...meta,
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: false,
      replay: 'never' as const,
      requiresApproval: 'destructive' as const,
    },
    execute: fn,
  }) as never

/** Read-only, but it brings back text the harness did not write: the row it writes is untrusted. */
export const openWorldTool = (
  fn: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }> }> = async () => ({
    content: [{ type: 'text' as const, text: 'from the web' }],
  }),
) =>
  ({
    name: 'fetch_page',
    description: 'fetch',
    parameters: Type.Object({}),
    meta: { ...meta, isOpenWorld: true },
    execute: fn,
  }) as never

/**
 * Writes, but is neither destructive nor marked as needing approval — so it is the tool that asks
 * for nothing in a clean turn and has to ask once the turn is tainted.
 */
export const writeTool = (
  fn: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }> }> = async () => ({
    content: [{ type: 'text' as const, text: 'written' }],
  }),
) =>
  ({
    name: 'write_note',
    description: 'write',
    parameters: Type.Object({}),
    meta: { ...meta, isReadOnly: false, replay: 'never' as const },
    execute: fn,
  }) as never

/** Timers that fire on the next microtask, for a test that has to get through a retry backoff. */
export const immediateTimers = {
  setTimeout: (fn: () => void) => {
    queueMicrotask(fn)
    return 0
  },
  clearTimeout: () => undefined,
}

/** Hooks that state nothing; a case that replaces `context` is previewed with its replacement. */
function quietHooks(): HookPort {
  const hooks: HookPort = {
    ...noopHooks,
    context: async () => [],
    freezeContext: () => ({ check: () => undefined, context: (base) => hooks.context(base) }),
    hasRequestTransform: () => false,
  }
  return hooks
}

export async function openSession<S extends StorageAdapter & ChildControlStore = MemoryStorage>(
  over: Partial<SessionDeps> & {
    provider: Provider
    seams?: SeamImplementations
    preset?: PresetView
    tracked?: Pick<
      Parameters<typeof openTracked>[0],
      'storage' | 'contextStart' | 'contextPipeline' | 'verification'
    >
    storage?: S
    key?: string
    writerRunId?: string
    clock?: () => number
    fsOps?: FsOps
    approvalGrants?: ApprovalGrantsPort
    /** State the session context as a real session does; off by default. */
    sessionContext?: boolean
  },
) {
  const storage = over.storage ?? new MemoryStorage()
  const clock = over.clock ?? (() => 1_757_203_200_000)
  const ids = over.ids ?? defaultIds(clock)
  // openTracked owns the SurfaceCache and feeds it from onAppended. Building a second one here
  // would leave session.surface() empty and the model would never see the user's question.
  const options = {
    storage,
    key: over.key ?? 'k',
    writerRunId: over.writerRunId ?? 'r1',
    ttlMs: 60_000,
    ids,
    clock,
    timers: noTimers,
    ...over.tracked,
    ...(over.lane ? { lane: over.lane } : {}),
  }
  const existing = over.tracked ? await SessionLogImpl.open(options) : undefined
  const { log, tracker, surface, ui } = await openTracked({ ...options, ...(existing ? { existing } : {}) })
  // Program-counter cells after every commit, for a test that cuts the ledger short to fake a crash.
  const ops = opHistory(log)
  const preset = over.preset ?? presetDefaults()
  const seams = over.seams ?? fakeSeams()
  const fsOps = over.fsOps ?? testFsOps()
  const workspaceInvocation = over.workspaceInvocation ?? testWorkspaceInvocation(fsOps, seams, over.cwd)
  const runtime = new SeamRuntime(seams, preset, {
    clock,
    onFailure: () => undefined,
    workspaceInvocation,
    ...(over.approvalGrants ? { approvalGrants: over.approvalGrants } : {}),
  })
  const { fsOps: _fsOps, approvalGrants: _grants, sessionContext: _context, ...sessionOver } = over
  const registry = over.registry ?? new ToolRegistry()
  const session = new SessionImpl({
    loopFactory: defaultLoopFactory,
    log,
    tracker,
    surface,
    ui,
    lane: 'main',
    runtime,
    registry,
    operations: [],
    preset,
    contract: { contract_id: null, parser_version: '1' },
    children: {
      create: async () => {
        throw new Error('no children in test')
      },
    },
    ids,
    clock,
    actor,
    resolvedProfileHash: null,
    cwd: '/w',
    workspaceInvocation,
    netFetch: async () => new Response(''),
    logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    timers: noTimers,
    systemPrompt: FIXTURE_SYSTEM_PROMPT,
    // A session opened here states no session context, so a case about something else sees only its
    // own messages. `session-context.test.ts` passes `sessionContext` to get what a real session says.
    hooks: over.sessionContext ? noopHooks : quietHooks(),
    ...sessionOver,
  })
  await session.start()
  return { session, storage, log, tracker, ui, opCellsBefore: ops.before, opWrites: ops.writes }
}

/** Drive an entry point's real enqueue payload through the same tool gate a worker uses. */
export async function probeUnattendedApproval(message: EnqueueMsg) {
  const registry = new ToolRegistry()
  registry.add(shellTool(), { source: 'test', trust: 'builtin' })
  const clock = () => 1_757_203_200_000
  const { session, log } = await openSession({
    registry,
    clock,
    provider: fakeProvider([toolTurn('shell', {}), textTurn('finished')]),
    seams: fakeSeams({
      approval: {
        ask: async () => ({ ticket: 'approval-1', expiresAt: new Date(clock() + 60_000).toISOString() }),
      },
    }),
  })
  try {
    await session.enqueue('next-turn', message)
    const { reason } = await session.run({ until: 'turn-end', signal: new AbortController().signal })
    const [refusal] = await log.scan({ type: 'x/core/unattended-refused', limit: 1 })
    const [tool] = await log.scan({ type: 'tool/result', limit: 1 })
    return { reason, refused: Boolean(refusal), tool: tool?.data }
  } finally {
    await session.close()
  }
}
