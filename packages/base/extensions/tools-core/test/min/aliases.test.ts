import type { ToolDef, ToolResult } from '@agnes/extension-api'
import { validateAgainst } from '@agnes/protocol'
import { describe, expect, it } from 'vitest'
import { fakeToolContext } from '../../../../testkit/tool-context.js'
import { editTool } from '../../src/min/edit.js'
import { readTool } from '../../src/min/read.js'
import { writeTool } from '../../src/min/write.js'

// Models trained on other harnesses send those harnesses' argument names. Each such call would be
// refused before it runs, and a tool refused repeatedly is disabled for the turn. The tools take
// the names below without showing them: the result is the one the real names give.

const FILES = { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'other\n' }
// What a session has read or written is remembered per session key, so each workspace is a session
// of its own.
let sessions = 0
const fresh = () => fakeToolContext({ files: FILES, sessionKey: `aliases:${++sessions}` })
const disk = (ctx: ReturnType<typeof fresh>, path: string) =>
  new TextDecoder().decode(ctx.mem.files.get(`/work/proj/${path}`))

type Args = Record<string, unknown>
const run = (tool: ToolDef, args: Args, ctx = fresh()): Promise<ToolResult> =>
  tool.execute(args as never, ctx)

/** The kernel checks a call against `parameters` before it runs the tool. */
const admitted = (tool: ToolDef, args: Args) => validateAgainst(tool.parameters, args).ok

/** Runs both spellings on identical workspaces and returns the two results with the file after each. */
async function both(tool: ToolDef, alias: Args, real: Args, path = 'a.txt') {
  const [a, b] = [fresh(), fresh()]
  const aliased = await run(tool, alias, a)
  const named = await run(tool, real, b)
  return { aliased, named, aliasedDisk: disk(a, path), namedDisk: disk(b, path) }
}

describe('minimal-harness argument aliases', () => {
  it('read takes file_path for path', async () => {
    expect(admitted(readTool, { file_path: 'a.txt', limit: 2 })).toBe(true)
    const { aliased, named } = await both(
      readTool,
      { file_path: 'a.txt', limit: 2 },
      { path: 'a.txt', limit: 2 },
    )
    expect(named.isError).toBeUndefined()
    expect((named.content[0] as { text: string }).text).toContain('1\tone')
    expect(aliased).toEqual(named)
  })

  it('write takes file_path for path', async () => {
    const alias = { file_path: 'new.txt', content: 'hello\n' }
    expect(admitted(writeTool, alias)).toBe(true)
    const { aliased, named, aliasedDisk, namedDisk } = await both(
      writeTool,
      alias,
      { path: 'new.txt', content: 'hello\n' },
      'new.txt',
    )
    expect(named.isError).toBeUndefined()
    expect(aliased).toEqual(named)
    expect(aliasedDisk).toBe('hello\n')
    expect(aliasedDisk).toBe(namedDisk)
  })

  const real = { path: 'a.txt', edits: [{ old_text: 'two', new_text: 'TWO' }] }
  it.each<[string, Args]>([
    ['file_path for path', { file_path: 'a.txt', edits: [{ old_text: 'two', new_text: 'TWO' }] }],
    ['edits[].old_string/new_string', { path: 'a.txt', edits: [{ old_string: 'two', new_string: 'TWO' }] }],
    ['edits[].oldText/newText', { path: 'a.txt', edits: [{ oldText: 'two', newText: 'TWO' }] }],
    ['a top-level old_string/new_string', { path: 'a.txt', old_string: 'two', new_string: 'TWO' }],
    ['a top-level oldText/newText', { path: 'a.txt', oldText: 'two', newText: 'TWO' }],
    ['a top-level old_text/new_text', { path: 'a.txt', old_text: 'two', new_text: 'TWO' }],
    ['every alias at once', { file_path: 'a.txt', old_string: 'two', new_string: 'TWO' }],
  ])('edit takes %s', async (_name, alias) => {
    expect(admitted(editTool, alias)).toBe(true)
    const { aliased, named, aliasedDisk, namedDisk } = await both(editTool, alias, real)
    expect(named.isError).toBeUndefined()
    expect(namedDisk).toBe('one\nTWO\nthree\n')
    expect(aliased).toEqual(named)
    expect(aliasedDisk).toBe(namedDisk)
  })

  it('edit keeps an empty replacement given under an alias: it deletes the text', async () => {
    const ctx = fresh()
    const result = await run(
      editTool,
      { path: 'a.txt', edits: [{ old_string: 'two\n', new_string: '' }] },
      ctx,
    )
    expect(result.isError).toBeUndefined()
    expect(disk(ctx, 'a.txt')).toBe('one\nthree\n')
  })

  it('the real name wins when a call carries both', async () => {
    const read = await run(readTool, { path: 'a.txt', file_path: 'b.txt' })
    expect((read.content[0] as { text: string }).text).toContain('1\tone')

    const written = fresh()
    await run(writeTool, { path: 'x.txt', file_path: 'y.txt', content: 'x' }, written)
    expect(disk(written, 'x.txt')).toBe('x')
    expect(written.mem.files.has('/work/proj/y.txt')).toBe(false)

    const edited = fresh()
    const item = {
      old_text: 'one',
      new_text: 'ONE',
      old_string: 'two',
      new_string: 'x',
      oldText: 'three',
      newText: 'y',
    }
    expect(
      (await run(editTool, { path: 'a.txt', file_path: 'b.txt', edits: [item] }, edited)).isError,
    ).toBeUndefined()
    expect(disk(edited, 'a.txt')).toBe('ONE\ntwo\nthree\n')
    expect(disk(edited, 'b.txt')).toBe('other\n')

    // `edits` is the real name for the replacements; a top-level one beside it is not applied.
    const listed = fresh()
    await run(
      editTool,
      { path: 'a.txt', edits: [{ old_text: 'one', new_text: 'ONE' }], old_string: 'two', new_string: 'x' },
      listed,
    )
    expect(disk(listed, 'a.txt')).toBe('ONE\ntwo\nthree\n')
  })

  it('a call with neither the name nor an alias is refused in the kernel wording, and nothing runs', async () => {
    const missing = (field: string) =>
      `tool arguments do not match the registered schema: ${field}: missing required parameter. Retry with complete arguments matching the tool schema.`
    const text = (r: ToolResult) => (r.content[0] as { text: string }).text
    for (const [tool, args, field] of [
      [readTool, {}, '/path'],
      [writeTool, { content: 'x' }, '/path'],
      [editTool, { edits: [{ old_text: 'one', new_text: 'x' }] }, '/path'],
      [editTool, { path: 'a.txt' }, '/edits'],
      [editTool, { path: 'a.txt', edits: [{ new_text: 'x' }] }, '/edits/0/old_text'],
      [editTool, { path: 'a.txt', edits: [{ old_text: 'one' }] }, '/edits/0/new_text'],
      [editTool, { path: 'a.txt', old_string: 'one' }, '/edits/0/new_text'],
    ] as [ToolDef, Args, string][]) {
      const ctx = fresh()
      const result = await run(tool, args, ctx)
      expect(result.isError).toBe(true)
      expect(text(result)).toBe(missing(field))
      expect(result.details).toEqual({ code: 'TOOL_ARGS_INVALID' })
      expect(disk(ctx, 'a.txt')).toBe(FILES['a.txt'])
    }
  })

  it('still refuses what the reference schema refuses: unknown fields and wrong types', () => {
    expect(admitted(readTool, { path: 'a.txt', lines: 3 })).toBe(false)
    expect(admitted(readTool, { file_path: 7 })).toBe(false)
    expect(admitted(writeTool, { file_path: 'a.txt' })).toBe(false)
    expect(admitted(editTool, { path: 'a.txt', edits: [] })).toBe(false)
    expect(admitted(editTool, { path: 'a.txt', edits: [{ old_string: '', new_string: 'x' }] })).toBe(false)
    expect(admitted(editTool, { path: 'a.txt', edits: [{ old_text: 'a', new_text: 'b', extra: 1 }] })).toBe(
      false,
    )
  })

  // The kernel checks declared path arguments against the file boundary before a tool runs, by
  // argument name. The alias is declared too, so a path given as file_path gets the same check.
  it('declares file_path as a path argument with the access of path', () => {
    for (const [tool, access] of [
      [readTool, 'read'],
      [writeTool, 'write'],
      [editTool, 'write'],
    ] as const) {
      const paths = tool.meta.paths ?? []
      const named = paths.find((p) => p.arg === 'path')
      expect(named?.access).toBe(access)
      expect(paths.find((p) => p.arg === 'file_path')).toEqual({ ...named, arg: 'file_path' })
    }
  })
})
