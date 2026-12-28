import { createWorkspaceInvocationPort, type FsOps, type WorkspaceInvocationSource } from '@agnes/core'
import { withPhase } from '@agnes/core-common/step/op-state'
import { presetDefaults, readPreset } from '@agnes/core-common/step/preset'
import { defaultToolPolicy, type ToolContext, type ToolDef, type ToolPolicyInput } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { describe, expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { fakeProvider, type Script, sent, toolTurn, usage } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, openWorldTool, readTool, shellTool, writeTool } from './helpers/open-session.js'
import { reviewedAction } from './helpers/reviewed-action.js'

/**
 * Mirrors the real subagent_collect tool's declared meta (packages/base/extensions/subagent/src/tools.ts):
 * a write that is also destructive, but requiresApproval:'never' — the taint-vs-declaration
 * interaction this exemption is about only shows up when a tool both writes and declares 'never'.
 */
const subagentCollectTool = (): ToolDef =>
  ({
    name: 'subagent_collect',
    description: 'collect',
    parameters: Type.Object({}),
    meta: {
      isReadOnly: false,
      isDestructive: true,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'never' as const,
      costHint: undefined,
      deferLoading: undefined,
      requiresApproval: 'never' as const,
    },
    execute: async () => ({ content: [{ type: 'text' as const, text: 'collected' }] }),
  }) as never

/** A write that only publishes display state. The name is not what the policy consults. */
const uiSurfaceTool = (name: string): ToolDef =>
  ({
    name,
    description: name,
    parameters: Type.Object({}),
    meta: {
      isReadOnly: false,
      isDestructive: false,
      isPresentational: true,
      isConcurrencySafe: false,
      isOpenWorld: false,
      replay: 'idempotent' as const,
      costHint: undefined,
      deferLoading: undefined,
      requiresApproval: 'never' as const,
    },
    execute: async () => ({ content: [{ type: 'text' as const, text: 'surface' }] }),
  }) as never

async function atTools(scripts: Script[], registry: ToolRegistry, seams = fakeSeams()) {
  const s = await openSession({ provider: fakeProvider(scripts), registry, seams })
  await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
  await s.session.acceptInput()
  await s.session.runInference()
  return s
}

function replaceSnapshotMeta(
  session: Awaited<ReturnType<typeof atTools>>['session'],
  name: string,
  patch: Partial<ToolDef['meta']>,
): void {
  const turn = session.turn
  if (!turn) throw new Error('missing turn')
  const registered = turn.snapshot.byName.get(name)
  if (!registered) throw new Error(`missing ${name}`)
  const byName = new Map(turn.snapshot.byName)
  byName.set(name, { ...registered, meta: { ...registered.meta, ...patch } })
  session.turn = { ...turn, snapshot: { ...turn.snapshot, byName } }
}
const withTool = (t: unknown) => {
  const r = new ToolRegistry()
  r.add(t as never, { source: 's', trust: 'builtin' })
  return r
}

describe('tools phase', () => {
  it('holds one live workspace invocation after admission around every real tool capability', async () => {
    const events: string[] = []
    let finishHeldRead!: () => void
    let heldReadStarted!: () => void
    const heldStarted = new Promise<void>((resolve) => {
      heldReadStarted = resolve
    })
    const heldRead = new Promise<Uint8Array>((resolve) => {
      finishHeldRead = () => resolve(new Uint8Array([9]))
    })
    const workspaceFs: FsOps = {
      read: async (path) => {
        events.push(`fs.read:${path}`)
        if (path === 'held') {
          heldReadStarted()
          return heldRead
        }
        return new Uint8Array([1])
      },
      write: async (path) => {
        events.push(`fs.write:${path}`)
      },
      list: async (path) => {
        events.push(`fs.list:${path}`)
        return []
      },
      stat: async (path) => {
        events.push(`fs.stat:${path}`)
        return { kind: 'file', size: 0, mtimeMs: 0 }
      },
    }
    const seams = fakeSeams()
    const source: WorkspaceInvocationSource = {
      root: '/w',
      fs: workspaceFs,
      ready: async () => ({
        confine: async (argv) => {
          events.push('sandbox.confine')
          return ['confined', ...argv]
        },
      }),
      hookSnapshot: async () => ({ workspaceDigest: 'digest', policyRevision: 'policy', hooks: [] }),
      hookSandbox: {
        enforcement: () => ({ level: 'full', scope: ['process'] }),
        exec: async () => {
          events.push('sandbox.exec')
          return { code: 0, stdout: '', stderr: '', truncated: false }
        },
      },
      approval: seams.approval,
      checkpoint: {
        snapshot: async () => {
          events.push('checkpoint.snapshot')
          return { id: 'checkpoint' }
        },
        rewind: async () => undefined,
        list: async () => [],
      },
    }
    let liveInvocations = 0
    const release = () => {
      liveInvocations--
      events.push('release')
    }
    const workspaceInvocation = createWorkspaceInvocationPort(() => {
      liveInvocations++
      events.push('acquire')
      return { source, release }
    })
    const fallbackFs: FsOps = {
      read: vi.fn(async () => {
        throw new Error('raw fs read bypass')
      }),
      write: vi.fn(async () => {
        throw new Error('raw fs write bypass')
      }),
      list: vi.fn(async () => {
        throw new Error('raw fs list bypass')
      }),
      stat: vi.fn(async () => {
        throw new Error('raw fs stat bypass')
      }),
    }
    let delayedFiles: ToolContext['sessionFiles']
    const tool = {
      name: 'workspace_probe',
      description: 'workspace probe',
      parameters: Type.Object({}),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        costHint: undefined,
        deferLoading: undefined,
        requiresApproval: undefined,
      },
      execute: async (_args: unknown, ctx: ToolContext) => {
        delayedFiles = ctx.sessionFiles
        events.push('tool.context')
        await Promise.all([
          ctx.fs.read('read'),
          ctx.fs.write('write', 'data'),
          ctx.fs.list('list'),
          ctx.fs.stat('stat'),
          ctx.exec(['echo']),
          ctx.sandbox.confine(['echo']),
        ])
        void ctx.fs.read('held')
        events.push('tool.return')
        return { content: [{ type: 'text' as const, text: 'ok' }] }
      },
    } as unknown as ToolDef
    const registry = withTool(tool)
    const opened = await openSession({
      provider: fakeProvider([toolTurn('workspace_probe', {})]),
      registry,
      seams,
      workspaceInvocation,
      fsOps: fallbackFs,
    })
    await opened.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await opened.session.acceptInput()
    await opened.session.runInference()

    let settled = false
    const running = opened.session.runToolsPhase().finally(() => {
      settled = true
    })
    await heldStarted
    await Promise.resolve()
    expect(liveInvocations).toBe(1)
    expect(events.lastIndexOf('acquire')).toBeLessThan(events.indexOf('tool.context'))
    expect(events).toEqual(
      expect.arrayContaining([
        'fs.read:read',
        'fs.write:write',
        'fs.list:list',
        'fs.stat:stat',
        'checkpoint.snapshot',
        'sandbox.exec',
        'sandbox.confine',
        'tool.return',
        'fs.read:held',
      ]),
    )
    expect(settled).toBe(false)
    for (const operation of Object.values(fallbackFs)) expect(operation).not.toHaveBeenCalled()

    finishHeldRead()
    await expect(running).resolves.toEqual({ phase: 'checkpoint' })
    expect(liveInvocations).toBe(0)
    expect(events.at(-1)).toBe('release')
    await expect(delayedFiles!.read('read', { limit: 8 })).resolves.toEqual(new Uint8Array([1]))
    expect(liveInvocations).toBe(0)
  })

  it('does not open a workspace invocation for a native action', async () => {
    const seams = fakeSeams()
    let liveInvocations = 0
    const workspaceInvocation = createWorkspaceInvocationPort(() => {
      liveInvocations++
      return {
        source: {
          root: '/w',
          fs: {
            read: async () => new Uint8Array(),
            write: async () => undefined,
            list: async () => [],
            stat: async () => ({ kind: 'file' as const, size: 0, mtimeMs: 0 }),
          },
          ready: async () => ({ confine: async (argv) => argv }),
          hookSnapshot: async () => ({ workspaceDigest: 'digest', policyRevision: 'policy', hooks: [] }),
          hookSandbox: seams.sandbox,
          approval: seams.approval,
          checkpoint: seams.checkpoint,
        },
        release: () => {
          liveInvocations--
        },
      }
    })
    let cached!: ToolContext
    const tool = {
      name: 'computer_use',
      description: 'computer',
      parameters: Type.Object({}),
      meta: {
        requiresImageInput: true,
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
        costHint: undefined,
        deferLoading: undefined,
        requiresApproval: 'never',
      },
      execute: async (_args: unknown, ctx: ToolContext) => {
        cached = ctx
        await Promise.all([ctx.fs.stat('.'), ctx.exec(['echo']), ctx.sandbox.confine(['echo'])])
        return { content: [{ type: 'text' as const, text: 'ok' }] }
      },
    } as unknown as ToolDef
    const registry = new ToolRegistry()
    registry.add(tool, reviewedAction())
    const opened = await openSession({
      provider: {
        ...fakeProvider([toolTurn('computer_use', {})]),
        models: () => [
          {
            id: 'primary',
            name: 'primary',
            api: 'openai-completions',
            route: 'default',
            baseUrl: 'https://example.invalid/v1',
            reasoning: false,
            input: ['text', 'image'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 128,
            toolCallFormats: ['native'],
            thinkingReplay: 'native',
            contract_id: null,
            slot: 'primary',
          },
        ],
      },
      registry,
      seams,
      workspaceInvocation,
      hostToolDispatch: { dispatch: async (input) => ({ phase: 'responded', result: await input.invoke() }) },
    })
    await opened.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await opened.session.acceptInput()
    await opened.session.runInference()
    await expect(opened.session.runToolsPhase()).resolves.toEqual({ phase: 'checkpoint' })
    expect(liveInvocations).toBe(0)
    await expect(cached.fs.stat('.')).rejects.toThrow('E_WORKSPACE_CLOSED')
    await expect(cached.exec(['echo'])).rejects.toThrow('E_WORKSPACE_CLOSED')
    await expect(cached.sandbox.confine(['echo'])).rejects.toThrow('E_WORKSPACE_CLOSED')
  })

  it('executes a read-only call with three-entry effect accounting and closes the step', async () => {
    const { session, log } = await atTools([toolTurn('read', { path: 'a' })], withTool(readTool()))
    expect(await session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    const types = (await log.scan({ fromSeq: 1, limit: 100 })).map((e) => e.type)
    const i = types.indexOf('tool/call')
    // Approved and dispatched commit with the intent, so neither leaves an op-mark of its own; every
    // commit carries the counter as a cell beside its rows.
    expect(types.slice(i + 3)).toEqual([
      'effect/intent',
      'x/core/tool-dispatch',
      'tool/result',
      'effect/settled',
      'verifier/signal',
      'verifier/signal',
      'step/end',
    ])
    const res = (await log.scan({ type: 'tool/result', limit: 5 }))[0]
    expect(res?.data).toMatchObject({
      isError: false,
      enforcement: { level: 'full' },
      authz: { decisionId: 'n/a' },
    })
    expect((res?.data as { content: Array<{ text: string }> } | undefined)?.content[0]?.text).toBe(
      'read:{"path":"a"}',
    )
    // The result names the call it answers, so a rebuild can pair them.
    expect(res?.sourceEventSeqs).toEqual([(await log.scan({ type: 'tool/call', limit: 5 }))[0]?.seq])
    expect(res?.trust).toBe('trusted')
    expect(session.op()).toMatchObject({
      step: 1,
      phase: { kind: 'checkpoint', continuation: 'need_assistant' },
    })
    expect(session.pendingEffects()).toEqual([])
    // No approval was needed for a read-only, non-destructive tool.
    expect(await log.scan({ type: 'approval/asked', limit: 5 })).toHaveLength(0)
  })

  it('asks approval for a destructive tool; a rejection yields an error result and no effect', async () => {
    const ok = await atTools([toolTurn('shell', { command: 'rm' })], withTool(shellTool()))
    await ok.session.runToolsPhase()
    const asked = await ok.session.decisions.list()
    expect(asked).toHaveLength(1)
    expect(asked[0]?.request.spec.purpose).toBe('tool.permission')
    // The human header is separate from the complete authorization subject.
    expect(asked[0]?.request.spec.prompt).toBe('Run command — The tool declares an action requiring approval')
    expect(asked[0]?.result).toMatchObject({ reason: 'answered', response: { option: 'allowed-once' } })
    const no = await atTools(
      [toolTurn('shell', { command: 'rm' })],
      withTool(shellTool()),
      fakeSeams({
        approval: { ask: async () => ({ verdict: 'rejected', answeredBy: actor }) },
      }),
    )
    await no.session.runToolsPhase()
    // Only the inference's intent: a refused call never becomes an effect, so there is nothing to settle.
    expect(await no.log.scan({ type: 'effect/intent', limit: 10 })).toHaveLength(1)
    expect((await no.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      code: 'APPROVAL_REJECTED',
      isError: true,
    })
  })

  it.each(['deadline', 'no-approver', 'stopped', 'policy_denied', 'invalid-answer'] as const)(
    'keeps an undelivered %s request pending without fabricating a human refusal',
    async (reason) => {
      const t = await atTools(
        [toolTurn('shell', { command: 'rm' })],
        withTool(shellTool()),
        fakeSeams({ approval: { ask: async () => ({ verdict: 'unavailable', reason }) } }),
      )
      expect(await t.session.runToolsPhase()).toMatchObject({ reason: 'parked' })
      expect((await t.session.decisions.list())[0]?.result).toBeNull()
      expect(await t.log.scan({ type: 'tool/result', limit: 5 })).toEqual([])
      expect(await t.log.scan({ type: 'effect/intent', limit: 10 })).toHaveLength(1)
    },
  )

  it.each([false, true])(
    'an abort while the approval is open is cancelled for the stop, not rejected (late answer=%s)',
    async (lateAnswer) => {
      let abort!: () => void
      const t = await atTools(
        [toolTurn('shell', { command: 'rm' })],
        withTool(shellTool()),
        fakeSeams({
          approval: {
            ask: () => {
              queueMicrotask(abort)
              if (lateAnswer) return Promise.resolve({ verdict: 'allowed-once' as const, answeredBy: actor })
              return new Promise(() => undefined)
            },
          },
        }),
      )
      abort = () => void t.session.abort(actor)
      await expect(t.session.runToolsPhase()).rejects.toBe('stopped')
      await t.session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect((await t.session.decisions.list())[0]?.result).toMatchObject({ reason: 'stopped' })
      expect((await t.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
        code: 'CANCELLED',
      })
      expect(await t.log.scan({ type: 'effect/dispatched', limit: 5 })).toEqual([])
    },
  )

  it('an approvalRequest hook can raise the risk/summary an approver is shown', async () => {
    let seenRequest: unknown
    const seams = fakeSeams({
      approval: {
        ask: async (req) => {
          seenRequest = req
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })
    const s = await atTools([toolTurn('shell', { command: 'rm' })], withTool(shellTool()), seams)
    s.session.hooks = {
      ...s.session.hooks,
      approvalRequest: async (p) => {
        expect(p.request).toEqual({
          tool: 'shell',
          argv: { command: 'rm' },
          risk: 'destructive',
          actor: expect.objectContaining({ id: 'u' }),
          summary: 'Run command — The tool declares an action requiring approval',
        })
        return {
          request: { risk: 'always', summary: 'operator flagged this' },
          rewrittenBy: ['agnes/reviewer'],
        }
      },
    }
    await s.session.runToolsPhase()
    expect(seenRequest).toMatchObject({ risk: 'always', summary: 'operator flagged this' })
    const spec = (await s.session.decisions.list())[0]?.request.spec
    expect(spec?.prompt).toBe('operator flagged this')
    // The platform's own summary stays on the question beside the rewrite, with who rewrote it.
    expect(spec?.subject).toMatchObject({
      risk: 'always',
      rewrite: {
        by: ['agnes/reviewer'],
        summary: 'Run command — The tool declares an action requiring approval',
      },
    })
    // The approval card is built from the same record, so the person is shown both.
    expect((await s.session.projectUI()).nodes.find((node) => node.kind === 'approval')).toMatchObject({
      summary: 'operator flagged this',
      risk: 'always',
      rewrite: {
        by: ['agnes/reviewer'],
        summary: 'Run command — The tool declares an action requiring approval',
      },
    })
  })

  it('an approvalRequest hook cannot lower the risk an approver is shown', async () => {
    let seenRequest: unknown
    const seams = fakeSeams({
      approval: {
        ask: async (req) => {
          seenRequest = req
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })
    const s = await atTools([toolTurn('shell', { command: 'rm' })], withTool(shellTool()), seams)
    s.session.hooks = {
      ...s.session.hooks,
      approvalRequest: async () => ({ request: { risk: 'budget' } }),
    }
    await s.session.runToolsPhase()
    expect(seenRequest).toMatchObject({ risk: 'destructive' })
    const subject = (await s.session.decisions.list())[0]?.request.spec.subject
    expect(subject).toMatchObject({ risk: 'destructive' })
    expect(subject).not.toHaveProperty('rewrite')
  })

  it('allowed-session covers later argv for the same owner/session/tool/scope', async () => {
    let asks = 0
    const seams = fakeSeams({
      approval: {
        ask: async () => {
          asks++
          return { verdict: 'allowed-session', answeredBy: actor }
        },
      },
    })
    const s = await atTools(
      [
        toolTurn('shell', { command: 'ls' }),
        toolTurn('shell', { command: 'ls' }),
        toolTurn('shell', { command: 'other' }),
      ],
      withTool(shellTool()),
      seams,
    )
    await s.session.runToolsPhase()
    await s.session.runInference()
    await s.session.runToolsPhase()
    expect(asks).toBe(1)
    await s.session.runInference()
    await s.session.runToolsPhase()
    // Session grants deliberately bind scope, not argv. The one-shot decision remains bound to
    // the exact call, while the resulting session capability covers later calls in this scope.
    expect(asks).toBe(1)
  })

  it('a hook denial refuses the call without asking anyone', async () => {
    let asks = 0
    const seams = fakeSeams({
      approval: {
        ask: async () => {
          asks++
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })
    const s = await atTools([toolTurn('shell', { command: 'rm' })], withTool(shellTool()), seams)
    s.session.hooks = { ...s.session.hooks, toolCall: async () => ({ allow: false, reason: 'policy' }) }
    await s.session.runToolsPhase()
    expect(asks).toBe(0)
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      code: 'HOOK_DENIED',
      structured: { code: 'HOOK_DENIED', policyId: expect.any(String), channel: 'exec', reason: 'policy' },
    })
  })

  it('an authorize deny refuses the call, and require_approval turns into an ask', async () => {
    const denied = await atTools(
      [toolTurn('read', {})],
      withTool(readTool()),
      fakeSeams({
        principals: {
          authorize: async () => ({ decisionId: 'd1', effect: 'deny', reason: 'not your table' }),
        },
      }),
    )
    let hooks = 0
    denied.session.hooks.toolCall = async () => {
      hooks++
      return { allow: true }
    }
    await denied.session.runToolsPhase()
    expect(hooks).toBe(0)
    expect((await denied.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      code: 'AUTHZ_DENIED',
      authz: { decisionId: 'd1' },
    })
    let asks = 0
    const gated = await atTools(
      [toolTurn('read', {})],
      withTool(readTool()),
      fakeSeams({
        principals: {
          authorize: async () => ({ decisionId: 'd2', effect: 'require_approval', reason: 'sensitive' }),
        },
        approval: {
          ask: async () => {
            asks++
            return { verdict: 'allowed-once', answeredBy: actor }
          },
        },
      }),
    )
    await gated.session.runToolsPhase()
    expect(asks).toBe(1)
    expect((await gated.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      isError: false,
    })
  })

  it('a writing tool is refused when no sandbox enforces anything and the preset denies', async () => {
    const s = await atTools(
      [toolTurn('shell', { command: 'rm' })],
      withTool(shellTool()),
      fakeSeams({ sandbox: { enforcement: () => ({ level: 'none', scope: [] }) } }),
    )
    await s.session.runToolsPhase()
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
    })
    expect(await s.log.scan({ type: 'effect/intent', limit: 10 })).toHaveLength(1)
  })

  it('a Pending approval parks the turn, closing the step in the same transaction', async () => {
    const s = await atTools(
      [toolTurn('shell', { command: 'rm' })],
      withTool(shellTool()),
      fakeSeams({
        approval: {
          ask: async () => ({ ticket: 'T1', expiresAt: '2026-09-08T00:00:00Z' }),
        },
      }),
    )
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'terminal', reason: 'parked' })
    const tail = (await s.log.scan({ fromSeq: s.log.lastSeq - 3, limit: 4 })).map((e) => e.type)
    expect(tail).toEqual(['x/core/decision-delivery', 'step/end', 'x/core/turn-wait', 'turn/end'])
    expect(s.session.op()).toBeNull()
    expect((await s.session.decisions.list())[0]?.result).toBeNull()
    expect((await s.log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({ reason: 'parked' })
  })

  it('a tool that runs past its deadline yields a partial error result naming the deadline', async () => {
    const s = await atTools([toolTurn('read', {})], withTool(readTool(() => new Promise(() => undefined))))
    s.session.preset = {
      ...s.session.preset,
      tools: { ...s.session.preset.tools, timeoutMs: 5, timeouts: {} },
    }
    await s.session.runToolsPhase()
    const res = (await s.log.scan({ type: 'tool/result', limit: 5 }))[0]
    expect(res?.data).toMatchObject({
      isError: true,
      code: 'CANCELLED',
      partial: true,
      cancelledBy: { id: 'timeout', role: 'system' },
    })
    expect((await s.log.scan({ type: 'effect/settled', limit: 10 }))[1]?.data).toMatchObject({
      outcome: 'aborted',
    })
  })

  // The kernel cuts a call off at the limit, but hands the tool a limit a grace short of it, so a tool
  // that honours ctx.timeoutMs can return its own result before the cut.
  it('hands a tool a soft deadline short of the kernel cut-off, so a tool that honours it returns normally', async () => {
    let seen = 0
    const s = await atTools(
      [toolTurn('shell', { command: 'x' })],
      withTool(
        shellTool(async (_args, ctx) => {
          seen = ctx.timeoutMs
          await new Promise((resolve) => setTimeout(resolve, ctx.timeoutMs))
          return { content: [{ type: 'text' as const, text: 'stopped itself' }] }
        }),
      ),
    )
    s.session.preset = {
      ...s.session.preset,
      tools: { ...s.session.preset.tools, timeoutMs: 400, timeouts: {} },
    }
    await s.session.runToolsPhase()
    expect(seen).toBe(360)
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      isError: false,
      content: [{ text: 'stopped itself' }],
    })
    expect((await s.log.scan({ type: 'effect/settled', limit: 10 })).at(-1)?.data).toMatchObject({
      outcome: 'ok',
    })
  })

  // A tool with its own limit (preset tools.timeouts) is cut off at that limit, is told a limit a grace
  // short of it, and is also told the preset-wide default so it can tell "no request" from "the most".
  it('tells a tool its own soft limit and the preset-wide default', async () => {
    let seen: { limit: number; byDefault: number | undefined } | undefined
    const s = await atTools(
      [toolTurn('shell', { command: 'x' })],
      withTool(
        shellTool(async (_args, ctx) => {
          seen = { limit: ctx.timeoutMs, byDefault: ctx.defaultTimeoutMs }
          return { content: [{ type: 'text' as const, text: 'ok' }] }
        }),
      ),
    )
    s.session.preset = {
      ...s.session.preset,
      tools: { ...s.session.preset.tools, timeoutMs: 400, timeouts: { shell: 1000 } },
    }
    await s.session.runToolsPhase()
    expect(seen).toEqual({ limit: 900, byDefault: 400 })
  })

  it('hands ctx.exec results to the tool untouched, including the executor timedOut fact', async () => {
    const s = await atTools(
      [toolTurn('shell', { command: 'x' })],
      withTool(
        shellTool(async (_args, ctx) => {
          const r = await ctx.exec(['x'])
          return { content: [{ type: 'text' as const, text: JSON.stringify(r) }] }
        }),
      ),
      fakeSeams({
        sandbox: {
          exec: async () => ({ code: -1, stdout: 'part', stderr: '', truncated: false, timedOut: true }),
        },
      }),
    )
    await s.session.runToolsPhase()
    const row = (await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data as
      | { content: Array<{ text: string }> }
      | undefined
    expect(JSON.parse(row?.content[0]?.text ?? '{}')).toMatchObject({
      code: -1,
      stdout: 'part',
      timedOut: true,
    })
  })

  it('a mutating tool that runs past its deadline stays unknown but says it timed out', async () => {
    const s = await atTools(
      [toolTurn('shell', { command: 'sleep 130' })],
      withTool(shellTool(() => new Promise(() => undefined))),
    )
    s.session.preset = {
      ...s.session.preset,
      tools: { ...s.session.preset.tools, timeoutMs: 5, timeouts: {} },
    }
    await s.session.runToolsPhase()
    const res = (await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data as {
      content: Array<{ text: string }>
    }
    // The code and the settlement keep a possibly-applied mutation from ever being replayed.
    expect(res).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
    expect(res.content[0]?.text).toMatch(
      /5 ms limit.*aborted.*partial.*do not rerun.*only when still authorized/s,
    )
    expect((await s.log.scan({ type: 'effect/settled', limit: 10 })).at(-1)?.data).toMatchObject({
      outcome: 'unknown',
    })
  })

  // What an MCP tool that changes things does when its server stops answering after the request left:
  // it throws. The call settles unknown and is not dispatched again, so the side effect cannot repeat.
  it('a mutating tool that fails after sending stays unknown and runs once', async () => {
    let runs = 0
    const s = await atTools(
      [toolTurn('shell', { command: 'deploy' })],
      withTool(
        shellTool(async () => {
          runs++
          throw new Error('mcp server gh did not answer the call: Request timed out')
        }),
      ),
    )
    await s.session.runToolsPhase()
    expect(runs).toBe(1)
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      isError: true,
      code: 'TOOL_OUTCOME_UNKNOWN',
    })
    expect((await s.log.scan({ type: 'effect/settled', limit: 10 })).at(-1)?.data).toMatchObject({
      outcome: 'unknown',
    })
  })

  describe('a Stop on a call that is running', () => {
    type Opened = Awaited<ReturnType<typeof atTools>>
    type Row = {
      code?: string
      partial?: boolean
      cancelledBy?: { id: string }
      content: Array<{ text: string }>
    }
    // Not the session actor, so a `cancelledBy` read from the wrong place cannot pass by coincidence.
    const stopper = { ...actor, id: 'stopper' }
    const ledger = async (s: Opened) => ({
      result: (await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data as Row,
      settled: (await s.log.scan({ type: 'effect/settled', order: 'desc', limit: 1 }))[0]?.data,
    })
    /**
     * A shell call that arranges its own stop once it is running, and finishes `after` ms after the
     * kernel tells it to; `'never'` is a tool that does not come back at all.
     */
    const stoppedShell = (how: 'user' | 'bare' | 'deadline', after: number | 'never', held: { s?: Opened }) =>
      shellTool(
        (_args, ctx) =>
          new Promise<{ content: Array<{ type: 'text'; text: string }> }>((resolve) => {
            if (after !== 'never')
              ctx.signal.addEventListener(
                'abort',
                () => setTimeout(() => resolve({ content: [{ type: 'text', text: 'killed' }] }), after),
                { once: true },
              )
            const session = held.s?.session
            if (how === 'user') void session?.abort(stopper)
            else if (how === 'bare') session?.ac.abort()
            // The cancel is on the ledger but nothing has pulled the signal: only the deadline will.
            else
              void session?.transition([], (cur) =>
                cur
                  ? withPhase(cur, cur.phase, {
                      control: { status: 'cancel_requested', requestedAt: 't', by: stopper },
                    })
                  : cur,
              )
          }),
      )
    const open = async (how: 'user' | 'bare' | 'deadline', after: number | 'never') => {
      const held: { s?: Opened } = {}
      held.s = await atTools(
        [toolTurn('shell', { command: 'sleep 30' })],
        withTool(stoppedShell(how, after, held)),
      )
      return held.s
    }

    it.each([
      ['at once', 0],
      ['a moment after it was told to', 25],
    ] as const)(
      'is recorded as cancelled, with the warning kept, once the tool stops %s',
      async (_when, after) => {
        const s = await open('user', after)
        await s.session.runToolsPhase()
        const { result, settled } = await ledger(s)
        expect(result).toMatchObject({
          isError: true,
          code: 'CANCELLED',
          partial: true,
          cancelledBy: { id: 'stopper' },
        })
        const text = result.content[0]?.text ?? ''
        expect(text).toMatch(/was cancelled while running and has stopped/)
        expect(text).toMatch(/partial effect/)
        expect(text).toMatch(/Inspect the current state before retrying/)
        expect(text).toMatch(/do not rerun it unchanged/)
        expect(text).not.toMatch(/unknown/i)
        expect(settled).toMatchObject({ outcome: 'aborted' })
      },
    )

    it('stays unknown when the tool has not stopped within the bounded wait', async () => {
      const s = await open('user', 'never')
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let done = false
        const phase = s.session.runToolsPhase().then(() => {
          done = true
        })
        for (let i = 0; i < 40 && !done; i++) await vi.advanceTimersByTimeAsync(100)
        // A wait that is unbounded, or bounded far past a couple of seconds, leaves the call open.
        expect(done).toBe(true)
        await phase
      } finally {
        vi.useRealTimers()
      }
      const { result, settled } = await ledger(s)
      expect(result).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
      expect(result.content[0]?.text).toMatch(/was cancelled/)
      expect(result.content[0]?.text).toMatch(/do not rerun it unchanged/)
      expect(settled).toMatchObject({ outcome: 'unknown' })
    })

    it('stays unknown when nothing on the ledger asked for the stop', async () => {
      const s = await open('bare', 0)
      await s.session.runToolsPhase()
      const { result, settled } = await ledger(s)
      expect(result).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
      expect(result.content[0]?.text).toMatch(/was cancelled/)
      expect(settled).toMatchObject({ outcome: 'unknown' })
    })

    it('stays unknown when the deadline fires while a cancel is already on the ledger', async () => {
      const s = await open('deadline', 0)
      s.session.preset = {
        ...s.session.preset,
        tools: { ...s.session.preset.tools, timeoutMs: 5, timeouts: {} },
      }
      await s.session.runToolsPhase()
      const { result, settled } = await ledger(s)
      expect(result).toMatchObject({ isError: true, code: 'TOOL_OUTCOME_UNKNOWN' })
      expect(result.content[0]?.text).toMatch(/5 ms limit.*aborted/s)
      expect(settled).toMatchObject({ outcome: 'unknown' })
      expect(
        (await s.session.decisions.list()).filter(
          (value) => value.request.spec.purpose === 'unknown-outcome',
        ),
      ).toEqual([])
      expect(await s.log.scan({ type: 'x/core/unknown-outcome', limit: 5 })).toEqual([])
    })

    it('is still recorded as cancelled, at once, for a read-only call', async () => {
      const held: { s?: Opened } = {}
      held.s = await atTools(
        [toolTurn('read', {})],
        withTool(
          readTool(() => {
            void held.s?.session.abort(stopper)
            return new Promise(() => undefined)
          }),
        ),
      )
      await held.s.session.runToolsPhase()
      const { result, settled } = await ledger(held.s)
      expect(result).toMatchObject({ code: 'CANCELLED', partial: true })
      expect(settled).toMatchObject({ outcome: 'aborted' })
    })
  })

  it('hands each tool the output settings the preset resolved', async () => {
    let seen = 0
    let collapse: boolean | undefined
    const tool = readTool(async (_args, ctx) => {
      seen = ctx.outputMaxBytes
      collapse = ctx.collapseRepeatedOutput
      return { content: [{ type: 'text' as const, text: 'ok' }] }
    })
    const s = await atTools([toolTurn('read', {})], withTool(tool))
    s.session.preset = {
      ...s.session.preset,
      tools: { ...s.session.preset.tools, outputMaxBytes: 9000, collapseRepeatedOutput: true },
    }
    await s.session.runToolsPhase()
    expect(seen).toBe(9000)
    expect(collapse).toBe(true)
  })

  it.each([true, false])(
    'tells a tool to show changed lines only where the preset says so (%s)',
    async (on) => {
      let seen: Partial<Pick<ToolContext, 'editEcho'>> | undefined
      const tool = readTool(async (_args, ctx) => {
        seen = 'editEcho' in ctx ? { editEcho: ctx.editEcho } : {}
        return { content: [{ type: 'text' as const, text: 'ok' }] }
      })
      const s = await atTools([toolTurn('read', {})], withTool(tool))
      s.session.preset = readPreset({ tools: { edit_echo: on } }, 'custom')
      await s.session.runToolsPhase()
      expect(seen).toEqual(on ? { editEcho: true } : {})
    },
  )

  it('a per-tool timeout overrides the default', async () => {
    const s = await atTools([toolTurn('read', {})], withTool(readTool(() => new Promise(() => undefined))))
    s.session.preset = {
      ...s.session.preset,
      tools: { ...s.session.preset.tools, timeoutMs: 60_000, timeouts: { read: 5 } },
    }
    await s.session.runToolsPhase()
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      code: 'CANCELLED',
    })
  })

  it('runs concurrency-safe calls in parallel and records results in model order', async () => {
    const order: string[] = []
    const tool = readTool(async (a) => {
      order.push(`start:${JSON.stringify(a)}`)
      await new Promise((res) => setTimeout(res, 5))
      order.push(`end:${JSON.stringify(a)}`)
      return { content: [{ type: 'text' as const, text: 'ok' }] }
    })
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'read', args: { id: 1 }, ordinal: 0 },
        via: 'native',
      },
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'read', args: { id: 2 }, ordinal: 1 },
        via: 'native',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const s = await atTools([script], withTool(tool))
    await s.session.runToolsPhase()
    // Genuinely overlapping, not merely started in order: the second begins before the first ends,
    // which a serial scheduler cannot produce.
    expect(order).toEqual(['start:{"id":1}', 'start:{"id":2}', 'end:{"id":1}', 'end:{"id":2}'])
    const results = await s.log.scan({ type: 'tool/result', limit: 5 })
    expect(results.map((e) => (e.data as { toolUseId: string }).toolUseId.slice(0, 2))).toEqual(['t0', 't1'])
    // Both calls got their own arguments, read back from their own tool/call rows.
    expect(results.map((e) => (e.data as { content: Array<{ text: string }> }).content[0]?.text)).toEqual([
      'ok',
      'ok',
    ])
    expect(await s.log.scan({ type: 'step/end', limit: 5 })).toHaveLength(1)
  })

  it('a call that is not concurrency safe is a barrier', async () => {
    const order: string[] = []
    const tool = shellTool(async (a) => {
      order.push(`start:${JSON.stringify(a)}`)
      await new Promise((res) => setTimeout(res, 5))
      order.push(`end:${JSON.stringify(a)}`)
      return { content: [{ type: 'text' as const, text: 'ok' }] }
    })
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'shell', args: { id: 1 }, ordinal: 0 },
        via: 'native',
      },
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'shell', args: { id: 2 }, ordinal: 1 },
        via: 'native',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const s = await atTools([script], withTool(tool))
    await s.session.runToolsPhase()
    expect(order).toEqual(['start:{"id":1}', 'end:{"id":1}', 'start:{"id":2}', 'end:{"id":2}'])
  })

  it('an open-world tool result is recorded untrusted and taints the turn', async () => {
    const openWorld = {
      ...(readTool() as unknown as { meta: Record<string, unknown> }),
      meta: { ...(readTool() as unknown as { meta: Record<string, unknown> }).meta, isOpenWorld: true },
    }
    const s = await atTools([toolTurn('read', {})], withTool(openWorld))
    await s.session.runToolsPhase()
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.trust).toBe('untrusted')
    expect(s.tracker.state.taint.get('main')).toBe(true)
  })

  it('uses persisted result trust when live tool metadata changes after inference', async () => {
    const base = readTool() as ToolDef
    const tool: ToolDef = { ...base, meta: { ...base.meta, isOpenWorld: false } }
    const s = await atTools([toolTurn('read', {})], withTool(tool))
    replaceSnapshotMeta(s.session, 'read', { isOpenWorld: true })
    await s.session.runToolsPhase()
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.trust).toBe('trusted')
    expect(s.tracker.state.taint.get('main')).toBe(false)
  })

  it('uses persisted scheduler safety when live tool metadata changes after inference', async () => {
    let active = 0
    let maxActive = 0
    const base = readTool(async () => {
      active++
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      return { content: [{ type: 'text' as const, text: 'ok' }] }
    }) as ToolDef
    const tool: ToolDef = { ...base, meta: { ...base.meta, isConcurrencySafe: false } }
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'read', args: {}, ordinal: 0 },
        via: 'native',
      },
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'read', args: {}, ordinal: 1 },
        via: 'native',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const s = await atTools([script], withTool(tool))
    replaceSnapshotMeta(s.session, 'read', { isConcurrencySafe: true })
    await s.session.runToolsPhase()
    expect(maxActive).toBe(1)
  })

  it('a terminating tool leaves the checkpoint free to finish the turn', async () => {
    const stop = readTool(async () => ({
      content: [{ type: 'text' as const, text: 'done' }],
      terminate: true,
    }))
    const s = await atTools([toolTurn('read', {})], withTool(stop))
    await s.session.runToolsPhase()
    expect(s.session.op()?.phase).toMatchObject({ kind: 'checkpoint', continuation: 'may_finish' })
  })

  it('an unknown tool is refused rather than crashing the batch', async () => {
    const s = await atTools([toolTurn('read', {})], withTool(readTool()))
    // Take the tool away between the model asking for it and the phase running.
    const t = s.session.turn as NonNullable<typeof s.session.turn>
    s.session.turn = { ...t, snapshot: new ToolRegistry().snapshot(1) }
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      code: 'TOOL_NOT_FOUND',
    })
  })
})

describe('tools phase — approval escalation, parking and failure (fix round 1)', () => {
  /**
   * The whole point of taint: an open-world result is text the harness did not write, and after one
   * lands, a call that *changes* something is a call the model may have been talked into. The
   * assertion is on the ask, not on the row's trust flag — an escalation clause that has never once
   * fired is indistinguishable from one that cannot.
   */
  it('a tainted turn escalates a write that asks for nothing in a clean turn', async () => {
    const registry = new ToolRegistry()
    registry.add(openWorldTool(), { source: 's', trust: 'builtin' })
    registry.add(writeTool(), { source: 's', trust: 'builtin' })
    const asks: Array<{ name?: string; taint: boolean }> = []
    const seams = fakeSeams({
      approval: {
        ask: async (req) => {
          asks.push({ ...(req.tool ? { name: req.tool.name } : {}), taint: req.taint })
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })

    // Clean turn: the same write asks nobody.
    const clean = await atTools([toolTurn('write_note', { text: 'a' })], registry, seams)
    await clean.session.runToolsPhase()
    expect(asks).toHaveLength(0)
    expect((await clean.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      isError: false,
    })

    // Tainted turn: the open-world result lands first, then the same write is escalated.
    const s = await atTools(
      [toolTurn('fetch_page', {}), toolTurn('write_note', { text: 'a' })],
      registry,
      seams,
    )
    await s.session.runToolsPhase()
    expect(s.tracker.state.taint.get('main')).toBe(true)
    // The counter carries the answer forward, so a resume that reads only op.state sees it too.
    expect(s.session.op()?.taint).toBe(true)
    await s.session.step() // checkpoint -> inference
    await s.session.step() // the second inference, which plans the write
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(asks).toEqual([{ name: 'write_note', taint: true }])
    expect((await s.session.decisions.list())[0]?.request.spec.purpose).toBe('tool.permission')
  })

  /**
   * After a deferred business tool is allowed, SC1 queues the receipt as system input. That taints
   * the continuation. ui_update declares isPresentational, so publishing the next revision is not a
   * second permission. The flag has to be on the policy the tools phase reads; the tool name is not.
   */
  it('a tainted turn does not escalate a presentational ui_update after a deferred business result', async () => {
    const registry = new ToolRegistry()
    registry.add(openWorldTool(), { source: 's', trust: 'builtin' })
    registry.add(uiSurfaceTool('ui_update'), { source: 's', trust: 'builtin' })
    const asks: Array<{ name?: string; taint: boolean }> = []
    const seams = fakeSeams({
      approval: {
        ask: async (req) => {
          asks.push({ ...(req.tool ? { name: req.tool.name } : {}), taint: req.taint })
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })

    const s = await atTools([toolTurn('fetch_page', {}), toolTurn('ui_update', {})], registry, seams)
    await s.session.runToolsPhase()
    expect(s.tracker.state.taint.get('main')).toBe(true)
    await s.session.step()
    await s.session.step()
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(asks).toEqual([])
    expect(await s.log.scan({ type: 'approval/asked', limit: 10 })).toHaveLength(0)
    const results = await s.log.scan({ type: 'tool/result', limit: 10 })
    expect(results.map((row) => (row.data as { isError?: boolean }).isError)).toEqual([false, false])
  })

  it('a tainted turn allows a presentational tool and still asks when approval is always required', async () => {
    const signal = new AbortController().signal
    const decide = (name: string, policy: Partial<ToolPolicyInput['policy']> = {}, tainted = true) =>
      defaultToolPolicy.decide(
        {
          sessionKey: 'k',
          workspaceRoot: '/w',
          cwd: '/w',
          actor,
          call: { id: 'c', name, args: {} },
          policy: {
            isReadOnly: false,
            isDestructive: false,
            replay: 'idempotent',
            requiresApproval: 'never',
            approvalScopes: [],
            ...policy,
          },
          tainted,
          fullAccess: false,
          approvalMode: 'manual',
        },
        signal,
      )
    expect(await decide('publish_surface', { isPresentational: true })).toMatchObject({ effect: 'allow' })
    expect(await decide('ui_update')).toMatchObject({ effect: 'ask' })
    expect(
      await decide('publish_surface', { isPresentational: true, requiresApproval: 'always' }),
    ).toMatchObject({ effect: 'ask' })
    expect(await decide('write_note')).toMatchObject({ effect: 'ask' })
    expect(await decide('fde_finance_approve', { requiresApproval: 'always' })).toMatchObject({
      effect: 'ask',
    })
    expect(
      await decide('write_note', { isDestructive: true, requiresApproval: 'destructive' }),
    ).toMatchObject({ effect: 'ask' })
    expect(await decide('write_note', {}, false)).toMatchObject({ effect: 'allow' })
  })

  /**
   * subagent_collect writes and is declared isDestructive, so without the subagent-management
   * exemption it would hit the exact same taint-escalation clause as write_note above once a
   * turn is tainted. It runs unattended (collecting a delegated child's result), so falling
   * through to "ask a human" here just means nobody answers — the tool's own requiresApproval:
   * 'never' has to stand even under taint.
   */
  it('a tainted turn does not escalate subagent_collect even though it writes', async () => {
    const registry = new ToolRegistry()
    registry.add(openWorldTool(), { source: 's', trust: 'builtin' })
    registry.add(subagentCollectTool(), { source: 's', trust: 'builtin' })
    const asks: Array<{ name?: string; taint: boolean }> = []
    const seams = fakeSeams({
      approval: {
        ask: async (req) => {
          asks.push({ ...(req.tool ? { name: req.tool.name } : {}), taint: req.taint })
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })

    const s = await atTools([toolTurn('fetch_page', {}), toolTurn('subagent_collect', {})], registry, seams)
    await s.session.runToolsPhase()
    expect(s.tracker.state.taint.get('main')).toBe(true)
    await s.session.step() // checkpoint -> inference
    await s.session.step() // the second inference, which plans the collect
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    expect(asks).toEqual([])
    expect(await s.log.scan({ type: 'approval/asked', limit: 10 })).toHaveLength(0)
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({
      isError: false,
    })
  })

  it('concurrent read-only subagent_collect handles receipts, known refusals and timeouts without parking on TOOL_OUTCOME_UNKNOWN', async () => {
    const registry = new ToolRegistry()
    const collect: ToolDef = {
      name: 'subagent_collect',
      description: 'collect child',
      parameters: Type.Object({ childKey: Type.String(), mode: Type.Optional(Type.String()) }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: false,
        replay: 'safe',
        requiresApproval: 'never',
      },
      async execute(raw, ctx) {
        const args = raw as { childKey: string; mode?: string }
        if (args.mode === 'timeout') {
          await new Promise<void>((_, reject) => {
            ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
        }
        if (args.childKey.startsWith('missing-')) {
          return {
            content: [{ type: 'text', text: `unknown child ${args.childKey}` }],
            isError: true,
            details: { code: 'E_CHILD_NOT_FOUND' },
          }
        }
        return {
          content: [{ type: 'text', text: `result:${args.childKey}` }],
          details: { childKey: args.childKey, status: 'idle' },
        }
      },
    }
    registry.add(collect, { source: 's', trust: 'builtin' })

    // 1. Two concurrent valid collects and two concurrent unknown-handle refusals complete at checkpoint.
    const batch = (calls: Array<Record<string, string>>): Script => [
      sent(),
      ...calls.map((args, ordinal) => ({
        type: 'toolcall_end' as const,
        call: { toolUseId: '', name: 'subagent_collect', args, ordinal },
        via: 'native' as const,
      })),
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const s = await openSession({
      provider: fakeProvider([
        batch([{ childKey: 'child-1' }, { childKey: 'child-2' }]),
        batch([{ childKey: 'missing-1' }, { childKey: 'missing-2' }]),
        batch([{ childKey: 'slow-1', mode: 'timeout' }]),
      ]),
      registry,
      seams: fakeSeams(),
      preset: { ...presetDefaults(), tools: { ...presetDefaults().tools, timeoutMs: 40 } },
    })
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    await s.session.acceptInput()
    await s.session.runInference()

    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    const okResults = (await s.log.scan({ type: 'tool/result', limit: 10 })).map((r) => r.data)
    expect(okResults).toHaveLength(2)
    expect(okResults.every((r) => (r as { isError?: boolean }).isError === false)).toBe(true)

    await s.session.step()
    await s.session.step()
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    const refusalResults = (await s.log.scan({ type: 'tool/result', limit: 10 }))
      .slice(-2)
      .map((r) => r.data as { isError?: boolean; code?: string })
    expect(refusalResults.every((r) => r.isError === true && r.code !== 'TOOL_OUTCOME_UNKNOWN')).toBe(true)

    await s.session.step()
    await s.session.step()
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    const timeoutResult = (await s.log.scan({ type: 'tool/result', order: 'desc', limit: 1 }))[0]?.data as {
      isError?: boolean
      code?: string
    }
    expect(timeoutResult.isError).toBe(true)
    expect(timeoutResult.code).toBe('CANCELLED')
    expect(await s.log.scan({ type: 'x/core/unknown-outcome', limit: 5 })).toEqual([])
  })

  /** Yolo overrides an ordinary destructive ask too, not just the subagent/taint exemptions above. */
  it('yolo skips the ask for an ordinary destructive tool', async () => {
    const asks: string[] = []
    const seams = fakeSeams({
      approval: {
        ask: async (req) => {
          asks.push(req.tool?.name ?? '')
          return { verdict: 'allowed-once', answeredBy: actor }
        },
      },
    })
    const s = await atTools([toolTurn('shell', { command: 'rm' })], withTool(shellTool()), seams)
    await s.session.setYolo(true, actor)
    await s.session.runToolsPhase()
    expect(asks).toEqual([])
    expect(await s.log.scan({ type: 'approval/asked', limit: 10 })).toHaveLength(0)
    expect((await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data).toMatchObject({ isError: false })
  })

  /**
   * Two concurrency-safe calls both reach the park. Only one writes it, and it carries both asks:
   * the loser used to write a `step/end` into a turn its sibling had already closed, which threw
   * `E_RELATION` out of run() where the contract promises `{ reason: 'parked' }`.
   */
  it('parking inside a concurrent batch parks once and keeps every unanswered question', async () => {
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'write_note', args: { id: 1 }, ordinal: 0 },
        via: 'native',
      },
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'write_note', args: { id: 2 }, ordinal: 1 },
        via: 'native',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const concurrent = {
      ...(writeTool() as unknown as { meta: Record<string, unknown> }),
      meta: {
        ...(writeTool() as unknown as { meta: Record<string, unknown> }).meta,
        isConcurrencySafe: true,
        requiresApproval: 'always',
      },
    }
    const s = await atTools(
      [script],
      withTool(concurrent),
      fakeSeams({
        approval: {
          ask: async () => ({ ticket: 'T1', expiresAt: '2026-09-08T00:00:00Z' }),
        },
      }),
    )
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'terminal', reason: 'parked' })
    expect(s.session.op()).toBeNull()
    const tail = (await s.log.scan({ fromSeq: s.log.lastSeq - 4, limit: 5 })).map((e) => e.type)
    expect(tail).toEqual([
      'x/core/decision-delivery',
      'x/core/decision-delivery',
      'step/end',
      'x/core/turn-wait',
      'turn/end',
    ])
    expect((await s.log.scan({ type: 'turn/end', limit: 5 }))[0]?.data).toMatchObject({ reason: 'parked' })
    // Exactly one step/end and one turn/end: the batch is closed once, not once per member.
    expect(await s.log.scan({ type: 'step/end', limit: 10 })).toHaveLength(1)
    expect(await s.log.scan({ type: 'turn/end', limit: 10 })).toHaveLength(1)
  })

  it('parking through run() returns the parked outcome rather than throwing', async () => {
    const concurrent = {
      ...(writeTool() as unknown as { meta: Record<string, unknown> }),
      meta: {
        ...(writeTool() as unknown as { meta: Record<string, unknown> }).meta,
        isConcurrencySafe: true,
        requiresApproval: 'always',
      },
    }
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'write_note', args: { id: 1 }, ordinal: 0 },
        via: 'native',
      },
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'write_note', args: { id: 2 }, ordinal: 1 },
        via: 'native',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const s = await openSession({
      provider: fakeProvider([script]),
      registry: withTool(concurrent),
      seams: fakeSeams({
        approval: {
          ask: async () => ({ ticket: 'T1', expiresAt: '2026-09-08T00:00:00Z' }),
        },
      }),
    })
    await s.session.enqueue('next-turn', { content: [{ type: 'text', text: 'hi' }], actor })
    const out = await s.session.run({ until: 'turn-end', signal: new AbortController().signal })
    expect(out.reason).toBe('parked')
  })

  it('settles a deferred job when a sibling approval parks the batch', async () => {
    const deferred: ToolDef = {
      ...(readTool() as ToolDef),
      name: 'export_job',
      execute: async (_args, ctx) =>
        ({
          content: [{ type: 'text' as const, text: 'queued' }],
          deferred: {
            jobId: await ctx.artifacts.submitJob({
              idempotencyKey: 'park-job',
              payload: { prompt: 'park fixture' },
            }),
          },
        }) as never,
    }
    const write = writeTool() as ToolDef
    const asks: ToolDef = {
      ...write,
      meta: { ...write.meta, isConcurrencySafe: true, requiresApproval: 'always' as const },
    }
    const registry = new ToolRegistry()
    registry.add(deferred as never, { source: 's', trust: 'builtin' })
    registry.add(asks as never, { source: 's', trust: 'builtin' })
    const script: Script = [
      sent(),
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'export_job', args: {}, ordinal: 0 },
        via: 'native',
      },
      {
        type: 'toolcall_end',
        call: { toolUseId: '', name: 'write_note', args: {}, ordinal: 1 },
        via: 'native',
      },
      usage(),
      { type: 'done', reason: 'toolUse' },
    ]
    const s = await atTools(
      [script],
      registry,
      fakeSeams({
        approval: {
          ask: async () => ({ ticket: 'T1', expiresAt: '2026-09-08T00:00:00Z' }),
        },
      }),
    )

    expect(await s.session.runToolsPhase()).toEqual({ phase: 'terminal', reason: 'parked' })
    expect(s.session.pendingEffects()).toEqual([])
    expect((await s.log.scan({ type: 'tool/result', limit: 10 }))[0]?.data).toMatchObject({
      code: 'TOOL_OUTCOME_UNKNOWN',
      isError: true,
    })
    expect((await s.log.scan({ type: 'effect/settled', order: 'desc', limit: 1 }))[0]?.data).toMatchObject({
      outcome: 'unknown',
    })
  })

  /**
   * A tool that throws was not cancelled, did not come back partial, and nobody cancelled it. The
   * old catch block said all three, which also made "a cut settles aborted" unfalsifiable.
   */
  it('a tool that throws settles as an error, not as a cancellation by its own owner', async () => {
    const boom = readTool(async () => {
      throw new Error('boom')
    })
    const s = await atTools([toolTurn('read', {})], withTool(boom))
    s.session.hooks.toolResult = async (p, signal) => {
      expect(signal?.aborted).toBe(false)
      return {
        result: { ...p.result, structured: { observed: true } },
        reminders: [{ source: 'fixture', reasonCode: 'error', ruleIds: ['r'] }],
      }
    }
    expect(await s.session.runToolsPhase()).toEqual({ phase: 'checkpoint' })
    const res = (await s.log.scan({ type: 'tool/result', limit: 5 }))[0]?.data as Record<string, unknown>
    expect(res).toMatchObject({ isError: true, structured: { observed: true } })
    expect(res.code).toBeUndefined()
    expect(res.partial).toBeUndefined()
    expect(res.cancelledBy).toBeUndefined()
    expect((await s.log.scan({ type: 'effect/settled', limit: 10 })).at(-1)?.data).toMatchObject({
      outcome: 'error',
    })
    // And a real cut still settles 'aborted', so the two are now distinguishable.
    const hang = await atTools([toolTurn('read', {})], withTool(readTool(() => new Promise(() => undefined))))
    hang.session.preset = {
      ...hang.session.preset,
      tools: { ...hang.session.preset.tools, timeoutMs: 5, timeouts: {} },
    }
    await hang.session.runToolsPhase()
    expect((await hang.log.scan({ type: 'effect/settled', limit: 10 })).at(-1)?.data).toMatchObject({
      outcome: 'aborted',
    })
  })

  it('a planned call whose tool/call row is outside the scan window is dropped, not run with no args', async () => {
    const seen: unknown[] = []
    const s = await atTools(
      [toolTurn('read', { path: 'a' })],
      withTool(
        readTool(async (a) => {
          seen.push(a)
          return { content: [{ type: 'text' as const, text: 'ok' }] }
        }),
      ),
    )
    const op = s.session.op() as { phase: { batch: { calls: Array<{ toolUseId: string }> } } }
    // Stand in for a counter and a ledger that disagree about which rows this batch covers.
    const planned = op.phase.batch.calls[0] as { toolUseId: string }
    planned.toolUseId = 'ghost'
    await s.session.runToolsPhase()
    expect(seen).toHaveLength(0)
    expect(await s.log.scan({ type: 'tool/result', limit: 5 })).toHaveLength(0)
    expect((await s.log.scan({ type: 'x/core/invariant', limit: 5 }))[0]?.data).toMatchObject({
      kind: 'tool-args-missing',
    })
    // The batch still closes rather than stalling the turn on a call it cannot run.
    expect(s.session.op()?.phase).toMatchObject({ kind: 'checkpoint' })
  })
})

it('closes a repeated identical Core hook denial after the third refusal', async () => {
  const s = await atTools([toolTurn('read', { path: 'a' })], withTool(readTool()))
  s.session.hooks = {
    ...s.session.hooks,
    toolCall: async (_p, denied) => {
      denied?.('plugin/test')
      return { allow: false, reason: 'denied' }
    },
  }
  const outcome = await s.session.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(outcome.reason).toBe('blocked')
  expect(await s.log.scan({ type: 'tool/result', limit: 10 })).toHaveLength(3)
})

it.each([
  ['main', 'native'],
  ['other', 'native'],
  ['main', 'loop'],
  ['other', 'loop'],
])('checks a reviewed lane revision at the first effect admission (%s, %s)', async (lane, reviewer) => {
  const { session, log } = await atTools([toolTurn('read', {})], withTool(readTool()))
  const review = async () => {
    await log.append([
      session.ev('x/core/tool-reminder', { toolUseId: 'sibling', reminders: [] }, { ignorable: true, lane }),
    ])
    return { allow: true as const }
  }
  if (reviewer === 'native') session.hooks.toolCall = review
  else {
    session.hooks.hasToolCall = () => false
    session.loopEvents.on('before_tool_call', review)
  }
  await session.runToolsPhase()
  const rows = await log.scan({ type: 'tool/result', limit: 2 })
  expect(rows[0]?.data).toMatchObject(lane === 'main' ? { code: 'HOOK_DENIED' } : { isError: false })
})
