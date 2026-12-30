import type { ToolResult } from '@agnes/extension-api'
import { describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { editTool } from '../src/tools/edit.js'
import { readTool } from '../src/tools/read.js'

const HEADER =
  'The file now reads as follows around the change (line number, tab, text); there is no need to read it again:'
const textOf = (r: ToolResult) =>
  r.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
const lines = (count: number) => `${Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n')}\n`
let sessions = 0

/** The result of the edits with the field on, the rows it shows, and the file as `read` shows it then. */
async function run(
  file: string,
  edits: [string, string][],
  field: { editEcho?: boolean } = { editEcho: true },
) {
  const ctx = fakeToolContext({
    sessionKey: `echo-${sessions++}`,
    files: { 'a.txt': new TextEncoder().encode(file) },
    ...field,
  })
  await readTool.execute({ path: 'a.txt' }, ctx)
  const result = await editTool.execute(
    { path: 'a.txt', edits: edits.map(([oldText, newText]) => ({ oldText, newText })) },
    ctx,
  )
  expect(result.isError).toBeUndefined()
  expect(result.content).toHaveLength(1)
  const [summary, header, ...rows] = textOf(result).split('\n')
  if (header !== undefined) expect(header).toBe(HEADER)
  return { result, summary, rows, read: textOf(await readTool.execute({ path: 'a.txt' }, ctx)).split('\n') }
}

describe('an edit result with the changed lines', () => {
  it('is the plain result, to the byte, unless the field is on', async () => {
    const edits: [string, string][] = [['line 10\n', 'changed\n']]
    const plain = { type: 'text', text: 'applied 1 edit(s) to a.txt (+0 lines)' }
    for (const off of [{}, { editEcho: false }]) {
      const { result } = await run(lines(20), edits, off)
      expect(result.content).toEqual([plain])
    }
    const { result: shown } = await run(lines(20), edits)
    const { result: off } = await run(lines(20), edits, {})
    expect(shown.details).toEqual(off.details)
    expect(textOf(shown).startsWith(`${plain.text}\n${HEADER}\n`)).toBe(true)
  })

  it('shows the changed line with three lines either side, as read shows them', async () => {
    const { rows, read } = await run(lines(20), [['line 10\n', 'changed\n']])
    expect(rows).toEqual([
      '7\tline 7',
      '8\tline 8',
      '9\tline 9',
      '10\tchanged',
      '11\tline 11',
      '12\tline 12',
      '13\tline 13',
    ])
    expect(read.slice(6, 13)).toEqual(rows)
  })

  it('counts only the lines that differ, not the ones an edit repeats as an anchor', async () => {
    const { rows } = await run(lines(20), [
      ['line 5\nline 6\nline 7\nline 8\nline 9\n', 'line 5\nline 6\nseven\nline 8\nline 9\n'],
    ])
    expect(rows[0]).toBe('4\tline 4')
    expect(rows.at(-1)).toBe('10\tline 10')
  })

  it('numbers several changes by the final file, and joins close ones', async () => {
    const { rows, read } = await run(lines(30), [
      ['line 20\n', 'late\nlater\n'],
      ['line 3\n', 'a\nb\nc\n'],
      ['line 6\n', 'six\n'],
    ])
    expect(rows.map((row) => Number(row.split('\t')[0]))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 19, 20, 21, 22, 23, 24, 25, 26,
    ])
    for (const row of rows) expect(read).toContain(row)
    expect(rows).toContain('22\tlate')
    expect(rows).toContain('8\tsix')
  })

  it('follows a change that a later edit of the call moves, splits or replaces', async () => {
    for (const later of [
      ['b\n', ''],
      ['a\nb', 'x\ny\nz'],
      ['line 9\na\nb\nc\nline 11\n', 'whole\n'],
    ] as [string, string][]) {
      const { rows, read } = await run(lines(20), [['line 10\n', 'a\nb\nc\n'], later])
      const at = read.findIndex((row) => /^\d+\t(a|x|whole)$/.test(row))
      const end = read.findIndex((row) => /^\d+\t(line 11|line 12)$/.test(row))
      expect(rows).toEqual(read.slice(at - 3, end + 3).slice(0, rows.length))
      expect(rows.length).toBeGreaterThanOrEqual(end - at + 5)
    }
  })

  it('shows where a deletion left the file, and stays inside the file at both ends', async () => {
    const removed = await run(lines(10), [['line 5\n', '']])
    expect(removed.rows.join('\n')).toContain('4\tline 4\n5\tline 6')
    const ends = await run('only\nlast', [
      ['only\n', 'first\n'],
      ['last', 'end\n'],
    ])
    expect(ends.rows).toEqual(['1\tfirst', '2\tend'])
  })

  it('keeps carriage returns and leaves a byte order mark out, as read does', async () => {
    const { rows, read } = await run('\uFEFFa\r\nb\r\nc\r\n', [['a', 'A']])
    expect(rows).toEqual(['1\tA\r', '2\tb\r', '3\tc\r'])
    expect(read.slice(0, 3)).toEqual(rows)
  })

  it.each<[string, string, [string, string][]]>([
    ['the lines are more than 2 KB', lines(10), [['line 5\n', `${'x'.repeat(200)}\n`.repeat(11)]]],
    ['one line is more than 2 KB', `${'é'.repeat(1100)} a\n`, [[' a', ' b']]],
    ['nothing is left of the file', 'only\n', [['only\n', '']]],
    [
      'the file is as it was',
      'a\nb\n',
      [
        ['a', 'c'],
        ['c', 'a'],
      ],
    ],
    ['the edit repeats itself', 'a\nb\n', [['a', 'a']]],
    ['a line shown would hold a secret', `api_key=sk-${'x'.repeat(40)}\nb\n`, [['b', 'c']]],
  ])('says no more than the plain result where %s', async (_name, file, edits) => {
    const { result } = await run(file, edits)
    expect(textOf(result)).toMatch(/^applied \d edit\(s\) to a\.txt \([+-]\d+ lines\)$/)
  })

  it('shows a secret-free change of a file that has a secret elsewhere', async () => {
    const { rows } = await run(`api_key=sk-${'x'.repeat(40)}\n${lines(20)}`, [['line 10\n', 'changed\n']])
    expect(rows).toHaveLength(7)
  })
})
