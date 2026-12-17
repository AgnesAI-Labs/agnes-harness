import * as C from '@agnes/core-common/context-pipeline'
import { describe, expect, expectTypeOf, it } from 'vitest'

describe('context pipeline vocabulary', () => {
  it.each([
    [
      C.DiscardReasonValues,
      C.isDiscardReason,
      'stale cancelled closed unsafe budget invalid-output terminal-rejected auth-changed',
    ],
    [C.JobStateValues, C.isJobState, 'idle running ready applied revoked failed'],
    [C.GateChoiceValues, C.isGateChoice, 'continue-original apply-ready await-running takeover stop'],
    [
      C.MissReasonValues,
      C.isMissReason,
      'no-completed-source skipped-hook skipped-busy stale ready-unused adopted failed takeover',
    ],
    [C.ExecutionOutcomeValues, C.isExecutionOutcome, 'ok error aborted unknown pending'],
    [
      C.RefErrorValues,
      C.isRefError,
      'DENIED NOT_FOUND EXPIRED VERSION_MISMATCH UNVERIFIED UNAVAILABLE INVALID_REF',
    ],
    [C.KeepDecisionValues, C.isKeepDecision, 'inline excerpt-with-ref protected require-source unavailable'],
    [
      C.StageValues,
      C.isStage,
      'assemble disclose retain issue generate validate commit discard takeover reread recall answer judge',
    ],
  ] as const)('freezes %s', (values, accepts, vocabulary) => {
    expect(values).toEqual(vocabulary.split(' '))
    expect(Object.isFrozen(values)).toBe(true)
    for (const value of values) expect(accepts(value)).toBe(true)
    for (const value of [null, 0, 'skip-busy', 'toString']) expect(accepts(value)).toBe(false)
  })

  it('admits each valid pin combination and defaults to legacy on all four axes', () => {
    expect(C.DEFAULT_CONTEXT_PIPELINE_PINS).toEqual({
      assembly: 'legacy',
      results: 'legacy',
      summary: 'legacy',
      refs: 'legacy',
    })
    for (const assembly of ['legacy', 'layered'])
      for (const results of ['legacy', 'typed'])
        for (const summary of ['legacy', 'structured-sync', 'structured-async'])
          for (const refs of ['legacy', 'scoped-v1'])
            expect(C.isContextPipelinePins({ assembly, results, summary, refs })).toBe(
              refs === 'scoped-v1' || (results === 'legacy' && summary === 'legacy'),
            )
    for (const bad of [
      {},
      null,
      { ...C.DEFAULT_CONTEXT_PIPELINE_PINS, refs: 'unknown' },
      { ...C.DEFAULT_CONTEXT_PIPELINE_PINS, extra: true },
    ])
      expect(C.isContextPipelinePins(bad)).toBe(false)
  })
})

describe('scoped references', () => {
  it.each([
    ['r1.1.1', 1, 1],
    ['r1.a.10', 10, 10],
    ['r1.zzzzzz.256', 36 ** 6 - 1, 256],
  ] as const)('round trips %s', (ref, batch, slot) => {
    expect(C.formatShortRef(batch, slot)).toBe(ref)
    expect(C.parseShortRef(ref)).toEqual({ batch, slot })
    expect(C.isShortRef(ref)).toBe(true)
  })
  it('refuses noncanonical references and fails at exhaustion', () => {
    for (const ref of [
      'r1.01.1',
      'r1.0.1',
      'r1.1.00',
      'r1.1.01',
      'r1.A.1',
      'r1.1.a',
      'r1.1.0',
      'r1.1.257',
      'r1.1000000.1',
      'r1.1.1\n',
      ' r1.1.1',
      null,
    ]) {
      expect(C.parseShortRef(ref)).toBeNull()
      expect(C.isShortRef(ref)).toBe(false)
    }
    expect(() => C.formatShortRef(36 ** 6, 1)).toThrow(/exhausted/)
    for (const [batch, slot] of [
      [0, 1],
      [1, 0],
      [1, 257],
      [NaN, 1],
      [1, 1.5],
    ] as const)
      expect(() => C.formatShortRef(batch, slot)).toThrow(RangeError)
  })
  it('permits empty half-open byte spans and singleton one-based inclusive ledger ranges', () => {
    expect(C.isBytes([0, 0])).toBe(true)
    expect(C.isBytes([4, 7])).toBe(true)
    expect(C.isSeqRangeInclusive({ startSeq: 1, endSeq: 1 })).toBe(true)
    for (const bad of [[1, 0], [-1, 0], [0, 1.1], [0, 2 ** 53], [0], [0, 1, 2]])
      expect(C.isBytes(bad)).toBe(false)
    for (const [startSeq, endSeq] of [
      [0, 0],
      [2, 1],
      [1, 1.5],
      [1, 2 ** 53],
    ] as const)
      expect(C.isSeqRangeInclusive({ startSeq, endSeq })).toBe(false)
  })
})

const domain = { session: 's', incarnation: 'i', lane: 'main' }
const origin = { ...domain, seq: 2, eventId: 'event' }
const versionFields = {
  origin,
  objectDigest: 'a'.repeat(64),
  codec: 'utf8',
  block: 0,
  byteBounds: [0, 4],
  spanSha: 'b'.repeat(64),
} as const
const child = { session: 'child', incarnation: 'child-start', lane: 'main' }
const anchor = {
  delegationKind: 'fork',
  child,
  parentCut: origin,
  ownerBindingHash: 'c'.repeat(64),
  workspaceBindingHash: 'd'.repeat(64),
}
const binding = {
  origin: domain,
  ownerBindingHash: 'e'.repeat(64),
  workspaceBindingHash: 'f'.repeat(64),
  delegationKind: 'fork',
  parentAnchors: [anchor],
}
const caller = {
  principal: 'reader',
  workspace: 'work',
  workspaceBindingHash: '1'.repeat(64),
  viewSession: child.session,
  viewIncarnation: child.incarnation,
  lane: child.lane,
  purpose: 'model-read',
} as const
const epochFields = { caller, viewOwnerBindingHash: '2'.repeat(64), sources: [binding] }

describe('domain-separated UTF-8 canonical digests', () => {
  it('binds the version to the physical row and the selected bytes', () => {
    const version = C.refEntryVersion(versionFields)
    expect(version).toBe('6a2bf554bba9bae8ce49e7518a25f551b97a912c7ab80f05aa798f5efe2f2063')
    for (const patch of [
      { session: 'fork' },
      { incarnation: 'new' },
      { lane: 'other' },
      { seq: 3 },
      { eventId: 'other' },
    ])
      expect(C.refEntryVersion({ ...versionFields, origin: { ...origin, ...patch } })).not.toBe(version)
    for (const patch of [
      { objectDigest: 'c'.repeat(64) },
      { codec: 'content-json-v1' },
      { block: 1 },
      { byteBounds: [1, 4] },
      { spanSha: 'd'.repeat(64) },
    ] as const)
      expect(C.refEntryVersion({ ...versionFields, ...patch })).not.toBe(version)
    expect(C.refEntryVersion({ ...versionFields, origin: { eventId: 'event', seq: 2, ...domain } })).toBe(
      version,
    )
  })
  it('binds both owners, workspace, purpose, domain and verified ancestry; source sets are unordered', () => {
    expectTypeOf<C.CallerCtx>().not.toExtend<C.VerifiedAuthSnapshot>()
    const epoch = C.authEpoch(epochFields)
    expect(epoch).toBe('bdf8ed2fa4ff71c51ac75b0b1d18b162516f86a31cb25b47f9c4570e8493ee3a')
    for (const patch of [
      { principal: 'other' },
      { workspace: 'other' },
      { workspaceBindingHash: '0'.repeat(64) },
      { viewSession: 'other' },
      { viewIncarnation: 'new' },
      { lane: 'other' },
      { purpose: 'audit' },
    ] as const)
      expect(C.authEpoch({ ...epochFields, caller: { ...caller, ...patch } })).not.toBe(epoch)
    expect(C.authEpoch({ ...epochFields, viewOwnerBindingHash: '3'.repeat(64) })).not.toBe(epoch)
    for (const patch of [
      { origin: child },
      { delegationKind: 'spawn' },
      { ownerBindingHash: '0'.repeat(64) },
      { workspaceBindingHash: '9'.repeat(64) },
      { parentAnchors: [] },
      { parentAnchors: [{ ...anchor, delegationKind: 'spawn' }] },
      { parentAnchors: [{ ...anchor, parentCut: { ...origin, seq: 3 } }] },
      { parentAnchors: [{ ...anchor, parentCut: { ...origin, eventId: 'new' } }] },
    ])
      expect(C.authEpoch({ ...epochFields, sources: [{ ...binding, ...patch }] })).not.toBe(epoch)
    const other = { ...binding, origin: child }
    expect(C.authEpoch({ ...epochFields, sources: [other, binding, binding] })).toBe(
      C.authEpoch({ ...epochFields, sources: [binding, other] }),
    )
  })
})

const usageFields = {
  provider: 'p',
  account: 'a',
  attemptId: 'one',
  stage: 'generate',
  disposition: 'used',
} as const
const usage = C.normalizeCallUsage({
  ...usageFields,
  rawSemantics: 'provider total',
  input: 100,
  cachedRead: 60,
  output: 10,
})
describe('physical usage and summary terminals', () => {
  it('normalizes provider totals and disjoint buckets without estimating unreported counts', () => {
    expect(usage).toEqual({
      ...usageFields,
      rawSemantics: 'provider total',
      inputTotal: 100,
      cachedRead: 60,
      cachedWrite: null,
      output: 10,
    })
    const raw = {
      ...usageFields,
      rawSemantics: 'disjoint buckets',
      input: 35,
      cachedRead: 60,
      output: 10,
    } as const
    expect(C.normalizeCallUsage({ ...raw, cachedWrite: 5 })).toMatchObject({
      inputTotal: 100,
      cachedRead: 60,
      cachedWrite: 5,
      output: 10,
    })
    expect(C.normalizeCallUsage(raw)).toMatchObject({
      inputTotal: null,
      cachedRead: 60,
      cachedWrite: null,
      output: 10,
    })
    expect(C.normalizeCallUsage({ ...raw, cachedWrite: 0 })).toMatchObject({ inputTotal: 95, cachedWrite: 0 })
    expect(
      C.normalizeCallUsage({ ...usageFields, rawSemantics: 'provider total', attemptId: null }),
    ).toMatchObject({
      attemptId: null,
      inputTotal: null,
      cachedRead: null,
      cachedWrite: null,
      output: null,
    })
    expect(() => C.normalizeCallUsage({ ...raw, input: -1 })).toThrow(RangeError)
  })
  it('only admits one normal text stop with attributable reported usage to content validation', () => {
    const terminal = {
      finishReasons: ['stop'],
      text: 'valid [0]',
      toolCall: false,
      deviation: false,
      cancelled: false,
      failed: false,
      stale: false,
      attemptId: 'one',
      usage,
    }
    expect(C.isAcceptableSummaryTerminal(terminal)).toBe(true)
    for (const patch of [
      { finishReasons: ['length'], text: '{}' },
      { finishReasons: ['toolUse'] },
      { finishReasons: [] },
      { finishReasons: ['stop', 'stop'] },
      { toolCall: true },
      { deviation: true },
      { text: ' \n' },
      { cancelled: true },
      { failed: true },
      { stale: true },
      { attemptId: null },
      { attemptId: 'other' },
      { usage: null },
      { usage: { ...usage, inputTotal: null } },
      { usage: { ...usage, output: null } },
      { usage: { ...usage, output: -1 } },
      { usage: { ...usage, inputTotal: NaN } },
      { usage: { ...usage, disposition: 'pending' } },
    ] as const)
      expect(C.isAcceptableSummaryTerminal({ ...terminal, ...patch })).toBe(false)
  })
})

describe('writer ticket fencing', () => {
  const ticket: C.CompactionTicket = {
    ...domain,
    baseUpto: 4,
    range: { startSeq: 1, endSeq: 4 },
    baseGeneration: 2,
    writerEpoch: 'writer:e',
    sourceHash: 'a'.repeat(64),
    authEpoch: 'b'.repeat(64),
    configHash: 'c'.repeat(64),
    abortRevision: 0,
    admittedInputStamp: 3,
    issueSeq: 1,
    logicalId: 'effect',
  }
  const head = { ...domain, ...ticket, closed: false, latestIssueSeq: 2, replaceGeneration: 2 }
  it('round trips epoch and positive decimal sequence without precision loss', () => {
    expect(C.ticketId(ticket)).toBe('writer:e:1')
    expect(C.parseTicketId(C.ticketId(ticket))).toEqual({ writerEpoch: ticket.writerEpoch, issueSeq: 1 })
    for (const bad of ['writer:0', 'writer:01', ':1', 'writer:9007199254740992', 'writer:1\n'])
      expect(C.parseTicketId(bad)).toBeNull()
    expect(() => C.ticketId({ writerEpoch: 'e', issueSeq: 2 ** 53 })).toThrow()
  })
  it('a second issue permanently supersedes the first; closure, cancellation and authority take precedence', () => {
    const newer = { ...ticket, issueSeq: 2 }
    expectTypeOf<C.Candidate['proposed']['refTable'][number]['ref']>().toEqualTypeOf<null>()
    expect(C.classifyCompactionTicket(newer, head)).toBeNull()
    expect(C.classifyCompactionTicket(ticket, head)).toBe('stale')
    const rebound = { ...head, authEpoch: 'changed' }
    expect(C.classifyCompactionTicket(ticket, rebound)).toBe('auth-changed')
    const aborted = { ...rebound, abortRevision: 1 }
    expect(C.classifyCompactionTicket(ticket, aborted)).toBe('cancelled')
    expect(C.classifyCompactionTicket(ticket, { ...aborted, closed: true })).toBe('closed')
    for (const patch of [
      { admittedInputStamp: 4 },
      { writerEpoch: 'reopened' },
      { configHash: 'changed' },
      { replaceGeneration: 3 },
      { lane: 'other' },
    ])
      expect(C.classifyCompactionTicket(newer, { ...head, ...patch })).toBe('stale')
  })
})
