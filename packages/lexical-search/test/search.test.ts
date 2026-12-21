import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import {
  buildQuery,
  type Chunk,
  ensureIndex,
  fitHits,
  fuse,
  LEXICAL_SEARCH_VERSION,
  lastRebuild,
  listChunks,
  loadAliases,
  rebuildAll,
  removeDoc,
  search,
  tokenize,
  tokenizerVersion,
  upsertDoc,
} from '../src/index.js'

function document(doc: string, text: string) {
  return { doc, fingerprint: text, chunks: [{ text, lineStart: 1, lineEnd: 1 }] }
}

/** 300 decoys that match the query better than the one valid chunk. */
function crowded(decoy: string, valid: string, extra: ReturnType<typeof document>[] = []) {
  const db = new DatabaseSync(':memory:')
  const decoys = Array.from({ length: 300 }, (_, i) => document(`decoy-${String(i).padStart(3, '0')}`, decoy))
  rebuildAll(db, [...decoys, document('valid', valid), ...extra])
  return db
}

const isolated = (count: number) =>
  Array.from({ length: count }, (_, i) => String.fromCodePoint(0x4e00 + i)).join(' ')

describe('bilingual lexical retrieval', () => {
  it('normalizes identifiers and preserves word and overlapping Han boundaries', () => {
    expect(tokenize('ＰＧ部署集群!').english).toEqual(['pg'])
    expect(tokenize('上海交通大学').words).toContain('大学')
    expect(tokenize('上海，交通大学').bigrams).toEqual(['上海', '交通', '通大', '大学'])
    expect(tokenizerVersion).toMatch(/^[\da-f]{64}$/)
  })

  it('uses literal terms for arbitrary MATCH input, stemming and CJK bigram fallback', () => {
    using db = new DatabaseSync(':memory:')
    rebuildAll(db, [
      document('english', 'Scheduling PostgreSQL migrations'),
      document('中文', '沿线TS接口使用上海交通大学数据'),
      document('approval', '审批流程说明'),
      document('approved', '批准后上线'),
      document('criticism', '批评意见'),
    ])
    expect(search(db, 'schedule PG').map((hit) => hit.doc)).toEqual(['english'])
    expect(search(db, 'typescript').map((hit) => hit.doc)).toEqual(['中文'])
    expect(search(db, '海交').map((hit) => hit.doc)).toEqual(['中文'])
    // A lone Han character is no FTS token in this corpus: only the single-character channel finds it.
    expect(search(db, '批').map((hit) => hit.doc)).toEqual(expect.arrayContaining(['approval', 'approved']))
    expect(search(db, '批 审')[0]?.doc).toBe('approval')
    expect(Object.keys(search(db, '批')[0] ?? {})).toEqual(Object.keys(search(db, '海交')[0] ?? {}))
    expect(Object.keys(search(db, '批')[0] ?? {})).toEqual([
      'id',
      'doc',
      'ord',
      'lineStart',
      'lineEnd',
      'text',
      'fingerprint',
      'score',
    ])
    expect(buildQuery('批评').chars).toEqual([])
    expect(buildQuery('deploy cache').chars).toEqual([])
    expect(buildQuery('，。！').chars).toEqual([])
    expect(buildQuery('审 批 流 程 说 明 准 评').chars).toHaveLength(8)
    expect(search(db, '审 批 流 程 说 明 准 评').length).toBeGreaterThan(0)
    // Nine isolated characters, all present in the text but none an FTS token: no third channel runs.
    expect(buildQuery('审 批 流 程 说 明 准 评 意').chars).toEqual([])
    expect(search(db, '审 批 流 程 说 明 准 评 意')).toEqual([])
    const many = isolated(2048)
    expect(many).toHaveLength(4095)
    expect(buildQuery(many).chars).toEqual([])
    expect(() => search(db, many)).not.toThrow()
    for (const input of [
      '"',
      '*',
      'NEAR(postgres, 1)',
      'OR NOT AND',
      'body:a + -* ( }',
      'a\0b',
      '\uD800',
      'a OR '.repeat(10000),
    ]) {
      expect(() => search(db, input)).not.toThrow()
    }
    expect(search(db, 'absent" OR * OR missing')).toEqual([])
    expect(buildQuery('continuous integration').en).toContain('"ci"')
    const stopped = buildQuery("How many doctor's appointments did I've been having?")
    for (const drop of ['how', 'many', 's', 'did', 've', 'been', 'having'])
      expect(stopped.en).not.toContain(`"${drop}"`)
    expect(stopped.en).toContain('"doctor"')
    expect(stopped.en).toContain('"appointments"')
  })

  it('derives single-character terms only from isolated Han characters', () => {
    for (const [input, chars] of [
      ['批 批', ['批']],
      ['批a', ['批']],
      ['批の', ['批']],
      ['\uFA19', ['神']],
      ['审批 批', []],
      ['の', []],
      ['abc', []],
    ] as const)
      expect(buildQuery(input).chars, input).toEqual(chars)
  })

  it('applies a where filter inside each channel before the limit', () => {
    const only = { sql: 'c.doc = ?', params: ['valid'] }
    const filler = '我们今天讨论一下文档格式'
    for (const text of ['审批审批审批', `审批${filler}`]) expect(tokenize(text).words).not.toContain('批')
    for (const [decoy, valid, query] of [
      [
        'kestrel kestrel kestrel',
        'kestrel seen over the quiet meadow near the old stone bridge at dawn',
        'kestrel',
      ],
      ['审批流程审批流程', `审批流程${filler}`, '审批流程'],
      ['审批审批审批', `审批${filler}`, '批'],
    ] as const) {
      using db = crowded(decoy, valid, [
        document('keep-1', valid),
        document('keep-2', 'nothing related here'),
      ])
      expect(search(db, query).filter((hit) => hit.doc === 'valid')).toEqual([])
      expect(search(db, query, { where: only }).map((hit) => hit.doc)).toEqual(['valid'])
      // The fragment is parenthesized: its OR cannot bypass the query match.
      const either = { sql: 'c.doc = ? OR c.doc LIKE ?', params: ['none', 'keep-%'] }
      expect(search(db, query, { where: either }).map((hit) => hit.doc)).toEqual(['keep-1'])
    }
    using db = new DatabaseSync(':memory:')
    rebuildAll(db, [
      document('one', '批准上线'),
      document('out', '审批审批流程流程'),
      document('two', '审批流程说明'),
    ])
    const pair = { sql: 'c.doc IN (?, ?)', params: ['one', 'two'] }
    expect(search(db, '批 审 流', { where: pair }).map((hit) => hit.doc)).toEqual(['two', 'one'])
    expect(search(db, '批 审 流').map((hit) => hit.doc)).toEqual(['out', 'two', 'one'])
  })

  it('indexes a chunk under its own title when it has one', () => {
    using db = new DatabaseSync(':memory:')
    const doc = document('notes', 'first paragraph')
    rebuildAll(db, [
      {
        ...doc,
        chunks: [...doc.chunks, { text: 'second paragraph', lineStart: 3, lineEnd: 3, title: 'Caching' }],
      },
    ])
    expect(search(db, 'caching').map((hit) => [hit.doc, hit.ord])).toEqual([['notes', 1]])
    using plain = new DatabaseSync(':memory:')
    using explicit = new DatabaseSync(':memory:')
    rebuildAll(plain, [document('notes', 'first paragraph')])
    const untitled: Chunk = { text: 'first paragraph', lineStart: 1, lineEnd: 1, title: undefined }
    rebuildAll(explicit, [{ ...doc, chunks: [untitled] }])
    for (const query of ['notes', 'paragraph']) expect(search(explicit, query)).toEqual(search(plain, query))
    expect(listChunks(explicit)).toEqual(listChunks(plain))
  })

  it('loads bidirectional per-root aliases, including phrases', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexical-aliases-'))
    try {
      writeFileSync(join(dir, 'aliases.json'), JSON.stringify({ obs: ['observability', '指标平台'] }))
      for (const word of ['observability', '指标平台'])
        expect(buildQuery(word, loadAliases(dir)).en).toContain('"obs"')
      expect(buildQuery('obs', loadAliases(dir)).en).toContain('"observability"')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fuses ranks by reciprocal rank, keeps the best document chunk and fits UTF-8 bytes', () => {
    const ranks = fuse(
      [
        ['a', 'b'],
        ['b', 'c'],
      ],
      (key) => key,
    )
    expect(ranks[0]).toEqual({ item: 'b', score: 1 / 61 + 1 / 62 })
    expect(fitHits([{ text: '你😃a' }], 1, 6)).toEqual({ hits: [{ text: '你' }], truncated: true })
    using db = new DatabaseSync(':memory:')
    const doc = document('multi', 'marbles')
    doc.chunks.push({ text: 'green marbles', lineStart: 3, lineEnd: 3 })
    rebuildAll(db, [doc])
    expect(search(db, 'marbles')).toHaveLength(2)
    expect(search(db, 'marbles', { limit: 1 })).toHaveLength(1)
    expect(search(db, 'marbles', { aggregate: true })).toHaveLength(1)
    upsertDoc(db, document('multi', 'new'))
    expect(search(db, 'marbles')).toEqual([])
    removeDoc(db, 'multi')
    expect(listChunks(db)).toEqual([])
  })

  it.each(['tokenizer_version', 'schema'])(
    'rebuilds %s atomically and rolls back an interrupted rewrite',
    (key) => {
      using db = new DatabaseSync(':memory:')
      expect(lastRebuild(db)).toBeUndefined()
      ensureIndex(db, () => [document('old', 'original')])
      const created = lastRebuild(db)
      expect(created).toMatchObject({ reason: 'new', at: expect.any(String) })
      expect(created).not.toHaveProperty('from')
      db.prepare("UPDATE meta SET value='old' WHERE key=?").run(key)
      function* interrupted() {
        yield document('half', 'partial')
        throw new Error('interrupted')
      }
      expect(() => ensureIndex(db, interrupted)).toThrow('interrupted')
      expect(listChunks(db).map((chunk) => chunk.doc)).toEqual(['old'])
      expect(db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value).toBe('old')
      expect(lastRebuild(db)).toEqual(created)
      expect(ensureIndex(db, () => [document('new', 'complete')])).toBe(true)
      expect(listChunks(db).map((chunk) => chunk.doc)).toEqual(['new'])
      expect(lastRebuild(db)).toEqual({
        reason: key === 'schema' ? 'schema' : 'tokenizer',
        from: 'old',
        at: expect.any(String),
        docs: 1,
        chunks: 1,
        ms: expect.any(Number),
      })
      expect(ensureIndex(db, interrupted)).toBe(false)
      expect(db.prepare("SELECT value FROM meta WHERE key='schema'").get()?.value).toBe(
        LEXICAL_SEARCH_VERSION,
      )
      rebuildAll(db, [document('again', 'explicit')])
      expect(lastRebuild(db)).toEqual({
        reason: 'explicit',
        at: expect.any(String),
        docs: 1,
        chunks: 1,
        ms: expect.any(Number),
      })
      db.prepare("UPDATE meta SET value='{' WHERE key='last_rebuild'").run()
      expect(lastRebuild(db)).toBeUndefined()
    },
  )
})
