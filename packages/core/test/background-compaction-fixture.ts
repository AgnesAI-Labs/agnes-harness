import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type Candidate,
  type FrozenBasis,
  ticketId,
  type VerifiedAuthSnapshot,
} from '@agnes/core-common/context-pipeline'
import { defaultIds } from '@agnes/core-common/ids'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { createContextAppendAuthority } from '@agnes/core-ledger'
import { createSqliteStorage } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import { modelRuntime } from '@agnes/host-providers/assemble/model-runtime'
import type { CountResult, ModelRecord, Provider, RequestBody, TokenCounts } from '@agnes/protocol'
import { afterEach, expect, vi } from 'vitest'
import { issuePhysicalAdmission } from '../src/execution/turn/compaction-admission.js'
import { checkpointPrimaryWire } from '../src/execution/turn/compaction-producer.js'
import { type BackgroundProducer, backgroundCompaction } from '../src/loop/background-compaction.js'
import { ToolRegistry } from '../src/registry/tools.js'
import { freezeContextHistory } from '../src/request/context-history.js'
import { contextConfigHash } from '../src/step/context-writer.js'
import type { SessionImpl } from '../src/step/session.js'
import { sentFor, textTurn, toolTurn } from './helpers/fake-provider.js'
import { actor, openSession, readTool } from './helpers/open-session.js'
import { record, SIDE, sideRecord } from './helpers/side-call-session.js'

const pins = {
  assembly: 'layered',
  results: 'typed',
  summary: 'structured-async',
  refs: 'scoped-v1',
} as const
export const pressure = { input: 930, window: 1000, reserve: 60 }
export const empty = { state: 'empty' } as const
export const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})
export const barrier = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { release, promise }
}
export const prompt = (text: string) => ({ actor, content: [{ type: 'text' as const, text }] })
export const run = (s: SessionImpl) => s.run({ until: 'turn-end', signal: new AbortController().signal })

export function bindCandidate(s: SessionImpl, value: Candidate) {
  const ticket = value.ticket
  s.contextWriter.bind(ticket, async () => ({
    async append(check) {
      const id = s.d.ids.ulid()
      const seq = ticket.range.startSeq
      const rows = await s.transition(
        [
          s.ev('x/core/compaction-begin', { range: [seq, seq], tokensBefore: 200 }, { ignorable: true }),
          s.ev(
            'assistant/message',
            { content: [{ type: 'text', text: value.proposed.modelBlock.text }], stopReason: 'end_turn' },
            {
              id,
              origin: 'model',
              surfaceOp: { op: 'replace', start: seq, end: seq },
              sourceEventSeqs: [seq],
            },
          ),
          s.ev('x/core/context-summary', {
            ticketId: ticketId(ticket),
            replaceEventId: id,
            summary: value.proposed,
          }),
          s.ev('x/core/compaction-end', { tokensAfter: 10 }, { ignorable: true }),
        ],
        (cur) => cur,
        { contextAuthority: createContextAppendAuthority(s.d.log), commitCheck: check },
      )
      return rows[1]!
    },
    async published() {},
  }))
}

function fixtureProducer(material: string): BackgroundProducer {
  return {
    compatible: () => true,
    strictThreshold: true,
    primaryProjection: checkpointPrimaryWire,
    async freeze(s, source, cut) {
      const history = (await freezeContextHistory(s, cut))!
      const node = s.surface().find((n) => n.seq <= source.lastAssistantSeq)!
      const basis: FrozenBasis = {
        session: s.key,
        incarnation: history.incarnation,
        lane: s.lane,
        baseUpto: cut,
        range: { startSeq: node.seq, endSeq: node.seq },
        sourceHash: sha256Hex(material),
        baseGeneration: s.d.surface.replaceGeneration,
        writerEpoch: s.contextWriter.writerEpoch,
        abortRevision: s.contextAbortRevision,
        admittedInputStamp: s.admittedInputStamp,
        configHash: contextConfigHash(s),
        authEpoch: history.authEpoch,
      }
      return {
        basis,
        plan: { language: 'en', maxSummaryTokens: 128, required: [] },
        async render(plan) {
          const admitted = new Set<string>()
          return {
            async admitPhysical(wire) {
              const count = await s.d.provider.count!(wire, { signal: s.ac.signal })
              if (count.source === 'unsupported' || count.boundHash !== wire.derivedHash)
                throw Error('fixture physical count unavailable')
              admitted.add(wire.derivedHash)
              return issuePhysicalAdmission(
                plan.ticket,
                wire,
                Object.freeze({
                  ticketId: ticketId(plan.ticket),
                  segment: 0,
                  finalWireHash: sha256Hex(canonicalJson(wire)),
                  tailCut: cut,
                  projectionProof: wire.derivedHash,
                  inputTokens: count.tokens,
                }),
                history.check,
              )
            },
            history,
            segments: [
              {
                kind: 'summary',
                sessionKey: s.key,
                slot: 'compaction',
                ...SIDE,
                contractId: null,
                derivedHash: sha256Hex(material),
                tools: [],
                system: 'Summarize the evidence.',
                messages: [{ role: 'user', content: [{ type: 'text', text: material }] }],
              },
            ],
            async candidate(texts, attemptIds) {
              const recorded = await s.scan({
                type: 'x/core/compaction-attempt',
                order: 'desc',
                limit: attemptIds.length,
              })
              for (const row of recorded) {
                const d = row.data as { attemptId: string; sentHash: string }
                if (!attemptIds.includes(d.attemptId) || !admitted.has(d.sentHash))
                  throw Error('candidate lacks producer admission for this physical hash')
              }
              const text = texts.join(' ')
              const candidate: Candidate = {
                ticket: plan.ticket,
                attemptIds,
                projectedWireHash: sha256Hex(text),
                measuredTokens: 4,
                checkedTailStamp: sha256Hex('tail'),
                proposed: {
                  schema: 'agh.summary/1',
                  language: 'en',
                  rendererVersion: '1',
                  sourceBlocks: [],
                  coreQuotes: [],
                  effects: [],
                  refTable: [],
                  modelBlock: { text, markers: [], deps: history.deps },
                  coverage: { status: 'partial', omittedSources: [], gaps: ['unmarked-model-text'] },
                },
              }
              bindCandidate(s, candidate)
              return candidate
            },
          }
        },
      }
    },
  }
}

type FixtureOptions = {
  overflow?: boolean
  repeatOverflow?: boolean
  delegate?: boolean
  ancestorCap?: bigint
  primaryModel?: Partial<ModelRecord>
  omitSideWindow?: boolean
  sideModel?: Partial<ModelRecord>
  material?: string
  historyAnswer?: string
  failure?: boolean
  tokens?: TokenCounts
  omitRawBuckets?: boolean
  gateway?: boolean
  originalCredits?: number
  resendNetworkError?: boolean
  creditsPerUsd?: number
  /** A deployment without a credits rate: the catalogue prices nothing, the transport binds rate 1. */
  unpriced?: boolean
  noSource?: boolean
  busy?: boolean
  tool?: boolean
  seed?: number
  holdDrain?: boolean
  beforeReply?: (options: Parameters<Provider['infer']>[1], attemptId: string) => void
  lateTerminal?: (options: Parameters<Provider['infer']>[1], attemptId: string) => void
  beforeSideFetch?: (model: ModelRecord) => void
}

function fixtureTransport(opts: FixtureOptions) {
  const started = barrier(),
    reply = barrier(),
    physical = barrier(),
    toolStarted = barrier(),
    toolReply = barrier()
  cleanup.push(async () => {
    reply.release()
    physical.release()
    toolReply.release()
  })
  if (!opts.holdDrain) physical.release()
  let attempts = 0
  let primary = 0
  const wires: RequestBody[] = []
  const count = vi.fn(async (wire: RequestBody): Promise<CountResult> => {
    const message = wire.messages[0]
    const bytes =
      message?.content.reduce(
        (sum, block) => sum + (block.type === 'text' ? Buffer.byteLength(block.text) : 0),
        0,
      ) ?? 0
    const contentTokens = { input: Math.ceil(bytes / 4), output: Math.ceil(bytes / 4) }
    return wire.route === 'default'
      ? {
          source: 'provider' as const,
          modelSnapshot: 'fixture',
          contentTokens,
          tokens:
            wire.kind === 'inference' &&
            wire.slot === 'primary' &&
            (opts.repeatOverflow || opts.historyAnswer) &&
            wire.messages.some((m) => m.role === 'assistant' && JSON.stringify(m.content).length > 5000)
              ? 10001
              : JSON.stringify(wire.messages).includes('current handoff page') &&
                  !JSON.stringify(wire.messages).includes('kept summary')
                ? 4000
                : 15,
          boundHash: wire.derivedHash,
        }
      : {
          source: 'provider' as const,
          boundHash: wire.derivedHash,
          tokens: Buffer.byteLength(JSON.stringify(wire.messages)),
          modelSnapshot: 'fixture',
          contentTokens,
        }
  })
  const side = { ...sideRecord, ...opts.sideModel }
  const provider: Provider = {
    count,
    localBounds(wire) {
      const bytes = Buffer.byteLength(JSON.stringify(wire)) + 8
      return { requestBytes: bytes, inputTokens: bytes, outputTokens: wire.sampling?.maxTokens ?? null }
    },
    catalogPricing(route, model) {
      const record = provider.models().find((m) => m.route === route && m.id === model)
      if (opts.unpriced) return undefined
      return (
        record && {
          unit: 'USD/1M tokens',
          rounding: 'nearest-microcredit',
          rates: record.cost,
          creditsPerUsd: opts.creditsPerUsd ?? 1,
        }
      )
    },
    physicalSendGate: true,
    models: () => [record(opts.primaryModel ?? (opts.repeatOverflow ? { contextWindow: 128000 } : {})), side],
    async *infer(wire, options) {
      const model = provider.models().find((m) => m.route === wire.route && m.id === wire.model)!
      const side = wire.route === SIDE.route
      const attemptId = 'physical-' + ++attempts
      const check = await options.beforePhysicalSend!({
        route: wire.route,
        model: wire.model,
        sentHash: wire.derivedHash,
        outputTokens: wire.sampling?.maxTokens ?? null,
        pricing: {
          unit: 'USD/1M tokens',
          rounding: 'nearest-microcredit',
          rates: model.cost,
          creditsPerUsd: opts.unpriced ? 1 : (opts.creditsPerUsd ?? 1),
        },
        attemptId,
      })
      if (side) opts.beforeSideFetch?.(model)
      check?.()
      if (opts.resendNetworkError && primary === 2 && wire.kind === 'inference') {
        try {
          const retry = await options.beforePhysicalSend!({
            attemptId: 'driver-internal-retry',
            route: wire.route,
            model: wire.model,
            sentHash: wire.derivedHash,
            outputTokens: wire.sampling?.maxTokens ?? null,
          })
          retry?.()
          wires.push(wire)
        } catch {
          /* a refused physical attempt sends nothing */
        }
      }
      options.onPhysicalDispatch?.()
      wires.push(wire)
      yield sentFor(wire)
      if (side) {
        opts.beforeReply?.(options, attemptId)
        started.release()
        await reply.promise
        if (opts.lateTerminal) opts.lateTerminal(options, attemptId)
        else
          options.observeTerminal?.({
            attemptId,
            provider: 'fixture',
            account: 'fixture',
            inputTotal: opts.tokens ? opts.tokens.input + opts.tokens.cacheRead + opts.tokens.cacheWrite : 10,
            output: opts.tokens?.output ?? 5,
            ...(!opts.omitRawBuckets
              ? { buckets: opts.tokens ?? { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 } }
              : {}),
            finishReasons: [opts.failure ? 'length' : 'stop'],
          })
      }
      if (!side && wire.kind !== 'summary') primary++
      if (
        !side &&
        wire.kind !== 'summary' &&
        ((opts.overflow && primary === 2) ||
          (opts.repeatOverflow && primary >= 2 && !(opts.resendNetworkError && primary > 2)))
      ) {
        yield { type: 'error', reason: 'error', code: 'OVERFLOW', message: 'too big', retryable: false }
        return
      }
      if (!side && opts.resendNetworkError && wire.kind === 'inference' && primary === 3) {
        yield { type: 'error', reason: 'error', code: 'TRANSPORT', message: 'lost response', retryable: true }
        return
      }
      const script =
        opts.tool && !side && primary === 2
          ? toolTurn('read', {})
          : textTurn(
              side
                ? 'kept summary'
                : wire.kind === 'summary'
                  ? 'The kept summary records the earlier finding [1].'
                  : opts.repeatOverflow && primary === 1
                    ? 'old findings '.repeat(700)
                    : primary === 1
                      ? (opts.historyAnswer ?? 'main answer')
                      : 'main answer',
            )
      for (const event of script.slice(1)) {
        if (!side && event.type === 'done')
          options.observeTerminal?.({
            attemptId,
            provider: 'fixture',
            account: 'fixture',
            inputTotal: 10,
            output: 5,
            finishReasons: [event.reason],
          })
        if (side && event.type === 'usage')
          yield {
            ...event,
            tokens: opts.tokens ?? event.tokens,
            credits: opts.originalCredits ?? 1,
            ...(opts.gateway ? { creditSource: 'gateway' as const } : {}),
          }
        else yield event
      }
    },
  }
  return { started, reply, physical, toolStarted, toolReply, count, wires, provider }
}

async function fixtureSessionStart(
  opts: FixtureOptions,
  storage: ReturnType<typeof createSqliteStorage>,
  provider: Provider,
) {
  const start = {
    type: 'session/start',
    origin: 'system' as const,
    trust: 'trusted' as const,
    actor,
    data: {
      key: 'k',
      ...(opts.delegate
        ? { delegation: { kind: 'spawn' as const, creationId: 'k', rootTaskId: 'root', generationDepth: 2 } }
        : {}),
      contextPipeline: pins,
      agnesVersion: 'test',
      resolvedProfileHash: null,
      preset: null,
    },
  }
  if (opts.delegate) {
    const ancestor = async (key: string, depth: number) => {
      const row = {
        ...start,
        data: {
          ...start.data,
          key,
          ...(depth
            ? {
                delegation: {
                  kind: 'spawn' as const,
                  creationId: key,
                  rootTaskId: 'root',
                  generationDepth: depth,
                },
              }
            : {}),
        },
      }
      if (!depth) delete row.data.delegation
      const { session } = await openSession({
        key,
        provider,
        writerRunId: 'fixed-run',
        tracked: {
          storage,
          contextPipeline: pins,
          contextStart: [row],
        },
      })
      await session.close()
    }
    await ancestor('root', 0)
    const rootCap = opts.ancestorCap ?? 100_000_000n
    await storage.ensureRootScope('root', rootCap)
    for (const [parentKey, childKey, depth] of [
      ['root', 'middle', 1],
      ['middle', 'k', 2],
    ] as const) {
      const created = await storage.createDelegatedChild({
        fresh: true,
        parentKey,
        childKey,
        rootTaskId: 'root',
        runtimeOwnerSessionKey: 'root',
        treeCapMicro: rootCap,
        childCapMicro: depth === 1 ? (opts.ancestorCap ?? 5_000_000n) : null,
        kind: 'spawn',
        boundarySeq: 1,
        creationId: childKey,
        generationDepth: depth,
        generationLimit: 3,
        maxFanOut: 4,
        inputHash: sha256Hex(childKey),
        inputText: 'work',
        cwd: '/w',
        actorId: 'test',
        isolation: 'shared',
        workspaceId: childKey,
        writerRunId: 'fixed-run',
        contextPipeline: pins,
      })
      if (created.status !== 'created') throw Error('delegated fixture unavailable')
      if (depth === 1) await ancestor(childKey, depth)
    }
  }
  return start
}

export async function fixture(opts: FixtureOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agh-async-summary-'))
  const storage = createSqliteStorage({ file: join(dir, 'ledger.db') })
  cleanup.push(async () => {
    await storage.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { started, reply, physical, toolStarted, toolReply, count, wires, provider } = fixtureTransport(opts)
  const registry = new ToolRegistry()
  registry.add(
    readTool(async () => {
      toolStarted.release()
      await toolReply.promise
      return {
        content: [
          {
            type: 'text',
            text: [
              'current handoff page',
              'Read-only inspection finished.',
              'Latest count confirmed by operator.',
              'No new tool action is required.',
            ].join('\n'),
          },
        ],
      }
    }),
    { source: 'agnes/base', trust: 'builtin' },
  )
  let epoch = 'a'.repeat(64)
  const start = await fixtureSessionStart(opts, storage, provider)
  const clock = () => Date.UTC(2025, 0, 1)
  const ids = { ...defaultIds(clock), nonce: () => '1'.repeat(32) }
  const quota = Object.assign(async () => {
    if (opts.busy) throw Object.assign(new Error('skipped-busy'), { code: 'skipped-busy' })
    return Object.assign(() => {}, { drained: physical.promise })
  }, {})
  const runtime = modelRuntime(
    {
      provider,
      contractForModel: () => ({ contract_id: null, parser_version: '1' }),
      dispose: async () => {},
    },
    (error) => {
      throw error
    },
  )
  cleanup.push(() => runtime.dispose())
  const open = () =>
    openSession({
      provider: runtime.provider,
      registry,
      writerRunId: 'fixed-run',
      clock,
      ids,
      closeDrainMs: 50,
      tracked: { storage, contextPipeline: pins, contextStart: [start] },
      sideCallQuota: quota,
      historyAuthorizer: { authorize: () => ({ allow: true, authEpoch: epoch }) },
      resolveAuthSnapshot: async ({ session, incarnation, lane, purpose }) => {
        const frozen = epoch
        return {
          ctx: {
            principal: 'p',
            workspace: 'w',
            workspaceBindingHash: 'f'.repeat(64),
            viewSession: session,
            viewIncarnation: incarnation,
            lane,
            purpose,
          },
          current: () => epoch === frozen,
          snapshot: {} as VerifiedAuthSnapshot,
          deps: [],
        }
      },
    })
  const { session: s } = await open()
  cleanup.push(async () => {
    reply.release()
    physical.release()
    toolReply.release()
    await s.close()
  })
  const material =
    opts.material ??
    [
      '只读汇总第七页。',
      'Booking B-33 has already been confirmed. Do not repeat it.',
      'No receipt has been received yet.',
      'A belongs to lot 1. B belongs to lot 2.',
      '更正：数量 361 → 316。',
      'Keep both lines:\nfirst\nsecond.',
    ][opts.seed ?? 0]!
  if (!opts.noSource) {
    await s.enqueue('next-turn', prompt(material))
    expect((await run(s)).reason).toBe('completed')
  }
  if (opts.omitSideWindow)
    Reflect.deleteProperty(provider.models().find((r) => r.route === SIDE.route)!, 'contextWindow')
  await s.enqueue('next-turn', { ...prompt('latest instruction'), commandId: 'latest' })
  expect(await s.acceptInput()).toBe(true)
  const policy = backgroundCompaction(s)
  const producer = fixtureProducer(material)
  policy.producer = producer
  const startJob = () => policy.start(pressure, true)
  const drain = async () => {
    while (policy.pending.size) await Promise.all([...policy.pending])
  }
  const summaries = () => s.scan({ type: 'x/core/context-summary', limit: 20 })
  return {
    dir,
    s,
    open,
    storage,
    policy,
    producer,
    startJob,
    drain,
    summaries,
    provider,
    started,
    reply,
    physical,
    toolStarted,
    toolReply,
    wires,
    material,
    count,
    revokeAuth: () => {
      epoch = 'b'.repeat(64)
    },
  }
}
