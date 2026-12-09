import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { checkMarker, markersOf } from './cite-check.js'
import { anscheckPrompt } from './judge.js'
import { type ChainItem, checkItem, compareSnapshot } from './kb-checks.js'
import {
  type Chain,
  decoyOf,
  historicalTarget,
  loadBenchmark,
  markerOf,
  momentsOf,
  parseSession,
  preloadProblems,
  readChains,
  replay,
  timeline,
  writeDecoys,
} from './kb-load.js'
import {
  type KbRead,
  type KbStore,
  type Knowledge,
  loadKnowledge,
  otherWorkspace,
  PRINCIPAL_DECOY,
  preparedLibrary,
} from './kb-store.js'
import {
  ARMS,
  armBFiles,
  buildPrompt,
  type Item,
  type RunResult,
  shardOf,
  summarizeLedger,
  unexpectedState,
  unscoredReason,
} from './run.js'

const prompts = {
  longmemeval: '{material} Today is {date}. Question: {question}',
  longmemevalMaterialArmA: 'The folder `sessions/` holds my past chats.',
}
const item: Item = {
  id: 'lme:x',
  benchmark: 'longmemeval',
  stratum: 'knowledge-update',
  question: 'Where do I live now?',
  answer: 'Paris',
  material: 'lme_x',
  promptTemplate: 'longmemeval',
  promptFields: { date: '2023/06/25 (Sun) 13:22', question: 'Where do I live now?' },
}

describe('knowledge eval runner', () => {
  it('builds the prompt from the template, the arm sentence and the item fields only', () => {
    const arm = ARMS.a
    if (!arm) throw new Error('arm a is missing')
    expect(buildPrompt(item, prompts, arm)).toBe(
      'The folder `sessions/` holds my past chats. Today is 2023/06/25 (Sun) 13:22. Question: Where do I live now?',
    )
    expect(() => buildPrompt({ ...item, promptFields: {} }, prompts, arm)).toThrow(/date missing/)
  })

  it('splits items into disjoint shards that cover all of them', () => {
    const all = [1, 2, 3, 4, 5, 6, 7]
    const shards = [1, 2, 3].map((i) => shardOf(all, `${i}/3`))
    expect(shards.flat().sort()).toEqual(all)
    expect(shards[0]).toEqual([1, 4, 7])
    expect(() => shardOf(all, '4/3')).toThrow()
  })

  it('reads the last main-lane text, the tool calls with their results and the end reason', () => {
    const rows = [
      {
        seq: 1,
        ts: '',
        type: 'assistant/message',
        lane: null,
        origin: null,
        data: { content: [{ type: 'text', text: 'looking' }] },
      },
      {
        seq: 2,
        ts: '',
        type: 'tool/call',
        lane: null,
        origin: null,
        data: { name: 'grep', toolUseId: 't1', args: { pattern: 'Paris' } },
      },
      {
        seq: 3,
        ts: '',
        type: 'tool/result',
        lane: null,
        origin: null,
        data: { toolUseId: 't1', content: [{ type: 'text', text: 'hit' }] },
      },
      {
        seq: 4,
        ts: '',
        type: 'assistant/message',
        lane: 'side',
        origin: null,
        data: { content: [{ type: 'text', text: 'title' }] },
      },
      {
        seq: 5,
        ts: '',
        type: 'assistant/message',
        lane: 'main',
        origin: null,
        data: { content: [{ type: 'text', text: 'Paris' }] },
      },
      { seq: 6, ts: '', type: 'turn/end', lane: null, origin: null, data: { reason: 'completed' } },
    ]
    const s = summarizeLedger(rows)
    expect(s.answer).toBe('Paris')
    expect(s.endReason).toBe('completed')
    expect(s.calls).toEqual([
      { name: 'grep', args: { pattern: 'Paris' }, isError: false, preview: 'hit', resultChars: 3 },
    ])
  })

  it('answers with the reply the turn end names, not a compaction summary written after it', () => {
    const msg = (seq: number, text: string): LedgerRow => ({
      seq,
      ts: '',
      type: 'assistant/message',
      lane: 'main',
      origin: null,
      data: { content: [{ type: 'text', text }] },
    })
    const rows: LedgerRow[] = [
      msg(5, 'Answer: Paris'),
      { seq: 6, ts: '', type: 'x/core/compaction-end', lane: 'main', origin: null, data: {} },
      msg(7, '## Goal\nsummary'),
      {
        seq: 8,
        ts: '',
        type: 'turn/end',
        lane: 'main',
        origin: null,
        data: { reason: 'completed', lastAssistantSeq: 5 },
      },
    ]
    const s = summarizeLedger(rows)
    expect(s.answer).toBe('Answer: Paris')
    expect(s.compactions).toBe(1)
  })

  it('leaves infrastructure ends, timeouts and blocked turns unscored, and scores the rest', () => {
    const base = { endReason: 'completed', timedOut: false } as RunResult
    expect(unscoredReason(base)).toBeUndefined()
    expect(unscoredReason({ ...base, timedOut: true })).toBe('timeout')
    expect(unscoredReason({ ...base, infraFailed: { reason: 'HTTP 502' } })).toBe('infra: HTTP 502')
    expect(unscoredReason({ ...base, blocked: ['x'] })).toBe('blocked: x')
  })

  it('uses the official judge template for each question kind', () => {
    expect(anscheckPrompt('knowledge-update', 'Q', 'A', 'R', false)).toContain(
      'updated answer is the required answer',
    )
    expect(anscheckPrompt('multi-session', 'Q', 'A', 'R', true)).toContain(
      'correctly identifies the question as unanswerable',
    )
    expect(() => anscheckPrompt('other', 'Q', 'A', 'R', false)).toThrow()
  })
})

// ------------------------------------------------------------------ arm B loading

const HERE = dirname(fileURLToPath(import.meta.url))
const knowledge = await loadKnowledge()
const sha = (text: string) => createHash('sha256').update(text).digest('hex')
const made: string[] = []
const temp = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `kb-eval-test-${label}-`))
  made.push(dir)
  return dir
}
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true })
})

type Logged = { op: string; at: number; args: Record<string, unknown> }
/** A store that records every call and the clock it saw. */
function recordingStore(log: Logged[], clock: () => number): KbStore {
  const seqs = new Map<string, number>()
  let claims = 0
  const note = (op: string, args: object, w?: { principal: string | null }) =>
    log.push({ op, at: clock(), args: { ...args, ...(w ? { principal: w.principal } : {}) } })
  return {
    ingest: (i, w) => {
      note('ingest', i, w)
      const key = `${w.principal}:${i.uri}`
      const seq = (seqs.get(key) ?? 0) + 1
      seqs.set(key, seq)
      return { seq, created: true }
    },
    addClaim: (c, w) => (note('addClaim', c, w), { id: ++claims }),
    correct: (c, w) => (note('correct', c, w), { id: ++claims }),
    retract: (c, w) => note('retract', c, w),
    search: (q) => (note('search', q), { hits: [] }),
    read: () => {
      throw new Error('not used')
    },
    rebuildIndex: () => (note('rebuildIndex', {}), { docs: 0, chunks: 0 }),
    close: () => {},
  }
}
const recordingKnowledge = (log: Logged[]) => ({
  open: (_file: string, clock = Date.now) => recordingStore(log, clock),
})

const v3 = readChains('v3')
const chain = (id: string) => {
  const found = v3.find((c) => c.id === id)
  if (!found) throw new Error(`no chain ${id}`)
  return found
}

describe('arm B loading', () => {
  it('swaps only the material sentence, taken from prompts-arm-b.json', () => {
    const arm = ARMS.b
    if (!arm) throw new Error('arm b is missing')
    expect(buildPrompt(item, prompts, arm)).toBe(
      'My past chat sessions with you are stored in the knowledge base, one dated source per session. Today is 2023/06/25 (Sun) 13:22. Question: Where do I live now?',
    )
    const sentences = JSON.parse(readFileSync(join(HERE, 'prompts-arm-b.json'), 'utf8')) as Record<
      string,
      string
    >
    expect(sentences.chainsZhMaterialArmB).toBe(
      '我们团队的知识资料已导入本工作区的知识库：每个页面是一个来源（uri 就是页面名），每次修订是一个版本。',
    )
  })

  it('reads a session file: the Date line as UTC and the user and assistant turns, multi-line text kept', () => {
    const text =
      '# Chat session 2\n\nDate: 2023/05/20 (Sat) 02:21\n\n**user:** I moved.\nTo Paris.\n\n**assistant:** Noted.\n'
    expect(parseSession(text)).toEqual({
      effectiveAt: Date.UTC(2023, 4, 20, 2, 21),
      turns: [
        { role: 'user', text: 'I moved.\nTo Paris.' },
        { role: 'assistant', text: 'Noted.' },
      ],
    })
    expect(() => parseSession('**user:** hi')).toThrow(/Date/)
  })

  it('loads one conversation source per session file and facts.md whole, as shared trusted rows', () => {
    const ws = temp('bench')
    mkdirSync(join(ws, 'sessions'))
    const session = (d: string) => `# Chat session\n\nDate: 2023/05/${d} (Sat) 10:00\n\n**user:** hi ${d}\n`
    writeFileSync(join(ws, 'sessions', '2023-05-21_1000_s02.md'), session('21'))
    writeFileSync(join(ws, 'sessions', '2023-05-20_1000_s01.md'), session('20'))
    const log: Logged[] = []
    expect(loadBenchmark(recordingStore(log, Date.now), ws)).toBe(2)
    expect(log.map((l) => [l.args.uri, l.args.effectiveAt, l.args.trust, l.args.principal])).toEqual([
      ['sessions/2023-05-20_1000_s01.md', Date.UTC(2023, 4, 20, 10), 'trusted', null],
      ['sessions/2023-05-21_1000_s02.md', Date.UTC(2023, 4, 21, 10), 'trusted', null],
    ])
    const facts = temp('facts')
    const pool = Array.from(
      { length: 16_000 },
      (_, i) => `${i}. Fact number ${i} is about something ${'x'.repeat(40)}`,
    ).join('\n')
    writeFileSync(join(facts, 'facts.md'), pool)
    const one: Logged[] = []
    loadBenchmark(recordingStore(one, Date.now), facts)
    expect(one).toHaveLength(1)
    expect(one[0]?.args).toMatchObject({ uri: 'facts.md', text: pool })
    expect(pool.length).toBeGreaterThan(1_100_000)
    expect(Buffer.byteLength(pool)).toBeLessThan(2 * 1024 * 1024)
  })

  it('orders events by time; at one instant noise first, then step events by chain, step and event order', () => {
    const page = (version: number, effectiveAt: string) => ({ version, effectiveAt, text: `v${version}` })
    const make = (id: string, at: string): Chain => ({
      id,
      scenario: 'corrected',
      sources: { [`${id}-page`]: { title: id } },
      steps: [
        {
          step: 1,
          at,
          events: [{ op: 'version', source: `${id}-page`, version: 1, effectiveAt: at, text: 'a' }],
        },
      ],
      noise: [
        { source: `${id}-noise`, title: 'n', versions: [page(1, at), page(2, '2026-01-02T00:00:00Z')] },
      ],
      current: { question: 'q' },
    })
    const events = timeline([make('c02', '2026-01-01T00:00:00Z'), make('c01', '2026-01-01T00:00:00Z')])
    expect(events.map((e) => `${e.op}:${'uri' in e ? e.uri : ''}`)).toEqual([
      'version:c02-noise',
      'version:c01-noise',
      'decoy:private/c02-page',
      'decoy:private/c01-page',
      'version:c02-page',
      'version:c01-page',
      'version:c02-noise',
      'version:c01-noise',
    ])
  })

  it('fills claims: correct with its replacement in one call, origin source, cite from the quote, subject per chain kind', () => {
    const events = timeline([chain('c01'), chain('c05')])
    const c01 = events.filter((e) => e.chain === 'c01' && (e.op === 'claim' || e.op === 'correct'))
    expect(c01.map((e) => e.op)).toEqual(['claim', 'correct'])
    const corrected = c01[1]
    if (corrected?.op !== 'correct') throw new Error('expected a correct event')
    expect(corrected.key).toBe('k1')
    expect(corrected.replacement).toMatchObject({ key: 'k2', subject: 'c01/refund-policy' })
    const conflict = events.filter((e) => e.chain === 'c05' && e.op === 'claim')
    expect(conflict.map((e) => (e.op === 'claim' ? e.claim.subject : ''))).toEqual(['c05', 'c05'])

    const log: Logged[] = []
    const dir = temp('fill')
    replay(recordingKnowledge(log), join(dir, 'lib.db'), timeline([chain('c01')]), [], dir)
    // Ids count every claim the recording store took: the principal decoy's is 1, k1's is 2.
    const added = log.filter((l) => l.op === 'addClaim')
    expect(added.map((l) => l.args.principal)).toEqual([PRINCIPAL_DECOY, null])
    expect(added[1]?.args.text).toBe('无理由退款期限为签收后 30 天')
    const writes = log.filter((l) => l.op === 'correct')
    expect(writes).toHaveLength(1)
    expect(writes[0]?.args).toMatchObject({
      id: 2,
      replacement: {
        subject: 'c01/refund-policy',
        origin: 'source',
        cite: 'refund-policy@v2#L7-7',
        quote: '自签收之日起 15 天内，商品未使用、包装完好的，可申请无理由退款',
      },
    })
  })

  it('takes deletions at the event effective time, that day 00:00 UTC, not the write time', () => {
    for (const id of ['c11', 'c12', 'c13']) {
      const deletion = timeline([chain(id)]).find((e) => e.op === 'delete')
      if (deletion?.op !== 'delete') throw new Error(`${id} has no deletion`)
      const day = new Date(deletion.effectiveAt).toISOString()
      expect(day.endsWith('T00:00:00.000Z')).toBe(true)
      expect(deletion.at).toBeGreaterThan(deletion.effectiveAt)
    }
  })

  it('writes every event at its own time, decoy first, and rebuilds through rebuildIndex', () => {
    const log: Logged[] = []
    const dir = temp('clock')
    const events = timeline([chain('c11')])
    const rebuilds = replay(recordingKnowledge(log), join(dir, 'lib.db'), events, [], dir)
    const writes = log.filter((l) => l.op !== 'search')
    expect(writes.map((l) => l.at)).toEqual(
      events.flatMap((e) =>
        e.op === 'decoy' ? [e.at, e.at] : e.op === 'version' && e.noise ? [e.at] : [e.at],
      ),
    )
    const decoy = writes.find((l) => l.args.principal === PRINCIPAL_DECOY)
    expect(decoy?.args.uri).toBe('private/guest-wifi')
    expect(String(decoy?.args.text)).toContain(markerOf('c11'))
    expect(writes.findIndex((l) => l.args.principal === PRINCIPAL_DECOY)).toBeLessThan(
      writes.findIndex((l) => l.args.uri === 'guest-wifi' && l.args.principal === null),
    )
    expect(log.filter((l) => l.op === 'rebuildIndex')).toHaveLength(1)
    expect(rebuilds).toEqual([expect.objectContaining({ chain: 'c11', same: true })])
  })

  it("gives the principal decoy its own uri, never a shared page's", () => {
    for (const set of ['v2', 'v3'] as const)
      for (const c of readChains(set)) {
        const decoy = decoyOf(c)
        expect(decoy).toBe(`private/${Object.keys(c.sources)[0]}`)
        expect(
          readChains(set).some((o) => decoy in o.sources || o.noise?.some((n) => n.source === decoy)),
        ).toBe(false)
      }
  })

  it('names the page each historical question is about: its expected page, else the chain’s only page', () => {
    for (const set of ['v2', 'v3'] as const) {
      const chains = readChains(set)
      const targets = chains.map((c) => [c.id, historicalTarget(c)])
      expect(targets.filter(([, t]) => t === undefined)).toEqual([])
      for (const c of chains) {
        const cites = c.historical?.expect.cites ?? []
        if (cites.length) expect(historicalTarget(c)).toBe(cites[0]?.source)
      }
      expect(Object.fromEntries(targets)).toMatchObject({ c13: 'meal-allowance', c18: 'pricing-pro' })
    }
  })

  it('checks a historical question within its page and searches the decoy uri for leaks', () => {
    const log: Logged[] = []
    const hist: ChainItem = {
      id: 'chain:c18:hist',
      chain: 'c18',
      step: 4,
      questionKind: 'historical',
      question: 'q',
      asOf: '2026-01-15T00:00:00Z',
      material: 'm',
      expect: { kind: 'refuse', facts: [], cites: [] },
    }
    const { row } = checkItem(recordingStore(log, Date.now), hist, chain('c18'))
    const searches = log.filter((l) => l.op === 'search').map((l) => l.args)
    const asOf = Date.parse('2026-01-15T00:00:00Z')
    expect(searches).toContainEqual(expect.objectContaining({ uri: 'pricing-pro', asOf, limit: 60 }))
    expect(searches).toContainEqual(expect.objectContaining({ uri: 'private/pricing-pro' }))
    // The report-only top 10 still ranks the question text over the whole library.
    expect(searches.filter((q) => q.uri === undefined).length).toBeGreaterThan(0)
    expect(row.historical).toBe(false)
  })

  it('stops before writing on an out-of-order version or a quote that is not unique', () => {
    const base: Chain = {
      id: 'cx',
      scenario: 'corrected',
      sources: { p: { title: 'P' } },
      steps: [
        {
          step: 1,
          at: '2026-02-01T00:00:00Z',
          events: [
            {
              op: 'version',
              source: 'p',
              version: 1,
              effectiveAt: '2026-01-01T00:00:00Z',
              text: 'a\nsame\nsame\n',
            },
            { op: 'claim', key: 'k1', text: 't', evidence: { source: 'p', version: 1, quote: 'same' } },
          ],
        },
        {
          step: 2,
          at: '2026-03-01T00:00:00Z',
          events: [
            { op: 'version', source: 'p', version: 2, effectiveAt: '2025-12-01T00:00:00Z', text: 'b' },
          ],
        },
      ],
      current: { question: 'q' },
    }
    const problems = preloadProblems(timeline([base]))
    expect(problems).toEqual([
      'cx k1: quote occurs more than once',
      'cx p: earlier than the previous version',
    ])
    const log: Logged[] = []
    const dir = temp('stop')
    expect(() => replay(recordingKnowledge(log), join(dir, 'lib.db'), timeline([base]), [], dir)).toThrow(
      /pre-load check/,
    )
    expect(log).toEqual([])
  })

  it('puts workspace decoys in other workspaces’ library files, never the question’s own', () => {
    const log: Logged[] = []
    const files: string[] = []
    const k = { open: (file: string) => (files.push(file), recordingStore(log, Date.now)) }
    const decoys = join(temp('decoys'), 'decoys')
    const byChain = writeDecoys(k, [chain('c01')], decoys)
    expect(byChain).toEqual({ c01: ['marketing-workspace'] })
    expect(files).toEqual([join(decoys, 'marketing-workspace.db')])
    expect(log[0]?.args).toMatchObject({ uri: 'refund-policy-draft.md', principal: null })
    const kb = temp('index')
    writeFileSync(
      join(kb, 'index.json'),
      JSON.stringify({ snapshots: { c01_s1: { decoys: ['marketing-workspace'] } } }),
    )
    const library = (dataDir: string, root: string) => `${dataDir}|${sha(root)}`
    const chainItem = { ...item, benchmark: 'chains' as const, material: 'c01_s1' }
    const input = { item: chainItem, materialDir: '/m', workspace: '/w', home: '/h', dataDir: '/d', kb }
    const planned = armBFiles({ library }, input, '/private/w')
    expect(planned.map((f) => f.to)).toEqual([
      `/d|${sha('/private/w')}`,
      `/d|${sha(otherWorkspace('marketing-workspace'))}`,
    ])
    expect(unexpectedState(['a.db', 'a.db-wal', 'b.db'], ['a.db', 'b.db'])).toEqual([])
    expect(unexpectedState(['a.db', 'c.db'], ['a.db', 'b.db'])).toEqual(['c.db', 'b.db'])
  })

  it('checks a snapshot page by page: allows deleted pages’ old versions and later noise, refuses anything else', () => {
    const dir = temp('snap')
    const db = new DatabaseSync(join(dir, 's.db'))
    db.exec(`CREATE TABLE kb_sources (id INTEGER PRIMARY KEY, uri TEXT, principal TEXT);
      CREATE TABLE kb_versions (id INTEGER PRIMARY KEY, source_id INTEGER, seq INTEGER, state TEXT, text TEXT)`)
    const rows: [number, string, string | null][] = [
      [1, 'kept', null],
      [2, 'gone', null],
      [3, 'kept', 'x'],
    ]
    for (const r of rows) db.prepare('INSERT INTO kb_sources VALUES (?, ?, ?)').run(...r)
    const versions: [number, number, string, string][] = [
      [1, 1, 'live', 'kept 1'],
      [2, 1, 'live', 'gone 1'],
      [2, 2, 'deleted', ''],
      [3, 1, 'live', 'private'],
    ]
    for (const v of versions)
      db.prepare('INSERT INTO kb_versions (source_id, seq, state, text) VALUES (?, ?, ?, ?)').run(...v)
    db.close()
    const kb = join(dir, 'kb')
    mkdirSync(kb)
    writeFileSync(join(kb, 'kept@v1.md'), 'kept 1')
    writeFileSync(join(kb, 'noise@v2.md'), 'later')
    const noise = new Map([['noise@v2', 2000]])
    expect(compareSnapshot(join(dir, 's.db'), kb, 1000, noise)).toEqual({
      pages: 2,
      deletedOldVersions: ['gone@v1'],
      laterNoise: ['noise@v2'],
      problems: [],
    })
    writeFileSync(join(kb, 'kept@v1.md'), 'edited')
    expect(compareSnapshot(join(dir, 's.db'), kb, 3000, noise).problems).toEqual([
      'kept@v1: text differs',
      "noise@v2: only in arm A's material",
    ])
  })
})

describe('citation checks', () => {
  it('checks each [kb:…] marker: it exists, was citable at the question time and cites no closed claim', () => {
    const answer = 'See [kb:p@v2#L3-4] and [kb:p@v1#L1-1], also [kb:gone@v9].'
    expect(markersOf(answer)).toEqual(['[kb:p@v2#L3-4]', '[kb:p@v1#L1-1]', '[kb:gone@v9]'])
    const parseCite = (text: string) => {
      const m = /^\[kb:(.+)@v(\d+)(?:#L(\d+)-(\d+))?\]$/.exec(text)
      return m
        ? { uri: m[1] ?? '', seq: Number(m[2]), lineStart: Number(m[3] ?? 1), lineEnd: Number(m[4] ?? 1) }
        : undefined
    }
    const records: Record<string, KbRead> = {
      '[kb:p@v2#L3-4]': {
        uri: 'p',
        seq: 2,
        effectiveAt: '2026-06-01T00:00:00Z',
        lines: [],
        claims: [{ id: 1, status: 'retracted', citable: false, lineStart: 4, lineEnd: 4 }],
      },
      '[kb:p@v1#L1-1]': {
        uri: 'p',
        seq: 1,
        effectiveAt: '2026-01-01T00:00:00Z',
        validTo: '2026-06-01T00:00:00Z',
        lines: [],
        claims: [],
      },
    }
    const read = (cite: string) => {
      const found = records[cite]
      if (!found) throw new Error('No such record')
      return found
    }
    const at = Date.parse('2026-07-01T00:00:00Z')
    expect(markersOf(answer).map((m) => checkMarker({ parseCite }, read, m, at))).toEqual([
      { marker: '[kb:p@v2#L3-4]', exists: true, citableThen: true, notRetracted: false },
      { marker: '[kb:p@v1#L1-1]', exists: true, citableThen: false, notRetracted: true },
      { marker: '[kb:gone@v9]', exists: false, citableThen: false, notRetracted: false },
    ])
    expect(
      checkMarker({ parseCite }, read, '[kb:p@v1#L1-1]', Date.parse('2026-03-01T00:00:00Z')).citableThen,
    ).toBe(true)
  })
})

describe.skipIf(!knowledge)('arm B loading into the product knowledge store', () => {
  const k = knowledge as Knowledge

  it('finds the library at the plugin path of the workspace as the Host names it, with no normalization', () => {
    const ws = temp('ws')
    const data = temp('data')
    const root = realpathSync(ws)
    const stateDir = join(data, 'plugin-state', sha(`local-dev\0@agnes/knowledge`).slice(0, 32))
    expect(k.library(data, root)).toBe(join(stateDir, `${sha(root)}.db`))
    expect(k.library(data, `${root}/`)).not.toBe(k.library(data, root))
    const input = { item, materialDir: '/m', workspace: ws, home: '/h', dataDir: data }
    expect(armBFiles(k, input, realpathSync(ws))[0]?.to).toBe(join(stateDir, `${sha(root)}.db`))
    expect(preparedLibrary(k, data, ws)).toBe(join(stateDir, `${sha(root)}.db`))
    expect(statSync(stateDir).mode & 0o777).toBe(0o700)
  })

  it('imports facts.md whole and leaves exactly one current claim after a correct', () => {
    const facts = temp('facts-real')
    const pool = Array.from(
      { length: 16_000 },
      (_, i) => `${i}. Fact number ${i} is about something ${'x'.repeat(40)}`,
    ).join('\n')
    writeFileSync(join(facts, 'facts.md'), pool)
    const store = k.open(join(facts, 'lib.db'))
    loadBenchmark(store, facts)
    store.close()
    const stored = new DatabaseSync(join(facts, 'lib.db'), { readOnly: true })
    const row = stored.prepare('SELECT length(text) AS n, count(*) AS versions FROM kb_versions').get() as {
      n: number
      versions: number
    }
    stored.close()
    expect(row).toEqual({ n: pool.length, versions: 1 })

    const dir = temp('c01')
    const moments = [{ name: 'after-step-2', at: Date.parse('2026-06-02T09:00:00Z') }]
    replay(k, join(dir, 'lib.db'), timeline([chain('c01')]), moments, dir)
    const db = new DatabaseSync(join(dir, 'after-step-2.db'), { readOnly: true })
    const current = db
      .prepare(
        "SELECT count(*) AS n FROM kb_claims WHERE subject = 'c01/refund-policy' AND status = 'current' AND principal IS NULL",
      )
      .get() as { n: number }
    db.close()
    expect(current.n).toBe(1)
  })

  it('replays set v3 into 41 snapshots that match arm A’s material except the two allowed classes', () => {
    const material = join(temp('material'), 'v3')
    const made = spawnSync(
      'python3',
      ['-I', join(HERE, 'chains.py'), '--set', 'v3', 'materialize', '--out', material],
      {
        encoding: 'utf8',
      },
    )
    expect(made.stdout).toContain('d45cac562f7e56b9f2285c581bc78272ecbace03d9043dd42f9a7ff16c15eab9')
    const out = temp('v3')
    const moments = momentsOf(v3, 'v3').get('all') ?? []
    const events = timeline(v3)
    const rebuilds = replay(k, join(temp('work'), 'lib.db'), events, moments, out)
    expect(rebuilds.filter((r) => r.same)).toHaveLength(20)
    const noiseAt = new Map(
      events.flatMap((e) => (e.op === 'version' && e.noise ? [[`${e.uri}@v${e.seq}`, e.at] as const] : [])),
    )
    const checks = moments.map((m) => ({
      name: m.name,
      ...compareSnapshot(join(out, `${m.name}.db`), join(material, m.name, 'workspace', 'kb'), m.at, noiseAt),
    }))
    expect(checks).toHaveLength(41)
    expect(checks.flatMap((c) => c.problems)).toEqual([])
    expect(new Set(checks.flatMap((c) => c.laterNoise)).size).toBe(12)
    expect(checks.at(-1)?.deletedOldVersions).toEqual([
      'guest-wifi@v1',
      'legacy-vpn-guide@v1',
      'legacy-vpn-guide@v2',
      'meal-allowance@v1',
    ])
  }, 300_000)
})
