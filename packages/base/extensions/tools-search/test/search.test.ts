import { checkToolDef, type ToolContext, type ToolResult } from '@agnes/extension-api'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it } from 'vitest'
import { type FakeToolContext, fakeToolContext } from '../../../testkit/tool-context.js'

// These cases are sized against an 8 KiB limit, so they ask for it explicitly rather than taking the
// deployment default.
const ctxOf = (o: Parameters<typeof fakeToolContext>[0] = {}) => {
  const ctx = fakeToolContext({ outputMaxBytes: 8192, ...o })
  // Model the external rg listing, leaving policy admission to the registered tool.
  ctx.exec = async () => ({
    code: 0,
    stderr: '',
    truncated: false,
    stdout:
      [...ctx.mem.files.keys()]
        .filter(
          (path) =>
            !path.split('/').some((part) => ['node_modules', '.git', 'dist', '.agnes-tmp'].includes(part)),
        )
        .join('\0') + '\0',
  })
  return ctx
}

import { spillLocator } from '../../tools-core/src/guards/output.js'
import { MAX_READ_BYTES, readTool } from '../../tools-core/src/tools/read.js'
import { GREP_MAX_CONTEXT, GrepParams } from '../../tools-core/src/tools/schemas.js'
import { TOOLS_SEARCH } from '../src/index.js'
import { grepTool } from '../src/tools/grep.js'
import { lsTool } from '../src/tools/ls.js'
import { ripgrepFindTool as findTool } from '../src/tools/ripgrep.js'
import { globToRegExp, newWalkReport, walk } from '../src/tools/walk.js'

function textOf(r: ToolResult): string {
  const first = r.content[0]
  return first?.type === 'text' ? first.text : JSON.stringify(first)
}

const files = {
  'src/a.ts': 'foo\nbar foo\nbaz',
  'src/sub/b.ts': 'Foo here',
  'node_modules/x/c.ts': 'foo',
  'bin.dat': 'a\u0000foo',
  'README.md': 'nothing',
}

describe('globToRegExp', () => {
  it('matches ** across directories, * within one segment and ? one character', () => {
    expect(globToRegExp('**/*.ts').test('src/sub/b.ts')).toBe(true)
    expect(globToRegExp('**/*.ts').test('a.ts')).toBe(true)
    expect(globToRegExp('*.ts').test('src/a.ts')).toBe(false)
    expect(globToRegExp('src/?.ts').test('src/a.ts')).toBe(true)
    expect(globToRegExp('src/?.ts').test('src/ab.ts')).toBe(false)
  })

  it('treats a dot as a literal dot, not as any character', () => {
    // Unescaped, `*.ts` would also match `axts`, and a glob that matches files the caller did not
    // ask for is worse than one that matches none.
    expect(globToRegExp('*.ts').test('axts')).toBe(false)
  })
})

describe('walk', () => {
  it('reports that it stopped rather than returning a short list as if it were complete', async () => {
    // A bare return at the entry ceiling tells the caller "that is everything", and a search that
    // silently ends early reads as "there is nothing more to find".
    const ctx = ctxOf({ files: { 'a.ts': '1', 'b.ts': '2', 'c.ts': '3' } })
    const report = newWalkReport()
    const seen: string[] = []
    for await (const e of walk(ctx, ctx.cwd, report, { maxEntries: 2 })) seen.push(e.rel)
    expect(seen).toEqual(['a.ts', 'b.ts'])
    expect(report.truncated).toBe(true)
  })

  it('orders entries by code point, so the same tree always yields the same list', async () => {
    // Locale-sensitive collation depends on the machine's environment, and a tool whose output
    // ordering moves with the host cannot be compared across runs.
    const ctx = ctxOf({ files: { 'B.ts': '1', 'a.ts': '2', 'Z.ts': '3' } })
    const report = newWalkReport()
    const seen: string[] = []
    for await (const e of walk(ctx, ctx.cwd, report, { maxEntries: 10 })) seen.push(e.rel)
    expect(seen).toEqual(['B.ts', 'Z.ts', 'a.ts'])
  })

  it('does not descend a symlink, and reports it as one', async () => {
    // A link is the ordinary way out of a workspace, and following one lexically would walk a tree
    // the fence never cleared.
    const ctx = ctxOf({
      files: { 'a.ts': '1' },
      entries: {
        '/work/proj': [{ name: 'link', kind: 'symlink' }],
        // What the link points at. Descending it would put this entry in the walk.
        '/work/proj/link': [{ name: 'beyond.ts', kind: 'file' }],
      },
    })
    const report = newWalkReport()
    const kinds: string[] = []
    for await (const e of walk(ctx, ctx.cwd, report, { maxEntries: 10 })) kinds.push(`${e.rel}:${e.kind}`)
    expect(kinds).toEqual(['a.ts:file', 'link:symlink'])
  })
})

describe('grep', () => {
  it('has complete definitions, read-only and replayable', () => {
    for (const t of [grepTool, findTool, lsTool]) {
      expect(checkToolDef(t), t.name).toEqual({ ok: true })
      expect(t.meta, t.name).toMatchObject({ isReadOnly: true, replay: 'safe', requiresApproval: 'never' })
    }
  })

  it('finds matches, honours ignoreCase and glob, skips node_modules and binaries', async () => {
    const ctx = ctxOf({ files })
    const r = await grepTool.execute({ pattern: 'foo' }, ctx)
    // node_modules/x/c.ts holds `foo` and bin.dat holds `foo` after a NUL; neither is a result,
    // though the skipped directory is named in the trailing note.
    const hits = textOf(r)
      .split('\n')
      .filter((l) => !l.startsWith('['))
    expect(hits).toEqual(['src/a.ts:1:foo', 'src/a.ts:2:bar foo'])
    const ci = await grepTool.execute({ pattern: 'foo', ignoreCase: true, glob: '**/*.ts' }, ctx)
    expect(textOf(ci)).toContain('src/sub/b.ts:1:Foo here')
    expect(textOf(ci)).not.toContain('README.md')
    expect(textOf(r)).toContain('1 binary file(s)')
  })

  it('treats literal patterns literally and says when nothing matched', async () => {
    const ctx = ctxOf({ files })
    const r = await grepTool.execute({ pattern: 'ba.', fixedStrings: true }, ctx)
    expect(textOf(r).split('\n')[0]).toBe('no matches')
    expect((await grepTool.execute({ pattern: 'ba.' }, ctx)).content[0]).toMatchObject({
      text: expect.stringContaining('src/a.ts:2:bar foo'),
    })
  })

  it('reports an unparseable pattern instead of throwing', async () => {
    const ctx = ctxOf({ files })
    const r = await grepTool.execute({ pattern: '([', ignoreCase: false }, ctx)
    expect(r.isError).not.toBe(true)
    expect(r.details).toMatchObject({ literalFallback: true })
    expect(r.content).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining('literalFallback: true') }),
    )
    const listing = ctx.exec
    ctx.exec = async (argv, opts) =>
      argv.includes('--json') && !argv.includes('--fixed-strings')
        ? {
            code: 2,
            stdout: '',
            stderr: 'rg: regex parse error:\n    ([\nerror: unclosed character class',
            truncated: false,
          }
        : listing(argv, opts)
    const registered = TOOLS_SEARCH.find((tool) => tool.name === 'grep')
    if (!registered) throw new Error('registered grep missing')
    const primary = await registered.execute({ pattern: '([' }, ctx)
    expect(primary.details).toMatchObject({ literalFallback: true })
    expect(textOf(primary)).not.toContain('/private/backend')
    ctx.exec = async (argv, opts) => {
      if (!argv.includes('--json')) return listing(argv, opts)
      if (argv.includes('--fixed-strings')) throw new Error('unexpected literal retry')
      return {
        code: 2,
        stdout: '',
        stderr: 'rg: regex parse error: Permission denied',
        truncated: false,
      }
    }
    const unreadable = await registered.execute({ pattern: 'ordinary' }, ctx)
    expect(unreadable.isError).toBe(true)
    expect(unreadable.details).not.toHaveProperty('literalFallback')
  })

  it('shows context lines around a match, marked apart from the match itself', async () => {
    const ctx = ctxOf({ files: { 'c.ts': 'one\ntwo\nHIT\nfour\nfive' } })
    const r = await grepTool.execute({ pattern: 'HIT', context: 1 }, ctx)
    expect(textOf(r).split('\n').slice(0, 3)).toEqual(['c.ts-2-two', 'c.ts:3:HIT', 'c.ts-4-four'])
  })

  it('clamps context above the maximum instead of refusing the call', async () => {
    const lines = Array.from({ length: 31 }, (_, i) => (i === 15 ? 'HIT' : `line${i + 1}`))
    const ctx = ctxOf({ files: { 'c.ts': lines.join('\n') } })
    expect(Value.Check(GrepParams, { pattern: 'HIT', context: 50 })).toBe(true)
    const r = await grepTool.execute({ pattern: 'HIT', context: 50 }, ctx)
    const shown = textOf(r)
      .split('\n')
      .filter((l) => l.startsWith('c.ts'))
    expect(shown).toHaveLength(2 * GREP_MAX_CONTEXT + 1)
    expect(shown[0]).toBe('c.ts-6-line6')
    expect(shown.at(-1)).toBe('c.ts-26-line26')
  })

  it('clips a very long matching line instead of pasting the whole of it', async () => {
    const ctx = ctxOf({ files: { 'long.ts': `hit${'x'.repeat(2000)}` } })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    const line = textOf(r).split('\n')[0] as string
    expect(line.length).toBe('long.ts:1:'.length + 500)
    expect(line.endsWith('...')).toBe(true)
  })

  it('says when it stopped at the match limit', async () => {
    const ctx = ctxOf({ files: { 'many.ts': 'hit\nhit\nhit\nhit' } })
    const r = await grepTool.execute({ pattern: 'hit', limit: 2 }, ctx)
    const lines = textOf(r).split('\n')
    expect(lines.filter((l) => l.startsWith('many.ts:'))).toHaveLength(2)
    expect(textOf(r)).toContain('[limit 2 reached')
  })

  it('defaults the match limit to 100 and says so when it is reached', async () => {
    // The default is the value every real call takes, and a call that passes `limit` explicitly is
    // the only kind the other cases make.
    const ctx = ctxOf({ files: { 'many.ts': 'hit\n'.repeat(150) } })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(
      textOf(r)
        .split('\n')
        .filter((l) => l.startsWith('many.ts:')),
    ).toHaveLength(100)
    expect(textOf(r)).toContain('[limit 100 reached')
  })

  it('names the directories it walked past, rather than reporting no matches in them', async () => {
    const ctx = ctxOf({
      files: {
        'node_modules/a.ts': 'hit',
        '.git/b.ts': 'hit',
        'dist/c.ts': 'hit',
        '.agnes-tmp/d.ts': 'hit',
        'src/e.ts': 'hit',
      },
    })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(textOf(r)).toContain('src/e.ts:1:hit')
    for (const dir of ['node_modules', '.git', 'dist', '.agnes-tmp']) expect(textOf(r), dir).toContain(dir)
    expect(textOf(r)).toContain('not searched')
  })

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('keeps workspace policy with full access %s and nested cwd %s', async (fullAccess, nested) => {
    // These are the paths the deployment defaults refuse to open: the secret store, the seam
    // tables, the audit log and the session database. A tool that walks a tree has to keep away
    // from them on its own - the kernel's own check compares the string it was handed, so a tool
    // that reaches them by absolute path walks straight past it.
    const ctx = ctxOf({
      files: {
        'secrets/key.txt': 'hit',
        'tables/t.json': 'hit',
        'audit/log.jsonl': 'hit',
        'sessions.db': 'hit',
        '.agh/secrets/token': 'hit',
        'ok.txt': 'hit',
      },
    })
    const selected = { ...ctx, session: { ...ctx.session, fullAccess } }
    const r = await grepTool.execute({ pattern: 'hit' }, selected)
    expect(
      textOf(r)
        .split('\n')
        .filter((l) => l.includes(':1:hit')),
    ).toEqual(['ok.txt:1:hit'])
    expect(textOf(r)).toContain('denied by policy')
    const f = await findTool.execute({ pattern: '**' }, selected)
    expect(
      textOf(f)
        .split('\n')
        .filter((l) => !l.startsWith('[')),
    ).toEqual(['ok.txt'])
    if (nested) selected.cwd = `${ctx.cwd}/subdir`
    for (const tool of [grepTool, findTool]) {
      const denied = await tool.execute({ pattern: 'hit', path: `${ctx.cwd}/secrets` }, selected)
      expect(denied.isError, tool.name).toBe(true)
      expect(textOf(denied), tool.name).toContain('denied by policy')
      expect(textOf(denied), tool.name).not.toContain('完全权限')
    }
  })

  it('keeps out of AGH secrets while searching ordinary directories owned by other products', async () => {
    const ctx = ctxOf({
      files: { '.agh/secrets/token': 'hit', '.agnes/secrets/token': 'hit', '.agh/notes.txt': 'hit' },
    })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(
      textOf(r)
        .split('\n')
        .filter((l) => l.includes(':1:hit')),
    ).toEqual(['.agh/notes.txt:1:hit', '.agnes/secrets/token:1:hit'])
    const f = await findTool.execute({ pattern: '**' }, ctx)
    expect(
      textOf(f)
        .split('\n')
        .filter((l) => !l.startsWith('[')),
    ).toEqual(['.agh/notes.txt', '.agnes/secrets/token'])
  })

  it('skips a file over the read ceiling and counts it, instead of pretending it held nothing', async () => {
    const ctx = ctxOf({
      files: { 'huge.ts': 'x'.repeat(MAX_READ_BYTES + 1), 'small.ts': 'hit' },
    })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(textOf(r)).toContain('small.ts:1:hit')
    expect(textOf(r)).toContain('1 file(s) skipped: larger than')
  })

  it('skips a file it cannot read and counts it, instead of ending the turn', async () => {
    const ctx = ctxOf({
      files: { 'locked.ts': 'hit', 'open.ts': 'hit' },
      readErrors: { 'locked.ts': { code: 'EACCES', message: 'EACCES: permission denied' } },
    })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(textOf(r)).toContain('open.ts:1:hit')
    expect(textOf(r)).toContain('1 path(s) could not be read')
  })
})

describe('a guarded result', () => {
  it('carries a reference to the whole output whenever the guard had to cut', async () => {
    // Truncating and dropping the pointer would leave the model with the middle of a search gone
    // and no way to reach it. One place decides this for every tool, so one case pins it.
    const ctx = ctxOf({ files: { 'wide.ts': `${'hit long line here '.repeat(60)}\n`.repeat(60) } })
    const r = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(textOf(r)).toContain('[truncated:')
    expect(r.content).toHaveLength(2)
    expect(r.content[1]).toMatchObject({ type: 'ref', ref: { size: expect.any(Number) } })
  })
})

describe('find', () => {
  it('lists workspace-relative paths matching the glob', async () => {
    const ctx = ctxOf({ files })
    const r = await findTool.execute({ pattern: '**/*.ts' }, ctx)
    expect(TOOLS_SEARCH).toContain(findTool)
    expect(textOf(r).split('\n').slice(0, 2)).toEqual(['src/a.ts', 'src/sub/b.ts'])
    expect(textOf(r)).toContain('node_modules')
  })

  it('says when it stopped at the result limit', async () => {
    const ctx = ctxOf({ files: { 'a.ts': '', 'b.ts': '', 'c.ts': '' } })
    const r = await findTool.execute({ pattern: '**/*.ts', limit: 2 }, ctx)
    expect(textOf(r).split('\n').slice(0, 2)).toEqual(['a.ts', 'b.ts'])
    expect(textOf(r)).toContain('[limit 2 reached; full output stored at artifact://')
    expect(r.content.some((part) => part.type === 'ref')).toBe(true)
  })

  it('defaults the result limit to 100', async () => {
    const ctx = ctxOf({
      files: Object.fromEntries(
        Array.from({ length: 101 }, (_, i) => [`f${String(i).padStart(3, '0')}.ts`, '']),
      ),
    })
    const r = await findTool.execute({ pattern: '**/*.ts' }, ctx)
    expect(textOf(r)).toContain('[limit 100 reached')
  })

  it('samples a page across top-level entries, so one large directory does not hide the others', async () => {
    const ctx = ctxOf({
      files: {
        ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`big/f${i}.ts`, ''])),
        'small/one.ts': '',
        'top.ts': '',
      },
    })
    const r = await findTool.execute({ pattern: '**/*.ts', limit: 4 }, ctx)
    const lines = textOf(r).split('\n')
    expect(lines.slice(0, 4)).toEqual(['big/f0.ts', 'big/f1.ts', 'small/one.ts', 'top.ts'])
    expect(lines).toContain(
      '[shown: up to 4 paths sampled across 3 of 3 top-level entries, not the first 4 in order; narrow path to list one subtree]',
    )
    expect(r.structured).toMatchObject({ total: 12, truncated: true })
    const flat = await findTool.execute({ pattern: 'big/*.ts', limit: 4 }, ctx)
    expect(textOf(flat).split('\n').slice(0, 4)).toEqual(['big/f0.ts', 'big/f1.ts', 'big/f2.ts', 'big/f3.ts'])
    expect(textOf(flat)).not.toContain('[shown:')
  })
})

describe('search access scope', () => {
  it.each(
    [lsTool, findTool, grepTool].flatMap((tool) =>
      ['/elsewhere', '/', 'C:/'].map((path) => ({ tool, path })),
    ),
  )('$tool.name only searches external root $path with full access', async ({ tool, path }) => {
    const original = ctxOf()
    const backing = ctxOf({
      files: { 'external.ts': 'external match', 'nested/second.ts': 'external match' },
    })
    const prefix = path.endsWith('/') ? path : `${path}/`
    const mapped = (input: string) => {
      if (input === path) return backing.cwd
      if (!input.startsWith(prefix) || input.slice(prefix.length).startsWith('/'))
        throw new Error('not the requested absolute search root')
      return `${backing.cwd}/${input.slice(prefix.length)}`
    }
    const ctx: ToolContext = {
      ...original,
      exec: async () => ({
        code: 0,
        stderr: '',
        truncated: false,
        stdout: `${prefix}external.ts\0${prefix}nested/second.ts\0`,
      }),
      fs: {
        ...original.fs,
        list: (input) => backing.fs.list(mapped(input)),
        stat: (input) => backing.fs.stat(mapped(input)),
        read: (input, options) => backing.fs.read(mapped(input), options),
      },
    }
    const args = { path, pattern: tool.name === 'grep' ? 'external match' : '**/*.ts' }
    const full = { ...ctx, session: { ...ctx.session, fullAccess: true } }
    const permitted = await tool.execute(args, full)
    const granted = {
      ...ctx,
      fs: { ...ctx.fs, maySearch: (p: string) => p === path || p.startsWith(prefix) },
    }
    // A read-only grant outside the workspace must work through the file port even if the
    // shell cannot reach it. The native and file walkers report different traversal notes.
    const restricted = await tool.execute(args, {
      ...granted,
      exec: async () => {
        throw new Error('external read grants cannot be passed to a process')
      },
    })
    expect(restricted.isError).toBeUndefined()
    const rows = (result: typeof permitted) =>
      textOf(result)
        .split('\n')
        .filter((line) => !line.startsWith('['))
    expect(rows(restricted)).toEqual(rows(permitted))
    expect.soft(permitted.isError).toBeUndefined()
    expect
      .soft(rows(permitted).join('\n'))
      .toBe(
        tool.name === 'grep'
          ? 'external.ts:1:external match\nnested/second.ts:1:external match'
          : tool.name === 'find'
            ? 'external.ts\nnested/second.ts'
            : 'external.ts\nnested/',
      )
    for (const selected of [ctx, { ...ctx, session: { ...ctx.session, fullAccess: false } }]) {
      const denied = await tool.execute(args, selected)
      expect.soft(denied.isError).toBe(true)
      expect.soft(textOf(denied)).toContain('outside the workspace')
      expect.soft(denied.details).toMatchObject({ code: 'FS_OUTSIDE_WORKSPACE' })
      expect.soft(textOf(denied)).toContain('完全权限')
      expect.soft(textOf(denied)).toContain('选择目标目录作为工作区')
    }
  })
})

describe('ls', () => {
  it('marks each entry kind, so a symlink is not shown as an ordinary file', async () => {
    const ctx = ctxOf({
      files: { 'src/a.ts': '', 'top.txt': '' },
      entries: {
        '/work/proj': [
          { name: 'link', kind: 'symlink' },
          { name: 'pipe', kind: 'other' },
        ],
      },
    })
    const r = await lsTool.execute({ path: '/work/proj' }, ctx)
    expect(textOf(r).split('\n')).toEqual(['link@', 'pipe?', 'src/', 'top.txt'])
  })

  it('lists the working directory when no path is given', async () => {
    // The default is the path every bare `ls` call takes, and every other case here names a path.
    const ctx = ctxOf({ cwd: '/elsewhere', files: { '/elsewhere/only.txt': '' } })
    const r = await lsTool.execute({}, ctx)
    expect(textOf(r)).toBe('only.txt')
  })

  it('says how many entries it did not show', async () => {
    const ctx = ctxOf({
      files: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, ''])),
    })
    const r = await lsTool.execute({ limit: 2 }, ctx)
    expect(textOf(r).split('\n')).toEqual(['f0.txt', 'f1.txt', '[3 more; increase limit or narrow path]'])
  })

  it('shows at most 500 entries when no limit is given', async () => {
    // The default is the ceiling every bare `ls` call runs into, and the case above names a limit.
    const ctx = ctxOf({
      files: Object.fromEntries(
        Array.from({ length: 501 }, (_, i) => [`f${String(i).padStart(3, '0')}.txt`, '']),
      ),
    })
    const r = await lsTool.execute({}, ctx)
    const lines = textOf(r).split('\n')
    expect(lines.filter((l) => l.endsWith('.txt'))).toHaveLength(500)
    expect(lines.at(-1)).toBe('[1 more; increase limit or narrow path]')
  })

  it('says a directory is empty rather than answering with nothing at all', async () => {
    const ctx = ctxOf({ files: { 'a/keep.txt': '' } })
    const r = await lsTool.execute({ path: 'nothing-here' }, ctx)
    expect(textOf(r)).toBe('(no entries)')
    expect(r.isError).toBeUndefined()
  })

  it.each([false, true])('searches the provider view of memory with full access %s', async (fullAccess) => {
    const root = '/private/memory/workspace'
    const file = `${root}/MEMORY.md`
    const ctx = ctxOf({ files: { [file]: 'visible match' } })
    const selected: ToolContext = {
      ...ctx,
      session: { ...ctx.session, fullAccess },
      fs: { ...ctx.fs, [Symbol.for('agnes.fs.memoryRoot')]: root, maySearch: () => false },
      exec: async (argv) => ({
        code: 0,
        truncated: false,
        stderr: '',
        stdout: argv.includes('--files')
          ? `${file}\0`
          : JSON.stringify({
              type: 'match',
              data: { path: { text: file }, lines: { text: 'hidden match' }, line_number: 1 },
            }),
      }),
    }
    const grep = TOOLS_SEARCH.find((tool) => tool.name === 'grep')!
    for (const path of [root, file]) {
      const result = await grep.execute({ path, pattern: 'match' }, selected)
      expect(textOf(result)).toContain('MEMORY.md:1:visible match')
      expect(textOf(result)).not.toContain('hidden match')
    }
    if (fullAccess) {
      const broad = await grep.execute(
        { path: '/private', pattern: 'match' },
        {
          ...selected,
          fs: { ...selected.fs, maySearch: (path) => !path.startsWith(root) },
        },
      )
      expect(textOf(broad)).not.toContain('hidden match')
      expect(textOf(broad)).toContain('denied by policy')
      const denied = await lsTool.execute({ path: '/private/locked' }, selected)
      expect(denied.details).toMatchObject({ code: 'E_FS_DENIED' })
      expect(textOf(denied)).not.toContain('完全权限')
    }
  })
  it.each([false, true])('refuses and hides denied entries with full access %s', async (fullAccess) => {
    const ctx = ctxOf({ files: { 'secrets/key.txt': '', 'src/a.ts': '', 'sessions.db': '' } })
    const selected = { ...ctx, session: { ...ctx.session, fullAccess } }
    const denied = await lsTool.execute({ path: 'secrets' }, selected)
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('denied by policy')
    expect(textOf(denied)).not.toContain('完全权限')
    const root = await lsTool.execute({}, selected)
    expect(textOf(root).split('\n')[0]).toBe('src/')
    expect(textOf(root)).not.toContain('secrets')
    expect(textOf(root)).not.toContain('sessions.db')
    expect(textOf(root)).toContain('2 entries not listed')
    const business = { ...selected, fs: { ...ctx.fs, maySearch: (p: string) => !p.endsWith('/sessions.db') } }
    expect(textOf(await lsTool.execute({}, business))).toContain('secrets/')
    expect(textOf(await lsTool.execute({}, business))).not.toContain('sessions.db')
    expect(textOf(await findTool.execute({ pattern: '**' }, business))).toContain('secrets/key.txt')
  })

  it('reports a listing failure rather than throwing', async () => {
    const ctx = ctxOf({
      files: { 'a.txt': '' },
      listErrors: { locked: { code: 'EACCES', message: 'EACCES: permission denied' } },
    })
    const r = await lsTool.execute({ path: 'locked' }, ctx)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('ls failed')
    expect(textOf(r)).toContain('accessible path')
    expect(r.details).toMatchObject({ code: 'EACCES' })
    expect(textOf(r)).toContain('EACCES')
  })
})

describe('grep in an artifact the output guard stored', () => {
  const store = async (ctx: FakeToolContext, text: string | Uint8Array): Promise<string> =>
    spillLocator(
      await ctx.artifacts.put(typeof text === 'string' ? new TextEncoder().encode(text) : text, {
        mime: 'text/plain',
      }),
    )

  it('uses the same regex dialect for workspace and artifact searches', async () => {
    const ctx = ctxOf({ files: { 'code.txt': 'foobar foo(?=bar)' } })
    const artifact = await store(ctx, 'foobar foo(?=bar)')
    const list = ctx.exec
    ctx.exec = async (argv, opts) => {
      if (!argv.includes('--json')) return list(argv, opts)
      expect(argv).toContain('--fixed-strings')
      const row = {
        type: 'match',
        data: { path: { text: argv.at(-1) }, lines: { text: 'foobar foo(?=bar)' }, line_number: 1 },
      }
      return { code: 0, stderr: '', truncated: false, stdout: JSON.stringify(row) }
    }
    const primary = TOOLS_SEARCH.find((tool) => tool.name === 'grep')!
    for (const path of ['code.txt', artifact]) {
      for (const pattern of ['foo(?=bar)', String.raw`(o)\1`]) {
        const result = await primary.execute({ pattern, path }, ctx)
        expect(result).toMatchObject({ isError: true, details: { code: 'FS_UNSUPPORTED_PATTERN' } })
      }
      expect(
        textOf(await primary.execute({ pattern: 'foo(?=bar)', fixedStrings: true, path }, ctx)),
      ).toContain('foo(?=bar)')
    }
  })

  it('reports line numbers that are the offsets read pages by, with context and a limit', async () => {
    const ctx = ctxOf()
    const wrapped = `${'a'.repeat(5000)}NEEDLE${'b'.repeat(500)}`
    const lines = Array.from({ length: 133 }, (_, i) => `line ${i + 1} ${'x'.repeat(70)}`)
    const path = await store(ctx, [...lines, wrapped, 'HIT 1', 'HIT 2'].join('\n'))
    for (const [pattern, shows] of [
      ['line 100 ', 'line 100 '],
      ['NEEDLE', 'NEEDLE'],
    ] as const) {
      const found = textOf(await grepTool.execute({ pattern, path }, ctx))
      const n = Number(/^artifact:\/\/[0-9a-f]{12}:(\d+):/.exec(found)?.[1])
      // A long line is reported where it begins; the match is in the rows that follow it.
      expect(textOf(await readTool.execute({ path, offset: n, limit: 4 }, ctx))).toContain(shows)
    }
    expect(
      textOf(await grepTool.execute({ pattern: 'HIT 1', path: path.replace('artifact:', 'ARTIFACT:') }, ctx)),
    ).toContain('HIT 1')
    const limited = textOf(
      await grepTool.execute({ pattern: 'HIT', context: 1, limit: 1, glob: '*.ts', path }, ctx),
    )
    expect(limited).toMatch(/-\d+-.*\n.*:\d+:HIT 1\n.*-\d+-HIT 2\n\[limit 1 reached/)
    expect(textOf(await grepTool.execute({ pattern: 'ZZZ', path }, ctx))).toBe('no matches')
  })

  it('finds a match that straddles a fold, and says when only part of a large output was searched', async () => {
    const ctx = ctxOf()
    // The fold falls inside NEEDLE. Lines are searched whole and reported at the row where they begin.
    const folded = await store(ctx, `x\n${'a'.repeat(2046)}NEEDLE${'b'.repeat(10)}`)
    expect(textOf(await grepTool.execute({ pattern: 'NEEDLE', literal: true, path: folded }, ctx))).toMatch(
      /:2:a+/,
    )
    expect(textOf(await readTool.execute({ path: folded, offset: 2, limit: 1 }, ctx))).toMatch(/^2\ta+/)
    // Past the byte ceiling nothing was searched, and a bare "no matches" would claim otherwise.
    const large = await store(ctx, `${'a\n'.repeat(MAX_READ_BYTES / 2 + 10)}NEEDLE\n`)
    expect(textOf(await grepTool.execute({ pattern: 'NEEDLE', path: large }, ctx))).toContain(
      `only the first ${MAX_READ_BYTES} bytes`,
    )
  })

  it.each([
    ['malformed', 'artifact://abc', 0],
    ['not stored', `artifact://${'a'.repeat(64)}?size=3`, 1],
  ])('refuses a locator that is %s', async (_why, path, asked) => {
    const ctx = ctxOf()
    const r = await grepTool.execute({ pattern: 'x', path }, ctx)
    expect(r.isError).toBe(true)
    expect(ctx.calls.artifactGets).toHaveLength(asked)
  })

  it('does not search binary content', async () => {
    const ctx = ctxOf()
    const r = await grepTool.execute(
      { pattern: 'foo', path: await store(ctx, new Uint8Array([102, 0, 111])) },
      ctx,
    )
    expect(r.isError).toBe(true)
  })
})

describe('explicit file and failed searches', () => {
  it.each([grepTool, findTool])(
    '$name handles a named Unicode file and reports a missing path as a failure',
    async (tool) => {
      const ctx = ctxOf({ files: { '空 格.txt': 'hit' } })
      const result =
        tool.name === 'grep'
          ? await grepTool.execute({ path: '空 格.txt', pattern: 'hit', glob: '*.ts' }, ctx)
          : await findTool.execute({ path: '空 格.txt', pattern: '*.txt' }, ctx)
      expect(result.isError).not.toBe(true)
      expect(textOf(result)).toContain(tool.name === 'grep' ? '空 格.txt:1:hit' : '空 格.txt')
      const missing = await tool.execute({ path: 'missing', pattern: 'hit' }, ctx)
      expect(missing.isError).toBe(true)
      expect(textOf(missing)).toContain('ENOENT')
    },
  )
  it('names unreadable paths with bounded reason codes and distinguishes total refusal from no matches', async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`locked-${i}.txt`, 'hit']))
    const ctx = ctxOf({
      files,
      readErrors: Object.fromEntries(Object.keys(files).map((path) => [path, { code: 'EACCES' }])),
    })
    const result = await grepTool.execute({ pattern: 'hit' }, ctx)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('nothing could be searched')
    expect(textOf(result)).toContain('12 path(s) could not be read')
    expect(textOf(result).match(/: EACCES/g)).toHaveLength(10)
    expect(
      (await grepTool.execute({ pattern: 'absent' }, ctxOf({ files: { 'ok.txt': 'hit' } }))).isError,
    ).not.toBe(true)
  })
})

it('uses filesystem search when execution is unavailable and keeps its denied-path checks', async () => {
  const ctx = ctxOf({ files: { 'src/a.ts': 'hit', 'secrets/key.txt': 'hit' } })
  ctx.exec = async () => {
    throw Object.assign(new Error('no process backend'), { code: 'SANDBOX_UNAVAILABLE' })
  }
  const grep = TOOLS_SEARCH.find((tool) => tool.name === 'grep')!
  expect(textOf(await grep.execute({ pattern: 'hit' }, ctx))).toContain('src/a.ts:1:hit')
  expect(textOf(await findTool.execute({ pattern: '**/*.ts' }, ctx)).split('\n')).toContain('src/a.ts')
  expect((await grep.execute({ pattern: 'hit', path: 'secrets' }, ctx)).isError).toBe(true)
})

it.each([
  { code: 1, rows: [{ type: 'end', data: { binary_offset: 2 } }], stderr: '', note: 'binary file(s)' },
  {
    code: 2,
    rows: [{ type: 'summary', data: {} }],
    stderr: 'a.txt: permission denied',
    note: 'permission denied',
  },
])('reports unsearchable primary-ripgrep output with code $code', async ({ code, rows, stderr, note }) => {
  const ctx = ctxOf({ files: { 'a.txt': 'hit' } })
  ctx.exec = async () => ({
    code,
    stdout: rows.map((row) => JSON.stringify(row)).join('\n'),
    stderr,
    truncated: false,
  })
  const grep = TOOLS_SEARCH.find((tool) => tool.name === 'grep')
  if (!grep) throw new Error('missing registered grep')
  const result = await grep.execute({ path: 'a.txt', pattern: 'hit', glob: '*.ts' }, ctx)
  expect(result.isError).toBe(true)
  expect(textOf(result)).toContain('nothing could be searched')
  expect(textOf(result)).toContain(note)
})

it('searches a directly named file symlink through the filesystem fence without applying glob', async () => {
  const ctx = ctxOf({ files: { 'target.txt': 'hit' } })
  const fs = ctx.fs
  const target = (path: string) => path.replace(/link\.txt$/, 'target.txt')
  const selected = {
    ...ctx,
    fs: {
      ...fs,
      stat: async (path: string) =>
        path.endsWith('link.txt') ? { kind: 'symlink' as const, size: 0, mtimeMs: 0 } : fs.stat(path),
      read: (path: string, options?: { offset?: number; limit?: number }) => fs.read(target(path), options),
    },
  }
  const result = await grepTool.execute({ path: 'link.txt', pattern: 'hit', glob: '*.ts' }, selected)
  expect(result.isError).not.toBe(true)
  expect(textOf(result)).toBe('link.txt:1:hit')
})

describe('primary ripgrep over a large or partly unreadable tree', () => {
  const registeredGrep = () => {
    const grep = TOOLS_SEARCH.find((tool) => tool.name === 'grep')
    if (!grep) throw new Error('missing registered grep')
    return grep
  }
  const match = (ctx: ToolContext, file: string) =>
    JSON.stringify({
      type: 'match',
      data: { path: { text: `${ctx.cwd}/${file}` }, lines: { text: 'hit\n' }, line_number: 1 },
    })

  it('searches what it could list when a directory in the tree is unreadable', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'hit', 'b.txt': 'hit' } })
    ctx.exec = async (argv) =>
      argv.includes('--json')
        ? { code: 0, stdout: match(ctx, 'a.txt'), stderr: '', truncated: false }
        : {
            code: 2,
            stdout: 'a.txt\0b.txt\0',
            stderr: 'rg: ./Library: Permission denied (os error 13)',
            truncated: false,
          }
    const found = await findTool.execute({ pattern: '*.txt' }, ctx)
    expect(found.isError).toBeUndefined()
    expect(textOf(found).split('\n').slice(0, 2)).toEqual(['a.txt', 'b.txt'])
    expect(textOf(found)).toContain('[listing incomplete: rg: ./Library: Permission denied')
    const grep = await registeredGrep().execute({ pattern: 'hit' }, ctx)
    expect(grep.isError).toBeUndefined()
    expect(textOf(grep).split('\n')[0]).toBe('a.txt:1:hit')
    expect(textOf(grep)).toContain('Permission denied')
  })

  it('still fails when nothing could be listed at all', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'hit' } })
    ctx.exec = async () => ({ code: 2, stdout: '', stderr: 'rg: .: Permission denied', truncated: false })
    const found = await findTool.execute({ pattern: '*.txt' }, ctx)
    expect(found.isError).toBe(true)
    expect(textOf(found)).toContain('find failed')
  })

  it('bounds the listing in time and depth, and keeps the complete paths a cut listing printed', async () => {
    const ctx = ctxOf({ files: { 'a.txt': '', 'b.txt': '' } })
    const asked: { argv: string[]; timeoutMs?: number }[] = []
    ctx.exec = async (argv, opts) => {
      asked.push({ argv, ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }) })
      return { code: -1, stdout: 'a.txt\0b.t', stderr: '', truncated: false, timedOut: true }
    }
    const found = await findTool.execute({ pattern: '*' }, ctx)
    expect(found.isError).toBeUndefined()
    expect(textOf(found).split('\n')[0]).toBe('a.txt')
    expect(textOf(found)).not.toContain('b.t\n')
    expect(textOf(found)).toContain('[file listing stopped after 30 s; search is partial; narrow path]')
    expect(asked[0]?.timeoutMs).toBe(30_000)
    expect(asked[0]?.argv.join(' ')).toContain('--max-depth 32')
  })

  it('says when the depth or count limit was reached', async () => {
    const deep = `${Array.from({ length: 31 }, (_, i) => `d${i}`).join('/')}/deep.txt`
    const ctx = ctxOf({ files: { [deep]: '' } })
    ctx.exec = async () => ({ code: 0, stdout: `${deep}\0`, stderr: '', truncated: false })
    expect(textOf(await findTool.execute({ pattern: '**' }, ctx))).toContain(
      '[directories more than 32 levels below the search root were not searched]',
    )
    const many = ctxOf()
    many.exec = async () => ({
      code: 0,
      stdout: `${Array.from({ length: 50_001 }, (_, i) => `f${i}.txt`).join('\0')}\0`,
      stderr: '',
      truncated: false,
    })
    many.fs.stat = async (path) => ({ kind: path === many.cwd ? 'dir' : 'file', size: 0, mtimeMs: 0 })
    const listed = textOf(await findTool.execute({ pattern: '*.txt', limit: 1 }, many))
    expect(listed).toContain('[file listing stopped at 50000 files; search is partial; narrow path]')
  })

  it('returns the matches found before grep ran out of time, instead of failing', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'hit' } })
    const listing = ctx.exec
    ctx.exec = async (argv, opts) =>
      argv.includes('--json')
        ? {
            code: -1,
            stdout: `${match(ctx, 'a.txt')}\n{"type":"mat`,
            stderr: '',
            truncated: false,
            timedOut: true,
          }
        : listing(argv, opts)
    const grep = await registeredGrep().execute({ pattern: 'hit' }, ctx)
    expect(grep.isError).toBeUndefined()
    expect(textOf(grep).split('\n')[0]).toBe('a.txt:1:hit')
    expect(textOf(grep)).toContain('[search stopped after 60 s with 1 of 1 file(s) not searched completely')
  })
})
