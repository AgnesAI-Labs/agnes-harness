import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { VerifiedAuthSnapshot } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { presetDefaults } from '@agnes/core-common/step/preset'
import type { ToolDef } from '@agnes/extension-api'
import { collectContextSpills, createContextSpillStore } from '@agnes/host-artifacts'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import type { ContentBlock, Provider } from '@agnes/protocol'
import { Type } from '@sinclair/typebox'
import { afterEach, expect, it, vi } from 'vitest'
import { LoopEventRegistry } from '../src/loop/events.js'
import { ToolRegistry } from '../src/registry/tools.js'
import type { SessionDeps } from '../src/step/session.js'
import { fakeProvider, offlineBounds, type Script, textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, openSession, readTool, testFsOps, writeTool } from './helpers/open-session.js'
import { record as modelRecord } from './helpers/side-call-session.js'

const typedPins = {
  assembly: 'layered',
  results: 'typed',
  summary: 'legacy',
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

it('charges a committed error image and its frame until the next usage anchor, including after rehydration', async () => {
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
      expect(costs[0]! + costs[1]!).toBeLessThanOrEqual(28000)
      expect(costs[1]).toBeLessThan(22000)
      expect(records).toHaveLength(1)
      runCosts.push(costs)
    }
  for (const costs of runCosts) expect(Math.abs(costs[0]! - runCosts[0]![0]!)).toBeLessThan(16)
  expect(runCosts[1]).toEqual(runCosts[0])
  expect(runCosts[3]).toEqual(runCosts[2])
})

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

it('sends paired calls and results after a batch exhausts its reply budget', async () => {
  const preset = presetDefaults()
  const call = toolTurn('read', {})
  const bulk: Script = [
    call[0]!,
    ...Array.from({ length: 16 }, (_, i) => toolTurn('read', {}, i)[1]!),
    ...call.slice(2),
  ]
  const { requests, log } = await run(
    readTool(async () => ({ content: [{ type: 'text', text: 'kept' }] })),
    [call, bulk, textTurn('done')],
    { preset: { ...preset, tools: { ...preset.tools, outputMaxBytes: 512 } } },
    {
      assembly: 'legacy',
      drive: async (s) => {
        const signal = new AbortController().signal
        expect((await s.run({ until: 'turn-end', signal })).reason).toBe('budget')
        await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Continue.' }] })
        expect((await s.run({ until: 'turn-end', signal })).reason).toBe('completed')
      },
    },
  )
  const calls = await log.scan({ type: 'tool/call', limit: 32 }),
    rows = await log.scan({ type: 'tool/result', limit: 32 })
  expect(calls).toHaveLength(1)
  expect(rows.map((e) => (e.data as { toolUseId: string }).toolUseId)).toEqual(
    calls.map((e) => (e.data as { toolUseId: string }).toolUseId),
  )
  const wire = requests.at(-1)!.messages
  const ids = wire.flatMap((m) =>
    m.role === 'assistant' ? (m.toolCalls?.map((c) => c.toolUseId) ?? []) : [],
  )
  expect(ids).toHaveLength(1)
  expect(wire.flatMap((m) => (m.role === 'tool_result' ? [m.toolUseId] : []))).toEqual(ids)
})

it.each([false, true])(
  'ends a Loop call with its budget reason before dispatch (announce=%s)',
  async (announce) => {
    const { createLoopContext, disposeLoopContext } = await import('../src/loop/ports.js')
    const preset = presetDefaults()
    const { log } = await run(
      onceTool(),
      [],
      { preset: { ...preset, tools: { ...preset.tools, outputMaxBytes: 1 } } },
      {
        assembly: 'legacy',
        drive: async (s) => {
          const ctx = await createLoopContext(s)
          try {
            await ctx.input.accept()
            await expect(
              ctx.tools.execute(
                { name: 'read', args: {}, invocationId: 'blocked' },
                new AbortController().signal,
                announce ? { announce: true } : {},
              ),
            ).rejects.toMatchObject({ code: 'E_BUDGET' })
            expect(await ctx.effects.status('blocked')).toEqual({
              invocationId: 'blocked',
              status: 'not-sent',
            })
            s.preset.tools.outputMaxBytes = 8192
            await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Retry the read.' }] })
            await ctx.input.accept()
            const { compactionTriggerTokens } = await import('../src/execution/turn/gate.js')
            const { receiptWireCost } = await import('../src/execution/turn/tool-result-records.js')
            const frame = receiptWireCost(s, s.d.ids.toolUseId(0), 'read', true)([])
            s.preset.compaction.reserveTokens = 0
            delete s.preset.model.maxTokens
            s.preset.model.contextWindow = {
              primary: compactionTriggerTokens(s) + frame + Math.floor(frame / 2),
            }
            const retry = () =>
              ctx.tools.execute(
                { name: 'read', args: {}, invocationId: 'blocked' },
                new AbortController().signal,
                announce ? { announce: true } : {},
              )
            const [first, competitor] = await Promise.allSettled([retry(), retry()])
            if (first.status !== 'fulfilled') throw first.reason
            if (competitor.status === 'rejected')
              expect(competitor.reason).toMatchObject({ code: 'E_RELATION' })
            const result = first.value
            expect(result.isError).not.toBe(true)
            expect(await retry()).toEqual(result)
          } finally {
            disposeLoopContext(ctx)
          }
        },
      },
    )
    expect(
      (await log.scan({ type: 'turn/end', limit: 4 })).filter(
        (r) => (r.data as { reason: string }).reason === 'budget',
      ),
    ).toHaveLength(1)
    expect(await log.scan({ type: 'tool/call', limit: 2 })).toHaveLength(1)
  },
)
