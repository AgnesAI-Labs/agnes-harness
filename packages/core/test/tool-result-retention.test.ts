import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResultStamp, VerifiedAuthSnapshot } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolDef } from '@agnes/extension-api'
import { createContextSpillStore } from '@agnes/host-artifacts'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { ContentBlock, Provider } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { afterEach, expect, it, vi } from 'vitest'
import { LoopEventRegistry } from '../src/loop/events.js'
import { ToolRegistry } from '../src/registry/tools.js'
import type { SessionDeps } from '../src/step/session.js'
import { fakeProvider, type Script, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'

const pins = { assembly: 'layered', results: 'typed', summary: 'structured-sync', refs: 'scoped-v1' } as const
const close: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of close.splice(0).reverse()) await c()
})

async function run(tool: ToolDef, scripts: Script[], deps: Partial<SessionDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agh-retained-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  close.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const source = fakeProvider(scripts)
  const provider: Provider = {
    ...source,
    physicalSendGate: true,
    async *infer(wire, transport) {
      const check = await transport.beforePhysicalSend!({
        attemptId: 'a' + source.calls,
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
      })
      check?.()
      transport.onPhysicalDispatch?.()
      yield* source.infer(wire, transport)
    },
  }
  const registry = new ToolRegistry()
  registry.add(tool, {
    source: 'fixture',
    trust: 'builtin',
    packageIdentity: 'fixture-read',
    packageVersion: '1.0.0',
  })
  const spills = createContextSpillStore(dir)
  const { session, log } = await openSession({
    contextArtifactApproval: Object.assign(spills.approval, {
      stage: async (scope: Parameters<typeof spills.stage>[0], text: string) => {
        await spills.stage(scope, text)
      },
    }),
    ...deps,
    provider,
    registry,
    clock: Date.now,
    tracked: {
      storage,
      contextPipeline: pins,
      contextStart: [
        {
          type: 'session/start',
          origin: 'system',
          trust: 'trusted',
          actor,
          data: {
            key: 'k',
            contextPipeline: pins,
            agnesVersion: 'test',
            resolvedProfileHash: null,
            preset: null,
          },
        },
      ],
    },
    historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: 'a'.repeat(64) }) },
    resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => ({
      ctx: {
        principal: 'p',
        workspace: 'w',
        workspaceBindingHash: 'b'.repeat(64),
        viewSession: session,
        viewIncarnation: incarnation,
        lane,
        purpose,
      },
      current: () => true,
      deps: [],
      snapshot: {} as VerifiedAuthSnapshot,
    }),
  })
  close.push(() => session.close())
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Observe the source.' }] })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  const receipts = await log.scan({ type: 'tool/result', limit: 10 })
  const rows = await log.scan({ type: 'x/core/tool-retention', limit: 10 })
  return {
    log,
    receipts,
    records: rows.map(
      (r) =>
        r.data as unknown as {
          sourceEventId: string
          stamp: ResultStamp
          decision: string
          archiveState: string
          viewComplete: boolean
        },
    ),
    requests: source.requests,
  }
}

const once = 'nonce=反复🙂"9'
const raw = 'start '.repeat(7000) + '\n' + once + '\n' + ' end'.repeat(12000)
function onceTool() {
  const tool: ToolDef = readTool(async () => ({ content: [{ type: 'text', text: raw }] }))
  return {
    ...tool,
    meta: {
      ...tool.meta,
      resultPolicy: {
        volatility: 'transient',
        rereadCost: 'unavailable',
        evidenceFields: ['nonce'],
      } as const,
    },
  }
}

it('settles once and keeps exact ledger evidence if the private archive fails', async () => {
  const stage = vi.fn(async (_scope: unknown, _text: string) => {})
  const { log, receipts, records, requests } = await run(
    onceTool(),
    [toolTurn('read', {}), textTurn('done')],
    {
      contextArtifactApproval: Object.assign(async () => undefined, {
        stage,
        withSettlement: async () => {
          throw new Error('offline')
        },
      }),
    },
  )
  expect(stage.mock.calls[0]).toEqual([
    expect.objectContaining({
      session: 'k',
      lane: 'main',
      effectId: expect.any(String),
      incarnation: expect.any(String),
    }),
    raw,
  ])
  expect(stage.mock.calls[0]?.[0]).not.toHaveProperty('resultId')
  expect(receipts).toHaveLength(1)
  expect(records[0]).toMatchObject({
    decision: 'protected',
    archiveState: 'failed',
    sourceEventId: receipts[0]!.id,
    stamp: { refresh: null, archive: null },
  })
  const { block, bytes, spanSha } = records[0]!.stamp.evidence[0]!
  const content = (receipts[0]!.data as { content: ContentBlock[] }).content[block]
  if (content?.type !== 'text') throw new Error('missing final observation')
  expect(
    Buffer.from(content.text)
      .subarray(...bytes)
      .toString(),
  ).toBe(once)
  expect(spanSha).toBe(sha256Hex(once))
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('反复')
  expect(JSON.stringify(receipts)).not.toContain('artifact://')
  expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
  expect(
    (await log.scan({ type: 'effect/settled', limit: 10 })).some(
      (e) => (e.data as { outcome: string }).outcome === 'ok',
    ),
  ).toBe(true)
})

it('publishes only the post-hook view and never restores removed evidence from quarantine', async () => {
  const loopEvents = new LoopEventRegistry()
  loopEvents.on('after_tool_result', async () => ({
    result: { content: [{ type: 'text', text: 'Reviewed result.' }] },
  }))
  const staged: string[] = []
  const { receipts, records } = await run(onceTool(), [toolTurn('read', {}), textTurn('done')], {
    loopEvents,
    contextArtifactApproval: Object.assign(async () => undefined, {
      stage: async (_scope: unknown, text: string) => {
        staged.push(text)
      },
    }),
  })
  expect(staged).toContain(raw)
  expect(records[0]!.stamp.evidence).toEqual([])
  expect(records[0]!.stamp.archive).toBeNull()
  expect(JSON.stringify(receipts)).not.toContain('反复')
  expect(JSON.stringify(receipts)).toContain('Reviewed result.')
})

it('binds freshness to the admitted read arguments and leaves the first observation fixed', async () => {
  let rev = 0
  const tool: ToolDef = readTool(async () => ({
    structured: { version: 'v' + ++rev },
    content: [{ type: 'text', text: 'value v' + rev }],
  }))
  tool.parameters = Type.Object({ path: Type.String(), save_to: Type.Optional(Type.String()) })
  tool.meta = { ...tool.meta, resultPolicy: { volatility: 'volatile', rereadCost: 'cheap', maxAgeMs: 0 } }
  tool.policyVersion = 'dynamic-v1'
  tool.classify = (args) => ({
    isReadOnly: !('save_to' in args),
    isDestructive: !!('save_to' in args),
    replay: 'save_to' in args ? 'never' : 'safe',
    requiresApproval: 'never',
    approvalScopes: [],
  })
  const { records, requests } = await run(tool, [
    toolTurn('read', { path: 'x' }),
    toolTurn('read', { path: 'x' }),
    toolTurn('read', { path: 'x', save_to: 'y' }),
    textTurn('done'),
  ])
  expect(records.map((r) => r.stamp.sourceVersion)).toEqual(['v1', 'v2', 'v3'])
  expect(records.every((r) => r.decision === 'require-source')).toBe(true)
  expect(records[0]!.stamp.refresh).toMatchObject({
    toolId: 'read',
    policyVersion: 'dynamic-v1',
    normalizedReadArgs: { path: 'x' },
  })
  expect(records[2]!.stamp.refresh).toBeNull()
  const observations = (n: number) => requests[n]!.messages.filter((m) => m.role === 'tool_result')
  expect(observations(2)[0]).toEqual(observations(1)[0])
  expect(JSON.stringify(observations(1))).toContain('request a new read')
})

it('resolves the stamped alias to the verified final bytes in the receipt batch', async () => {
  const { log, records, receipts, requests } = await run(onceTool(), [toolTurn('read', {}), textTurn('done')])
  const record = records[0]!
  expect(record.archiveState).toBe('verified')
  const entry = log.contextRef('main', record.stamp.archive!)
  expect(entry).toMatchObject({
    objectKind: 'artifact',
    origin: { eventId: receipts[0]!.id },
    deps: expect.arrayContaining([
      ...record.stamp.deps,
      {
        origin: { session: 'k', incarnation: entry!.origin.incarnation, lane: 'main' },
        requiredSeq: receipts[0]!.seq,
      },
    ]),
  })
  const blocks = (receipts[0]!.data as { content: ContentBlock[] }).content
  const view = blocks.find((b) => b.type === 'text' && b.text.includes(once))
  if (view?.type !== 'text') throw new Error('no protected inline observation')
  expect(entry!.objectDigest).toBe(sha256Hex(view.text))
  expect(entry!.objectDigest).not.toBe(sha256Hex(raw))
  expect(JSON.stringify(requests.at(-1)!.messages)).toContain(record.stamp.archive)
  expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
})

it('uses the private channel inside the source guard when Host projects the tool context', async () => {
  // Load the public plugin entry independently, as a Host does. Its source belongs to a
  // separate TypeScript project, while this fixture drives the real Core invocation.
  const pluginEntry = new URL('../../base/extensions/tools-core/src/index.ts', import.meta.url)
  const { TOOLS_CORE }: { TOOLS_CORE: readonly ToolDef[] } = await import(pluginEntry.href)
  const memoryTool = TOOLS_CORE.find((t) => t.name === 'memory_recall')!
  const tool = onceTool()
  tool.execute = async (_args, ctx) =>
    memoryTool.execute(
      { query: 'receipt' },
      {
        ...ctx,
        memory: {
          recall: async () => ({
            revision: 'v1',
            truncated: false,
            hits: [
              {
                layer: 'workspace',
                path: 'fixture',
                lineStart: 1,
                lineEnd: 3,
                text: raw,
                score: 1,
              },
            ],
          }),
        },
      },
    )
  const stage = vi.fn(async (_scope: unknown, _text: string) => {})
  const { log, records, receipts } = await run(tool, [toolTurn('read', {}), textTurn('done')], {
    contextArtifactApproval: Object.assign(async () => undefined, { stage }),
  })
  expect(stage.mock.calls.map((call) => call[1])).toEqual([expect.stringContaining(raw)])
  expect(records[0]!.stamp.evidence).toHaveLength(1)
  expect(JSON.stringify(receipts[0]!.data)).toContain('反复')
  expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
})
