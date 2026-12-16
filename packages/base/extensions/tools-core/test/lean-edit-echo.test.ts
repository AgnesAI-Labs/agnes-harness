import { describe, expect, it } from 'vitest'
import { editEcho } from '../src/lean/edit-echo.js'

/** Applies edits the way the tool does and returns the final text with what the tool would echo. */
function run(original: string, edits: [string, string][]) {
  let text = original
  const planned = edits.map(([oldText, newText]) => {
    const at = text.indexOf(oldText)
    text = text.slice(0, at) + newText + text.slice(at + oldText.length)
    return { oldText, newText, at }
  })
  return { text, echo: editEcho(text, planned) }
}
const file = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

describe('what a successful edit shows', () => {
  it('shows the changed line with three lines either side, numbered as read numbers them', () => {
    const { echo } = run(file(20), [['line 10\n', 'changed\n']])
    expect(echo).toContain('there is no need to read it again')
    expect(echo.split('\n').slice(2)).toEqual([
      '7\tline 7',
      '8\tline 8',
      '9\tline 9',
      '10\tchanged',
      '11\tline 11',
      '12\tline 12',
      '13\tline 13',
    ])
  })

  it('numbers a later change by the final file after an earlier edit added lines', () => {
    const { text, echo } = run(file(30), [
      ['line 3\n', 'a\nb\nc\n'],
      ['line 20\n', 'late\n'],
    ])
    const lines = text.split('\n')
    for (const row of echo.split('\n').filter((line) => /^\d+\t/.test(line))) {
      const [number, shown] = row.split('\t')
      expect(lines[Number(number) - 1]).toBe(shown)
    }
    expect(echo).toContain('22\tlate')
    expect(echo).toContain('\n...\n')
  })

  it('joins changes that sit close together into one block and handles the ends of the file', () => {
    const { echo } = run(file(6), [
      ['line 1\n', 'first\n'],
      ['line 6\n', 'last\n'],
    ])
    expect(echo).not.toContain('...')
    expect(echo.split('\n').slice(2)).toEqual([
      '1\tfirst',
      '2\tline 2',
      '3\tline 3',
      '4\tline 4',
      '5\tline 5',
      '6\tlast',
    ])
  })

  it('names a change too large to show by its lines, and shows where a deletion left the file', () => {
    const big = run(file(10), [['line 5\n', `${'x'.repeat(200)}\n`.repeat(40)]])
    expect(big.echo).toContain('[lines 2-47 changed, not shown]')
    expect(big.echo.length).toBeLessThan(400)
    const removed = run(file(10), [['line 5\n', '']])
    expect(removed.echo).toContain('4\tline 4\n5\tline 6')
    expect(run('only\n', [['only\n', '']]).echo).toBe('\nThe file is now empty.')
  })
})
