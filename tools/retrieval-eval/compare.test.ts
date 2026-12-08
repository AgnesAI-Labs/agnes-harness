import { describe, expect, it } from 'vitest'
import { bootstrap, calibration, judge, type Run } from './compare.js'
import type { Check } from './lib/common.js'
import { type KbHit, revisedIds, sourcesByRank } from './lib/kb.js'
import { COMMON_EIGHT, RARE_CHARS } from './lib/scifact.js'

const pass = (id: string, ok: boolean | null = true): Check => ({
  id,
  tc: 't',
  title: id,
  pass: ok,
  expected: '',
  observed: ok === null ? 'info' : ok ? 'ok' : 'bad',
})
const run = (checks: Check[], extra: Partial<Run> = {}): Run => ({
  dir: '/x',
  checks: new Map(checks.map((c) => [c.id, c])),
  full: new Map(),
  ...extra,
})
const verdict = (rows: ReturnType<typeof judge>, start: string) =>
  rows.find((r) => r.row.startsWith(start))?.verdict

describe('compare', () => {
  it('bootstraps the paired difference with a fixed seed: same input, same interval', () => {
    const a = Array.from({ length: 50 }, (_, i) => (i % 7) / 10)
    const b = a.map((x, i) => x + (i % 3 === 0 ? 0.1 : 0))
    const first = bootstrap(b, a)
    expect(bootstrap(b, a)).toEqual(first)
    expect(first.meanDiff).toBeCloseTo(0.034, 3)
    expect(first.ci95[0]).toBeGreaterThan(0)
    expect(first.ci95[0]).toBeLessThanOrEqual(first.meanDiff)
    expect(first.ci95[1]).toBeGreaterThanOrEqual(first.meanDiff)
    expect(bootstrap(a, a).ci95).toEqual([0, 0])
    expect(() => bootstrap([1], [1, 2])).toThrow()
  })

  it('finds calibration differences in SciFact rankings and Chinese ranks', () => {
    const rankings = (docs: string[]) => ({ arms: { A: { status: 'ok', rankings: { '1': docs } } } })
    const zh = (rank: number | null) => ({ rows: [{ id: 'zh-m01', set: 'main', source: 'memory', rank }] })
    const base = run([], { rankings: rankings(['a', 'b']), zh: zh(1) })
    expect(calibration(run([], { rankings: rankings(['a', 'b']), zh: zh(1) }), base)).toEqual([])
    expect(calibration(run([], { rankings: rankings(['b', 'a']), zh: zh(2) }), base)).toEqual([
      'A q1',
      'zh zh-m01',
    ])
  })

  it('judges B case rows, keeps untested apart from failures, and reads the cross rows from the right arm', () => {
    const untested: Check = { ...pass('src-file-hit5', null), untested: 'knowledge plugin not present' }
    const a = run([pass('03-mem-new'), pass('cross-history-newer-index')])
    const b = run([
      pass('03-mem-new'),
      pass('g12-wal-reuse-coarse-mtime', false),
      untested,
      pass('src-web-hit5'),
      pass('cross-memory-upgrade'),
    ])
    const rows = judge(a, b)
    expect(verdict(rows, 'G12 WAL reuse')).toBe('FAIL')
    expect(verdict(rows, 'Sources: file 5 and web 5')).toBe('UNTESTED')
    expect(verdict(rows, 'Incremental, deletion and access')).toBe('PASS')
    expect(verdict(rows, 'Memory index built by A')).toBe('PASS')
    expect(verdict(rows, 'Arm A code opens the v5 index')).toBe('PASS')
    expect(verdict(rows, 'G10 rebuild records')).toBe('UNTESTED')
  })

  it('compares full outputs byte for byte', () => {
    const same = Buffer.from('{"q":1}\n')
    const a = run([], {
      full: new Map([
        ['kernel-scifact.jsonl', same],
        ['kernel-isolated-han.jsonl', same],
      ]),
    })
    const b = run([], {
      full: new Map([
        ['kernel-scifact.jsonl', Buffer.from(same)],
        ['kernel-isolated-han.jsonl', Buffer.from('{"q":2}\n')],
      ]),
    })
    expect(verdict(judge(a, b), 'Kernel full output unchanged')).toBe('FAIL')
    expect(verdict(judge(a, a), 'Kernel full output unchanged')).toBe('PASS')
  })

  it('judges the Chinese rows: A’s top-5 items stay, probes not ranked lower', () => {
    const row = (id: string, set: string, source: string, rank: number | null) => ({ id, set, source, rank })
    const regular = Array.from({ length: 28 }, (_, i) =>
      row(`zh-${i}`, 'main', i < 14 ? 'memory' : 'history', 1),
    )
    const probes = Array.from({ length: 10 }, (_, i) => row(`g7-m-${i}`, 'g7', 'memory', i < 9 ? 1 : null))
    const a = run([], { zh: { rows: [...regular, ...probes] } })
    const b = run([], { zh: { rows: [...regular.slice(1), row('zh-0', 'main', 'memory', 6), ...probes] } })
    const rows = judge(a, b)
    expect(verdict(rows, 'Chinese regular 28 Hit@5')).toBe('FAIL')
    expect(verdict(rows, 'G7 memory probes')).toBe('PASS')
    expect(verdict(rows, 'Chinese memory questions')).toBe('FAIL')
  })
})

describe('knowledge helpers and probe queries', () => {
  it('orders sources by best rank and picks every tenth document by number', () => {
    const hit = (uri: string, rank: number) => ({ uri, rank }) as KbHit
    expect(sourcesByRank([hit('b', 3), hit('a', 2), hit('b', 1), hit('c', 4)])).toEqual(['b', 'a', 'c'])
    const corpus = Array.from({ length: 25 }, (_, i) => ({ id: String(25 - i), title: '', text: '' }))
    expect(revisedIds(corpus)).toEqual(['10', '20'])
  })

  it('uses ten rare characters and ten queries of eight distinct common characters with no bigram', () => {
    expect(new Set(RARE_CHARS).size).toBe(10)
    expect(COMMON_EIGHT).toHaveLength(10)
    for (const q of COMMON_EIGHT) {
      const chars = q.split(' ')
      expect(new Set(chars).size).toBe(8)
      expect(chars.every((c) => /^\p{Script=Han}$/u.test(c))).toBe(true)
    }
    expect(new Set(COMMON_EIGHT.join(' ').split(' ')).size).toBe(80)
  })
})
