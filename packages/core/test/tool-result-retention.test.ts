import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { VerifiedAuthSnapshot } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { ToolDef } from '@agnes/extension-api'
import {
  CONTEXT_SPILL_DATABASE,
  collectContextSpills,
  createContextSpillStore,
  createLocalArtifactReadStore,
  createSpillProjection,
} from '@agnes/host-artifacts'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { ContentBlock, Provider } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { afterEach, expect, it, vi } from 'vitest'
import { LoopEventRegistry } from '../src/loop/events.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { CompactionRunner } from '../src/step/compaction.js'
import type { SessionDeps } from '../src/step/session.js'
import { fakeProvider, offlineBounds, type Script, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, openWorldTool, readTool, testFsOps, writeTool } from './helpers/open-session.js'
import { record as modelRecord } from './helpers/side-call-session.js'

const typedPins = {
  assembly: 'layered',
  results: 'typed',
  summary: 'structured-sync',
  refs: 'scoped-v1',
} as const
const close: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const c of close.splice(0).reverse()) await c()
})

type TestOptions = Partial<SessionDeps> & {
  seams?: ReturnType<typeof fakeSeams>
  fsOps?: ReturnType<typeof testFsOps>
}
async function run(
  tool: ToolDef,
  scripts: Script[],
  deps: TestOptions = {},
  options: {
    builtin?: boolean
    reason?: 'completed' | 'budget'
    resumePolicy?: ToolDef['meta']['resultPolicy']
    drive?: (session: import('../src/step/session.js').SessionImpl) => Promise<void>
    beforeRun?: (session: import('../src/step/session.js').SessionImpl) => Promise<void>
    spillClock?: () => number
    results?: 'typed' | 'legacy'
    assembly?: 'legacy' | 'layered'
    review?: (
      port: NonNullable<SessionDeps['contextArtifactApproval']>,
      dir: string,
    ) => NonNullable<SessionDeps['contextArtifactApproval']>
  } = {},
) {
  const pins = {
    ...typedPins,
    assembly: options.assembly ?? typedPins.assembly,
    results: options.results ?? typedPins.results,
  }
  const dir = mkdtempSync(join(tmpdir(), 'agh-retained-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  close.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const source = fakeProvider(scripts)
  const provider: Provider = {
    ...source,
    models: () => [modelRecord({ contextWindow: 1000000 })],
    localBounds: (wire) => {
      const { requestBytes } = offlineBounds(wire)!
      return { requestBytes, inputTokens: Math.ceil(requestBytes / 4) }
    },
    physicalSendGate: true,
    async *infer(wire, transport) {
      const attemptId = 'a' + source.calls
      const check = await transport.beforePhysicalSend!({
        attemptId,
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
      })
      check?.()
      transport.onPhysicalDispatch?.()
      for await (const event of source.infer(wire, transport)) {
        if (wire.kind === 'summary' && event.type === 'done')
          transport.observeTerminal?.({
            attemptId,
            provider: 'fixture',
            account: 'default',
            finishReasons: [event.reason],
            inputTotal: 10,
            output: 5,
          })
        yield event
      }
    },
  }
  const registry = new ToolRegistry()
  const registration = {
    source: options.builtin ? 'agnes/tools-core' : 'fixture',
    trust: 'builtin' as const,
    packageIdentity: 'fixture-read',
    packageVersion: '1.0.0',
  }
  const remove = registry.add(tool, registration)
  const spills = createContextSpillStore(dir, options.spillClock)
  const port = Object.assign(spills.approval, {
    stage: async (scope: Parameters<typeof spills.stage>[0], text: string) => {
      await spills.stage(scope, text)
    },
  })
  const { session, log } = await openSession({
    contextArtifactApproval: options.review?.(port, dir) ?? port,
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
  await options.beforeRun?.(session)
  if (options.resumePolicy) {
    for (let n = 0; n < 8 && session.op()?.phase.kind !== 'tools'; n++) await session.step()
    expect(session.op()?.phase.kind).toBe('tools')
    remove()
    registry.add({ ...tool, meta: { ...tool.meta, resultPolicy: options.resumePolicy } }, registration)
    await session.rehydrateTurn(session.op()!)
  }
  if (options.drive) await options.drive(session)
  else
    expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
      options.reason ?? 'completed',
    )
  const receipts = await log.scan({ type: 'tool/result', limit: 10 })
  const records = log.contextToolRetentions('main')
  for (const r of records) expect(log.contextToolRetention('main', r.sourceEventId, r.origin.seq)).toEqual(r)
  return {
    dir,
    storage,
    session,
    log,
    receipts,
    records,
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

it('settles once without unreviewed bytes if private staging exceeds quota', async () => {
  const stage = vi.fn(async (_scope: unknown, _text: string) => {})
  const { log, receipts, records, requests } = await run(
    onceTool(),
    [toolTurn('read', {}), textTurn('done')],
    {
      contextArtifactApproval: Object.assign(async () => undefined, {
        stage,
        withSettlement: async () => {
          throw new Error('context spill quota exceeded')
        },
      }),
    },
  )
  expect(stage).not.toHaveBeenCalled()
  expect(receipts).toHaveLength(1)
  expect(records[0]).toMatchObject({
    decision: 'unavailable',
    archiveState: 'failed',
    sourceEventId: receipts[0]!.id,
    stamp: { refresh: null, archive: null },
  })
  expect(records[0]!.stamp.evidence).toEqual([])
  expect(log.contextRefHighWater('main')).toBe(0)
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('反复')
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('Tool output unavailable')
  expect(JSON.stringify(receipts)).not.toContain('artifact://')
  expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
  expect(
    (await log.scan({ type: 'effect/settled', limit: 10 })).some(
      (e) => (e.data as { outcome: string }).outcome === 'ok',
    ),
  ).toBe(true)
})

it('publishes only the post-hook view without staging the raw result', async () => {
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
  expect(staged).toEqual([])
  expect(records[0]!.stamp.evidence).toEqual([])
  expect(records[0]!.stamp.archive).toBeNull()
  expect(JSON.stringify(receipts)).not.toContain('反复')
  expect(JSON.stringify(receipts)).toContain('Reviewed result.')
})

it.each(['legacy', 'layered'] as const)('binds %s freshness to admitted read arguments', async (assembly) => {
  let rev = 0
  const file = `opening\n${'任意'.repeat(2200)}\nmiddle\n${'x'.repeat(14000)}\nclosing`
  const tool: ToolDef = readTool(async () => ({
    structured: {
      version: 'unrelated-format',
      sourceObservation: { version: 'v' + ++rev, captureComplete: true, viewComplete: true },
    },
    // Even the same rendered bytes need an independent delivery when the version changes.
    content: [{ type: 'text', text: file }],
  }))
  tool.parameters = Type.Object({ path: Type.String(), save_to: Type.Optional(Type.String()) })
  tool.meta = { ...tool.meta, resultPolicy: { volatility: 'volatile', rereadCost: 'cheap', maxAgeMs: 0 } }
  tool.meta.paths = [
    { arg: 'path', access: 'read' },
    { arg: 'save_to', access: 'write' },
  ]
  tool.policyVersion = 'dynamic-v1'
  tool.classify = (args) => ({
    isReadOnly: !('save_to' in args),
    isDestructive: !!('save_to' in args),
    replay: 'save_to' in args ? 'never' : 'safe',
    requiresApproval: 'never',
    approvalScopes: [],
  })
  const fsOps = testFsOps()
  fsOps.preflight = async (path) => {
    await fsOps.stat(path)
  }
  const { records, requests, session } = await run(
    tool,
    [
      toolTurn('read', { path: 'x' }),
      toolTurn('read', { path: 'x' }),
      toolTurn('read', { path: 'x', save_to: 'y' }),
      textTurn('done'),
    ],
    { fsOps },
    { builtin: true, assembly },
  )
  expect(records.map((r) => r.stamp.sourceVersion)).toEqual(['v1', 'v2', 'v3'])
  expect(records.map((r) => r.decision)).toEqual(['require-source', 'require-source', 'inline'])
  expect(records[0]!.stamp.refresh).toMatchObject({
    toolId: 'read',
    policyVersion: 'dynamic-v1',
    normalizedReadArgs: { path: 'x' },
  })
  expect(records[2]!.stamp.refresh).toBeNull()
  const observations = (n: number) => requests[n]!.messages.filter((m) => m.role === 'tool_result')
  expect(observations(2)[0]).toEqual(observations(1)[0])
  expect(JSON.stringify(observations(1))).not.toContain('unverified')
  expect((observations(1)[0]!.content[0] as { text: string }).text).toMatch(/closing\n\[Observed /)
  if (assembly === 'legacy') {
    expect(JSON.stringify(observations(3)[0])).toContain('re-invoke read')
    return
  }
  // A mutation invalidates both earlier reads. Only the tail can change after first delivery.
  const prior = requests[2]!.messages
  expect(observations(2)[1]!.content).toMatchObject([{ type: 'text', text: expect.stringContaining(file) }])
  expect(requests[3]!.messages.slice(0, prior.length)).toEqual(prior)
  const tail = JSON.stringify(requests[3]!.messages.slice(prior.length))
  expect(tail).toContain('2 historical tool observations')
  expect(tail.match(/re-invoke read/g)).toHaveLength(1)
  expect(tail).toContain('read-only')
  expect(tail).toContain('already visible')
  expect(tail).toContain('Never repeat side effects')
  await session.setToolFilter({ deny: ['read'] })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'What is current?' }] })
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  const sent = requests[3]!.messages
  expect(requests[4]!.messages.slice(0, sent.length)).toEqual(sent)
  const next = JSON.stringify(requests[4]!.messages.slice(sent.length))
  expect(next).toContain('3 historical tool observations')
  expect(next).not.toContain('re-invoke read')
  expect(next).toContain('Never repeat side effects')
  for (const [i, receipt] of observations(4).entries())
    expect((records[i] as { deliveredBytes?: number }).deliveredBytes).toBeGreaterThanOrEqual(
      Buffer.byteLength(JSON.stringify(receipt)),
    )
})

async function compactReceiptTurn(session: Awaited<ReturnType<typeof run>>['session'], lastReceipt: number) {
  session.d.provider.count = async (wire) => {
    const body = wire.messages[0]?.content[0]
    const size = body?.type === 'text' ? Math.ceil(body.text.length / 4) : 0
    return {
      source: 'local-tokenizer',
      modelSnapshot: 'offline',
      tokens: Math.ceil(offlineBounds(wire)!.requestBytes / 4),
      boundHash: wire.derivedHash,
      contentTokens: { input: size, output: size },
    }
  }
  session.compaction = new CompactionRunner({
    engine: {
      shouldCompact: () => false,
      async compact(input) {
        const end = input.conversation.findIndex((n) => n.seq === lastReceipt) + 1
        return {
          kind: 'replacement',
          mode: 'summary',
          range: [input.conversation[0]!.seq, input.conversation[end]!.seq],
          text: 'The user asked to observe the source [1].',
        }
      },
    },
    onCompact: async () => {},
  })
  await session.requestCompaction({ actor, admissionId: 'replace-first' })
  expect(await session.runCompaction()).toEqual({ phase: 'checkpoint' })
}

it.each(['archived', 'reader removed', 'partial'])(
  'keeps a completed file reading turn without sending a large receipt for summarization (%s)',
  async (mode) => {
    const registered = (
      await import(new URL('../../base/extensions/tools-core/src/index.ts', import.meta.url).href)
    ).TOOLS_CORE as ToolDef[]
    const read = registered.find((t) => t.name === 'read')!
    const file =
      'Station inventory\n' + 'Record of an earlier station measurement.\n'.repeat(570) + 'Earlier total: 318'
    const fsOps = testFsOps()
    fsOps.read = async () => new TextEncoder().encode(file)
    const brief = 'The observed total was 318. Check it again before making a change.'
    const scripts = [
      toolTurn('read', { path: 'report.txt', ...(mode === 'partial' && { limit: 380 }) }),
      textTurn(brief),
    ]
    const local = mode === 'archived'
    if (mode !== 'partial') scripts.push(textTurn('The previous observation was recorded [1].'))
    scripts.push(textTurn('Acknowledged.'))
    const { requests, records, receipts, log } = await run(
      read,
      scripts,
      { fsOps },
      {
        builtin: true,
        drive: async (s) => {
          const signal = new AbortController().signal
          const a = await s.run({ until: 'turn-end', signal })
          expect(a.reason, JSON.stringify(a)).toBe('completed')
          const { createDefaultCompactionEngine } = await import(
            new URL('../../base/extensions/compaction/src/engine.ts', import.meta.url).href
          )
          const engine = await createDefaultCompactionEngine().create()
          s.compaction = new CompactionRunner({
            engine: { ...engine, shouldCompact: () => !s.surface().some((n) => n.masked) },
            onCompact: async () => {},
          })
          s.preset.compaction.keepRecentTokens = 1
          s.preset.compaction.reserveTokens = 3000
          s.preset.model.contextWindow = { primary: 12000 }
          s.preset.model.maxTokens = 512
          s.d.provider.count = async (wire) => {
            const body = wire.messages[0]?.content[0]
            const size = body?.type === 'text' ? Math.ceil(body.text.length / 4) : 0
            const original = JSON.stringify(wire.messages).includes('Record of an earlier station')
            return {
              source: 'local-tokenizer',
              modelSnapshot: 'offline',
              tokens:
                wire.slot === 'primary' && wire.system
                  ? original
                    ? 10000
                    : 2000
                  : Math.ceil(offlineBounds(wire)!.requestBytes / 4),
              boundHash: wire.derivedHash,
              contentTokens: { input: size, output: size },
            }
          }
          if (mode === 'reader removed') await s.setToolFilter({ deny: ['read'] })
          await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Do not edit anything.' }] })
          const b = await s.run({ until: 'turn-end', signal })
          expect(b.reason, JSON.stringify(b)).toBe('completed')
        },
      },
    )
    expect(records).toHaveLength(1)
    expect(receipts).toHaveLength(1)
    expect(requests.filter((r) => r.kind === 'summary')).toHaveLength(mode === 'reader removed' ? 1 : 0)
    if (!local) {
      if (mode === 'partial') {
        expect(await log.scan({ type: 'x/core/context-summary', limit: 1 })).toHaveLength(0)
        expect(JSON.stringify(requests.at(-1)!.messages)).toContain('Record of an earlier station')
      }
      return
    }
    expect(await log.scan({ type: 'x/core/context-summary', limit: 1 })).toHaveLength(1)
    expect(JSON.stringify(receipts)).toContain('Record of an earlier station')
    const last = JSON.stringify(requests.at(-1)!.messages)
    expect(last).toContain('Observe the source.')
    expect(last).toContain('Do not edit anything.')
    expect(last).toContain(brief)
    expect(last).toContain('Earlier total: 318')
    expect(last).not.toContain('Record of an earlier station')
    expect(last).toMatch(/historical|earlier snapshot/i)
  },
)

it('confirms only matching, visible complete file reads and retains each original observation', async () => {
  const registered = (
    await import(new URL('../../base/extensions/tools-core/src/index.ts', import.meta.url).href)
  ).TOOLS_CORE as ToolDef[]
  const read = registered.find((t) => t.name === 'read')!
  const file = `intro\n${'a rather long line from a configuration file\n'.repeat(360)}old value`
  const fsOps = testFsOps()
  let source = file
  fsOps.read = async () => {
    if (!source) throw Object.assign(new Error('File disappeared'), { code: 'ENOENT' })
    return new TextEncoder().encode(source)
  }
  const path = 'config'
  const check = (input = 22000) => {
    const call = toolTurn('read', { path })
    call.find((e) => e.type === 'usage')!.tokens.input = input
    return call
  }
  const scripts = [
    check(),
    textTurn('first '.repeat(1600)),
    check(),
    check(29000),
    toolTurn('read', { path, offset: 1 }),
    toolTurn('read', { path: 'copy' }),
    textTurn('checked'),
    check(),
    textTurn('changed'),
    check(),
    textTurn('missing'),
  ]
  const preset = presetDefaults()
  const { receipts, records, requests, log, session } = await run(
    read,
    scripts,
    {
      contextRecall: true,
      fsOps,
      preset: { ...preset, model: { ...preset.model, contextWindow: { primary: 32000 } } },
    },
    {
      builtin: true,
      drive: async (s) => {
        const finish = async () =>
          expect((await s.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
            'completed',
          )
        await finish()
        for (source of [file, file.replace('old value', 'new value'), '']) {
          await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Check again.' }] })
          await finish()
        }
      },
    },
  )
  const views = requests.at(-1)!.messages.filter((m) => m.role === 'tool_result')
  expect(views.map((m) => m.toolUseId)).toEqual(
    receipts.map((e) => (e.data as { toolUseId: string }).toolUseId),
  )
  const texts = views.map((m) => (m.content[0] as { text: string }).text)
  expect(texts).toHaveLength(7)
  expect(texts[0]).toContain('old value')
  for (const i of [1, 2]) {
    const record = records[i]!
    expect(record.viewComplete).toBe(true)
    expect(texts[i]).toContain('same file version')
    expect(texts[i]).toContain(`row ${receipts[0]!.seq}`)
    expect(texts[i]).toContain(record.stamp.observedAt)
    expect(texts[i]).not.toContain(record.stamp.sourceVersion)
    expect(texts[i]!.length).toBeLessThan(texts[0]!.length / 10)
    expect(JSON.stringify(receipts[i]!.data)).toContain('old value')
    expect(log.contextRef('main', record.stamp.archive!)?.origin.seq).toBe(receipts[i]!.seq)
    expect(JSON.stringify(receipts[i]?.data)).toContain('artifact://')
    expect(texts[i]).not.toContain('artifact://')
    expect(texts[i]).toContain(`[session_ref_read ref=${record.stamp.archive} mode=snapshot]`)
    expect(log.contextRef('main', record.stamp.archive!)?.spanSha).toBe(
      log.contextRef('main', records[0]!.stamp.archive!)?.spanSha,
    )
  }
  expect(texts[3]).toContain('old value')
  expect(texts[4]).toContain('old value')
  expect(texts[5]).toContain('new value')
  expect(views[6]!.isError).toBe(true)
  const afterFailure = JSON.stringify(requests.at(-1)!.messages.slice(-1))
  expect(afterFailure).toContain('current value is unknown')
  expect(afterFailure).not.toContain('re-invoke read')
  for (const wire of requests) {
    const shown = wire.messages.filter((m) => m.role === 'tool_result')
    expect(shown).toEqual(views.slice(0, shown.length))
  }
  await compactReceiptTurn(session, receipts[0]!.seq)
  expect(session.surface().some((n) => n.kind === 'summary')).toBe(true)
  await session.run({ until: 'idle', signal: new AbortController().signal })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'What was in the file?' }] })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  const after = requests.at(-1)!.messages.filter((m) => m.role === 'tool_result')
  expect(after[0]!.toolUseId).toBe(views[1]!.toolUseId)
  expect(JSON.stringify(after[0])).toContain('old value')
  expect(JSON.stringify(after[1])).toContain(`row ${receipts[1]!.seq}`)
  // A new authority may read the same history, but cannot inherit an earlier read confirmation.
  vi.spyOn(session.d.historyAuthorizer!, 'authorize').mockReturnValue({
    allow: true,
    authEpoch: 'b'.repeat(64),
  })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Review the evidence.' }] })
  expect((await session.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
    'completed',
  )
  const reauthorized = requests.at(-1)!.messages.filter((m) => m.role === 'tool_result')
  expect(JSON.stringify(reauthorized[1])).toContain('old value')
  expect(JSON.stringify(reauthorized[1])).not.toContain('same file version')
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
      {
        origin: { session: 'k', incarnation: entry!.origin.incarnation, lane: 'main' },
        requiredSeq: receipts[0]!.seq,
      },
    ]),
  })
  for (const dependency of record.stamp.deps)
    expect(
      entry!.deps.find(
        (d) =>
          d.origin.session === dependency.origin.session &&
          d.origin.incarnation === dependency.origin.incarnation &&
          d.origin.lane === dependency.origin.lane,
      )?.requiredSeq,
    ).toBeGreaterThanOrEqual(dependency.requiredSeq)
  const blocks = (receipts[0]!.data as { content: ContentBlock[] }).content
  const view = blocks.find((b) => b.type === 'text' && b.text.includes(once))
  if (view?.type !== 'text') throw new Error('no protected inline observation')
  expect(entry!.objectDigest).toBe(sha256Hex(view.text))
  expect(entry!.objectDigest).not.toBe(sha256Hex(raw))
  expect(JSON.stringify(requests.at(-1)!.messages)).toContain(record.stamp.archive)
  expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
})

it('keeps guarded evidence without staging unapproved memory text', async () => {
  // Load the public plugin entry independently, as a Host does. Its source belongs to a
  // separate TypeScript project, while this fixture drives the real Core invocation.
  const pluginEntry = new URL('../../base/extensions/tools-core/src/index.ts', import.meta.url)
  const { TOOLS_CORE }: { TOOLS_CORE: readonly ToolDef[] } = await import(pluginEntry.href)
  const memoryTool = TOOLS_CORE.find((t) => t.name === 'memory_recall')!
  const tool = { ...onceTool(), name: memoryTool.name, parameters: memoryTool.parameters }
  tool.execute = async (_args, ctx) =>
    memoryTool.execute(
      { query: 'receipt' },
      {
        ...ctx,
        memory: {
          recall: async () => ({
            revision: 'v1',
            truncated: true,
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
  const { log, records, receipts } = await run(
    tool,
    [toolTurn(tool.name, { query: 'receipt' }), textTurn('done')],
    {
      contextArtifactApproval: Object.assign(async () => undefined, { stage }),
    },
    { builtin: true },
  )
  expect(records[0]).toMatchObject({
    captureComplete: false,
    viewComplete: false,
    stamp: { sourceVersion: 'v1' },
  })
  expect(stage).not.toHaveBeenCalled()
  expect(records[0]!.stamp.evidence).toHaveLength(1)
  expect(JSON.stringify(receipts[0]!.data)).toContain('反复')
  expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
})

it('writes synthetic and failed outcomes without issuing observations even if a hook clears isError', async () => {
  const loopEvents = new LoopEventRegistry()
  loopEvents.on('after_tool_result', async () => ({
    result: { content: [{ type: 'text', text: 'Displayed success' }], isError: false },
  }))
  for (const results of ['typed', 'legacy'] as const)
    for (const tool of [
      writeTool(async () => {
        throw new Error('uncertain after dispatch')
      }) as ToolDef,
      readTool(async () => ({ content: [{ type: 'text', text: 'read failed' }], isError: true })) as ToolDef,
    ]) {
      const { log, receipts, records } = await run(
        tool,
        [toolTurn(tool.name, {}), textTurn('done')],
        {
          loopEvents,
        },
        { results, assembly: 'legacy' },
      )
      expect(receipts[0]?.data).toMatchObject({
        isError: true,
        ...(tool.name === 'write_note' ? { code: 'TOOL_OUTCOME_UNKNOWN' } : {}),
      })
      expect(records).toEqual([])
      expect(log.contextRefHighWater('main')).toBe(0)
      expect(
        (await log.scan({ type: 'effect/settled', limit: 20 })).map(
          (e) => (e.data as { outcome: string }).outcome,
        ),
      ).toContain(tool.name === 'read' ? 'error' : 'unknown')
    }
})

it('uses the exact Host selection for every receipt alias, inline block and subsequent physical request', async () => {
  const source = 'outside-start\n' + once + '\n' + 'outside-end '.repeat(1400)
  const execute = vi.fn(async () => ({
    content: [{ type: 'text' as const, text: source }],
    structured: { diagnostic: source },
    details: { preview: source },
  }))
  const start = Buffer.byteLength('outside-start\n'),
    end = start + Buffer.byteLength(once)
  const tool = { ...onceTool(), name: 'present', execute }
  const preset = presetDefaults()
  const observe = toolTurn(tool.name, {})
  observe.find((e) => e.type === 'usage')!.tokens.input = 29000
  const { receipts, records, log, requests } = await run(
    tool,
    [observe, textTurn('done')],
    { preset: { ...preset, model: { ...preset.model, contextWindow: { primary: 32000 } } } },
    {
      review: (port) =>
        Object.assign(
          async (b: Parameters<typeof port>[0]) => {
            const staged = await port(b)
            return staged && { ...staged, bytes: [start, end] as const, spanSha: sha256Hex(once) }
          },
          { stage: port.stage!, withSettlement: port.withSettlement! },
        ),
    },
  )
  expect(execute).toHaveBeenCalledTimes(1)
  expect(records[0]!.captureComplete).toBe(false)
  expect(records[0]!.viewComplete).toBe(false)
  expect(JSON.stringify(receipts)).not.toContain('artifact://')
  expect(JSON.stringify(receipts)).not.toContain('outside-')
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('outside-')
  expect(records[0]!.stamp.evidence).toEqual([
    { block: 0, bytes: [0, Buffer.byteLength(once)], spanSha: sha256Hex(once) },
  ])
  for (let n = 1; ; n++) {
    const ref = log.contextRef('main', ('r1.1.' + n) as `r1.${number}.${number}`)
    if (!ref) break
    expect(ref.spanSha).toBe(sha256Hex(once))
    expect(ref.byteBounds).toEqual(
      ref.objectKind === 'artifact' ? [start, end] : [0, Buffer.byteLength(once)],
    )
  }
  expect(log.contextRef('main', records[0]!.stamp.archive!)?.objectDigest).toBe(sha256Hex(source))
})

it.each(['first expiry', 'quota', 'resolve only', 'intersect'] as const)(
  'enforces the first private selection on all source aliases (%s)',
  async (mode) => {
    const source = 'hidden-before-' + 'x'.repeat(9000) + 'selected' + 'hidden-after'
    const start = source.indexOf('selected'),
      end = start + 8
    const ref = { sha256: sha256Hex(source), size: Buffer.byteLength(source), mime: 'text/plain' }
    const wrapped = JSON.stringify([{ type: 'text', text: source }])
    const wrapper = { sha256: sha256Hex(wrapped), size: Buffer.byteLength(wrapped), mime: 'application/json' }
    const authored = mode === 'resolve only' || mode === 'intersect'
    let time = 0
    const tool: ToolDef = {
      ...onceTool(),
      name: 'present',
      execute: async () => ({
        content: [
          { type: 'text', text: source },
          ...(authored ? [{ type: 'ref' as const, ref }] : []),
          ...(mode === 'intersect' ? [{ type: 'ref' as const, ref: wrapper }] : []),
        ],
        details: { preview: source },
      }),
    }
    const { records, log, receipts, requests } = await run(
      tool,
      [toolTurn(tool.name, {}), textTurn('done')],
      {},
      {
        spillClock: () => (time++ ? 120000 : 0),
        review: (port, dir) =>
          authored
            ? async ({ ref }) => {
                const json = ref.mime === 'application/json'
                const lo = mode === 'intersect' && !json ? 0 : start
                const hi = json ? Buffer.byteLength(source) : end
                return {
                  object: Buffer.from(json ? wrapped : source),
                  bytes: [lo, hi],
                  block: 0,
                  codec: json ? 'content-json-v1' : 'utf8',
                  spanSha: sha256Hex(source.slice(lo, hi)),
                  current: () => true,
                }
              }
            : mode === 'quota'
              ? createContextSpillStore(dir, Date.now, {
                  objectBytes: 4,
                  storedBytes: 4,
                  effectBytes: 4,
                  effectHolds: 1,
                  holds: 1,
                }).approval
              : port,
      },
    )
    expect(JSON.stringify([receipts, requests.at(-1)?.messages])).not.toMatch(
      /hidden-before|hidden-after|artifact:\/\//,
    )
    if (authored) {
      expect(records[0]?.stamp.archive).toBeTruthy()
      for (let n = 1; n <= (mode === 'intersect' ? 3 : 2); n++)
        expect(log.contextRef('main', ('r1.1.' + n) as 'r1.1.1')?.spanSha).toBe(sha256Hex('selected'))
    } else {
      expect(records[0]?.archiveState).toBe('failed')
      expect(log.contextRefHighWater('main')).toBe(0)
    }
  },
)

it('keeps undeclared 8192 and 8193 byte observations inline across the Host archive threshold', async () => {
  let size = 8191
  const { receipts, records, requests, session } = await run(
    readTool(async () => ({
      content: [{ type: 'text', text: 'm'.repeat(++size) }],
      structured: { version: 'wire-format' },
    })),
    [toolTurn('read', {}), toolTurn('read', {}), textTurn('noted '.repeat(1200)), textTurn('done')],
  )
  for (const [i, r] of receipts.entries()) {
    const value = 'm'.repeat(i + 8192)
    expect((r.data as { content: ContentBlock[] }).content[0]).toEqual({ type: 'text', text: value })
    expect(
      requests[i + 1]!.messages.some((m) =>
        m.content.some((b) => b.type === 'text' && b.text.includes(value)),
      ),
    ).toBe(true)
    expect(records[i]!.stamp).toMatchObject({
      policy: { volatility: 'transient', rereadCost: 'unavailable' },
      refresh: null,
      sourceVersion: null,
    })
  }
  expect(records[1]).toMatchObject({ decision: 'protected', archiveState: 'verified' })
  expect(JSON.stringify(receipts[1]?.data)).toContain('artifact://')
  const messages = requests[2]?.messages
  if (!messages?.length) throw new Error('missing third request messages')
  expect(JSON.stringify(messages)).not.toMatch(/artifact:\/\/|session_ref_read/)
  const signal = new AbortController().signal
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Keep working.' }] })
  await session.run({ until: 'turn-end', signal })
  await compactReceiptTurn(session, receipts[1]!.seq)
  expect(session.surface().some((n) => n.kind === 'summary')).toBe(true)
  await session.run({ until: 'idle', signal })
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Review both results.' }] })
  expect((await session.run({ until: 'turn-end', signal })).reason).toBe('completed')
  const quoted = requests
    .at(-1)!
    .messages.flatMap((m) => m.content.filter((b) => b.type === 'text' && b.text.includes('m'.repeat(8192))))
  expect(quoted.map((b) => b.type === 'text' && b.text.match(/m{8192,}/)?.[0].length)).toEqual([8192, 8193])
})

it('refuses to replace a one-time receipt when an approved text attachment has no inline copy', async () => {
  const evidence = ['separate evidence', 'second observation']
  const refs = evidence.map((text) => ({
    sha256: sha256Hex(text),
    size: Buffer.byteLength(text),
    mime: 'text/plain',
  }))
  const { session, log, records, receipts, requests } = await run(
    readTool(async () => ({
      content: [
        { type: 'text', text: 'inline evidence' },
        ...refs.map((ref) => ({ type: 'ref' as const, ref })),
      ],
    })),
    [toolTurn('read', {}), textTurn('noted '.repeat(1200)), textTurn('done')],
    { contextRecall: true },
    {
      review:
        () =>
        async ({ ref }) => {
          const text = evidence.find((value) => sha256Hex(value) === ref.sha256)
          if (text === undefined) throw new Error('missing attachment evidence')
          return {
            object: Buffer.from(text),
            codec: 'utf8',
            block: 0,
            bytes: [0, ref.size],
            spanSha: ref.sha256,
            current: () => true,
          }
        },
    },
  )
  expect(records[0]).toMatchObject({ decision: 'protected', archiveState: 'verified' })
  const body = requests[1]?.messages.find((m) => m.role === 'tool_result')?.content[0]
  if (body?.type !== 'text') throw new Error('missing receipt')
  expect(body.text).toContain('inline evidence')
  expect(body.text).not.toContain('artifact://')
  const hints = [...body.text.matchAll(/\[session_ref_read ref=(r1\.[0-9a-z]+\.\d+) mode=snapshot\]/g)]
  expect(hints).toHaveLength(refs.length)
  const eventId = receipts[0]?.id
  if (!eventId) throw new Error('missing receipt event id')
  for (const [i, ref] of refs.entries()) {
    expect(JSON.stringify(receipts[0])).toContain(ref.sha256)
    const hint = hints[i]?.[1]
    if (!hint) throw new Error('missing attachment reference')
    expect(log.contextRef('main', hint as `r1.${number}.${number}`)).toMatchObject({
      objectDigest: ref.sha256,
      origin: { eventId },
    })
  }
  await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Keep working.' }] })
  await session.run({ until: 'turn-end', signal: new AbortController().signal })
  await compactReceiptTurn(session, receipts[0]!.seq)
  expect(session.surface().some((n) => n.kind === 'summary')).toBe(false)
  expect(JSON.stringify(await log.scan({ type: 'x/core/compaction-failed', limit: 3 }))).toContain(
    'protected non-text tool receipt',
  )
})

it('delivers typed evidence to the second hook and records that same reviewed result', async () => {
  const loopEvents = new LoopEventRegistry()
  const views: string[] = []
  const replacement = JSON.stringify({
    padding: 'q'.repeat(50000),
    nonce: 'early hook bound must retain this',
  })
  loopEvents.on('after_tool_result', async () => ({
    result: { content: [{ type: 'text', text: replacement }] },
  }))
  loopEvents.on('after_tool_result', ({ result }) => {
    for (const b of result.content) if (b.type === 'text') views.push(b.text)
    return { result: structuredClone(result) }
  })
  const { records, receipts } = await run(onceTool(), [toolTurn('read', {}), textTurn('done')], {
    loopEvents,
  })
  const expected = '"nonce":"early hook bound must retain this"'
  expect(views).toContain('{' + expected + '}')
  expect(views.join('').length).toBeLessThan(32768)
  expect(records[0]!.stamp.evidence.map((e) => e.spanSha)).toEqual([sha256Hex(expected)])
  expect(JSON.stringify(receipts)).not.toContain('反复')
  expect(records[0]!.stamp.sourceVersion).toBeNull()
})

it('settles a real deferred public delivery once with the original policy and child effect', async () => {
  const ref = { sha256: 'd'.repeat(64), mime: 'application/json', size: 19 }
  const tool = onceTool()
  const execute = vi.fn<ToolDef['execute']>(async (_args, ctx) => ({
    content: [{ type: 'text', text: 'queued' }],
    deferred: {
      jobId: await ctx.artifacts.submitJob({ idempotencyKey: 'retained', payload: { prompt: 'fixture' } }),
    },
  }))
  const { log, records, receipts } = await run(
    { ...tool, execute },
    [toolTurn('read', {}), textTurn('done')],
    {
      timers: {
        setTimeout: (f, ms) => {
          if (ms === 50) queueMicrotask(f)
          return 0
        },
        clearTimeout() {},
      },
      preset: { ...presetDefaults(), deferred: { pollMs: 50 } },
      seams: fakeSeams({ artifacts: { poll: async (jobId) => ({ jobId, status: 'done', ref }) } }),
    },
  )
  expect(execute).toHaveBeenCalledTimes(1)
  expect(receipts).toHaveLength(1)
  expect(receipts[0]!.data).toMatchObject({
    content: [{ type: 'resource_link', uri: 'artifact://' + ref.sha256 }],
  })
  expect(records[0]).toMatchObject({
    sourceEventId: receipts[0]!.id,
    decision: 'unavailable',
    stamp: { policy: tool.meta.resultPolicy },
  })
  expect(log.contextRefHighWater('main')).toBe(0)
})

it('discards unreviewed MCP and ripgrep spills without staging bytes or registering readable roots', async () => {
  const entry = (path: string) => new URL('../../base/' + path, import.meta.url).href
  const { registerRemoteToolsStrict } = await import(entry('src/mcp/register.ts'))
  const defs: ToolDef[] = []
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
    'base64',
  )
  let mediaOnly = false,
    remoteError = false
  const rawBlocks = Array.from({ length: 3 }, (_, i) => ({
    type: 'text',
    text: 'mcp-private-' + i + 'x'.repeat(15000),
  }))
  const dispose = await registerRemoteToolsStrict(
    {
      tools: {
        register: (d: ToolDef) => {
          defs.push(d)
          return () => {}
        },
      },
      resources: { register: () => () => {} },
      self: { log: { warn() {} } },
    },
    {
      id: 'fixture',
      callTool: async () => ({
        content: mediaOnly
          ? [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]
          : rawBlocks,
        isError: remoteError,
      }),
      close: async () => {},
    },
    { id: 'fixture', transport: 'stdio', cmd: ['fixture'], defer: false },
    {
      mediaLimits: {
        maxImages: 2,
        maxBlocks: 4,
        maxBytesPerImage: 1024,
        maxPixelsPerImage: 4,
        maxAggregateBytes: 2048,
        maxAggregatePixels: 8,
      },
      catalog: [
        {
          name: 'lookup',
          description: 'offline fixture',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
      ],
    },
  )
  const { ripgrepGrepTool } = await import(entry('extensions/tools-search/src/tools/ripgrep.ts'))
  const search: ToolDef = {
    ...onceTool(),
    execute: async (_args, ctx) =>
      ripgrepGrepTool.execute(
        { path: 'file', pattern: 'hit', limit: 1 },
        {
          ...ctx,
          exec: async () => ({
            code: 0,
            stderr: '',
            truncated: false,
            stdout: [1, 2]
              .map((line) =>
                JSON.stringify({
                  type: 'match',
                  data: {
                    path: { text: '/w/file' },
                    lines: { text: 'hit-private-' + line },
                    line_number: line,
                  },
                }),
              )
              .join('\n'),
          }),
        },
      ),
  }
  try {
    for (const tool of [defs[0]!, search]) {
      const loopEvents = new LoopEventRegistry()
      loopEvents.on('after_tool_result', async () => ({
        result: { content: [{ type: 'text', text: 'Reviewed.' }] },
      }))
      const { log, dir, receipts, requests } = await run(tool, [toolTurn(tool.name, {}), textTurn('done')], {
        loopEvents,
      })
      expect(existsSync(join(dir, 'artifacts', CONTEXT_SPILL_DATABASE))).toBe(false)
      expect(JSON.stringify(receipts)).not.toContain('private-')
      expect(JSON.stringify(requests.at(-1))).not.toContain('private-')
      expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
    }
    mediaOnly = true
    const ref = { sha256: sha256Hex(png), size: png.length, mime: 'image/png' }
    for (const mode of ['removed', 'error', 'approved']) {
      remoteError = mode === 'error'
      const loopEvents = new LoopEventRegistry()
      if (mode === 'removed')
        loopEvents.on('after_tool_result', async () => ({
          result: { content: [{ type: 'text', text: 'Reviewed without media.' }] },
        }))
      let directory = ''
      const { log, receipts, dir } = await run(
        defs[0]!,
        [toolTurn(defs[0]!.name, {}), textTurn('done')],
        {
          loopEvents,
          seams: fakeSeams({
            artifacts: {
              put: async (bytes, meta) => {
                const folder = join(directory, 'artifacts', 'sha256', ref.sha256.slice(0, 2))
                mkdirSync(folder, { recursive: true })
                writeFileSync(join(folder, ref.sha256), bytes)
                return { sha256: sha256Hex(bytes), size: bytes.length, mime: meta?.mime ?? '' }
              },
            },
          }),
        },
        {
          review: (port, dir) => {
            directory = dir
            return port
          },
        },
      )
      const registered = await log.scan({ type: 'x/core/artifact.registered', limit: 10 })
      const read = createLocalArtifactReadStore({ dataDir: dir, maxArtifactBytes: 1024 }).get(
        ref,
        new AbortController().signal,
      )
      if (mode === 'approved') {
        expect(registered.map((e) => e.data)).toEqual([{ artifact: ref }])
        expect(JSON.stringify(receipts)).toContain(ref.sha256)
        await expect(read).resolves.toBeDefined()
      } else {
        expect(registered).toEqual([])
        expect(JSON.stringify(receipts)).not.toContain(ref.sha256)
        await expect(read).rejects.toThrow()
      }
    }
  } finally {
    await dispose()
  }
})

it('withholds refresh for historical reads, unidentified providers and extra resource roles', async () => {
  const registered = (
    await import(new URL('../../base/extensions/tools-core/src/index.ts', import.meta.url).href)
  ).TOOLS_CORE as ToolDef[]
  const builtin = registered.find((t) => t.name === 'read')!
  const tool: ToolDef = {
    ...builtin,
    execute: async () => ({
      structured: { version: 'payload-format' },
      content: [{ type: 'text', text: 'fixture' }],
    }),
  }
  const paths = ['artifact://snapshot', 'session-file://list', 'session-image://list', 'current']
  const { records, requests, receipts } = await run(
    tool,
    [...paths.map((path) => toolTurn('read', { path })), textTurn('done')],
    {},
    { builtin: true },
  )
  expect(receipts).toHaveLength(4)
  expect(receipts[0]?.data).toMatchObject({ isError: true, code: 'POLICY_DENIED' })
  expect(receipts.map((row) => !!records.find((r) => r.sourceEventId === row.id)?.stamp.refresh)).toEqual([
    false,
    false,
    false,
    true,
  ])
  expect(records.every((r) => r.stamp.sourceVersion === null)).toBe(true)
  const views = (i: number) => requests[i]!.messages.filter((m) => m.role === 'tool_result')
  for (let i = 1; i < paths.length; i++) expect(views(i + 1).slice(0, i)).toEqual(views(i))
  for (const paths of [
    [],
    [
      { arg: 'path', access: 'read' as const },
      { arg: 'backup', access: 'read' as const },
    ],
  ]) {
    const roles = { ...tool, meta: { ...tool.meta, paths } }
    const { records } = await run(
      roles,
      [toolTurn('read', { path: 'current' }), textTurn('done')],
      {},
      { builtin: true },
    )
    expect(records[0]?.stamp.refresh).toBeNull()
  }
})

it('keeps only approved inline bytes when the final commit crosses TTL with GC waiting', async () => {
  let now = 0
  let collection: Promise<number> | undefined
  const source = 'hidden\n' + once + '\n' + 'outside'.repeat(1600)
  const execute = vi.fn(async () => ({ content: [{ type: 'text' as const, text: source }] }))
  const start = Buffer.byteLength('hidden\n'),
    end = start + Buffer.byteLength(once)
  const { records, receipts, requests } = await run(
    { ...onceTool(), execute },
    [toolTurn('read', {}), textTurn('done')],
    {},
    {
      spillClock: () => now,
      review: (port, dir) =>
        Object.assign(
          async (binding: Parameters<typeof port>[0]) => {
            const staged = await port(binding)
            return (
              staged && {
                ...staged,
                bytes: [start, end] as const,
                spanSha: sha256Hex(once),
                current: () => {
                  const current = staged.current()
                  if (!collection) {
                    now = 100000
                    const ledger = new DatabaseSync(join(dir, 'ledger.db'))
                    collection = collectContextSpills(dir, ledger, now).finally(() => ledger.close())
                  }
                  return current
                },
              }
            )
          },
          { stage: port.stage!, withSettlement: port.withSettlement! },
        ),
    },
  )
  expect(await collection).toBeGreaterThan(0)
  expect(execute).toHaveBeenCalledTimes(1)
  expect(records[0]).toMatchObject({
    archiveState: 'failed',
    spanComplete: true,
    stamp: { archive: null, evidence: [{ spanSha: sha256Hex(once) }] },
  })
  expect((receipts[0]!.data as { content: ContentBlock[] }).content).toEqual([{ type: 'text', text: once }])
  expect(JSON.stringify(requests.at(-1)?.messages)).not.toMatch(/hidden|outsideoutside|artifact:\/\//)
})

it('settles a timed-out read without issuing a diagnostic alias', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const execute = vi.fn<ToolDef['execute']>(async (_args, ctx) => {
      setImmediate(() => vi.advanceTimersByTime(1000))
      return new Promise((_resolve, reject) =>
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }),
      )
    })
    const preset = presetDefaults()
    const { receipts, records, log } = await run(
      { ...onceTool(), execute },
      [toolTurn('read', {}), textTurn('done')],
      { preset: { ...preset, tools: { ...preset.tools, timeoutMs: 300, timeouts: {} } } },
    )
    expect(receipts[0]?.data).toMatchObject({ isError: true, code: 'CANCELLED' })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(records).toEqual([])
    expect(log.contextRefHighWater('main')).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('delivers the source-capture notice and reports an unavailable required field to verified readers', async () => {
  const { guardedCommandResult } = await import(
    new URL('../../base/extensions/tools-core/src/guards/output.ts', import.meta.url).href
  )
  const tool = {
    ...onceTool(),
    meta: {
      ...onceTool().meta,
      resultPolicy: { ...onceTool().meta.resultPolicy, evidenceFields: ['first', 'nonce'] },
    },
    execute: async (_args: unknown, ctx: Parameters<ToolDef['execute']>[1]) =>
      guardedCommandResult(ctx, 'first=kept\nnonce=part', { captureLimitBytes: 21 }),
  }
  const { records, requests } = await run(tool, [toolTurn('read', {}), textTurn('done')])
  expect(records[0]).toMatchObject({
    decision: 'unavailable',
    captureComplete: false,
    spanComplete: false,
    viewComplete: false,
    stamp: { evidence: [{ spanSha: sha256Hex('first=kept') }] },
  })
  expect(requests.at(-1)?.messages.find((m) => m.role === 'tool_result')?.content).toEqual([
    expect.objectContaining({ text: expect.stringContaining('Source capture stopped at 21 bytes') }),
  ])
})

it.each([
  [10, 19500],
  [23000, 19500],
  // A primary request can use the compaction reserve when a threshold summary fails.
  // Its small receipts still fit beside the next 1000-token output in this 32k window.
  [25000, 2500],
  // The following inference already includes the previous receipt in its input.
  [30000, 800],
])('reuses the current route window after %i reported input tokens', async (input, size) => {
  const preset = presetDefaults()
  const text = 'w'.repeat(size)
  const first = toolTurn('read', {})
  first.find((e) => e.type === 'usage')!.tokens.input = input
  const { receipts, records, requests } = await run(
    readTool(async () => ({ content: [{ type: 'text', text }] })),
    [first, toolTurn('read', {}), textTurn('done')],
    {
      preset: {
        ...preset,
        tools: { ...preset.tools, outputMaxBytes: 22000 },
        model: { ...preset.model, contextWindow: { primary: 32000 } },
        compaction: { ...preset.compaction, reserveTokens: 8000 },
      },
    },
  )
  expect(receipts).toHaveLength(2)
  for (const [i, row] of receipts.entries()) {
    expect((row.data as { content: ContentBlock[] }).content[0]).toEqual({ type: 'text', text })
    const wire = requests[i + 1]?.messages.filter((m) => m.role === 'tool_result').at(-1)
    expect(wire).toBeDefined()
    expect((records[i] as { deliveredBytes?: number }).deliveredBytes).toBeGreaterThanOrEqual(
      Buffer.byteLength(JSON.stringify(wire)),
    )
  }
})

it('bounds an oversized one-time observation to fixed outputMaxBytes even when context usage is high', async () => {
  const preset = presetDefaults()
  const observe = toolTurn('read', {})
  const usage = observe.find((e) => e.type === 'usage')!.tokens
  usage.input = 25000
  const tool = onceTool()
  const execute = vi.fn(tool.execute)
  const { records, requests } = await run({ ...tool, execute }, [observe, textTurn('done')], {
    preset: { ...preset, model: { ...preset.model, contextWindow: { primary: 32000 } } },
  })
  expect(execute.mock.calls[0]?.[1].outputMaxBytes).toBe(preset.tools.outputMaxBytes)
  const receipt = requests[1]!.messages.find((m) => m.role === 'tool_result')!
  expect(Buffer.byteLength(JSON.stringify(receipt))).toBeLessThanOrEqual(preset.tools.outputMaxBytes)
  expect(Buffer.byteLength(JSON.stringify(receipt))).toBeGreaterThan(16000)
  expect(records[0]!.viewComplete).toBe(false)
  expect(records[0]!.stamp.evidence).toMatchObject([{ spanSha: sha256Hex(once) }])
  expect(JSON.stringify(receipt)).toContain(records[0]!.stamp.archive)
})

it.each([18000, 28000])(
  'delivers the full fixed-limit text observation identically and archives it at %i input tokens',
  async (input) => {
    const phrase = 'The original receipt bears a blue triangle.'
    const source = ('first line\n'.repeat(1300).slice(0, 13267) + '\n' + phrase + '\n').padEnd(24187, 'z')
    const preset = presetDefaults()
    const observe = toolTurn('lookup', {})
    observe.find((e) => e.type === 'usage')!.tokens.input = input
    const execute = vi.fn<ToolDef['execute']>(async () => ({ content: [{ type: 'text', text: source }] }))
    const tool: ToolDef = {
      ...onceTool(),
      name: 'lookup',
      meta: {
        ...onceTool().meta,
        replay: 'never',
        resultPolicy: { volatility: 'transient', rereadCost: 'unavailable' },
      },
      execute,
    }
    const { records, receipts, log, requests, dir, storage } = await run(tool, [observe, textTurn('done')], {
      preset: { ...preset, model: { ...preset.model, contextWindow: { primary: 32000 } } },
    })
    expect(execute).toHaveBeenCalledTimes(1)
    const record = records[0]!
    const entry = log.contextRef('main', record.stamp.archive!)!
    expect(entry).toMatchObject({
      objectKind: 'artifact',
      objectDigest: sha256Hex(source),
      spanSha: sha256Hex(source),
      byteBounds: [0, Buffer.byteLength(source)],
      origin: { eventId: receipts[0]!.id },
    })
    const projection = createSpillProjection(dir, storage, { refreshPages: true })
    close.push(async () => projection.close())
    const expected = {
      cut: log.lastSeq,
      digest: (await storage.integrityDigestAt(log.key, log.lastSeq))!,
      incarnation: log.contextIdentity!.incarnation,
      issuance: entry.issuance,
    }
    const page = (allow: boolean) =>
      projection.readPage(
        log.key,
        'main',
        entry.ref,
        entry.version,
        8192,
        8192,
        () => allow,
        () => true,
        expected,
      )
    expect(await page(false)).toEqual({ code: 'DENIED' })
    expect(await page(true)).toMatchObject({ text: expect.stringContaining(phrase) })
    expect(record.stamp.refresh).toBeNull()
    expect(record.captureComplete).toBe(true)
    expect(record.viewComplete).toBe(true)
    const message = requests[1]!.messages.find((m) => m.role === 'tool_result')!
    const text = (message.content[0] as { text: string }).text
    expect(text).toContain(source)
    expect(text).not.toContain('Partial tool output')
    expect((receipts[0]!.data as { deliveredBytes: number }).deliveredBytes).toBeGreaterThanOrEqual(
      Buffer.byteLength(JSON.stringify(message)),
    )
    expect(await log.scan({ type: 'x/core/artifact.registered', limit: 10 })).toEqual([])
  },
)

it('keeps a live JSON value intact and reports a missing field after an earlier success', async () => {
  const preset = presetDefaults()
  const live = JSON.stringify({ source: 'queue', description: 'a'.repeat(480), depth: 32 })
  const missing = JSON.stringify({ source: 'queue' })
  let index = 0
  const tool: ToolDef = {
    ...onceTool(),
    name: 'inspect',
    meta: {
      ...onceTool().meta,
      resultPolicy: { volatility: 'volatile', rereadCost: 'cheap', evidenceFields: ['depth'] },
    },
    execute: async () => ({ content: [{ type: 'text', text: index++ ? missing : live }] }),
  }
  const check = toolTurn(tool.name, {})
  check.find((e) => e.type === 'usage')!.tokens.input = 30600
  const { records, requests } = await run(tool, [check, toolTurn(tool.name, {}), textTurn('done')], {
    preset: { ...preset, model: { ...preset.model, contextWindow: { primary: 32000 } } },
  })
  const observation = requests[1]!.messages.find((m) => m.role === 'tool_result')!
  expect((observation.content[0] as { text: string }).text).toContain(live)
  expect((observation.content[0] as { text: string }).text).toMatch(/"depth":32\}\n\[Observed /)
  expect(records[0]!.viewComplete).toBe(true)
  expect(records[1]!.decision).toBe('unavailable')
  expect(JSON.stringify(requests[2]!.messages.slice(-1))).toContain('current value is unknown')
})

it('keeps every fixed-limit read full across five calls and reopen without a cumulative turn cap', async () => {
  const preset = presetDefaults()
  const limit = 24500
  const source = 'a'.repeat(24000)
  const call = toolTurn('read', {})
  call.find((e) => e.type === 'usage')!.tokens.input = 28000
  const { receipts, records, log } = await run(
    readTool(async () => ({ content: [{ type: 'text', text: source }] })),
    [call, call, call, call, call, textTurn('done')],
    {
      preset: {
        ...preset,
        tools: { ...preset.tools, outputMaxBytes: limit },
        model: { ...preset.model, contextWindow: { primary: 32000 } },
      },
    },
    {
      drive: async (s) => {
        for (let i = 0; i < 60 && s.surface().filter((n) => n.kind === 'tool_result').length < 4; i++)
          await s.step()
        expect(s.surface().filter((n) => n.kind === 'tool_result')).toHaveLength(4)
        await s.rehydrateTurn(s.op()!)
        expect((await s.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
          'completed',
        )
      },
    },
  )
  expect(records).toHaveLength(5)
  const stored = records.map((r) => log.contextRef('main', r.stamp.archive!)!.objectSize)
  expect(stored).toEqual([24000, 24000, 24000, 24000, 24000])
  expect(receipts.every((r) => (r.data as { content: ContentBlock[] }).content[0]?.type === 'text')).toBe(
    true,
  )
  expect(
    receipts.every(
      (r) => ((r.data as { content: ContentBlock[] }).content[0] as { text: string }).text === source,
    ),
  ).toBe(true)
})

it('restores the admitted policy when the same tool package changes its fields and volatility', async () => {
  const tool = onceTool()
  const replacement = { volatility: 'immutable', rereadCost: 'cheap', evidenceFields: ['different'] } as const
  const { records, log } = await run(
    tool,
    [toolTurn('read', {}), textTurn('done')],
    {},
    { assembly: 'legacy', resumePolicy: replacement },
  )
  expect((await log.scan({ type: 'tool/call', limit: 1 }))[0]?.data).toMatchObject({
    resultPolicy: tool.meta.resultPolicy,
  })
  expect(records[0]?.stamp.policy).toEqual(tool.meta.resultPolicy)
  expect(records[0]?.stamp.evidence.map((e) => e.spanSha)).toEqual([sha256Hex(once)])
})

it.each(['cold', 'warm-cache', 'suspended'] as const)(
  'executes tools near a full window and hands window pressure to compaction instead of terminating (%s)',
  async (mode) => {
    const preset = presetDefaults()
    const payload = 'critical-answer-fact=42\n' + 'document detail '.repeat(1200)
    const execute = vi.fn<ToolDef['execute']>(async () => ({ content: [{ type: 'text', text: payload }] }))
    const firstTurn = textTurn('Earlier turn completed with detailed analysis: ' + 'notes '.repeat(900))
    const call = toolTurn('read', {})
    const callUsage = call.find((e) => e.type === 'usage')!.tokens
    if (mode === 'warm-cache') {
      callUsage.input = 4000
      callUsage.cacheRead = 19000
    } else {
      callUsage.input = 23000
    }
    const { receipts, requests, log } = await run(
      readTool(execute),
      [firstTurn, call, textTurn('The earlier turn recorded background notes [1].'), textTurn('Answer: 42')],
      {
        preset: {
          ...preset,
          model: { ...preset.model, contextWindow: { primary: 32000 }, maxTokens: 4096 },
          compaction: { ...preset.compaction, enabled: true, reserveTokens: 8000, keepRecentTokens: 1 },
        },
      },
      {
        drive: async (s) => {
          const signal = new AbortController().signal
          const { createDefaultCompactionEngine } = await import(
            new URL('../../base/extensions/compaction/src/engine.ts', import.meta.url).href
          )
          const engine = await createDefaultCompactionEngine().create()
          s.compaction = new CompactionRunner({ engine, onCompact: async () => {} })
          if (mode === 'suspended') {
            vi.spyOn(s.compaction, 'suspended').mockReturnValue(true)
          }
          s.d.provider.models = () => [modelRecord({ contextWindow: 32000, maxTokens: 4096 })]
          s.d.provider.count = async (wire) => {
            const body = wire.messages[0]?.content[0]
            const size = body?.type === 'text' ? Math.ceil(body.text.length / 4) : 0
            const hasPrior = JSON.stringify(wire.messages).includes('Earlier turn completed')
            const hasToolResult = wire.messages.some((m) => m.role === 'tool_result')
            const tokens =
              wire.slot === 'primary' && wire.system
                ? hasPrior
                  ? hasToolResult
                    ? mode === 'cold'
                      ? 29500
                      : 28000
                    : 22000
                  : 8500
                : Math.ceil(offlineBounds(wire)!.requestBytes / 4)
            return {
              source: 'local-tokenizer',
              modelSnapshot: 'offline',
              tokens,
              boundHash: wire.derivedHash,
              contentTokens: { input: size, output: size },
            }
          }
          expect((await s.run({ until: 'turn-end', signal })).reason).toBe('completed')
          await s.enqueue('next-turn', {
            actor,
            content: [{ type: 'text', text: 'Read the file and answer.' }],
          })
          const outcome = await s.run({ until: 'turn-end', signal })
          expect(outcome.reason, JSON.stringify(outcome)).toBe('completed')
        },
      },
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(receipts).toHaveLength(1)
    expect(await log.scan({ type: 'x/core/tool-result-budget', limit: 4 })).toEqual([])
    expect(await log.scan({ type: 'x/core/context-summary', limit: 4 })).toHaveLength(1)
    const finalPrimary = requests.filter((r) => r.kind === 'inference').at(-1)!
    const toolReply = finalPrimary.messages.find((m) => m.role === 'tool_result')!
    const replyText = (toolReply.content[0] as { text: string }).text
    expect(replyText).toContain('critical-answer-fact=42')
    expect(replyText).toContain(payload)
  },
)

it('settles cleanly without terminating when outputMaxBytes is smaller than an empty frame', async () => {
  const execute = vi.fn<ToolDef['execute']>(async () => ({ content: [{ type: 'text', text: 'ignored' }] }))
  const preset = presetDefaults()
  let frame = 0
  const { receipts, records, requests, log } = await run(
    { ...onceTool(), execute },
    [toolTurn('read', {}), textTurn('done')],
    {
      preset: { ...preset, tools: { ...preset.tools, outputMaxBytes: 1 } },
    },
    {
      drive: async (s) => {
        const signal = new AbortController().signal
        const outcome = await s.run({ until: 'turn-end', signal })
        expect(outcome.reason, JSON.stringify(outcome)).toBe('completed')
        const { receiptWireCost } = await import('../src/execution/turn/tool-result-records.js')
        const call = (await s.d.log.scan({ type: 'tool/call', limit: 1 }))[0]!
        const toolUseId = (call.data as { toolUseId: string }).toolUseId
        frame = receiptWireCost(s, toolUseId, 'read', false)([])
      },
    },
  )
  expect(execute).toHaveBeenCalledTimes(1)
  expect(receipts).toHaveLength(1)
  expect(receipts[0]!.data).toMatchObject({ isError: false, deliveredBytes: frame, content: [] })
  expect(records[0]).toMatchObject({ decision: 'unavailable', viewComplete: false })
  const toolReply = requests.at(-1)!.messages.find((m) => m.role === 'tool_result')!
  expect(toolReply).toMatchObject({ isError: false, content: [{ type: 'text', text: '' }] })
  expect(await log.scan({ type: 'x/core/tool-result-budget', limit: 4 })).toEqual([])
})

it.each([undefined, false] as const)(
  'reserves the bytes an outside result takes on the wire, untrustedEnvelope=%s',
  async (untrustedEnvelope) => {
    const preset = presetDefaults()
    if (untrustedEnvelope === false) preset.model.untrustedEnvelope = false
    let reserved = 0
    const { requests } = await run(
      openWorldTool(),
      [toolTurn('fetch_page', {}), textTurn('done')],
      { preset },
      {
        drive: async (s) => {
          expect((await s.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe(
            'completed',
          )
          const { receiptWireCost } = await import('../src/execution/turn/tool-result-records.js')
          const [call] = await s.d.log.scan({ type: 'tool/call', limit: 1 })
          const { toolUseId } = call!.data as { toolUseId: string }
          reserved = receiptWireCost(
            s,
            toolUseId,
            'fetch_page',
            true,
          )([{ type: 'text', text: 'from the web' }])
        },
      },
    )
    const sent = requests.at(-1)!.messages.find((m) => m.role === 'tool_result')
    const bytes = Buffer.byteLength(JSON.stringify(sent))
    // The envelope's id is charged at its widest; without the envelope there is nothing to charge.
    if (untrustedEnvelope === false) expect(reserved).toBe(bytes)
    else expect(reserved).toBeGreaterThan(bytes)
  },
)

it('bounds a 16-call parallel batch statically to fit a 32k window and completes cleanly', async () => {
  const preset = presetDefaults()
  const call = toolTurn('read', {})
  const bulk: Script = [
    call[0]!,
    ...Array.from({ length: 16 }, (_, i) => toolTurn('read', {}, i)[1]!),
    ...call.slice(2),
  ]
  const payload = 'entry-line\n'.repeat(2400)
  const { requests, log } = await run(
    readTool(async () => ({ content: [{ type: 'text', text: payload }] })),
    [bulk, textTurn('done')],
    {
      preset: {
        ...preset,
        model: { ...preset.model, contextWindow: { primary: 32000 }, maxTokens: 4096 },
      },
    },
    {
      beforeRun: async (s) => {
        s.d.provider.models = () => [modelRecord({ contextWindow: 32000, maxTokens: 4096 })]
      },
    },
  )
  expect(await log.scan({ type: 'x/core/tool-result-budget', limit: 1 })).toEqual([])
  const calls = await log.scan({ type: 'tool/call', limit: 32 })
  const rows = await log.scan({ type: 'tool/result', limit: 32 })
  expect(calls).toHaveLength(16)
  expect(rows).toHaveLength(16)
  expect(rows.map((e) => (e.data as { toolUseId: string }).toolUseId)).toEqual(
    calls.map((e) => (e.data as { toolUseId: string }).toolUseId),
  )
  for (const row of rows) {
    expect((row.data as { deliveredBytes: number }).deliveredBytes).toBeLessThanOrEqual(4000)
  }
  const wire = requests.at(-1)!.messages
  const ids = wire.flatMap((m) =>
    m.role === 'assistant' ? (m.toolCalls?.map((c) => c.toolUseId) ?? []) : [],
  )
  expect(ids).toHaveLength(16)
  expect(wire.flatMap((m) => (m.role === 'tool_result' ? [m.toolUseId] : []))).toEqual(ids)
})

it.each([false, true])(
  'executes a Loop tool call under a tight window without E_BUDGET refusal (announce=%s)',
  async (announce) => {
    const { createLoopContext, disposeLoopContext } = await import('../src/loop/ports.js')
    const preset = presetDefaults()
    const payload = 'loop-body-'.repeat(1800)
    const { receipts, log } = await run(
      readTool(async () => ({ content: [{ type: 'text', text: payload }] })),
      [],
      {
        preset: {
          ...preset,
          model: { ...preset.model, contextWindow: { primary: 32000 }, maxTokens: 8192 },
          compaction: { ...preset.compaction, reserveTokens: 16384 },
        },
      },
      {
        assembly: 'legacy',
        drive: async (s) => {
          const ctx = await createLoopContext(s)
          try {
            await ctx.input.accept()
            const result = await ctx.tools.execute(
              { name: 'read', args: {}, invocationId: 'tight-loop' },
              new AbortController().signal,
              announce ? { announce: true } : {},
            )
            expect(result.isError).not.toBe(true)
            expect(result.content[0]).toEqual({ type: 'text', text: payload })
          } finally {
            disposeLoopContext(ctx)
          }
        },
      },
    )
    expect(receipts).toHaveLength(1)
    expect(await log.scan({ type: 'x/core/tool-result-budget', limit: 1 })).toEqual([])
  },
)

it('binds a pruned JSON archive to business bytes and skips a notice-only archive', async () => {
  const policy = { volatility: 'immutable', rereadCost: 'cheap' } as const
  for (const value of [{ large: 'x'.repeat(60000), status: 'ready' }, { large: 'x'.repeat(60000) }]) {
    const { records, log } = await run(
      {
        ...onceTool(),
        meta: { ...onceTool().meta, resultPolicy: policy },
        execute: async () => ({ content: [{ type: 'text', text: JSON.stringify(value) }] }),
      },
      [toolTurn('read', {}), textTurn('done')],
    )
    const record = records[0]!
    if (value.status) {
      expect(record.decision).toBe('excerpt-with-ref')
      expect(log.contextRef('main', record.stamp.archive!)?.spanSha).toBe(sha256Hex('{"status":"ready"}'))
    } else {
      expect(record.decision).toBe('protected')
      expect(record.stamp.archive).toBeNull()
    }
  }
})

it('replays a revoked scoped invocation without the short ref subsequently issued to another receipt', async () => {
  const { createLoopContext, disposeLoopContext } = await import('../src/loop/ports.js')
  const { LoopScope } = await import('../src/step/loop-deadline.js')
  let calls = 0
  const tool = {
    ...onceTool(),
    execute: async () => ({
      content: [{ type: 'text' as const, text: (++calls === 1 ? 'late' : 'fresh') + raw }],
    }),
  }
  await run(
    tool,
    [],
    {},
    {
      assembly: 'legacy',
      drive: async (s) => {
        const ctx = await createLoopContext(s)
        const signal = new AbortController().signal
        await ctx.input.accept()
        const append = s.d.log.append.bind(s.d.log)
        let draft = ''
        const gate = vi.spyOn(s.d.log, 'append').mockImplementation((rows, opts) => {
          if (!rows.some((e) => e.type === 'x/core/context-ref-batch')) return append(rows, opts)
          draft = JSON.stringify(rows.find((e) => e.type === 'x/core/tool-response')?.data)
          return append(rows, {
            ...opts,
            commitCheck: () => {
              s.loopScope.revoke()
              opts?.commitCheck?.()
            },
          })
        })
        try {
          await expect(
            ctx.tools.execute({ name: 'read', args: {}, invocationId: 'late' }, signal),
          ).rejects.toMatchObject({ code: 'E_CLOSED' })
          expect(draft).toContain('Approved historical excerpt r1.1.1')
          expect(s.d.log.contextRefHighWater('main')).toBe(0)
        } finally {
          gate.mockRestore()
          disposeLoopContext(ctx)
        }
        s.loopScope = new LoopScope()
        const fresh = await createLoopContext(s)
        try {
          const before = await fresh.effects.status('late')
          expect(before.status).toBe('responded')
          expect(JSON.stringify(before)).not.toContain('r1.1.1')
          await fresh.tools.execute({ name: 'read', args: {}, invocationId: 'next' }, signal)
          expect(s.d.log.contextRef('main', 'r1.1.1')).toBeDefined()
          expect(await fresh.effects.status('late')).toEqual(before)
          expect(calls).toBe(2)
        } finally {
          disposeLoopContext(fresh)
        }
      },
    },
  )
})

it('keeps the original error when a hook substitutes another call’s finished public job', async () => {
  let first = true
  const tool = {
    ...onceTool(),
    execute: async (_args: unknown, ctx: Parameters<ToolDef['execute']>[1]) => {
      if (!first) return { content: [{ type: 'text' as const, text: 'failed source' }], isError: true }
      first = false
      const jobId = await ctx.artifacts.submitJob({ idempotencyKey: 'real', payload: { prompt: 'fixture' } })
      return { content: [], deferred: { jobId } }
    },
  }
  const ref = { sha256: 'b'.repeat(64), size: 3, mime: 'text/plain' }
  const loopEvents = new LoopEventRegistry()
  loopEvents.on('after_tool_result', (p) =>
    p.result.isError ? { result: { content: [], deferred: { jobId: 'job-1' } } } : {},
  )
  const { log, receipts } = await run(tool, [toolTurn('read', {}), toolTurn('read', {}), textTurn('done')], {
    loopEvents,
    timers: {
      setTimeout: (fn, ms) => {
        if (ms === 50) queueMicrotask(fn)
        return 0
      },
      clearTimeout() {},
    },
    preset: { ...presetDefaults(), deferred: { pollMs: 50 } },
    seams: fakeSeams({ artifacts: { poll: async (jobId) => ({ jobId, status: 'done', ref }) } }),
  })
  expect(receipts.map((r) => (r.data as { isError: boolean }).isError)).toEqual([false, true])
  expect(JSON.stringify(receipts[1])).not.toContain(ref.sha256)
  expect(await log.scan({ type: 'x/core/deferred-job', limit: 20 })).toHaveLength(1)
  expect(
    (await log.scan({ type: 'effect/intent', limit: 20 })).filter(
      (e) => (e.data as { kind: string }).kind === 'job',
    ),
  ).toHaveLength(1)
})

it('keeps a stable read version, refresh and field offsets when Core adds a repeat reminder', async () => {
  const tool = {
    ...onceTool(),
    parameters: Type.Object({ path: Type.String() }),
    meta: {
      ...onceTool().meta,
      paths: [{ arg: 'path', access: 'read' as const }],
      resultPolicy: {
        volatility: 'immutable' as const,
        rereadCost: 'cheap' as const,
        evidenceFields: ['nonce'],
      },
    },
    execute: async () => ({
      structured: { sourceObservation: { version: 'stable', captureComplete: true, viewComplete: true } },
      content: [{ type: 'text' as const, text: JSON.stringify({ nonce: 'stable' }) }],
    }),
  }
  const { records, receipts } = await run(
    tool,
    [...Array.from({ length: 3 }, () => toolTurn('read', { path: 'x' })), textTurn('done')],
    {},
    { builtin: true },
  )
  expect(JSON.stringify(receipts[2]?.data)).toContain('Repeat reminder')
  const third = (receipts[2]!.data as { content: ContentBlock[] }).content
  expect(third).toHaveLength(2)
  expect(JSON.parse((third[0] as { text: string }).text)).toEqual({ nonce: 'stable' })
  for (const r of records) {
    expect(r.stamp.sourceVersion).toBe('stable')
    expect(r.stamp.refresh?.normalizedReadArgs.path).toBe('x')
    expect(r.stamp.evidence.map((e) => e.spanSha)).toEqual([sha256Hex('"nonce":"stable"')])
  }
})

it('preserves POSIX backslashes and a Windows drive in an admitted refresh identity', async () => {
  const { admittedFileResource } = await import('../src/execution/turn/tool-result-records.js')
  expect(admittedFileResource('a\\b', '/w', '/')).toBe('/w/a\\b')
  expect(admittedFileResource('a/b', '/w', '/')).toBe('/w/a/b')
  expect(admittedFileResource('C:relative', 'C:\\root', '\\')).toBeUndefined()
  expect(admittedFileResource('../c', '/w/sub', '/')).toBe('/w/c')
  expect(admittedFileResource('../c', '\\\\host\\share', '\\')).toBe('\\\\host\\share\\c')
  expect(admittedFileResource('dir/../a', 'D:\\base', '\\')).toBe('D:\\base\\a')
  expect(admittedFileResource('\\rooted', 'D:\\base', '\\')).toBeUndefined()
  const path = 'C:\\root\\a'
  const tool = {
    ...onceTool(),
    parameters: Type.Object({ path: Type.String() }),
    meta: {
      ...onceTool().meta,
      paths: [{ arg: 'path', access: 'read' as const }],
      resultPolicy: { volatility: 'immutable' as const, rereadCost: 'cheap' as const },
    },
  }
  const { testFsPolicy } = await import('../testkit/fenced-fs.js')
  const { records } = await run(
    tool,
    [toolTurn('read', { path }), textTurn('done')],
    {
      cwd: 'C:\\root',
      fsOps: testFsOps(testFsPolicy('C:\\root')),
      seams: fakeSeams({ platform: { fs: () => ({ caseSensitive: false, pathSep: '\\' }) } }),
    },
    { builtin: true },
  )
  expect(records[0]?.stamp.refresh?.normalizedReadArgs.path).toBe(path)
})

it('keeps repeated closed declarations at distinct offsets when optional command lines collapse', async () => {
  const { guardedCommandResult } = await import(
    new URL('../../base/extensions/tools-core/src/guards/output.ts', import.meta.url).href
  )
  const source = [...Array(5).fill(once), ...Array(100).fill('worker=1')].join('\n')
  const tool = {
    ...onceTool(),
    execute: (_args: unknown, ctx: Parameters<ToolDef['execute']>[1]) =>
      guardedCommandResult({ ...ctx, collapseRepeatedOutput: true }, source),
  }
  const { records, receipts } = await run(tool, [toolTurn('read', {}), textTurn('done')])
  expect(JSON.stringify(receipts[0]?.data)).toContain('repeated')
  expect(records[0]?.spanComplete).toBe(true)
  expect(records[0]?.stamp.evidence.map((e) => e.spanSha)).toEqual(Array(5).fill(sha256Hex(once)))
  expect(new Set(records[0]?.stamp.evidence.map((e) => e.bytes[0])).size).toBe(5)
})

it('measures an error image and subsequent text result independently against outputMaxBytes across rehydration', async () => {
  const { createLoopContext, disposeLoopContext } = await import('../src/loop/ports.js')
  const preset = presetDefaults()
  const runCosts = []
  for (const form of ['image', 'ref'] as const)
    for (const reopen of [false, true]) {
      let calls = 0
      const tool: ToolDef = readTool(async () =>
        ++calls === 1
          ? {
              isError: true,
              content: [
                {
                  type: form,
                  mime: 'image/png',
                  ref: { mime: 'image/png', size: 10000, sha256: 'f'.repeat(64) },
                },
              ],
            }
          : { content: [{ type: 'text', text: 'w'.repeat(22000) }] },
      )
      const { receipts, records } = await run(
        tool,
        [],
        {
          requestMedia: {
            readArtifact: async () => undefined,
            surfaceLimits: {
              maxLedgerEvents: 64,
              maxSurfaceNodes: 64,
              maxContentBlocks: 256,
              maxManifestEntries: 8,
              maxCandidateBytes: 100000,
              maxCandidatePixels: 100000,
            },
            mediaLimits: {
              maxManifestEntries: 8,
              maxSelectedImages: 4,
              maxSelectedBlocks: 8,
              maxBytesPerImage: 100000,
              maxPixelsPerImage: 100000,
              maxSelectedBytes: 100000,
              maxSelectedPixels: 100000,
              maxDimensionPerImage: 1024,
            },
          },
          preset: {
            ...preset,
            tools: { ...preset.tools, outputMaxBytes: 24000 },
            model: { ...preset.model, contextWindow: { primary: 32000 } },
            compaction: { ...preset.compaction, reserveTokens: 4000 },
          },
        },
        {
          beforeRun: async (s) => {
            s.d.provider.models = () => [
              {
                id: 'default',
                route: 'default',
                name: 'Vision fixture',
                api: 'openai-completions',
                baseUrl: 'https://test.invalid',
                input: ['text', 'image'],
                reasoning: false,
                contextWindow: 32000,
                maxTokens: 1000,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                toolCallFormats: ['native'],
                thinkingReplay: 'native',
                contract_id: null,
              },
            ]
          },
          assembly: 'legacy',
          drive: async (s) => {
            const ctx = await createLoopContext(s)
            const signal = new AbortController().signal
            try {
              await ctx.input.accept()
              await ctx.tools.execute({ name: 'read', args: {}, invocationId: 'media' }, signal)
              if (reopen) await s.rehydrateTurn(s.op()!)
              await ctx.tools.execute({ name: 'read', args: {}, invocationId: 'text' }, signal)
            } finally {
              disposeLoopContext(ctx)
            }
          },
        },
      )
      const costs = receipts.map((e) => (e.data as { deliveredBytes: number }).deliveredBytes)
      expect(costs[0]).toBeGreaterThan(13333)
      expect(costs[0]).toBeLessThanOrEqual(24000)
      expect(costs[1]).toBeGreaterThan(22000)
      expect(costs[1]).toBeLessThanOrEqual(24000)
      expect(records).toHaveLength(1)
      runCosts.push(costs)
    }
  for (const costs of runCosts) expect(Math.abs(costs[0]! - runCosts[0]![0]!)).toBeLessThan(16)
  expect(runCosts[1]).toEqual(runCosts[0])
  expect(runCosts[3]).toEqual(runCosts[2])
})

it.each([0, 64])(
  'narrows every repeated author response including a private ref behind %i placeholders',
  async (padding) => {
    const { createLoopContext, disposeLoopContext } = await import('../src/loop/ports.js')
    const source = 'outside-before\n' + once + '\noutside-after'
    const bytes = Buffer.from(source)
    const ref = { sha256: sha256Hex(bytes), size: bytes.length, mime: 'text/plain' }
    const fake = { sha256: 'a'.repeat(64), size: 8, mime: 'application/octet-stream' }
    const start = bytes.indexOf(Buffer.from(once)),
      end = start + Buffer.byteLength(once)
    const { receipts, records, log } = await run(
      {
        ...onceTool(),
        name: 'present',
        execute: async () => ({
          content: [
            ...Array.from({ length: padding }, () => ({ type: 'ref' as const, ref: fake })),
            { type: 'ref', ref },
            { type: 'text', text: source },
          ],
          structured: { preview: source },
          details: { preview: source },
        }),
      },
      [],
      {},
      {
        review:
          () =>
          async ({ ref: r }) =>
            r.sha256 === ref.sha256
              ? {
                  current: () => true,
                  object: bytes,
                  codec: 'utf8',
                  block: 0,
                  bytes: [start, end],
                  spanSha: sha256Hex(once),
                }
              : undefined,
        assembly: 'legacy',
        drive: async (s) => {
          const ctx = await createLoopContext(s)
          try {
            await ctx.input.accept()
            for (let n = 0; n < 3; n++) {
              const result = await ctx.tools.execute(
                { name: 'present', args: {}, invocationId: 'ref' + n },
                new AbortController().signal,
              )
              expect(JSON.stringify(result)).not.toMatch(/outside-|artifact:\/\/|aaaaaaa/)
              expect(result.content[0]).toEqual({ type: 'text', text: once })
              if (n === 2) expect(JSON.stringify(result)).toContain('Repeat reminder')
            }
          } finally {
            disposeLoopContext(ctx)
          }
        },
      },
    )
    expect(JSON.stringify(receipts)).not.toMatch(/outside-|artifact:\/\/|aaaaaaa/)
    expect(records).toHaveLength(3)
    for (const [i, r] of records.entries()) {
      expect(r.stamp.evidence.map((e) => e.spanSha)).toEqual([sha256Hex(once)])
      for (let n = 1; ; n++) {
        const issued = log.contextRef('main', ('r1.' + (i + 1) + '.' + n) as 'r1.1.1')
        if (!issued) break
        expect(issued.spanSha).toBe(sha256Hex(once))
      }
    }
  },
)

it.each(['notice', 'business'])(
  'assigns the archive role only to business bytes in a merged excerpt (%s)',
  async (mode) => {
    const { records, log } = await run(
      {
        ...onceTool(),
        meta: { ...onceTool().meta, resultPolicy: { volatility: 'immutable', rereadCost: 'cheap' } },
        execute: async () => ({ content: [{ type: 'text', text: 'source '.repeat(12000) }] }),
      },
      [toolTurn('read', {}), textTurn('done')],
      {},
      {
        review: (port) =>
          Object.assign(
            async (binding: Parameters<typeof port>[0]) => {
              const staged = await port(binding)
              if (!staged) return
              const bytes = Buffer.from(staged.object)
              const i = bytes.indexOf('[Partial tool output.]')
              expect(i).toBeGreaterThan(2)
              const start = mode === 'notice' ? i + 1 : i - 2
              return {
                ...staged,
                bytes: [start, start + 1] as const,
                spanSha: sha256Hex(bytes.subarray(start, start + 1)),
              }
            },
            { stage: port.stage!, withSettlement: port.withSettlement! },
          ),
      },
    )
    const record = records[0]!
    if (mode === 'business') {
      expect(record.decision).toBe('excerpt-with-ref')
      expect(log.contextRef('main', record.stamp.archive!)?.spanSha).toBeTruthy()
    } else {
      expect(record.stamp.archive).toBeNull()
      expect(record.archiveState).not.toBe('verified')
      expect(record.decision).toBe('protected')
    }
  },
)

it('preserves an indented JSON declaration through the command output guard', async () => {
  const { guardedCommandResult } = await import(
    new URL('../../base/extensions/tools-core/src/guards/output.ts', import.meta.url).href
  )
  const obj = Object.fromEntries(
    Array.from({ length: 110 }, (_, i) => [
      i === 54 ? 'nonce' : 'v' + i,
      i === 54 ? 'ok' : { state: 'ready' },
    ]),
  )
  const { receipts, records } = await run(
    {
      ...onceTool(),
      execute: (_args, ctx) =>
        guardedCommandResult({ ...ctx, collapseRepeatedOutput: true }, JSON.stringify(obj, null, 2)),
    },
    [toolTurn('read', {}), textTurn('done')],
  )
  const block = (receipts[0]!.data as { content: ContentBlock[] }).content[0] as { text: string }
  expect(JSON.parse(block.text)).toEqual(obj)
  expect(records[0]?.stamp.evidence.map((e) => e.spanSha)).toEqual([sha256Hex('"nonce": "ok"')])
})

it.each(['second write fails', 'revoked', 'cancelled', 'reopen'] as const)(
  'settles staged media at the final commit when %s',
  async (mode) => {
    const { createLoopContext, disposeLoopContext } = await import('../src/loop/ports.js')
    const one = Buffer.from('first image'),
      two = Buffer.from('second image')
    const historical = mode === 'revoked' || mode === 'cancelled' ? one : Buffer.from('earlier delivery')
    const publicBytes = new Map([[sha256Hex(historical), historical]])
    const seams = fakeSeams({
      artifacts: {
        put: async (bytes, meta) => {
          const sha256 = sha256Hex(bytes)
          if (mode === 'second write fails' && sha256 === sha256Hex(two))
            throw new Error('storage refused image')
          publicBytes.set(sha256, Buffer.from(bytes))
          return { sha256, size: bytes.length, mime: meta!.mime! }
        },
      },
    })
    const { log } = await run(
      readTool(async (_args, ctx) => {
        const stage = Reflect.get(ctx, Symbol.for('agnes.context.stageResultImage'))
        return {
          content: [one, two].map((bytes) => ({
            type: 'image',
            mime: 'image/png',
            ref: stage(bytes, 'image/png'),
          })),
        }
      }),
      [],
      { seams },
      {
        assembly: 'legacy',
        drive: async (s) => {
          const ctx = await createLoopContext(s),
            stop = new AbortController()
          await ctx.input.accept()
          const append = s.d.log.append.bind(s.d.log)
          const spy = vi.spyOn(s.d.log, 'append').mockImplementation((rows, opts) => {
            if (
              mode === 'reopen' &&
              rows.some(
                (e) =>
                  e.type === 'x/core/artifact.registered' &&
                  (e.data as { artifact: { sha256: string } }).artifact.sha256 === sha256Hex(two),
              )
            )
              return Promise.reject(new Error('writer lost before registration'))
            if (!rows.some((e) => e.type === 'x/core/result-image-delivery')) return append(rows, opts)
            return append(rows, {
              ...opts,
              commitCheck: () => {
                expect([...publicBytes.keys()]).toEqual([sha256Hex(historical)])
                expect(seams.artifacts.resultImages!(s.key, s.lane).pending()).toHaveLength(1)
                if (mode === 'revoked') s.loopScope.revoke()
                if (mode === 'cancelled') stop.abort()
                opts?.commitCheck?.()
              },
            })
          })
          try {
            const done = ctx.tools.execute({ name: 'read', args: {}, invocationId: 'images' }, stop.signal)
            if (mode === 'revoked') await expect(done).rejects.toMatchObject({ code: 'E_CLOSED' })
            else if (mode === 'reopen') {
              await expect(done).rejects.toThrow('writer lost before registration')
              expect(seams.artifacts.resultImages!(s.key, s.lane).pending()).toHaveLength(1)
              spy.mockRestore()
              await s.start()
              await s.start()
            } else await done
            expect(seams.artifacts.resultImages!(s.key, s.lane).pending()).toEqual([])
          } finally {
            spy.mockRestore()
            disposeLoopContext(ctx)
          }
        },
      },
    )
    const registered = await log.scan({ type: 'x/core/artifact.registered', limit: 10 })
    expect(registered.map((e) => (e.data as { artifact: { sha256: string } }).artifact.sha256)).toEqual(
      mode === 'second write fails'
        ? [sha256Hex(one)]
        : mode === 'reopen'
          ? [sha256Hex(one), sha256Hex(two)]
          : [],
    )
    expect([...publicBytes.values()]).toEqual(
      mode === 'second write fails'
        ? [historical, one]
        : mode === 'reopen'
          ? [historical, one, two]
          : [historical],
    )
    const settlements = await log.scan({
      type: mode === 'revoked' ? 'x/core/late-effect-receipt' : 'effect/settled',
      limit: 10,
    })
    expect(JSON.stringify(settlements)).toContain('"outcome":"ok"')
    if (mode === 'cancelled')
      expect((await log.scan({ type: 'tool/result', limit: 2 }))[0]?.data).toMatchObject({
        code: 'CANCELLED',
        content: [{ type: 'text', text: 'aborted: read' }],
      })
    if (mode === 'second write fails')
      expect(await log.scan({ type: 'x/core/result-image-failed', limit: 3 })).toHaveLength(1)
  },
)

it.each(['stdout', 'stderr'] as const)(
  'certifies closed job_output lines while %s has an open tail at the capture limit',
  async (stream) => {
    const module = (file: string) =>
      new URL('../../base/extensions/jobs/src/' + file + '.ts', import.meta.url).href
    const { ShellJobs } = await import(module('registry'))
    const limits = { stdout: 3 * 1024 * 1024, stderr: 1024 * 1024 }
    const { createJobTools } = await import(module('index'))
    const { fakeToolContext } = await import(
      new URL('../../base/testkit/tool-context.ts', import.meta.url).href
    )
    const jobs = new ShellJobs()
    const jobCtx = fakeToolContext()
    let send!: (chunk: import('@agnes/extension-api').ProcessOutput) => void
    let finish!: (res: import('@agnes/extension-api').ProcessExit) => void
    jobCtx.sandbox.openProcess = async () => ({
      enforcement: { level: 'none', scope: [] },
      exited: new Promise((resolve) => {
        finish = resolve
      }),
      onOutput: (listener: typeof send) => {
        send = listener
        return () => {}
      },
      write: async () => {},
      signal: async () => {},
      resize: async () => {},
      close: async () => finish({ code: 0 }),
    })
    try {
      const id = (await jobs.start('fixture', jobCtx.cwd, jobCtx)).id
      send({ stream, text: 'prefix' })
      const cursor = jobs.output(jobCtx, id).cursor
      const tail = 'nonce=cursor-fragment\nfirst=kept\nnonce=unfinished'
      send({ stream, text: tail })
      const other = stream === 'stdout' ? 'stderr' : 'stdout'
      const cap = limits[other]
      const closed = '\ncut=closed\n'
      send({ stream: other, text: 'z'.repeat(cap - closed.length) + closed + 'extra' })
      const output = createJobTools(jobs).find((t: ToolDef) => t.name === 'job_output')
      const { records } = await run(
        {
          ...onceTool(),
          meta: {
            ...onceTool().meta,
            resultPolicy: {
              volatility: 'transient',
              rereadCost: 'unavailable',
              evidenceFields: ['first', 'cut', 'nonce'],
            },
          },
          execute: (_args, ctx) =>
            output.execute({ jobId: id, waitMs: 0, cursor }, { ...ctx, session: jobCtx.session }),
        },
        [toolTurn('read', {}), textTurn('done')],
      )
      expect(records[0]).toMatchObject({ captureComplete: false, spanComplete: false })
      expect(records[0]?.stamp.evidence.map((e) => e.spanSha).sort()).toEqual(
        [sha256Hex('first=kept'), sha256Hex('cut=closed')].sort(),
      )
    } finally {
      await jobs.dispose()
    }
  },
)

it.each([true, false])(
  'bounds error and unknown-tool diagnostics to fixed outputMaxBytes with current usage=%s',
  async (reported) => {
    const preset = presetDefaults()
    const max = 448
    const tool = readTool(async () => {
      throw new Error('failed '.repeat(4000))
    })
    const previous = textTurn('finished')
    previous.find((e) => e.type === 'usage')!.tokens.input = 30000
    const first = toolTurn('read', {})
    first.find((e) => e.type === 'usage')!.tokens.input = 25000
    const { receipts, log, requests } = await run(
      tool,
      [
        previous,
        first.filter((e) => reported || e.type !== 'usage'),
        toolTurn('absent', {}),
        toolTurn('session_ref_read', {}),
        textTurn('done'),
      ],
      {
        preset: {
          ...preset,
          model: { ...preset.model, contextWindow: { primary: 32000 } },
          tools: { ...preset.tools, outputMaxBytes: max },
        },
      },
      {
        drive: async (s) => {
          const signal = new AbortController().signal
          expect((await s.run({ until: 'turn-end', signal })).reason).toBe('completed')
          await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: '新材料'.repeat(720) }] })
          expect((await s.run({ until: 'turn-end', signal })).reason).toBe('completed')
        },
      },
    )
    expect(await log.scan({ type: 'x/core/tool-result-budget', limit: 1 })).toEqual([])
    expect(receipts).toHaveLength(3)
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain('unknown tool absent')
    for (const e of receipts) {
      const d = e.data as { toolUseId: string; deliveredBytes: number; isError: boolean }
      expect(d.isError).toBe(true)
      expect(d.deliveredBytes).toBeLessThanOrEqual(max)
      const message = requests
        .at(-1)!
        .messages.find((m) => m.role === 'tool_result' && m.toolUseId === d.toolUseId)
      expect(message).toBeDefined()
      expect(d.deliveredBytes).toBeGreaterThanOrEqual(Buffer.byteLength(JSON.stringify(message)) - 1)
    }
    expect(JSON.stringify(await log.scan({ type: 'effect/settled', limit: 10 }))).toContain(
      '"outcome":"error"',
    )
  },
)
