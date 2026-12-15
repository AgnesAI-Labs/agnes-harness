import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolDef } from '@agnes/extension-api'
import { Type } from '@sinclair/typebox'
import { expect, it, vi } from 'vitest'
import { ToolRegistry } from '../src/registry/tools.js'
import { observationFreshness } from '../src/request/context-freshness.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import { CompactionRunner } from '../src/step/compaction.js'
import { cleanup, fixture } from './helpers/context-pipeline.js'
import { textTurn, toolTurn } from './helpers/fake-provider.js'
import { fakeSeams } from './helpers/fake-seams.js'
import { actor, readTool, writeTool } from './helpers/open-session.js'

it('budgets the recall frame for a namesake without granting it history access', async () => {
  const registry = new ToolRegistry()
  const name = 'session_recall'
  let authorized: boolean | undefined
  registry.add(
    {
      ...(readTool() as ToolDef),
      name,
      execute: async (_args, ctx) => {
        authorized = !!ctx.authorizeHistory
        return { content: [{ type: 'text', text: 'x'.repeat(870) }], structured: { historyMatches: 1 } }
      },
    },
    { source: 'example/reader', trust: 'trusted', packageIdentity: '@example/reader' },
  )
  const {
    session: s,
    fake,
    log,
  } = await fixture([toolTurn(name, {}), textTurn('done')], {
    deps: {
      registry,
      bindHistoryTool: () => ({
        authorizeHistory: async () => {
          throw new Error('unexpected read')
        },
      }),
    },
  })
  s.preset.tools.outputMaxBytes = 1024
  await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'Read the note.' }] })
  expect((await s.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe('completed')
  expect(authorized).toBe(false)
  const reply = JSON.stringify(fake.requests.at(-1)!.messages.findLast((m) => m.role === 'tool_result'))
  expect(reply).toContain('<untrusted ')
  expect(Buffer.byteLength(reply)).toBeLessThanOrEqual(s.preset.tools.outputMaxBytes)
  expect(log.contextRefHighWater('main')).toBeGreaterThan(0)
})

it('keeps an approved receipt and its ref in one commit while verification is pending', async () => {
  const { session: s, log } = await fixture([toolTurn('read', {}), textTurn('done')])
  const batches: string[][] = []
  const append = log.append.bind(log)
  vi.spyOn(log, 'append').mockImplementation(async (rows, options) => {
    if (!rows.some((r) => r.type === 'tool/result')) return append(rows, options)
    batches.push(rows.map((r) => r.type))
    const cold = vi.spyOn(log, 'historyVerified', 'get').mockReturnValue(false)
    try {
      return await append(rows, options)
    } finally {
      cold.mockRestore()
    }
  })
  await s.enqueue('next-turn', { content: [{ type: 'text', text: 'read' }], actor })
  expect((await s.run({ until: 'turn-end', signal: new AbortController().signal })).reason).toBe('completed')
  expect(batches).toHaveLength(1)
  expect(batches[0]).toEqual(
    expect.arrayContaining([
      'tool/result',
      'effect/settled',
      'x/core/tool-dispatch',
      'x/core/context-ref-batch',
    ]),
  )
  const ref = log.contextRef('main', 'r1.1.1')
  expect(ref).toMatchObject({ codec: 'utf8', objectKind: 'ledger-block', block: 0 })
  const [receipt] = await log.scan({ type: 'tool/result', limit: 1 })
  expect(ref!.deps).toContainEqual({
    origin: { session: s.key, incarnation: log.contextIdentity!.incarnation, lane: s.lane },
    requiredSeq: receipt!.seq,
  })
})

it.each([['legacy', 'immutable']] as const)(
  'carries source freshness in a committed %s summary with %s evidence',
  async (summary, volatility) => {
    const tool = readTool(async () => ({
      content: [{ type: 'text', text: 'observed '.repeat(12) }],
    })) as ToolDef
    const policy = { volatility, rereadCost: 'cheap', maxAgeMs: 1000, evidenceFields: [] } as const
    const read = { ...tool, meta: { ...tool.meta, resultPolicy: policy } }
    const { session: s, log } = await fixture(
      [toolTurn('read', {}), textTurn('The earlier commentary. '.repeat(450)), textTurn('tail')],
      {
        tool: read,
        assembly: 'legacy',
        summary,
      },
    )
    const fixtureTime = Date.now()
    // W0b-4 validates this companion against the real receipt authority and materializes its offset.
    const append = log.append.bind(log)
    vi.spyOn(log, 'append').mockImplementation(async (rows, options) => {
      const receipt = rows.find((r) => r.type === 'tool/result')
      if (!receipt || rows.some((r) => r.type === 'x/core/tool-retention')) return append(rows, options)
      const history = (await freezeContextHistory(s))!
      return append(
        [
          ...rows,
          s.ev(
            'x/core/tool-retention',
            {
              sourceEventId: receipt.id,
              decision: 'inline',
              archiveState: 'absent',
              archiveEvidenceIndex: null,
              captureComplete: true,
              viewComplete: true,
              spanComplete: true,
              stamp: {
                policy,
                observedAt: new Date(fixtureTime).toISOString(),
                sourceKey: 'private source',
                sourceVersion: 'private version',
                refresh: null,
                archive: null,
                evidence: [],
                deps: history.deps,
              },
            },
            { ignorable: true },
          ),
        ],
        options,
      )
    })
    for (const prompt of ['Please observe the source.', 'Please explain the tail.']) {
      await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: prompt }] })
      await s.run({ until: 'turn-end', signal: new AbortController().signal })
    }
    const end = s.surface().find((n) => n.kind === 'tool_result')!
    s.compaction = new CompactionRunner({
      engine: {
        shouldCompact: () => false,
        async compact(input) {
          return {
            kind: 'replacement',
            mode: 'summary',
            range: [input.conversation[0]!.seq, input.conversation.at(-2)!.seq],
            text: 'These are the observations [2]',
          }
        },
      },
      onCompact: async () => {},
    })
    await s.requestCompaction({ actor, admissionId: 'recall' })
    await s.runCompaction()
    const node = s.surface().find((n) => n.kind === 'summary')!
    expect(node).toBeDefined()

    const history = (await freezeContextHistory(s))!
    const at = (now: number) => observationFreshness(log, history, [node.seq], now).note.text
    const stamp = log.contextToolRetention('main', end.event.id, end.seq)!.stamp
    const observedAt = Date.parse(stamp.observedAt)
    expect(stamp.policy.maxAgeMs).toBe(1000)
    expect(at(observedAt + 999)).toBe('')
    expect(at(observedAt + 1000)).toContain('1 historical tool observation')
    expect(at(observedAt + 1000)).not.toContain('private source')
    const rows = new Map(history.rows)
    const original = rows.get(node.seq)!
    const { sourceEventSeqs: _sources, ...withoutSources } = original.event
    rows.set(node.seq, { ...original, event: withoutSources })
    expect(observationFreshness(log, { ...history, rows }, [node.seq], observedAt).note.text).toContain(
      'freshness is unknown',
    )
  },
)

it('rejects the frozen primary at the send gate after authorization changes', async () => {
  const { session: s, revoke, fake } = await fixture()
  s.d.beforePhysicalSend = async () => revoke()
  await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'never send' }] })
  await s.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(fake.requests).toHaveLength(0)
})

it('binds an approved artifact selection to final bytes, its effect and its receipt', async () => {
  const object = new TextEncoder().encode('中文 verified')
  const ref = { sha256: sha256Hex(object), size: object.length, mime: 'text/plain' }
  const { session: s, log } = await fixture([toolTurn('read', {}), textTurn('done')], {
    tool: readTool(async () => ({ content: [{ type: 'ref', ref }] })),
    deps: {
      contextArtifactApproval: async (binding) => {
        expect(binding).toMatchObject({
          session: 'k',
          lane: 'main',
          ref,
          effectId: expect.any(String),
          resultId: expect.any(String),
        })
        return {
          current: () => true,
          object,
          codec: 'utf8',
          block: 0,
          bytes: [0, 6],
          spanSha: sha256Hex('中文'),
        }
      },
    },
  })
  await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read' }] })
  await s.run({ until: 'turn-end', signal: new AbortController().signal })
  expect(log.contextRef('main', 'r1.1.1')).toMatchObject({
    objectKind: 'artifact',
    objectDigest: ref.sha256,
    objectSize: ref.size,
    byteBounds: [0, 6],
    spanSha: sha256Hex('中文'),
  })
})

it('keeps uncertain mutation settlement unknown when publishing its receipt', async () => {
  const args = { path: 'note', content: 'literal' }
  const { session: s, log } = await fixture([toolTurn('write_note', args), textTurn('ack')], {
    tool: {
      ...(writeTool(async () => {
        throw new Error('uncertain after dispatch')
      }) as ToolDef),
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
    },
    action: { verb: 'write', target: 'path', body: 'content' },
  })
  await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'write ' + JSON.stringify(args) }] })
  await s.run({ until: 'turn-end', signal: new AbortController().signal })
  const [result] = await log.scan({ type: 'tool/result', limit: 2 })
  expect(result?.data).toMatchObject({ code: 'TOOL_OUTCOME_UNKNOWN' })
  const outcomes = await log.scan({ type: 'effect/settled', fromSeq: result!.seq, limit: 20 })
  const settlement = outcomes.find((e) => (e.data as { outcome: string }).outcome === 'unknown')
  expect(settlement).toBeDefined()
  const end = settlement!.seq
  expect(
    await log.scan({
      type: ['x/core/context-ref-batch', 'x/core/tool-retention'],
      fromSeq: result!.seq,
      toSeq: end,
    }),
  ).toEqual([])
  expect(log.contextToolRetention('main', result!.id, result!.seq)).toBeUndefined()
})

it('replays primary prefix epochs from committed headers across reopen and authority changes', async () => {
  const { session, revoke, open, fake } = await fixture()
  const send = async (s: typeof session) => {
    await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
    await s.run({ until: 'turn-end', signal: new AbortController().signal })
  }
  await send(session)
  await send(session)
  await session.close()
  revoke()
  const { session: reopened } = await open()
  cleanup.push(() => reopened.close())
  await send(reopened)
  const rows = await reopened.scan({ type: 'x/core/context-breakdown', toSeq: reopened.lastSeq })
  const diagnostics = rows.flatMap(
    (row) =>
      (row.data as import('@agnes/core-common/context-diagnostics').ContextBreakdownDiag).diagnostics ?? [],
  )
  expect(diagnostics.filter((d) => d.decision === 'auth-epoch').map((d) => d.prefixEpoch)).toEqual([1, 1, 2])
  expect(diagnostics.filter((d) => d.decision === 'physical-prefix')).toHaveLength(3)
  expect(
    fake.requests.map((r) => JSON.stringify(r.messages).includes('Context permissions changed.')),
  ).toEqual([false, false, true])
  expect(fake.requests[1]!.system).toBe(fake.requests[2]!.system)
})

it.each(['success', 'failed', 'search', 'transformed', 'verifier-fail', 'withdrawn'] as const)(
  'loads deferred schemas only after confirmed describe (%s)',
  async (outcome) => {
    const name = 'mcp__notes__read'
    const discovery = outcome === 'search' ? 'tool_search' : 'tool_describe'
    const base = readTool() as ToolDef
    const deferred: ToolDef = { ...base, name, meta: { ...base.meta, deferLoading: true } }
    const describe: ToolDef = {
      ...base,
      name: discovery,
      parameters: Type.Object({ name: Type.String() }),
      async execute(_, ctx) {
        await ctx.tools.disclose?.(name)
        return { content: [{ type: 'text', text: 'description' }], isError: outcome === 'failed' }
      },
    }
    const { session, fake, open, revoke } = await fixture(
      [toolTurn(discovery, { name }), textTurn('next'), textTurn('after reopen')],
      {
        tool: describe,
        readSource: deferred,
        ...(outcome === 'verifier-fail'
          ? {
              deps: {
                seams: fakeSeams({
                  verifier: {
                    verify: async (scope) => ({ verdict: scope === 'tool' ? 'fail' : 'pass', reasons: [] }),
                  },
                }),
              },
            }
          : {}),
      },
    )
    if (outcome === 'transformed')
      session.hooks = {
        ...session.hooks,
        toolResult: async ({ result }) => ({
          result: { ...result, content: [{ type: 'text', text: 'replacement schema' }] },
        }),
      }
    const run = async (s: typeof session) => {
      await s.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'read status' }] })
      await s.run({ until: 'turn-end', signal: new AbortController().signal })
    }
    await run(session)
    const offered = () => fake.requests.map((r) => r.tools.some((t) => t.name === name))
    expect(offered()).toEqual([false, outcome === 'success' || outcome === 'withdrawn'])
    expect(fake.requests[0]!.system).toBe(fake.requests[1]!.system)
    const catalogNotes = fake.requests.map((r) =>
      r.messages.filter(
        (m) =>
          m.role === 'user' &&
          m.content.some((b) => b.type === 'text' && b.text.includes('<available_deferred_tools>')),
      ),
    )
    expect(catalogNotes.map((notes) => notes.length)).toEqual([1, 1])
    const ledger = await session.scan({ type: 'x/core/context-breakdown', toSeq: session.lastSeq })
    const delivery = ledger
      .flatMap(
        (e) =>
          (e.data as import('@agnes/core-common/context-diagnostics').ContextBreakdownDiag).diagnostics ?? [],
      )
      .filter((d) => d.decision === 'catalog')
    expect(delivery.map((d) => d.reason)).toEqual(['in-request', 'in-request'])
    await session.close()
    if (outcome === 'withdrawn') {
      const remove = session.d.registry.prepareOwnerReplacement('fixture/reader', new ToolRegistry())
      remove.commit()
      remove.finalize()
      session.d.registry.add(deferred, { source: 'fixture/reader', trust: 'builtin' })
    }
    const { session: reopened } = await open()
    cleanup.push(() => reopened.close())
    await run(reopened)
    expect(offered().at(-1)).toBe(outcome === 'success')
    revoke()
    await run(reopened)
    expect(offered().at(-1)).toBe(false)
  },
)
