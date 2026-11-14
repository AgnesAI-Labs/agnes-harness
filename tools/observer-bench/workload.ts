import { createHash } from 'node:crypto'

// Structural public port types allow the identical driver to load either revision's declared exports.
type Event = {
  seq: number
  v: number
  ts: string
  id: string
  type: string
  lane: string
  actor: object
  origin: string
  trust: string
  data: Record<string, unknown>
}
type Prepared = Omit<Event, 'seq'>
type IntegrityState = { lastSeq: number; legacyThroughSeq: number; headDigest: string | null }
type Integrity = { entries: unknown[]; state: IntegrityState }
type Storage = {
  open(key: string, options: { writerRunId: string; ttlMs: number }): Promise<unknown>
  commit(
    key: string,
    batch: { expectedWriterRunId: string; events: Prepared[]; integrity: unknown[] },
  ): Promise<unknown>
  release(key: string, writer: string): Promise<unknown>
  observer?: {
    scanBounded(
      key: string,
      query: { fromSeq: number; toSeq: number; limit: number; maxBytes: number; maxEventBytes: number },
      signal: AbortSignal,
    ): Promise<{ rows: readonly { seq: number; encoded: Uint8Array }[]; nextSeq: number }>
  }
}
const actor = { id: 'synthetic-bench', org: 'local', role: 'owner', deptPath: [], attrs: {} }
function row(type: string, data: Record<string, unknown>, seq: number, session: number): Prepared {
  return {
    v: 1,
    ts: '2026-11-12T00:00:00.000Z',
    id: `00000000000000${String(session).padStart(4, '0')}${String(seq).padStart(8, '0')}`,
    type,
    lane: 'main',
    actor,
    origin: type === 'tool/call' ? 'model' : 'system',
    trust: 'trusted',
    data,
  }
}
/** Matches the public SQLite source envelope; scanBounded below is the independent byte oracle. */
function pad(event: Prepared, seq: number, text: string): Prepared {
  const encoded = { seq, ...event }
  const bytes = Buffer.byteLength(JSON.stringify(encoded))
  if (bytes > 1024) throw new Error('source metadata exceeds fixture budget')
  const padding = 'x'.repeat(1024 - bytes)
  if (event.type === 'tool/call') event.data.args = { message: text + padding }
  else event.data.content = [{ type: 'text', text: text + padding }]
  return event
}
/** Pure source fixture. It makes no grant, witness, owner, delivery or catch-up claim. */
export async function seedWorkload(
  storage: Storage,
  prepareIntegrity: (key: string, events: Event[], state: IntegrityState) => Integrity,
  options: { sessions: number; pairsPerSession: number } = { sessions: 100, pairsPerSession: 500 },
) {
  if (!storage.observer) throw new Error('actual public Observer source scanBounded unavailable')
  for (const n of [options.sessions, options.pairsPerSession])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('invalid workload dimensions')
  const sessions: string[] = []
  const sourceHash = createHash('sha256')
  let sourceEvents = 0,
    sourceBytes = 0,
    supportEvents = 0
  for (let s = 0; s < options.sessions; s++) {
    const key = `observer-bench-${s}`
    sessions.push(key)
    const writer = `observer-bench-writer-${s}`
    let state: IntegrityState = { lastSeq: 0, legacyThroughSeq: 0, headDigest: null }
    await storage.open(key, { writerRunId: writer, ttlMs: 3_600_000 })
    try {
      const append = async (events: Prepared[]) => {
        const next = prepareIntegrity(
          key,
          events.map((e, i) => ({ ...e, seq: state.lastSeq + i + 1 })),
          state,
        )
        await storage.commit(key, { expectedWriterRunId: writer, events, integrity: next.entries })
        state = next.state
      }
      // Support rows are deliberately unpadded and excluded from the 100k source denominator.
      await append([
        row('turn/start', { turn: 1, trigger: 'prompt' }, 1, s),
        row('user/message', { content: [{ type: 'text', text: 'synthetic workload' }] }, 2, s),
        row('assistant/message', { content: [], stopReason: 'tool_use' }, 3, s),
      ])
      supportEvents += 3
      for (let p = 0; p < options.pairsPerSession; p++) {
        const seq = state.lastSeq + 1,
          id = `synthetic-${s}-${p}`,
          text = `${id}:`
        const call = row(
          'tool/call',
          { toolUseId: id, name: 'observer_bench_echo', args: { message: text }, ordinal: p },
          seq,
          s,
        )
        const result = row(
          'tool/result',
          {
            toolUseId: id,
            content: [{ type: 'text', text }],
            isError: false,
            enforcement: { level: 'none', scope: [] },
            authz: { decisionId: 'synthetic-fixture' },
          },
          seq + 1,
          s,
        )
        await append([pad(call, seq, text), pad(result, seq + 1, text)])
      }
      const seq = state.lastSeq + 1
      await append([
        row('assistant/message', { content: [], stopReason: 'end_turn' }, seq, s),
        row(
          'cost/ledger',
          {
            purpose: 'inference',
            effectId: `synthetic-${s}`,
            tokens: { input: 10, output: 20, cacheRead: 3, cacheWrite: 4, reasoning: 5 },
            credits: 0,
            creditSource: 'gateway',
            model: 'observer-bench',
            interrupted: false,
          },
          seq + 1,
          s,
        ),
        row('turn/end', { reason: 'completed', lastAssistantSeq: seq }, seq + 2, s),
      ])
      supportEvents += 3
      for (let fromSeq = 1; fromSeq <= state.lastSeq; ) {
        const page = await storage.observer.scanBounded(
          key,
          { fromSeq, toSeq: state.lastSeq, limit: 64, maxBytes: 1024 * 1024, maxEventBytes: 4 * 1024 * 1024 },
          new AbortController().signal,
        )
        if (page.nextSeq <= fromSeq) throw new Error('Observer source did not advance')
        for (const source of page.rows) {
          const event = JSON.parse(Buffer.from(source.encoded).toString()) as Event
          if (event.type !== 'tool/call' && event.type !== 'tool/result') continue
          if (source.encoded.byteLength !== 1024)
            throw new Error(`actual source encoding is ${source.encoded.byteLength} bytes, expected 1024`)
          sourceHash.update(source.encoded)
          sourceEvents++
          sourceBytes += source.encoded.byteLength
        }
        fromSeq = page.nextSeq
      }
    } finally {
      await storage.release(key, writer)
    }
  }
  return {
    sessions,
    sourceEvents,
    sourceBytes,
    supportEvents,
    sourceSha256: sourceHash.digest('hex'),
    eligibility: 'unverified' as const,
    eligibilityGap: 'source fixture has no actual owner grant cut or private witness continuity',
  }
}
