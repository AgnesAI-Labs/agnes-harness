import type { ToolResult } from '@agnes/extension-api'
import { Check } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { editTool } from '../src/tools/edit.js'
import { readTool } from '../src/tools/read.js'

// What a model sends as the text to replace, where it is not quite the text of the file: copied
// with the line numbers `read` shows, or with plain quotes, dashes and spaces for typographic ones.

const PATH = '/work/proj/a.txt'
const enc = new TextEncoder()
const dec = new TextDecoder('utf-8', { ignoreBOM: true })
let sessions = 0

async function open(file: string) {
  const ctx = fakeToolContext({ sessionKey: `relaxed-${sessions++}`, files: { 'a.txt': enc.encode(file) } })
  const shown = await readTool.execute({ path: 'a.txt' }, ctx)
  const edit = (args: Record<string, unknown>) =>
    editTool.execute({ path: 'a.txt', ...args } as Parameters<typeof editTool.execute>[0], ctx)
  return { ctx, edit, shown: textOf(shown), now: () => dec.decode(ctx.mem.files.get(PATH)) }
}

const textOf = (r: ToolResult) => (r.content[0]?.type === 'text' ? r.content[0].text : '')
const codeOf = (r: ToolResult) => (r.details as { code?: string } | undefined)?.code

/** One edit of `file`: the file afterwards, or the error code with the file unchanged. */
async function once(file: string, oldText: string, newText: string) {
  const { edit, now } = await open(file)
  const result = await edit({ edits: [{ oldText, newText }] })
  if (!result.isError) return now()
  expect(now()).toBe(file)
  return codeOf(result)
}

const NOT_FOUND = 'FS_EDIT_NOT_FOUND'
const AMBIGUOUS = 'FS_AMBIGUOUS_EDIT'

describe('line numbers copied from read', () => {
  it('takes a passage exactly as read shows it', async () => {
    const { edit, shown, now } = await open('alpha\n\n  beta\ngamma\n')
    const passage = shown.split('\n').slice(1, 3).join('\n')
    expect(passage).toBe('2\t\n3\t  beta')
    expect((await edit({ old_string: passage, new_string: '2\t\n3\t  BETA' })).isError).toBeUndefined()
    expect(now()).toBe('alpha\n\n  BETA\ngamma\n')
  })

  it.each([
    [
      'a longer replacement',
      '2\tbeta\n3\tgamma',
      '2\tBETA\n3\tgamma\n4\tdelta',
      'alpha\nBETA\ngamma\ndelta\n',
    ],
    ['a replacement without numbers', '2\tbeta', 'BETA\nnew', 'alpha\nBETA\nnew\ngamma\n'],
    ['an empty replacement', '2\tbeta\n', '', 'alpha\ngamma\n'],
    ['the number of an inserted line repeated', '2\tbeta', '2\tbeta\n2\tnew', 'alpha\nbeta\nnew\ngamma\n'],
  ])('writes no number into the file: %s', async (_name, oldText, newText, after) => {
    expect(await once('alpha\nbeta\ngamma\n', oldText, newText)).toBe(after)
  })

  it.each([
    ['zero is a data column', '0\tbeta', '0\tBETA'],
    ['the search has a padded column', '002\tbeta', '002\tBETA'],
    ['the replacement has a padded column', '2\tbeta', '002\tBETA'],
    ['the column exceeds the safe integer range', '9007199254740992\tbeta', 'BETA'],
    ['only some lines of the search carry one', '1\talpha\nbeta', 'x'],
    ['the numbers of the search are not a run', '1\talpha\n3\tbeta', 'x'],
    ['only some lines of the replacement carry one', '2\tbeta', '2\tBETA\nnew'],
    ['the replacement starts at another number', '2\tbeta', '7\tBETA'],
    ['the numbers of the replacement go back', '2\tbeta', '2\tBETA\n1\tnew'],
    ['the replacement jumps into a data column', '2\tbeta', '2\tBETA\n2026\trevenue'],
  ])('refuses when %s', async (_name, oldText, newText) => {
    expect(await once('alpha\nbeta\ngamma\n', oldText, newText)).toBe(NOT_FOUND)
  })

  it('keeps the numbers of a file that has its own', async () => {
    const table = '1\tone\n2\ttwo\n3\t1\n'
    // The first column of the table is matched as it is, and stays.
    expect(await once(table, '2\ttwo', '2\tTWO')).toBe('1\tone\n2\tTWO\n3\t1\n')
    // One row off: `two` is in the file, but not at the start of a line.
    expect(await once(table, '5\ttwo', '5\tTWO')).toBe(NOT_FOUND)
    // Under the number of read there is a number of the table; which one a replacement has is unclear.
    expect(await once(table, '2\t2\ttwo', '2\tTWO')).toBe(NOT_FOUND)
  })

  it('looks for the text at the start of a line only', async () => {
    expect(await once('call(value)\n', '1\tvalue', '1\tother')).toBe(NOT_FOUND)
    expect(await once('\uFEFFvalue = 1\n', '1\tvalue', '1\tother')).toBe('\uFEFFother = 1\n')
  })

  it('finds the text once or refuses', async () => {
    expect(await once('x\nfoo\ny\nfoo\n', '2\tfoo', '2\tbar')).toBe(AMBIGUOUS)
    expect(await once('foo\nsay foo\n', '1\tfoo', '1\tbar')).toBe(AMBIGUOUS)
  })

  it('prefers the text as sent, numbers and all', async () => {
    expect(await once('foo\n1\tfoo\n', '1\tfoo', '1\tbar')).toBe('foo\n1\tbar\n')
  })

  it('needs whole lines or the number of the place found', async () => {
    // The text begins a line in both, but is a part of it, and the numbers name another place.
    expect(await once('alpha\nfoobar\n', '9\tfoo', '9\tbaz')).toBe(NOT_FOUND)
    expect(await once('foo\tbar\nx\ty\n', '13\tfoo', '13\tbaz')).toBe(NOT_FOUND)
    // A copy may stop inside its last line, and lines move when the file is edited above them.
    expect(await once('alpha\nfoobar\n', '2\tfoo', '2\tbaz')).toBe('alpha\nbazbar\n')
    expect(await once('alpha\nfoo\nbar\n', '9\tfoo', '9\tbaz')).toBe('alpha\nbaz\nbar\n')
    expect(await once('alpha\r\nfoo\r\n', '9\tfoo', '9\tbaz')).toBe('alpha\r\nbaz\r\n')
    expect(await once('alpha\nfoo', '9\tfoo', '9\tbaz')).toBe('alpha\nbaz')
  })

  it('still forgives indentation and trailing spaces, and keeps line endings and a BOM', async () => {
    expect(await once('if x:\r\n\tone  \r\n\ttwo\r\n', '2\tone\n3\ttwo', '2\tONE\n3\ttwo')).toBe(
      'if x:\r\n\tONE\r\n\ttwo\r\n',
    )
    expect(await once('\uFEFFa\r\nb\r\nc\r\n', '2\tb\n3\tc', '2\tB\n3\tc\n4\td')).toBe(
      '\uFEFFa\r\nB\r\nc\r\nd\r\n',
    )
  })
})

describe('typographic quotes, dashes and spaces', () => {
  it.each([
    ['quotes', 'say(“hi”, ‘you’)\n', 'say("hi", \'you\')', 'shout()', 'shout()\n'],
    ['dashes', 'pages 3–5 — end\n', 'pages 3-5 - end', 'none', 'none\n'],
    ['spaces', '10\u00a0km and 5\u202f%\n', '10 km and 5 %', 'far', 'far\n'],
    ['the other way round', 'say("hi")\n', 'say(“hi”)', 'shout()', 'shout()\n'],
  ])('finds the text across %s', async (_name, file, oldText, newText, after) => {
    expect(await once(file, oldText, newText)).toBe(after)
  })

  it('changes only what the edit changes', async () => {
    const line = 'The “quick” fox — jumps over 10\u00a0km – ‘far’.\r\n'
    const file = `\uFEFF${line}“kept” — as it was\r\n`
    // Two changes in one passage, with the characters between, before and after them left alone.
    expect(
      await once(
        file,
        'The "quick" fox - jumps over 10 km - \'far\'.\n',
        'The "quick" cat - jumps over 12 km - \'far\'.\n',
      ),
    ).toBe(`\uFEFF${line.replace('fox', 'cat').replace('10', '12')}“kept” — as it was\r\n`)
  })

  it('takes a quoted text whole, so a pair of quotes stays a pair', async () => {
    expect(await once('a = “x”, b = “y”\n', 'a = "x", b = "y"', 'a = "z", b = "y"')).toBe(
      'a = "z", b = “y”\n',
    )
    expect(await once('list: “a”\n', 'list: "a"', 'list: "b", "a"')).toBe('list: "b", “a”\n')
  })

  it.each([
    ['quotes', 'print("hi")\n', 'print(“hi”)', 'print(“hi there”)', 'print("hi there")\n'],
    ['one quote of a pair', "x = 'a'\n", 'x = ‘a’', 'x = ‘b’ + ‘c’', "x = 'b' + 'c'\n"],
    ['quotes in other text', "“a”: 'b'\n", '"a": ‘b’', '"a": ‘c’', "“a”: 'c'\n"],
    ['a dash the edit does not write anew', 'a - b\n', 'a — b', 'a — c', 'a - c\n'],
    ['spaces', 'if (a)\n', 'if\u00a0(a)', 'if\u00a0(a &&\u00a0b)', 'if (a && b)\n'],
    ['a kind the search does not have', 'x - y\n', 'x — y', 'x — y “z”', 'x - y “z”\n'],
  ])('writes new text with the %s of the file', async (_name, file, oldText, newText, after) => {
    expect(await once(file, oldText, newText)).toBe(after)
  })

  it('refuses new text whose dash stands for two kinds in the file', async () => {
    expect(await once('a - b – c\n', 'a – b – c', 'a – b – c – d')).toBe(NOT_FOUND)
    expect(await once('a - b – c\n', 'a – b – c', 'a – b – d')).toBe('a - b – d\n')
  })

  it('refuses a dash written anew, which may be a minus or part of a sentence', async () => {
    expect(await once('x - 1\n', 'x – 1', 'x – 1 – y')).toBe(NOT_FOUND)
    expect(await once('T = "A" # a - b\n', 'T = "A" # a — b', 'T = "A — B" # a — b')).toBe(NOT_FOUND)
  })

  it('writes the characters of the replacement where the edit is about them', async () => {
    // Exact text, so nothing is relaxed: the quotes become plain ones as asked.
    expect(await once('say(“hi”)\n', 'say(“hi”)', 'say("hi")')).toBe('say("hi")\n')
    // The search has plain quotes already, so this would change nothing and must not look done.
    expect(await once('say(“hi”)\n', 'say("hi")', 'say("hi")')).toBe(NOT_FOUND)
    expect(await once('say("hi")\n', 'say(“hi”)', 'say("hi")')).toBe(NOT_FOUND)
  })

  it('finds the text once or refuses, and prefers the text as sent', async () => {
    expect(await once('a = “x”\nb\na = ”x“\n', 'a = "x"', 'a = 1')).toBe(AMBIGUOUS)
    expect(await once('a - b\na — b\n', 'a – b', 'a – b – c')).toBe(AMBIGUOUS)
    expect(await once('a = “x”\na = "x"\n', 'a = "x"', 'a = 1')).toBe('a = “x”\na = 1\n')
    // Whole lines that differ in spacing alone come before other characters.
    expect(await once('  a = "x"  \na = “x”\n', 'a = "x"\n', 'a = 1\n')).toBe('  a = 1\na = “x”\n')
    // Even where those lines are found and only the indentation of the replacement does not fit.
    expect(await once('\tx - 1\n    x — 1\n', '    x - 1', ' y')).toBe(NOT_FOUND)
  })

  it.each(['-', '"', ' - ', '--\n'])('does not search for punctuation alone: %j', async (oldText) => {
    expect(await once('a — b “c”\n——\n', oldText, 'x')).toBe(NOT_FOUND)
  })

  it('applies nothing of a batch whose last edit is refused', async () => {
    const file = 'a = “x”\nb = 1\n'
    const { edit, now } = await open(file)
    const result = await edit({
      edits: [
        { oldText: 'a = "x"', newText: 'a = 1' },
        { oldText: '2\tc = 1', newText: '2\tc = 2' },
      ],
    })
    expect(result.structured).toMatchObject({ category: 'not_found', index: 1, written: false })
    expect(now()).toBe(file)
  })

  it('keeps a long passage changed at both ends, and refuses one too long to compare', async () => {
    const file = `${Array.from({ length: 700 }, (_, i) => `w${i} — “q”`).join('\n')}\n`
    const plain = file.replace(/—/g, '-').replace(/[“”]/g, '"')
    const change = (length: number) => once(file, plain.slice(0, length), `x ${plain.slice(0, length)} y`)
    expect(await change(3000)).toBe(`x ${file.slice(0, 3000)} y${file.slice(3000)}`)
    expect(await change(8000)).toBe(NOT_FOUND)
  })
})

describe('other names for the two texts', () => {
  const pairs = [
    ['oldText', 'newText'],
    ['old_string', 'new_string'],
    ['old_text', 'new_text'],
    ['oldString', 'newString'],
  ] as const

  it.each(pairs)('takes %s and %s, in the call and in the list', async (from, to) => {
    const { edit, now } = await open('one\ntwo\n')
    for (const args of [{ [from]: 'one', [to]: 'ONE' }, { edits: [{ [from]: 'two', [to]: '' }] }]) {
      expect(Check(editTool.parameters, { path: 'a.txt', ...args })).toBe(true)
      expect((await edit(args)).isError).toBeUndefined()
    }
    expect(now()).toBe('ONE\n\n')
  })

  it.each([
    ['two names for one text', { old_text: 'one', oldString: 'one', new_text: 'x' }, null],
    ['a list and a single edit', { edits: [{ oldText: 'one', newText: 'x' }], old_text: 'one' }, null],
    ['no replacement', { edits: [{ old_text: 'one' }] }, 0],
  ])('refuses %s', async (_name, args, index) => {
    const { edit, now } = await open('one\ntwo\n')
    const result = await edit(args)
    expect(codeOf(result)).toBe('FS_INVALID_EDIT')
    expect(result.structured).toMatchObject({ index, written: false })
    expect(now()).toBe('one\ntwo\n')
  })

  it('shows the model none of the further names', () => {
    const shown = JSON.stringify(editTool.modelParameters)
    expect(shown).toContain('"oldText"')
    expect(shown).not.toMatch(/old_text|new_text|oldString|newString/)
  })
})
