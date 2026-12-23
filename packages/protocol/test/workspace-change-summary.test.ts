import type { SessionWorkspaceChangesResult } from '@agnes/protocol'
import {
  projectWorkspaceChangeSummary,
  validateWorkspaceChangeSummary,
} from '@agnes/protocol/workspace-change-summary'
import { expect, it } from 'vitest'

const observedAt = '2026-09-18T00:00:00.000Z'
const revision = 'a'.repeat(64)
const effect = {
  callSeq: 2,
  receiptSeq: 3,
  resultSeq: 5,
  toolUseId: 'fixture',
  tool: 'edit',
  turn: 1,
  observedAt,
  decisionId: 'decision',
  enforcement: 'full',
} as const
const detailWithoutCounts = {
  path: 'z/报价 "一".md',
  kind: 'modified',
  basis: 'session',
  diffStatus: 'available',
  freshness: 'current',
  afterRevision: revision,
  currentRevision: revision,
  effects: [effect],
} satisfies SessionWorkspaceChangesResult['files'][number]
const detail = { ...detailWithoutCounts, added: 0, removed: 1 }
const full = {
  scope: 'session',
  revision,
  fromSeq: 3,
  toSeq: 5,
  turn: 1,
  observedAt,
  truncated: true,
  unrecorded: true,
  files: [detail, { ...detailWithoutCounts, path: 'a.md', kind: 'added' }],
} satisfies SessionWorkspaceChangesResult
const count = { mode: 'count', count: 2, truncated: true, unrecorded: true }
const marks = {
  ...count,
  mode: 'marks',
  files: [
    { path: detail.path, kind: 'modified', added: 0, removed: 1 },
    { path: 'a.md', kind: 'added' },
  ],
} as const

it('agrees with compact replies on returned file count, order, optional line counts and coverage', () => {
  for (const [mode, compact] of [
    ['count', count],
    ['marks', marks],
  ] as const) {
    expect(projectWorkspaceChangeSummary(full, mode)).toStrictEqual({ ok: true, result: compact })
    expect(validateWorkspaceChangeSummary(compact, mode)).toStrictEqual({ ok: true, result: compact })
  }
})

it('validates both windows and accepts the empty unrecorded window', () => {
  const empty = { ...full, fromSeq: 1, toSeq: 0, turn: null, files: [], truncated: false }
  expect(projectWorkspaceChangeSummary(empty, 'count')).toStrictEqual({
    ok: true,
    result: { mode: 'count', count: 0, truncated: false, unrecorded: true },
  })
  for (const reply of [
    { ...empty, unrecorded: false },
    { ...empty, fromSeq: 2 },
    { ...full, fromSeq: 6 },
    { ...full, fromSeq: effect.receiptSeq + 1 },
    { ...full, toSeq: effect.resultSeq - 1 },
    { ...full, files: [{ ...detail, effects: [] }] },
    { ...full, files: [{ ...detail, effects: [{ ...effect, callSeq: effect.receiptSeq }] }] },
    { ...full, files: [{ ...detail, effects: [{ ...effect, resultSeq: effect.receiptSeq }] }] },
    { ...full, files: [{ ...detail, basis: 'turn' }] },
    { ...full, scope: 'turn' },
    { ...full, selected: { ...detail, beforeRevision: revision } },
  ]) {
    expect(projectWorkspaceChangeSummary(reply, 'count')).toEqual({ ok: false })
  }
})

it('applies the same canonical paths and uniqueness constraints in both forms', () => {
  for (const path of [
    '',
    '/root/a',
    'C:relative',
    'a\\b',
    'a//b',
    'a/',
    'a/./b',
    'a/../b',
    'a\0b',
    '界'.repeat(4097),
  ]) {
    const invalidMark = { ...marks.files[0], path }
    expect(
      validateWorkspaceChangeSummary({ ...marks, files: [invalidMark, marks.files[1]] }, 'marks').ok,
    ).toBe(false)
    expect(projectWorkspaceChangeSummary({ ...full, files: [{ ...detail, path }] }, 'count').ok).toBe(false)
  }
  expect(
    validateWorkspaceChangeSummary({ ...marks, files: [marks.files[0], marks.files[0]] }, 'marks'),
  ).toEqual({ ok: false })
  expect(projectWorkspaceChangeSummary({ ...full, files: [detail, detail] }, 'marks')).toEqual({ ok: false })
})

it('requires the requested compact variant, valid counters and consistent marks', () => {
  expect(validateWorkspaceChangeSummary(count, 'marks')).toEqual({ ok: false })
  expect(validateWorkspaceChangeSummary(marks, 'count')).toEqual({ ok: false })
  expect(validateWorkspaceChangeSummary({ ...marks, count: 1 }, 'marks')).toEqual({ ok: false })
  for (const reply of [
    { ...count, count: 51 },
    { ...count, count: 0.5 },
    { ...count, truncated: 0 },
    { ...count, files: [] },
    null,
  ]) {
    expect(validateWorkspaceChangeSummary(reply, 'count').ok).toBe(false)
  }
  for (const lineCount of [-1, 1.5]) {
    const files = [{ ...marks.files[0], added: lineCount }, marks.files[1]]
    expect(validateWorkspaceChangeSummary({ ...marks, files }, 'marks').ok).toBe(false)
  }
})

it('caps the final single-file response and checks the real revision before measuring', () => {
  const reply = { ...full, files: [detail], observedAt: '2026-09-18T00:00:00.0Z' }
  const budget = 750 * 1024
  const bytes = () => new TextEncoder().encode(JSON.stringify(reply)).byteLength
  // Fractional seconds let a schema-valid one-file payload exercise the final response limit.
  const padding = '0'.repeat(budget - bytes())
  reply.observedAt = reply.observedAt.replace('Z', `${padding}Z`)
  expect(bytes()).toBe(budget)
  expect(projectWorkspaceChangeSummary(reply, 'count')).toStrictEqual({
    ok: true,
    result: { ...count, count: 1 },
  })
  for (const invalid of ['', 'z'.repeat(64), `${revision}\n`]) {
    expect(projectWorkspaceChangeSummary({ ...reply, revision: invalid }, 'count').ok).toBe(false)
  }
  reply.observedAt = reply.observedAt.replace('Z', '0Z')
  expect(bytes()).toBe(budget + 1)
  expect(projectWorkspaceChangeSummary(reply, 'count')).toEqual({ ok: false })
})
