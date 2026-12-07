const digest = 'a'.repeat(64)
const origin = { session: 'parent', incarnation: 'start-1', lane: 'main', seq: 1, eventId: 'row' }
const dep = { origin: { session: 'parent', incarnation: 'start-1', lane: 'main' }, requiredSeq: 1 }
const source = {
  id: 0,
  origin,
  role: 'user',
  trust: 'trusted',
  purpose: 'owner-task',
  objectDigest: digest,
  block: 0,
  bytes: [0, 2],
  spanSha: digest,
  deps: [dep],
}
const summary = {
  schema: 'agh.summary/1',
  language: 'en',
  rendererVersion: '1',
  sourceBlocks: [source],
  coreQuotes: [{ source: 0, bytes: [0, 2], reason: 'owner-task' }],
  effects: [
    {
      effectId: 'effect',
      intentSeq: 1,
      executionOutcome: 'unknown',
      settlementSeq: 2,
      businessProofSeq: null,
      source: 0,
    },
  ],
  modelBlock: { text: 'Task [0]', markers: [0], deps: [dep] },
  refTable: [{ source: 0, provisionalId: 0, ref: 'r1.1.1' }],
  coverage: { status: 'complete-for-range', omittedSources: [], gaps: [] },
}
const pins = { assembly: 'layered', results: 'typed', summary: 'structured-sync', refs: 'scoped-v1' }
const diag = {
  v: 1,
  session: 'session',
  lane: 'main',
  turn: 1,
  stage: 'assemble',
  step: null,
  ticketId: null,
  requestHash: null,
  attemptId: null,
  sourceSeqs: [1],
  decision: 'inline',
  reason: 'approved',
  prefixEpoch: null,
  generation: null,
  estimatedTokens: null,
  elapsedMs: null,
}
const batch = {
  sourceEventId: 'receipt',
  sourceOffset: -1,
  batch: 1,
  entries: [{ source: 0, block: 0, byteBounds: [0, 2], spanSha: digest }],
}

const sample = (valid: unknown, ...invalid: unknown[]) => ({
  valid,
  invalid,
  note: 'context pipeline wire contract',
})
export const contextPipelineSamples = {
  DiscardReason: sample('stale', 'obsolete'),
  JobState: sample('revoked', 'cancelled'),
  GateChoice: sample('await-running', 'running'),
  MissReason: sample('skipped-busy', 'skip-busy'),
  ExecutionOutcome: sample('pending', 'success'),
  RefError: sample('UNVERIFIED', 'unverified'),
  KeepDecision: sample('excerpt-with-ref', 'excerpt'),
  Stage: sample('reread', 'read'),
  Bytes: sample([0, 0], [], [0, 1, 2], [-1, 0], [0, 0.5]),
  ShortRef: sample('r1.zzzzzz.256', 'r1.1.257', 'r1.00.1', 'r1.1.a'),
  Coord: sample(origin, { ...origin, seq: 0 }, { ...origin, incarnation: '' }),
  AuthDep: sample(dep, { ...dep, requiredSeq: 0 }, { ...dep, origin }),
  ContextPipelinePins: sample(pins, { ...pins, refs: 'legacy' }, { ...pins, assembly: 'default' }),
  ResultPolicy: sample(
    { volatility: 'volatile', rereadCost: 'cheap', maxAgeMs: 0, evidenceFields: ['code'] },
    { volatility: 'volatile' },
    { volatility: 'immutable', rereadCost: 'cheap', evidenceFields: [0] },
  ),
  ContextMetadataV2: sample(
    { formatVersion: 2, contextPipeline: pins },
    { formatVersion: 1, contextPipeline: pins },
    { formatVersion: 2, contextPipeline: pins, parentAnchor: { boundarySeq: 1 } },
  ),
  SourceBlock: sample(source, { ...source, objectDigest: 'A'.repeat(64) }, { ...source, deps: [origin] }),
  StructuredSummaryV1: sample(
    summary,
    { ...summary, schema: 'agh.summary/2' },
    { ...summary, effects: [{ source: 0 }] },
    { ...summary, coreQuotes: [{ source: 0, bytes: [1, 2], reason: 'owner-task', supersedes: -1 }] },
  ),
  ContextSummaryData: sample(
    { ticketId: 'writer:1', replaceEventId: 'replace', summary },
    { ticketId: 'writer:01', replaceEventId: 'replace', summary },
    { ticketId: 'writer:1', summary },
  ),
  ContextRefBatchData: sample(
    batch,
    { ...batch, sourceOffset: 0 },
    { ...batch, batch: 36 ** 6 },
    { ...batch, entries: [] },
    { ...batch, entries: Array(257).fill(batch.entries[0]) },
    { ...batch, seq: 42 },
  ),
  ContextDiagnosticV1: sample(diag, { ...diag, prompt: 'raw prompt' }, { ...diag, attemptId: 0 }),
  ContextBreakdownData: sample(
    { sections: [], diagnostics: [diag] },
    { sections: [], diagnostics: [{}] },
    { diagnostics: [] },
  ),
}
