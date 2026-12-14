import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { ToolRegistry } from '@agnes/core'
import { actor, fakeProvider, openSession, textTurn, toolTurn } from '@agnes/core/testkit'
import { checkToolDef, type ToolResult } from '@agnes/extension-api'
import { Value } from '@sinclair/typebox/value'
import { describe, expect, it, vi } from 'vitest'
import { type FakeToolContextOpts, fakeToolContext } from '../../../testkit/tool-context.js'
import { LspSessions } from '../../lsp/src/registry.js'
import { fileChangeReceipt } from '../src/file-change.js'
import { withFileLock } from '../src/guards/mutation-queue.js'
import { MAX_OBSERVED_ENTRIES } from '../src/guards/observed.js'
import { TOOLS_CORE } from '../src/index.js'
import { createEditTool, editTool } from '../src/tools/edit.js'
import { MAX_READ_BYTES, readTool } from '../src/tools/read.js'
import { createShellTool } from '../src/tools/shell.js'
import { createWriteTool, writeTool } from '../src/tools/write.js'

// What a session has seen of a file is kept per session key for the life of the process, so every
// context a test builds is a session of its own unless the test says otherwise. Contexts built
// with one key are one session: that is what the kernel does with the calls of one conversation.
let sessions = 0
function ctxOf(opts: FakeToolContextOpts = {}) {
  return fakeToolContext({ sessionKey: `test-session-${sessions++}`, ...opts })
}

async function observedCtxOf(opts: FakeToolContextOpts = {}) {
  const ctx = ctxOf(opts)
  for (const path of ctx.mem.files.keys()) await readTool.execute({ path }, ctx)
  return ctx
}

const dec = new TextDecoder()
function textOf(r: ToolResult): string {
  const first = r.content[0]
  return first?.type === 'text' ? first.text : JSON.stringify(first)
}

describe('edit feedback', () => {
  it('shows the model one static description and the documented parameters', () => {
    expect(createEditTool().description).toBe(editTool.description)
    expect(editTool.description).toContain('Nothing is written unless every edit applies.')
    expect(Value.Check(editTool.parameters, { path: 'a', edits: [{ old_text: 'a', new_text: '' }] })).toBe(
      true,
    )
    for (const other of [
      { path: 'a', old_string: 'a', new_string: 'b' },
      { path: 'a', edits: [{ oldText: 'a', newText: 'b' }] },
      { path: 'a', edits: [{ old_text: 'a' }] },
      { path: 'a', edits: [] },
    ])
      expect(Value.Check(editTool.parameters, other)).toBe(false)
  })
  it.each([
    ['not_found', 1, false],
    ['not_found', 1, true],
    ['ambiguous', 1, true],
  ] as const)('reports %s at index %s without writing', async (category, index, observed) => {
    const opts = { files: { 'a.txt': 'first\nduplicate\nduplicate\n' } }
    const ctx = observed ? await observedCtxOf(opts) : ctxOf(opts)
    const before = ctx.mem.files.get('/work/proj/a.txt')?.slice()
    const result = await editTool.execute(
      {
        path: 'a.txt',
        edits: [
          { old_text: 'first', new_text: 'changed' },
          { old_text: category === 'ambiguous' ? 'duplicate' : 'missing', new_text: 'replacement' },
        ],
      },
      ctx,
    )
    expect(result.isError).toBe(true)
    expect(result.structured).toMatchObject({ category, index, written: false, hint: expect.any(String) })
    // The message says what to do next; the same facts as JSON are not sent to the model as well.
    expect(result.content).toHaveLength(1)
    expect(textOf(result)).not.toContain('"category"')
    expect(ctx.mem.files.get('/work/proj/a.txt')).toEqual(before)
  })
  it.each(['E_FS_DENIED', 'EIO'])(
    'reports a %s write failure without inventing write certainty',
    async (code) => {
      const ctx = await observedCtxOf({
        files: { 'a.txt': 'first' },
        writeErrors: { 'a.txt': { code, message: 'private backend details' } },
      })
      const pending = editTool.execute(
        { path: 'a.txt', edits: [{ old_text: 'first', new_text: 'changed' }] },
        ctx,
      )
      if (code === 'EIO') {
        await expect(pending).rejects.toThrow('EIO')
        const error = await pending.catch((error: Error) => error)
        expect(error).toBeInstanceOf(Error)
        const message = (error as Error).message
        expect(message).toContain('may have written partial content')
        expect(message).not.toContain('private backend details')
        return
      }
      const result = await pending
      expect(result.isError).toBe(true)
      expect(result.structured).toMatchObject({
        category: 'write_failed',
        index: null,
        written: code === 'E_FS_DENIED' ? false : 'unknown',
        hint: expect.stringContaining('read'),
      })
      expect(JSON.stringify(result)).not.toContain('private backend details')
    },
  )
})

describe('write', () => {
  it('has a complete definition', () => {
    expect(checkToolDef(writeTool)).toEqual({ ok: true })
    expect(writeTool.meta).toMatchObject({
      isDestructive: true,
      replay: 'idempotent',
      requiresApproval: 'destructive',
    })
  })

  it('creates a file and says so, with the byte count in details', async () => {
    const ctx = await observedCtxOf()
    const r = await writeTool.execute({ path: 'n.txt', content: 'héllo' }, ctx)
    expect(dec.decode(ctx.mem.files.get('/work/proj/n.txt'))).toBe('héllo')
    expect(textOf(r)).toBe('created n.txt (5 chars)')
    // Bytes, not characters: the UI and the slots read `details`, and a two-byte character makes
    // the two numbers differ, which is the only way to tell which one was recorded.
    expect(r.details).toEqual({ path: 'n.txt', bytes: 6 })
  })

  it.each(['', 'x'.repeat(10)])('overwrites existing content %j and says overwrote', async (old) => {
    const ctx = await observedCtxOf({ files: { 'a.txt': old } })
    const r = await writeTool.execute({ path: 'a.txt', content: 'y'.repeat(10) }, ctx)
    expect(textOf(r)).toBe(`overwrote a.txt (10 chars, was ${old.length})`)
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.txt'))).toBe('y'.repeat(10))
  })

  it.each([
    ['// ... existing code ...', 2],
    ['# rest of the file unchanged', 2],
    ['/* remaining methods omitted */', 2],
  ])('refuses placeholder line %j, names it and leaves the file alone', async (placeholder, line) => {
    const ctx = await observedCtxOf({ files: { 'big.ts': 'x'.repeat(100) } })
    const r = await writeTool.execute({ path: 'big.ts', content: `start()\n${placeholder}\nend()\n` }, ctx)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain(`line ${line} is a placeholder`)
    expect(textOf(r)).toContain(placeholder)
    expect(textOf(r)).toContain('Write the complete content')
    expect(r.details).toMatchObject({ code: 'FS_TRUNCATION_GUARD' })
    expect(dec.decode(ctx.mem.files.get('/work/proj/big.ts'))).toBe('x'.repeat(100))
    expect((await writeTool.execute({ path: 'new.ts', content: placeholder }, ctx)).isError).toBe(true)
  })

  it('writes a much shorter or unbalanced rewrite and reports the previous size instead of refusing', async () => {
    const original = `function a() {\n${'  keep()\n'.repeat(200)}}\n`
    const ctx = await observedCtxOf({ files: { 'a.js': original } })
    const r = await writeTool.execute({ path: 'a.js', content: 'function a() {\n' }, ctx)
    expect(textOf(r)).toBe('overwrote a.js (15 chars, was 1,817)')
    expect(textOf(await writeTool.execute({ path: 'a.js', content: '' }, ctx))).toBe(
      'overwrote a.js (0 chars, was 15)',
    )
  })

  // The shape of the run that found this: resolving a merge conflict legitimately left the file at
  // about a third of its size, and the refusal offered no way to say that was the intent.
  const conflicted = `intro\n<<<<<<< HEAD\n${'ours line\n'.repeat(20)}=======\n${'theirs line\n'.repeat(8)}>>>>>>> branch\n`
  const resolved = `intro\n${'theirs line\n'.repeat(8)}`

  it('accepts a complete merge resolution even when it removes most of the file', async () => {
    const ctx = await observedCtxOf({ files: { 'about.md': conflicted } })
    const r = await writeTool.execute({ path: 'about.md', content: resolved }, ctx)
    expect(r.isError).toBeUndefined()
    expect(textOf(r)).toBe(`overwrote about.md (${resolved.length} chars, was ${conflicted.length})`)
    expect(dec.decode(ctx.mem.files.get('/work/proj/about.md'))).toBe(resolved)
  })

  it.each([
    ['EACCES', 'EACCES: permission denied'],
    ['E_FS_DENIED', 'E_FS_DENIED: /locked.ts is outside every allow rule'],
  ])(
    'reports %s before writing and does not mistake an unreadable file for a new one',
    async (code, message) => {
      // Only "the file is not there" may be read as a new file. A permission error, a directory, or
      // a sandbox refusal arriving as "no previous content" would switch the read-first check off on
      // exactly the reads that failed for a reason, and the overwrite would go ahead unchecked. This
      // is a branch a memory filesystem never produces on its own, which is why it needs a fixture.
      const ctx = await observedCtxOf({
        files: { 'locked.ts': 'x'.repeat(100) },
        readErrors: { 'locked.ts': { code, message } },
      })
      const result = await writeTool.execute({ path: 'locked.ts', content: 'y' }, ctx)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('write before writing failed')
      expect(textOf(result)).toContain('choose an')
      expect(result.details).toMatchObject({ code })
      expect(dec.decode(ctx.mem.files.get('/work/proj/locked.ts'))).toBe('x'.repeat(100))
    },
  )
})

describe('a file that is readable but not writable', () => {
  const message = 'E_FS_DENIED: /work/proj/state.yaml is denied by policy'
  const locked = () =>
    observedCtxOf({
      files: { 'state.yaml': 'name: a\n' },
      writeErrors: { 'state.yaml': { code: 'E_FS_DENIED', message } },
    })

  it('write names the refusal and leaves the file alone', async () => {
    const ctx = await locked()
    const result = await writeTool.execute({ path: 'state.yaml', content: 'name: b\n' }, ctx)
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('denied by file policy')
    expect(result.details).toMatchObject({ code: 'E_FS_DENIED' })
    expect(dec.decode(ctx.mem.files.get('/work/proj/state.yaml'))).toBe('name: a\n')
  })

  it.each(['EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOTDIR', 'EBUSY', 'ENOSPC', 'EDQUOT'])(
    'reports an attested open failure (%s)',
    async (code) => {
      const ctx = await locked()
      const failWrite = async () => {
        throw Object.assign(new Error('EACCES in path'), { code, name: 'ToolPreEffectRefusal' })
      }
      ctx.fs.write = failWrite
      ctx.fs.writeVersioned = failWrite as never
      const results = [
        await writeTool.execute({ path: 'state.yaml', content: 'name: b' }, ctx),
        await editTool.execute(
          { path: 'state.yaml', edits: [{ old_text: 'name: a', new_text: 'name: b' }] },
          ctx,
        ),
      ]
      for (const result of results)
        expect(result).toMatchObject({
          isError: true,
          details: { code: 'FS_OS_WRITE_FAILED', errno: code, path: 'state.yaml' },
        })
    },
  )

  it('preserves the original create name for legacy conditional writers', async () => {
    const base = ctxOf()
    const named: string[] = []
    const ctx = {
      ...base,
      fs: {
        ...base.fs,
        resolveResource: async () => '/workspace/target',
        async writeVersioned(path: string, _bytes: Uint8Array, _expected: string | null) {
          named.push(path)
          if (path === 'link') throw Object.assign(new Error('Final link'), { code: 'FS_STALE_VERSION' })
          return 'created'
        },
      },
    }
    const result = await writeTool.execute({ path: 'link', content: 'fixture' }, ctx)
    expect(named).toEqual(['link'])
    expect(result).toMatchObject({ isError: true, details: { code: 'FS_STALE_VERSION' } })
  })

  it('edit names the refusal and leaves the file alone', async () => {
    const ctx = await locked()
    const result = await editTool.execute(
      { path: 'state.yaml', edits: [{ old_text: 'name: a', new_text: 'name: b' }] },
      ctx,
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('denied by file policy')
    expect(result.details).toMatchObject({ code: 'E_FS_DENIED' })
    expect(dec.decode(ctx.mem.files.get('/work/proj/state.yaml'))).toBe('name: a\n')
  })

  it.each(['EIO', 'E_FS_DENIED', 'ENOSPC', 'EDQUOT', 'EACCES'])(
    'propagates an unattested %s from the writer',
    async (code) => {
      const ctx = await observedCtxOf({
        files: { 'state.yaml': 'name: a\n' },
        writeErrors: { 'state.yaml': { code, message: code, unattested: true } },
      })
      await expect(
        writeTool.execute({ path: 'state.yaml', content: 'name: b\n' }, ctx),
      ).rejects.toMatchObject({
        code,
      })
      await expect(
        editTool.execute({ path: 'state.yaml', edits: [{ old_text: 'name: a', new_text: 'name: b' }] }, ctx),
      ).rejects.toMatchObject({ code, message: expect.stringContaining('may have written partial content') })
    },
  )
})

describe('edit', () => {
  it.each([
    ['head\n\tvalue = 1  \nend', '    value = 1', '    value = 2', 'head\n\tvalue = 2\nend'],
    ['head\nvalue = 1\r\nend', 'value = 1\nend', 'a\nb', 'head\na\r\nb'],
    ['head\nvalue = 1\nend', 'value = 1\r\nend', 'a\r\nb', 'head\na\nb'],
    ['\tif x:\n\t\tf(x)  \n', '  if x:\n    f(x)', 'if y:\n  g(y)', 'if y:\n\tg(y)\n'],
    [
      'head\n\tif x:\r\n\t\tf(x)  \r\nend',
      '  if x:\n    f(x)\n',
      '  if x:\n    g(x)\n',
      'head\n\tif x:\r\n\t\tg(x)\r\nend',
    ],
    [
      'head  target suffix\n  target   \nend',
      '     target',
      '     changed',
      'head  target suffix\n  changed\nend',
    ],
  ])(
    'applies a unique whole-line edit with the target indentation and endings',
    async (original, old_text, new_text, expected) => {
      const ctx = ctxOf({ files: { 'a.ts': original } })
      const args = { path: 'a.ts', edits: [{ old_text, new_text }] }
      expect(Value.Check(editTool.parameters, args)).toBe(true)
      expect((await editTool.execute(args, ctx)).isError).toBeUndefined()
      expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(expected)
    },
  )

  it.each(['\n', '\r\n'])('maps block and outdented replacement lines with %j endings', async (eol) => {
    const original = ['if enabled:', '    if current:', '        work()', '    after()', ''].join(eol)
    const ctx = ctxOf({ files: { 'a.py': original } })
    const oldText = '  if current:\n    work()\n'
    const edit = (newText: string) =>
      editTool.execute({ path: 'a.py', edits: [{ old_text: oldText, new_text: newText }] }, ctx)
    expect((await edit(oldText + ' report()\n')).isError).toBe(true)
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.py'))).toBe(original)
    expect((await edit(oldText + '    audit()\nreport()\nif enabled:\n')).isError).toBeFalsy()
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.py'))).toBe(
      [
        'if enabled:',
        '    if current:',
        '        work()',
        '        audit()',
        'report()',
        'if enabled:',
        '    after()',
        '',
      ].join(eol),
    )
  })

  it('rejects an ambiguous normalized match without committing the batch', async () => {
    const original = '\tvalue  \n  value\nend'
    const ctx = ctxOf({ files: { 'a.ts': original } })
    const args = { path: 'a.ts', edits: [{ old_text: '    value', new_text: '' }] }
    expect((await editTool.execute(args, ctx)).details).toMatchObject({ code: 'FS_AMBIGUOUS_EDIT' })
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(original)
    expect(
      (await editTool.execute({ path: 'a.ts', edits: [{ old_text: 'end', new_text: '' }] }, ctx)).isError,
    ).toBeUndefined()
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(original.slice(0, -3))
  })

  it('keeps an external change made between matching and write admission', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'one\ntwo\n' } })
    const write = ctx.fs.writeVersioned!.bind(ctx.fs)
    ctx.fs.writeVersioned = (path, bytes, expected) => {
      put(ctx, 'one\nexternal\n')
      return write(path, bytes, expected)
    }
    const result = await editTool.execute(
      { path: 'shared.txt', edits: [{ old_text: 'one', new_text: 'ONE' }] },
      ctx,
    )
    expect(result.details).toMatchObject({ code: 'FS_STALE_VERSION', written: false })
    expect(onDisk(ctx)).toBe('one\nexternal\n')
  })
  it('has a complete definition', () => {
    expect(checkToolDef(editTool)).toEqual({ ok: true })
    expect(editTool.meta).toMatchObject({
      isDestructive: true,
      replay: 'idempotent',
      requiresApproval: 'destructive',
    })
  })

  it('applies unique edits in order and reports the line delta', async () => {
    const ctx = await observedCtxOf({ files: { 'a.ts': 'const a = 1\nconst b = 2\n' } })
    const r = await editTool.execute(
      {
        path: 'a.ts',
        edits: [
          { old_text: 'a = 1', new_text: 'a = 10' },
          { old_text: 'b = 2', new_text: 'b = 20\nconst c = 30' },
        ],
      },
      ctx,
    )
    expect(r.isError).toBeUndefined()
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(
      'const a = 10\nconst b = 20\nconst c = 30\n',
    )
    expect(textOf(r)).toBe('applied 2 edits to a.ts (+1 lines)')
    expect(r.details).toEqual({ path: 'a.ts', bytes: 39 })
  })

  it.each([
    ['x x', 'x'],
    ['aaa', 'aa'],
  ])('rejects missing or ambiguous old_text in %j without writing', async (original, oldText) => {
    const ctx = await observedCtxOf({ files: { 'a.ts': original } })
    const missing = await editTool.execute({ path: 'a.ts', edits: [{ old_text: 'zzz', new_text: '' }] }, ctx)
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toContain('not found')
    const ambiguous = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: oldText, new_text: 'y' }] },
      ctx,
    )
    expect(ambiguous.isError).toBe(true)
    expect(textOf(ambiguous)).toContain('old_text matches 2 locations, starting at lines 1, 1')
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(original)
  })

  it.each([
    ['header\nname = "cafe\u0301"\nfooter', 'name = "café"', 'quote/unicode-normalisation', '2:'],
    ['header\nfirst = 1\nlast = 3', 'first = 1\nlast = 2', 'surrounding lines', '2: "first = 1"'],
    [
      String.raw`const suffix = new RegExp("\\.ts$")`,
      String.raw`const suffix = new RegExp("\.ts$")`,
      'surrounding lines',
      'Candidate at line 1:',
    ],
    [
      'same = 1\nwrong context\nsame = 1\nwanted context!\n',
      'same = 1\nwanted context?',
      'similar text',
      'Candidate at line 3:',
    ],
  ])('diagnoses mismatches without fuzzy replacement: %j', async (original, oldText, cause, excerpt) => {
    const ctx = await observedCtxOf({ files: { 'a.ts': original } })
    const result = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: oldText, new_text: 'changed' }] },
      ctx,
    )
    expect(result.details).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })
    expect(textOf(result)).toContain(cause)
    expect(textOf(result)).toContain(excerpt)
    expect(textOf(result)).toContain('No edits from this call were written')
    expect(textOf(result)).toContain('copy actual text exactly')
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(original)
  })

  it('names an earlier edit as the cause and rolls back the whole batch', async () => {
    const ctx = await observedCtxOf({ files: { 'a.ts': 'value = 1\nfooter' } })
    const result = await editTool.execute(
      {
        path: 'a.ts',
        edits: [
          { old_text: 'value = 1', new_text: 'value = 2' },
          { old_text: 'value = 1', new_text: 'value = 3' },
        ],
      },
      ctx,
    )
    expect(textOf(result)).toContain('already replaced by an earlier edit in this same call')
    expect(textOf(result)).toContain('resend the whole batch')
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe('value = 1\nfooter')
  })

  it('diagnoses a stale read without blocking exact edits to another region', async () => {
    const ctx = await observedCtxOf({ files: { 'a.ts': 'value = 1\nfooter' } })
    ctx.mem.files.set('/work/proj/a.ts', new TextEncoder().encode('value = 2\nfooter'))
    const result = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: 'value = 1', new_text: 'value = 3' }] },
      ctx,
    )
    expect(textOf(result)).toContain('File changed since the session last read it')
    expect(textOf(result)).toContain('2')
    const exact = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: 'footer', new_text: 'FOOTER' }] },
      ctx,
    )
    expect(exact.isError).toBeUndefined()
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe('value = 2\nFOOTER')
  })

  it('reports capped 1-based start lines for ambiguous and overlapping matches', async () => {
    const ctx = await observedCtxOf({ files: { 'a.ts': 'header\nvalue\nvalue\n'.repeat(15) } })
    const result = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: 'value', new_text: 'x' }] },
      ctx,
    )
    expect(result.details).toMatchObject({ code: 'FS_AMBIGUOUS_EDIT' })
    expect(textOf(result)).toContain('starting at lines 2, 3, 5, 6')
    expect(textOf(result)).toContain('first 20 shown')
    expect(textOf(result)).toContain('Include more surrounding lines')
  })

  it('bounds candidate work and guards excerpts, including secrets before clipping and spill', async () => {
    const secret = `sk-${'s'.repeat(300)}`
    const ctx = await observedCtxOf({ files: { 'a.ts': `name = “value” ${secret}\n` }, outputMaxBytes: 200 })
    const result = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: 'name = “valve”', new_text: 'name = "next"' }] },
      ctx,
    )
    const all = JSON.stringify(result) + ctx.calls.artifacts.map((a) => dec.decode(a.bytes)).join('')
    expect(all).not.toContain('sk-ssss')
    expect(all).toContain('REDACTED')
    expect(result.content.some((b) => b.type === 'ref')).toBe(true)
    ctx.mem.files.set('/work/proj/a.ts', new TextEncoder().encode('value\n'.repeat(50000)))
    const big = await editTool.execute({ path: 'a.ts', edits: [{ old_text: 'missing', new_text: 'x' }] }, ctx)
    expect(JSON.stringify(big) + ctx.calls.artifacts.map((a) => dec.decode(a.bytes)).join('')).toContain(
      'Candidate scan skipped',
    )
  })

  it('strips read line-number prefixes from both texts when every old_text line carries one', async () => {
    const ctx = ctxOf({ files: { 'a.ts': 'alpha\nbeta\ngamma\n', 'tsv.txt': '1\tone\n2\ttwo\n' } })
    const numbered = await editTool.execute(
      {
        path: 'a.ts',
        edits: [{ old_text: '2\tbeta\n3\tgamma', new_text: '2\tBETA\n3\tgamma\n4\tdelta' }],
      },
      ctx,
    )
    expect(textOf(numbered)).toBe(
      'applied 1 edit to a.ts (+1 lines; matched after removing line-number prefixes)',
    )
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe('alpha\nBETA\ngamma\ndelta\n')
    // One line without a prefix means the text was not copied from numbered output.
    const mixed = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: '1\talpha\nBETA', new_text: 'x' }] },
      ctx,
    )
    expect(mixed.details).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })
    // Text that really starts with a number and a tab matches exactly and keeps its prefix.
    const literal = await editTool.execute(
      { path: 'tsv.txt', edits: [{ old_text: '2\ttwo', new_text: '2\tTWO' }] },
      ctx,
    )
    expect(textOf(literal)).toBe('applied 1 edit to tsv.txt (+0 lines)')
    expect(dec.decode(ctx.mem.files.get('/work/proj/tsv.txt'))).toBe('1\tone\n2\tTWO\n')
  })

  it('matches across quote, dash and space variants and changes nothing outside the replaced region', async () => {
    const original = 'say(“hi”) – ‘bye’\nlabel = “a\u00a0b” — c\nsay(“hi”) – end\n'
    const ctx = ctxOf({ files: { 'a.md': original } })
    const r = await editTool.execute(
      { path: 'a.md', edits: [{ old_text: 'label = "a b" - c', new_text: 'label = "z"' }] },
      ctx,
    )
    expect(textOf(r)).toBe('applied 1 edit to a.md (+0 lines; matched after normalizing quotes)')
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.md'))).toBe(
      'say(“hi”) – ‘bye’\nlabel = "z"\nsay(“hi”) – end\n',
    )
  })

  it.each([
    ['line-number prefixes', 'x\nfoo\ny\nfoo\n', '2\tfoo'],
    ['normalized quotes', 'a = “x”\nb\na = ”x“\n', 'a = "x"'],
  ])('requires a unique match after %s too', async (_layer, original, old_text) => {
    const ctx = ctxOf({ files: { 'a.ts': original } })
    const r = await editTool.execute({ path: 'a.ts', edits: [{ old_text, new_text: 'changed' }] }, ctx)
    expect(r.details).toMatchObject({ code: 'FS_AMBIGUOUS_EDIT' })
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe(original)
  })

  it('refuses identical texts and a batch that leaves the file unchanged, writing nothing', async () => {
    const ctx = ctxOf({ files: { 'a.ts': 'one\ntwo\n' } })
    const writes = vi.spyOn(ctx.fs, 'write')
    const same = await editTool.execute({ path: 'a.ts', edits: [{ old_text: 'one', new_text: 'one' }] }, ctx)
    expect(same.details).toMatchObject({ code: 'FS_EDIT_NO_CHANGE', index: 0 })
    expect(textOf(same)).toContain('old_text and new_text are identical')
    const undone = await editTool.execute(
      {
        path: 'a.ts',
        edits: [
          { old_text: 'one', new_text: 'three' },
          { old_text: 'three', new_text: 'one' },
        ],
      },
      ctx,
    )
    expect(undone.details).toMatchObject({ code: 'FS_EDIT_NO_CHANGE', index: null })
    expect(textOf(undone)).toContain('Nothing was written')
    expect(writes).not.toHaveBeenCalled()
  })

  it('says an edit may already be applied only when a substantial new_text is already there', async () => {
    const applied = 'const retries = computeRetries(config)'
    const ctx = ctxOf({ files: { 'a.ts': `${applied}\nshort = 2\n` } })
    const hint = 'new_text is already in the file; this edit may already be applied.'
    const retry = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: 'const retries = 1', new_text: applied }] },
      ctx,
    )
    expect(retry.details).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })
    expect(textOf(retry)).toContain(hint)
    const short = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: 'short = 1', new_text: 'short = 2' }] },
      ctx,
    )
    expect(textOf(short)).not.toContain(hint)
  })

  it('edits a CRLF file from text copied out of read, which shows no carriage returns', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'one\r\ntwo\r\nthree\r\n' } })
    const shown = textOf(await readTool.execute({ path: 'a.txt' }, ctx))
    expect(shown).not.toContain('\r')
    const copied = shown
      .split('\n')
      .slice(2, 4)
      .map((row) => row.slice(row.indexOf('\t') + 1))
      .join('\n')
    expect(copied).toBe('two\nthree')
    const r = await editTool.execute(
      { path: 'a.txt', edits: [{ old_text: copied, new_text: 'TWO\n2.5\nthree' }] },
      ctx,
    )
    expect(textOf(r)).toBe('applied 1 edit to a.txt (+1 lines)')
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.txt'))).toBe('one\r\nTWO\r\n2.5\r\nthree\r\n')
  })

  it('replaces the match literally, not as a replacement pattern', async () => {
    // String.replace expands `$&` and friends in the replacement, so a new_text carrying one would
    // otherwise write text that appears nowhere in the model's request.
    const ctx = await observedCtxOf({ files: { 'a.ts': 'const a = 1\n' } })
    await editTool.execute({ path: 'a.ts', edits: [{ old_text: 'a = 1', new_text: 'a = "$&"' }] }, ctx)
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe('const a = "$&"\n')
  })

  it('reports a read failure instead of writing', async () => {
    const ctx = await observedCtxOf()
    const r = await editTool.execute({ path: 'nope.ts', edits: [{ old_text: 'a', new_text: 'b' }] }, ctx)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('edit failed')
    expect(ctx.mem.files.has('/work/proj/nope.ts')).toBe(false)
  })

  it.each([
    [new Uint8Array([0x61, 0x00, 0xff, 0x62]), 'binary'],
    [new Uint8Array([0x61, 0xff, 0x62]), 'UTF-8'],
    [new Uint8Array([0x61, 0xc3]), 'UTF-8'],
  ])('refuses non-text bytes %j without writing', async (bytes, error) => {
    // Decoding bytes that are not text and writing the decoded form back replaces every byte that
    // is not valid UTF-8 with a replacement character, which corrupts the file silently.
    const ctx = await observedCtxOf({ files: { 'b.bin': bytes } })
    const r = await editTool.execute({ path: 'b.bin', edits: [{ old_text: 'a', new_text: 'z' }] }, ctx)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain(error)
    expect(r.details).toMatchObject({ code: error === 'binary' ? 'FS_BINARY' : 'FS_ENCODING' })
    expect([...(ctx.mem.files.get('/work/proj/b.bin') as Uint8Array)]).toEqual([...bytes])
  })

  it('preserves a UTF-8 BOM and counts its bytes in the result', async () => {
    const ctx = await observedCtxOf({ files: { 'a.txt': new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x62]) } })
    const r = await editTool.execute({ path: 'a.txt', edits: [{ old_text: 'a', new_text: 'z' }] }, ctx)
    expect(r.isError).toBeUndefined()
    expect([...(ctx.mem.files.get('/work/proj/a.txt') as Uint8Array)]).toEqual([0xef, 0xbb, 0xbf, 0x7a, 0x62])
    expect(r.details).toEqual({ path: 'a.txt', bytes: 5 })
  })

  it('applies a large intended deletion, because every removed byte is named in old_text', async () => {
    // Resolving a merge conflict by dropping one side leaves about 30% of the file. The truncation
    // guard used to refuse it and advise smaller replacements, which add up to the same total.
    const ours = `${'  ours = compute(1, [2, 3])\n'.repeat(24)}`
    const original = `head\n<<<<<<< HEAD\n${ours}=======\n  theirs = compute(4, [5, 6])\n>>>>>>> branch\n${'tail\n'.repeat(40)}`
    const ctx = await observedCtxOf({ files: { 'about.md': original } })
    // A batch whose old_text does not match still fails as a whole and writes nothing.
    const missing = await editTool.execute(
      {
        path: 'about.md',
        edits: [
          { old_text: `<<<<<<< HEAD\n${ours}=======\n`, new_text: '' },
          { old_text: '>>>>>>> other\n', new_text: '' },
        ],
      },
      ctx,
    )
    expect(missing.isError).toBe(true)
    expect(missing.details).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })
    expect(dec.decode(ctx.mem.files.get('/work/proj/about.md'))).toBe(original)
    const r = await editTool.execute(
      {
        path: 'about.md',
        edits: [
          { old_text: `<<<<<<< HEAD\n${ours}=======\n`, new_text: '' },
          { old_text: '>>>>>>> branch\n', new_text: '' },
        ],
      },
      ctx,
    )
    expect(r.isError).toBeUndefined()
    const after = dec.decode(ctx.mem.files.get('/work/proj/about.md'))
    expect(after).toBe(`head\n  theirs = compute(4, [5, 6])\n${'tail\n'.repeat(40)}`)
    expect(after.length / original.length).toBeLessThan(0.4)
  })

  it('applies an edit that removes everything, and one that leaves brackets open for a later call', async () => {
    const ctx = await observedCtxOf({
      files: { 'a.ts': `${'x'.repeat(100)}DROP`, 'b.ts': 'f() {\n  g()\n}\n' },
    })
    const r = await editTool.execute(
      { path: 'a.ts', edits: [{ old_text: `${'x'.repeat(100)}DROP`, new_text: '' }] },
      ctx,
    )
    expect(r.isError).toBeUndefined()
    expect(dec.decode(ctx.mem.files.get('/work/proj/a.ts'))).toBe('')
    const open = await editTool.execute({ path: 'b.ts', edits: [{ old_text: '}\n', new_text: '' }] }, ctx)
    expect(open.isError).toBeUndefined()
    expect(dec.decode(ctx.mem.files.get('/work/proj/b.ts'))).toBe('f() {\n  g()\n')
  })
})

describe('withFileLock', () => {
  it('serializes writers per path and lets other paths run in parallel', async () => {
    const order: string[] = []
    await Promise.all([
      withFileLock('/p', async () => {
        await new Promise((r) => setTimeout(r, 20))
        order.push('a')
      }),
      withFileLock('/p', async () => {
        order.push('b')
      }),
      withFileLock('/q', async () => {
        order.push('c')
      }),
    ])
    expect(order.indexOf('a')).toBeLessThan(order.indexOf('b'))
    expect(order).toContain('c')
  })

  it('keeps the queue running after a writer fails, without an unhandled rejection', async () => {
    // The chain has to be cleaned up whatever the writer did. A cleanup hooked onto the raw
    // promise creates a second rejection nobody awaits, which crashes the process on a failure the
    // caller already handled.
    const seen: unknown[] = []
    const onUnhandled = (e: unknown): void => {
      seen.push(e)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await expect(withFileLock('/r', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
      await new Promise((r) => setTimeout(r, 20))
      await expect(withFileLock('/r', async () => 'after')).resolves.toBe('after')
      await new Promise((r) => setTimeout(r, 20))
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    expect(seen).toEqual([])
  })
})

describe('the mutation queue keys on the file, not on the spelling', () => {
  it('puts two spellings of one path on the same chain', async () => {
    // `a.ts` and `/work/proj/a.ts` are one file. Keyed on the raw argument they took two different
    // locks, so two writers to the same file ran at once and the last one to finish won.
    const ctx = await observedCtxOf({ files: { 'race.txt': 'x'.repeat(100) } })
    const [first, second] = await Promise.all([
      writeTool.execute({ path: 'race.txt', content: 'A'.repeat(1000) }, ctx),
      writeTool.execute({ path: '/work/proj/race.txt', content: 'A'.repeat(100) }, ctx),
    ])
    // Serialized, the second writer replaces what the first wrote and says so. On two chains both
    // writers read the original hundred characters and whichever finishes last silently wins.
    expect(textOf(first)).toBe('overwrote race.txt (1,000 chars, was 100)')
    expect(textOf(second)).toBe('overwrote /work/proj/race.txt (100 chars, was 1,000)')
    expect(dec.decode(ctx.mem.files.get('/work/proj/race.txt'))).toBe('A'.repeat(100))
  })
})

const A = '/work/proj/shared.txt'

// Two sessions on one workspace: one memory filesystem, two session keys.
function twoSessions(content: string) {
  const a = ctxOf({ files: { 'shared.txt': content } })
  const b = ctxOf({ mem: a.mem })
  return { a, b }
}
const put = (ctx: ReturnType<typeof ctxOf>, text: string) =>
  ctx.mem.files.set(A, new TextEncoder().encode(text))
const onDisk = (ctx: ReturnType<typeof ctxOf>) => dec.decode(ctx.mem.files.get(A))
const read = (ctx: ReturnType<typeof ctxOf>) => readTool.execute({ path: 'shared.txt' }, ctx)
const overwrite = (ctx: ReturnType<typeof ctxOf>, content: string) =>
  writeTool.execute({ path: 'shared.txt', content }, ctx)

describe('write refuses to replace a file that changed after it was read', () => {
  const base = 'line one\nline two\nline three\n'

  it('refuses, names the cause and the way out, and leaves the other writer’s content', async () => {
    const { a, b } = twoSessions(base)
    await read(a)
    // Another session changes the file between a's read and a's write.
    await read(b)
    await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'two', new_text: 'TWO' }] }, b)
    const r = await overwrite(a, 'line one\nline two\nline THREE\n')
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain('write refused (stale read)')
    expect(textOf(r)).toContain('shared.txt changed after you last read it')
    expect(textOf(r)).toContain('Read the file again')
    expect(textOf(r)).toContain('use edit')
    // The opening lines of the file as it now is show that it differs from what was read.
    expect(textOf(r)).toContain(
      'Current content begins (29 chars, first 3 of 3 lines):\nline one\nline TWO\nline three',
    )
    expect(r.details).toEqual({ code: 'FS_STALE_VERSION', path: 'shared.txt' })
    expect(onDisk(a)).toBe('line one\nline TWO\nline three\n')
  })

  it.each(['FS_STALE_VERSION', 'ETIMEDOUT', 'EFBIG', 'ECONNRESET', 'ENOENT', 'ESTALE'])(
    'classifies %s at conditional write admission',
    async (code) => {
      const { a } = twoSessions(base)
      await read(a)
      const originalWrite = a.fs.writeVersioned
      const lost = ['ETIMEDOUT', 'EFBIG', 'ECONNRESET'].includes(code)
      a.fs.writeVersioned = async () => {
        if (code !== 'FS_STALE_VERSION') put(a, 'directory entry replaced')
        throw Object.assign(
          new Error('fixture'),
          lost ? { code: 'FS_WRITE_OUTCOME_UNKNOWN', cause: { code } } : { code },
        )
      }
      const result = await overwrite(a, 'intended replacement')
      if (code === 'FS_STALE_VERSION') {
        expect(result.details).toMatchObject({ code })
        expect(onDisk(a)).toBe(base)
      } else {
        expect(result.details).toMatchObject({ code: 'FS_WRITE_OUTCOME_UNKNOWN' })
        expect(textOf(result)).toMatch(/verify file state/i)
        expect(onDisk(a)).toBe('directory entry replaced')
        if (lost) expect(result.details).toMatchObject({ errno: code })
        a.fs.writeVersioned = originalWrite!
        put(a, base)
        expect((await overwrite(a, 'retry')).details).toMatchObject({ code: 'FS_STALE_VERSION' })
        expect(onDisk(a)).toBe(base)
      }
    },
  )
  it('refuses both preplanned writes after a shell change until the next request reads the file', async () => {
    const { a } = twoSessions(base)
    const write = TOOLS_CORE.find((tool) => tool.name === 'write')!
    const shell = createShellTool()
    await read(a)
    a.exec = async () => {
      put(a, 'updated')
      return { code: 0, stdout: '', stderr: '', truncated: false }
    }
    expect((await shell.execute({ command: 'fixture' }, a)).isError).toBeFalsy()
    const registry = new ToolRegistry()
    const results: ToolResult[] = []
    const owner = {
      source: 'agnes/tools-core',
      trust: 'builtin' as const,
      packageIdentity: '@agnes/base',
      packageVersion: '1.0.0',
    }
    registry.add(
      {
        ...write,
        execute: async (args) => {
          const result = await write.execute(args, a)
          results.push(result)
          return result
        },
      },
      owner,
    )
    let afterBatch: string | undefined
    const trackedRead: typeof readTool = {
      ...readTool,
      execute: async (args) => {
        afterBatch = onDisk(a)
        return readTool.execute(args, a)
      },
    }
    registry.add(trackedRead, owner)
    const path = 'shared.txt'
    const batch = toolTurn('write', { path, content: 'replace' })
    batch.splice(2, 0, toolTurn('write', { path, content: 'second replacement' }, 1)[1]!)
    const provider = fakeProvider([
      batch,
      toolTurn('read', { path }),
      toolTurn('write', { path, content: 'updated and merged' }),
      textTurn('done'),
    ])
    const { session } = await openSession({
      provider,
      registry,
      fsOps: {
        ...a.fs,
        preflight: async (path) => {
          await a.fs.stat(path)
        },
      },
    })
    try {
      await session.enqueue('next-turn', { actor, content: [{ type: 'text', text: 'merge' }] })
      await session.run({ until: 'turn-end', signal: new AbortController().signal })
      expect(afterBatch).toBe('updated')
      expect(results).toHaveLength(3)
      for (const result of results.slice(0, 2)) {
        expect(result.details).toEqual({ code: 'FS_STALE_VERSION', path })
        expect(result.content).toContainEqual({ type: 'text', text: '"updated"' })
      }
      expect(results[2]?.isError).toBeFalsy()
      expect(onDisk(a)).toBe('updated and merged')
    } finally {
      await session.close()
    }
  })

  it('lets the write through once the file is read again, and the merged content lands', async () => {
    const { a, b } = twoSessions(base)
    await read(a)
    await read(b)
    await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'two', new_text: 'TWO' }] }, b)
    expect((await overwrite(a, 'x'.repeat(base.length))).isError).toBe(true)
    await read(a)
    const merged = 'line one\nline TWO\nline THREE\n'
    expect((await overwrite(a, merged)).isError).toBeUndefined()
    expect(onDisk(a)).toBe(merged)
  })

  it.each(['too long '.repeat(6000), 'api_key=sk-' + 'x'.repeat(40)])(
    'requires an explicit read when a shell change cannot be shown in full',
    async (external) => {
      const ctx = ctxOf({ files: { 'shared.txt': base }, outputMaxBytes: 4096 })
      await read(ctx)
      const shell = createShellTool()
      ctx.exec = async () => {
        put(ctx, external)
        return { code: 0, stdout: '', stderr: '', truncated: false }
      }
      await shell.execute({ command: 'fixture' }, ctx)
      for (const proposed of ['first', 'retry']) {
        const result = await overwrite(ctx, proposed)
        expect(result.details).toMatchObject({ code: 'FS_STALE_VERSION' })
        expect(JSON.stringify(result.content)).not.toContain(external)
        expect(onDisk(ctx)).toBe(external)
      }
    },
  )

  it('does not count the refusal as having seen the file', async () => {
    const { a } = twoSessions(base)
    await read(a)
    put(a, 'changed outside\n'.repeat(3))
    expect((await overwrite(a, 'first try, same size as it was\n')).isError).toBe(true)
    // Trying the same thing again is refused again; only reading moves the version forward.
    expect((await overwrite(a, 'second try, same size as it was\n')).isError).toBe(true)
  })

  it('refuses after a shell command changed the file, which no tool call recorded', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': base } })
    await read(ctx)
    put(ctx, 'line one\nline two\nline three\nappended by sed\n')
    expect((await overwrite(ctx, 'rewritten from the old view\n')).isError).toBe(true)
  })

  it('compares the version, not the time: a rewrite that keeps size and time is still caught', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'aaaa\n' } })
    await read(ctx)
    put(ctx, 'bbbb\n')
    expect((await overwrite(ctx, 'cccc\n')).isError).toBe(true)
  })

  it('ignores a modification time that moved while the content did not', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': base } })
    await read(ctx)
    ctx.mem.mtimes.set(A, 99_999)
    expect((await overwrite(ctx, 'line one\nline two\nline four\n')).isError).toBeUndefined()
  })

  it('treats two spellings of one path as one file', async () => {
    const { a, b } = twoSessions(base)
    await readTool.execute({ path: '/work/proj/shared.txt' }, a)
    put(b, 'someone else\n')
    const r = await writeTool.execute({ path: './sub/../shared.txt', content: 'mine\n' }, a)
    expect(textOf(r)).toContain('stale read')
  })

  it('checks staleness before the placeholder guard, which is the less specific reason', async () => {
    const { a, b } = twoSessions('x'.repeat(100))
    await read(a)
    put(b, 'y'.repeat(100))
    expect(textOf(await overwrite(a, '// rest of the file unchanged'))).toContain('stale read')
  })

  it('refuses a file that was read and then deleted, and read of the missing file clears the way', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': base } })
    await read(ctx)
    ctx.mem.files.delete(A)
    expect(textOf(await overwrite(ctx, 'new\n'))).toContain('stale read')
    // The model re-reads as the message says, finds the file gone, and may then create it: a
    // refusal that read could never clear would be a dead end.
    expect((await read(ctx)).isError).toBe(true)
    expect((await overwrite(ctx, 'new\n')).isError).toBeUndefined()
    expect(onDisk(ctx)).toBe('new\n')
  })

  it('does not call a file with a byte that is not UTF-8 changed because of how a read returns it', async () => {
    // The real file adapter returns a windowed read as decoded and re-encoded text, so U+FFFD stands
    // where the byte was, while the plain read inside write returns the byte itself. Hashed as each
    // arrives the file would differ from itself and every write would be refused.
    const raw = new Uint8Array([0x61, 0xe9, 0x62, 0x0a])
    const ctx = ctxOf({ files: { 'shared.txt': raw } })
    const plain = ctx.fs.read
    ctx.fs.read = async (p, o) => {
      const bytes = await plain(p, o)
      return o === undefined ? bytes : new TextEncoder().encode(new TextDecoder().decode(bytes))
    }
    expect((await read(ctx)).isError).toBeUndefined()
    expect((await overwrite(ctx, 'ab\n\n')).isError).toBeUndefined()
  })
})

describe('write leaves alone what the session has not seen', () => {
  it('refuses an existing file that was never read', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'old\n' } })
    expect((await overwrite(ctx, 'new\n')).details).toEqual({ code: 'FS_NOT_OBSERVED', path: 'shared.txt' })
    expect(onDisk(ctx)).toBe('old\n')
  })

  it.each([
    ['shared.txt', 'inside the workspace'],
    ['/etc/nginx/nginx.conf', 'outside the workspace'],
  ])('names the path the model gave (%s, %s) and the read tool that clears the way', async (path) => {
    const ctx = ctxOf({ files: { [path]: 'old\n' } })
    const written = await writeTool.execute({ path, content: 'new\n' }, ctx)
    expect(textOf(written)).toBe(
      `write refused: read ${JSON.stringify(path)} with the read tool in this session before overwriting it`,
    )
    expect(
      (await editTool.execute({ path, edits: [{ old_text: 'old', new_text: 'new' }] }, ctx)).isError,
    ).toBeUndefined()
    expect(dec.decode(ctx.mem.files.get(path.startsWith('/') ? path : `/work/proj/${path}`))).toBe('new\n')
  })

  it('still hides an outside path in a failure the file system reported', async () => {
    const ctx = ctxOf({ readErrors: { '/etc/shadow': { code: 'EACCES', message: 'EACCES: /etc/shadow' } } })
    const result = await editTool.execute(
      { path: '/etc/shadow', edits: [{ old_text: 'a', new_text: 'b' }] },
      ctx,
    )
    expect(textOf(result)).toContain('[requested path outside workspace]')
    expect(textOf(result)).not.toContain('/etc/shadow')
  })

  it('does not take another session’s read as its own', async () => {
    const { a, b } = twoSessions('old\n')
    await read(a)
    put(a, 'changed\n')
    // b never looked at the file; only a's view is out of date.
    expect((await overwrite(b, 'by b\n')).details).toMatchObject({ code: 'FS_NOT_OBSERVED' })
  })

  it('creates a file that does not exist without a check', async () => {
    const ctx = ctxOf()
    expect((await overwrite(ctx, 'fresh\n')).isError).toBeUndefined()
  })

  it('does not record what read could not show: a binary file, a missing file or a stored output', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': new Uint8Array([0x61, 0x00, 0x62]) } })
    expect((await read(ctx)).isError).toBe(true)
    put(ctx, 'text now\n')
    expect((await overwrite(ctx, 'mine\n')).details).toMatchObject({ code: 'FS_NOT_OBSERVED' })
    const other = ctxOf({ files: { 'shared.txt': 'old\n' } })
    expect((await readTool.execute({ path: `artifact://${'0'.repeat(64)}?size=3` }, other)).isError).toBe(
      true,
    )
    put(other, 'changed\n')
    expect((await overwrite(other, 'mine\n')).details).toMatchObject({ code: 'FS_NOT_OBSERVED' })
  })

  it('keeps a file that was read again recently over files read since it was first read', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'old\n' } })
    await read(ctx)
    for (let i = 0; i < MAX_OBSERVED_ENTRIES - 2; i++) {
      ctx.mem.files.set(`/work/proj/g${i}`, new TextEncoder().encode('x'))
      await readTool.execute({ path: `g${i}` }, ctx)
    }
    await read(ctx) // the most recent record now, though the first one made
    for (let i = 0; i < 10; i++) {
      ctx.mem.files.set(`/work/proj/h${i}`, new TextEncoder().encode('x'))
      await readTool.execute({ path: `h${i}` }, ctx)
    }
    put(ctx, 'changed\n')
    expect(textOf(await overwrite(ctx, 'mine\n'))).toContain('stale read')
  })

  it('forgets the oldest files first when the table is full', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'old\n' } })
    await read(ctx)
    // Each of these files is read once; the table keeps the most recent MAX_OBSERVED_ENTRIES, and
    // shared.txt is the oldest of them all.
    for (let i = 0; i < MAX_OBSERVED_ENTRIES; i++) {
      ctx.mem.files.set(`/work/proj/f${i}`, new TextEncoder().encode('x'))
      await readTool.execute({ path: `f${i}` }, ctx)
    }
    put(ctx, 'changed\n')
    expect((await overwrite(ctx, 'mine\n')).details).toMatchObject({ code: 'FS_NOT_OBSERVED' })
    // A file inside the window is still held.
    put(ctx, 'last\n')
    await read(ctx)
    put(ctx, 'moved\n')
    expect((await overwrite(ctx, 'mine again\n')).isError).toBe(true)
  })
})

describe('what a session writes itself is what it has seen', () => {
  it('lets one session write twice in a row', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'one\n' } })
    await read(ctx)
    expect((await overwrite(ctx, 'two\n')).isError).toBeUndefined()
    expect((await overwrite(ctx, 'three\n')).isError).toBeUndefined()
    expect(onDisk(ctx)).toBe('three\n')
  })

  it('lets a session write after its own edit', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': 'one\ntwo\n' } })
    await read(ctx)
    await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'one', new_text: 'ONE' }] }, ctx)
    expect((await overwrite(ctx, 'ONE\ntwo\nthree\n')).isError).toBeUndefined()
  })

  it('observes a uniquely anchored edit and refuses a subsequent stale overwrite', async () => {
    const { a, b } = twoSessions('one\ntwo\n')
    expect(
      (await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'one', new_text: 'ONE' }] }, a))
        .isError,
    ).toBeUndefined()
    await read(b)
    await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'two', new_text: 'TWO' }] }, b)
    expect(textOf(await overwrite(a, 'ONE\nthree\n'))).toContain('stale read')
  })

  it('records the file it created, so it notices when someone else changes it', async () => {
    const { a, b } = twoSessions('')
    a.mem.files.delete(A)
    expect((await overwrite(a, 'mine\n')).isError).toBeUndefined()
    put(b, 'theirs\n')
    expect(textOf(await overwrite(a, 'mine again\n'))).toContain('stale read')
  })
})

describe('observed edit matches current content', () => {
  it('applies to a file that changed since it was read, because its own match is the check', async () => {
    const { a, b } = twoSessions('one\ntwo\nthree\n')
    await read(a)
    await read(b)
    await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'one', new_text: 'ONE' }] }, b)
    const r = await editTool.execute(
      { path: 'shared.txt', edits: [{ old_text: 'three', new_text: 'THREE' }] },
      a,
    )
    expect(r.isError).toBeUndefined()
    expect(onDisk(a)).toBe('ONE\ntwo\nTHREE\n')
  })

  it('reports a missing old_text with the stale read diagnosis', async () => {
    const { a, b } = twoSessions('one\ntwo\n')
    await read(a)
    await read(b)
    await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'two', new_text: 'TWO' }] }, b)
    const r = await editTool.execute({ path: 'shared.txt', edits: [{ old_text: 'two', new_text: '2' }] }, a)
    expect(textOf(r)).toContain('old_text not found')
    expect(textOf(r)).toContain('File changed since the session last read it')
    expect(r.details).toMatchObject({ code: 'FS_EDIT_NOT_FOUND' })
  })

  it('lets two sessions make 25 edits each to one file, every one of them landing', async () => {
    // Each success moves the other session's recorded version, so a check on edit would turn this
    // into a pile of refusals. Edits match on content, and none of these overlap.
    const lines = Array.from({ length: 50 }, (_, i) => `L${String(i).padStart(2, '0')} base\n`).join('')
    const { a, b } = twoSessions(lines)
    await read(a)
    await read(b)
    const run = (ctx: ReturnType<typeof ctxOf>, who: string, parity: number) =>
      Promise.all(
        Array.from({ length: 25 }, (_, k) => {
          const n = String(k * 2 + parity).padStart(2, '0')
          return editTool.execute(
            { path: 'shared.txt', edits: [{ old_text: `L${n} base`, new_text: `L${n} ${who}` }] },
            ctx,
          )
        }),
      )
    const results = [...(await run(a, 'A', 0)), ...(await run(b, 'B', 1))]
    expect(results.filter((r) => r.isError)).toEqual([])
    const final = onDisk(a).split('\n')
    expect(final.filter((l) => l.endsWith(' A'))).toHaveLength(25)
    expect(final.filter((l) => l.endsWith(' B'))).toHaveLength(25)
  })
})

describe('a file longer than read returns in full', () => {
  const big = (ch: string) => new TextEncoder().encode(`${ch.repeat(MAX_READ_BYTES)}\nend\n`)

  it('is compared by size and modification time, which the file system reports', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    ctx.mem.mtimes.set(A, 1000)
    await read(ctx)
    // Same bytes, same time: nothing changed.
    expect((await overwrite(ctx, 'a'.repeat(MAX_READ_BYTES))).isError).toBeUndefined()
  })

  it('refuses when the time moved', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    ctx.mem.mtimes.set(A, 1000)
    await read(ctx)
    ctx.mem.mtimes.set(A, 2000)
    expect(textOf(await overwrite(ctx, 'z'))).toContain('stale read')
  })

  it('refuses when the size moved and the time did not', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    ctx.mem.mtimes.set(A, 1000)
    await read(ctx)
    ctx.mem.files.set(A, new TextEncoder().encode(`${'a'.repeat(MAX_READ_BYTES)}\nend of the file\n`))
    expect(textOf(await overwrite(ctx, 'z'))).toContain('stale read')
  })

  it('refuses when a large file was read and has since shrunk below the limit', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    await read(ctx)
    put(ctx, 'small now\n')
    expect(textOf(await overwrite(ctx, 'z'))).toContain('stale read')
  })

  it('refuses when the file system cannot give a version at the time of the read', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    delete ctx.fs.readVersioned
    await read(ctx)
    put(ctx, 'changed\n'.repeat(MAX_READ_BYTES / 4))
    expect((await overwrite(ctx, 'z'.repeat(MAX_READ_BYTES))).details).toMatchObject({
      code: 'FS_STALE_VERSION',
    })
  })

  it('refuses when the file system cannot give a version at the time of the write', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    await read(ctx)
    delete ctx.fs.readVersioned
    expect((await overwrite(ctx, 'z'.repeat(MAX_READ_BYTES))).details).toMatchObject({
      code: 'FS_STALE_VERSION',
    })
  })

  it('refuses a name that is a symlink, whose stat describes the link', async () => {
    const ctx = ctxOf({ files: { 'shared.txt': big('a') } })
    ctx.fs.stat = async () => ({ kind: 'symlink', size: 9, mtimeMs: 1 })
    await read(ctx)
    ctx.fs.stat = async () => ({ kind: 'symlink', size: 9, mtimeMs: 2 })
    ctx.mem.files.set(A, big('b'))
    expect((await overwrite(ctx, 'b'.repeat(MAX_READ_BYTES))).details).toMatchObject({
      code: 'FS_STALE_VERSION',
    })
  })
})

describe('language server errors on write and edit results', () => {
  const stub = (note: string | undefined, seen: unknown[] = []) =>
    ({
      async diagnosticsFor(_ctx: unknown, abs: string, text: string) {
        // The file lock is already released here: taking it again would hang if it were still held.
        await withFileLock(abs, async () => undefined)
        seen.push([abs, text])
        return note
      },
    }) as unknown as LspSessions

  it('appends them as an extra text block after a successful write and a successful edit', async () => {
    const seen: unknown[] = []
    const lsp = stub('LSP found 1 error in a.ts:\n1:1 oops', seen)
    const written = await createWriteTool(undefined, lsp).execute({ path: 'a.ts', content: 'x = 1' }, ctxOf())
    expect(written.content.map((c) => (c.type === 'text' ? c.text : ''))).toEqual([
      'created a.ts (5 chars)',
      'LSP found 1 error in a.ts:\n1:1 oops',
    ])
    const ctx = await observedCtxOf({ files: { 'b.ts': 'let a = 1\n' } })
    const edited = await createEditTool(undefined, lsp).execute(
      { path: 'b.ts', edits: [{ old_text: '1', new_text: '2' }] },
      ctx,
    )
    expect(edited.content).toHaveLength(2)
    expect(seen).toEqual([
      ['/work/proj/a.ts', 'x = 1'],
      ['/work/proj/b.ts', 'let a = 2\n'],
    ])
  })

  it('adds nothing when the server has nothing to say, and nothing to a refused write or edit', async () => {
    const seen: unknown[] = []
    const quiet = stub(undefined, seen)
    const ctx = ctxOf({ files: { 'c.ts': 'keep' } })
    expect(
      (await createWriteTool(undefined, quiet).execute({ path: 'n.ts', content: 'ok' }, ctx)).content,
    ).toHaveLength(1)
    seen.length = 0
    const loud = stub('LSP found 1 error in c.ts:\n1:1 oops', seen)
    expect(
      (await createWriteTool(undefined, loud).execute({ path: 'c.ts', content: 'x' }, ctx)).isError,
    ).toBe(true)
    expect(
      (
        await createEditTool(undefined, loud).execute(
          { path: 'c.ts', edits: [{ old_text: 'zz', new_text: 'y' }] },
          ctx,
        )
      ).isError,
    ).toBe(true)
    expect(seen).toEqual([])
  })

  it('starts nothing and changes nothing when the lsp extension is not applied', async () => {
    const ctx = ctxOf()
    const opened = vi.fn()
    ctx.sandbox.openProcess = opened as never
    const result = await createWriteTool(undefined, new LspSessions()).execute(
      { path: 'a.ts', content: 'x = BAD' },
      ctx,
    )
    expect(textOf(result)).toBe('created a.ts (7 chars)')
    expect(result.content).toHaveLength(1)
    expect(opened).not.toHaveBeenCalled()
  })
})

describe('successful file review receipts', () => {
  it.each([
    ['script.CMD', '', 'echo 一\necho 二\n', 'echo 一\r\necho 二\r\n'],
    ['text.txt', '\uFEFFone\r\ntwo\r\n', 'three\nfour\n', '\uFEFFthree\r\nfour\r\n'],
    ['mixed.txt', 'one\r\ntwo\n', 'three\nfour\n', 'three\nfour\n'],
    ['unix.txt', 'one\ntwo\n', 'three\nfour\n', 'three\nfour\n'],
  ])(
    'writes %s with matching persisted bytes, receipt and next observation',
    async (path, before, content, expected) => {
      const ctx = await observedCtxOf({ files: before ? { [path]: before } : {} })
      const receipts: Uint8Array[] = []
      const record: Parameters<typeof createWriteTool>[0] = async (input) => {
        receipts.push(input.after)
      }
      const write = createWriteTool(record)
      const result = await write.execute({ path, content }, ctx)
      const bytes = new TextEncoder().encode(expected)
      expect(result.isError).not.toBe(true)
      expect(ctx.mem.files.get(`${ctx.cwd}/${path}`)).toEqual(bytes)
      expect(receipts).toEqual([bytes])
      expect(result.details).toMatchObject({ bytes: bytes.length })
      expect((await write.execute({ path, content }, ctx)).isError).not.toBe(true)
    },
  )
  it('matches LF input in a BOM/CRLF file, preserves literal replacement text and records real bytes', async () => {
    const ctx = await observedCtxOf({ files: { 'a.txt': '\uFEFFone\r\ntwo\r\n' } })
    let receipt: Uint8Array | undefined
    const result = await createEditTool(async (input) => {
      receipt = input.after
    }).execute(
      {
        path: 'a.txt',
        edits: [{ old_text: 'one\ntwo', new_text: 'three\n$&' }],
      },
      ctx,
    )
    const expected = new TextEncoder().encode('\uFEFFthree\r\n$&\r\n')
    expect(result.isError).not.toBe(true)
    expect(ctx.mem.files.get(`${ctx.cwd}/a.txt`)).toEqual(expected)
    expect(receipt).toEqual(expected)
    expect(result.details).toMatchObject({ bytes: expected.length })
    const ambiguous = await observedCtxOf({ files: { 'a.txt': 'one\r\ntwo\r\none\r\ntwo\r\n' } })
    expect(
      textOf(
        await editTool.execute(
          { path: 'a.txt', edits: [{ old_text: 'one\ntwo', new_text: 'x' }] },
          ambiguous,
        ),
      ),
    ).toContain('matches 2 locations')
  })
  it.each(['relative', 'absolute'])(
    'records actual nested writes and edits for native %s paths',
    async (spelling) => {
      const root = await mkdtemp(join(tmpdir(), 'agh-file-receipt-'))
      try {
        const cwd = join(root, 'sub')
        await mkdir(cwd)
        await writeFile(join(root, 'report.md'), 'other file')
        const original = ctxOf({ cwd })
        const ctx = {
          ...original,
          session: { ...original.session, workspaceRoot: root },
          platform: { ...original.platform, fs: { ...original.platform.fs, pathSep: sep } },
          fs: {
            ...original.fs,
            read: async (path: string) => readFile(resolve(cwd, path)),
            readVersioned: async (path: string) => {
              const bytes = await readFile(resolve(cwd, path))
              return { bytes, version: bytes.toString('base64') }
            },
            writeVersioned: async (path: string, data: Uint8Array, expected: string | null) => {
              const name = resolve(cwd, path)
              if (expected !== null && (await readFile(name)).toString('base64') !== expected)
                throw new Error('stale fixture')
              await writeFile(name, data, { flag: expected === null ? 'wx' : 'w' })
              return Buffer.from(data).toString('base64')
            },
            write: async (path: string, content: string | Uint8Array) =>
              writeFile(resolve(cwd, path), content),
            stat: async (path: string) => {
              const value = await stat(resolve(cwd, path))
              return { kind: 'file' as const, size: value.size, mtimeMs: value.mtimeMs }
            },
          },
        }
        const receipts: unknown[] = []
        const record: Parameters<typeof createWriteTool>[0] = async (input, context) => {
          receipts.push(fileChangeReceipt(input, context))
        }
        const path = spelling === 'absolute' ? join(cwd, 'report.md') : join('.', 'report.md')
        expect((await createWriteTool(record).execute({ path, content: 'one\n' }, ctx)).isError).not.toBe(
          true,
        )
        expect(
          (await createEditTool(record).execute({ path, edits: [{ old_text: 'one', new_text: 'two' }] }, ctx))
            .isError,
        ).not.toBe(true)
        expect(receipts).toMatchObject([
          { path: 'sub/report.md', before: '', after: 'one\n' },
          { path: 'sub/report.md', before: 'one\n', after: 'two\n' },
        ])
        expect(await readFile(join(cwd, 'report.md'), 'utf8')).toBe('two\n')
        expect(await readFile(join(root, 'report.md'), 'utf8')).toBe('other file')
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it.each(['sub\\report.md', 'D:\\workspace\\sub\\report.md', 'D:/workspace/sub/report.md'])(
    'keeps the file identity for %s',
    (path) => {
      const original = ctxOf({ cwd: 'D:/workspace' })
      const ctx = {
        ...original,
        platform: { ...original.platform, fs: { ...original.platform.fs, pathSep: sep } },
      }
      const input = {
        path,
        operation: 'write' as const,
        existed: false,
        before: new Uint8Array(),
        after: new TextEncoder().encode('report'),
      }
      const receipt = fileChangeReceipt(input, ctx)
      if (path.includes('\\') && process.platform !== 'win32') expect(receipt).toBeUndefined()
      else expect(receipt).toMatchObject({ path: 'sub/report.md', after: 'report' })
      for (const refused of [
        '\\workspace\\report.md',
        'D:sub\\report.md',
        '\\\\server\\share\\report.md',
        '\\\\?\\D:\\workspace\\report.md',
        '..\\outside.md',
      ])
        expect(fileChangeReceipt({ ...input, path: refused }, ctx)).toBeUndefined()
    },
  )

  it('names the checkpoint the host took before the write, and omits it when the host took none', () => {
    const base = ctxOf({ cwd: 'D:/workspace' })
    const input = {
      path: 'a.txt',
      operation: 'write' as const,
      existed: true,
      before: new TextEncoder().encode('old'),
      after: new TextEncoder().encode('new'),
    }
    const withHost = {
      ...base,
      fs: { ...base.fs, checkpointOf: (p: string) => (p === 'a.txt' ? 'c'.repeat(32) : undefined) },
    }
    expect(fileChangeReceipt(input, withHost)).toMatchObject({ checkpointId: 'c'.repeat(32) })
    expect(fileChangeReceipt(input, base)).not.toHaveProperty('checkpointId')
  })

  it.each([false, true])(
    'records workspace-relative write/edit receipts with nested cwd: %s',
    async (nested) => {
      const original = await observedCtxOf()
      const ctx = nested
        ? { ...original, session: { ...original.session, workspaceRoot: '/work' } }
        : original
      const receipts: unknown[] = []
      const record: Parameters<typeof createWriteTool>[0] = async (input, context) => {
        receipts.push(fileChangeReceipt(input, context))
      }
      const path = 'new\nfile.ts'
      expect((await createWriteTool(record).execute({ path, content: 'one\n' }, ctx)).isError).not.toBe(true)
      expect(
        (await createEditTool(record).execute({ path, edits: [{ old_text: 'one', new_text: 'two' }] }, ctx))
          .isError,
      ).not.toBe(true)
      expect(receipts).toMatchObject([
        {
          path: nested ? `proj/${path}` : path,
          operation: 'write',
          existed: false,
          before: '',
          after: 'one\n',
          turn: 1,
          toolUseId: ctx.session.toolUseId,
        },
        {
          path: nested ? `proj/${path}` : path,
          operation: 'edit',
          existed: true,
          before: 'one\n',
          after: 'two\n',
        },
      ])
      const failedRecord = async () => {
        throw new Error('Event quota exceeded')
      }
      const result = await createWriteTool(failedRecord).execute(
        { path: 'another', content: 'confirmed write' },
        ctx,
      )
      expect(result.isError).not.toBe(true)
      expect(dec.decode(ctx.mem.files.get('/work/proj/another'))).toBe('confirmed write')
    },
  )
  it('does not record refusal and caps binary, oversized or escaped JSON content', async () => {
    const recorder = vi.fn(async () => {})
    const ctx = await observedCtxOf({
      files: { locked: 'one\n' },
      writeErrors: { locked: { code: 'E_FS_DENIED', message: 'denied' } },
    })
    expect((await createWriteTool(recorder).execute({ path: 'locked', content: 'two\n' }, ctx)).isError).toBe(
      true,
    )
    expect(
      (
        await createEditTool(recorder).execute(
          { path: 'locked', edits: [{ old_text: 'one', new_text: 'two' }] },
          ctx,
        )
      ).isError,
    ).toBe(true)
    expect(recorder).not.toHaveBeenCalled()
    const input = {
      path: 'a',
      operation: 'write' as const,
      existed: false,
      before: new Uint8Array(),
      after: new TextEncoder().encode('text'),
    }
    expect(fileChangeReceipt({ ...input, path: '../outside' }, ctx)).toBeUndefined()
    for (const [text, status] of [
      ['\0', 'binary'],
      ['x'.repeat(16385), 'too-large'],
      ['\x01'.repeat(16000), 'too-large'],
    ]) {
      const value = fileChangeReceipt({ ...input, after: new TextEncoder().encode(text) }, ctx)
      expect(value).toMatchObject({ status })
      expect(value).not.toHaveProperty('after')
      expect(value).not.toHaveProperty('before')
      expect(Buffer.byteLength(JSON.stringify(value))).toBeLessThan(60000)
    }
  })
})

it.each(['C:\\work\\proj', '\\\\server\\share\\proj'])(
  'records native Windows separators in %s without weakening POSIX identity',
  (workspaceRoot) => {
    const original = ctxOf()
    const ctx = {
      ...original,
      cwd: workspaceRoot,
      session: { ...original.session, workspaceRoot },
      platform: { ...original.platform, fs: { pathSep: '\\', caseSensitive: false } },
    }
    const input = {
      operation: 'edit' as const,
      path: 'src\\一.txt',
      before: new Uint8Array(),
      after: new TextEncoder().encode('\uFEFF一\r\n'),
      existed: false,
    }
    expect(fileChangeReceipt(input, ctx)).toMatchObject({ path: 'src/一.txt', after: '\uFEFF一\r\n' })
    expect(fileChangeReceipt(input, original)).toBeUndefined()
    expect(fileChangeReceipt({ ...input, path: '..\\escape.txt' }, ctx)).toBeUndefined()
  },
)

it('reads and writes the provider-reviewed identity when the session cwd differs from its root', async () => {
  const base = ctxOf({ cwd: '/work/proj/nested', files: { '/work/proj/note.txt': 'original' } })
  const resolved = '/work/proj/note.txt'
  const ctx = {
    ...base,
    fs: {
      ...base.fs,
      resolveResource: async () => resolved,
      bindsCreatePath: true,
      async writeVersioned(path: string, bytes: Uint8Array, expected: string | null, lexical?: string) {
        if (expected === null) expect({ path, lexical }).toEqual({ path: resolved, lexical: 'note.txt' })
        return base.fs.writeVersioned!(path, bytes, expected)
      },
    },
  }
  const read = await readTool.execute({ path: 'note.txt' }, ctx)
  expect(textOf(read)).toContain('original')
  const write = await writeTool.execute({ path: 'note.txt', content: 'reviewed' }, ctx)
  expect(write.isError).not.toBe(true)
  expect(dec.decode(base.mem.files.get('/work/proj/note.txt'))).toBe('reviewed')
  expect(base.mem.files.has('/work/proj/nested/note.txt')).toBe(false)
  base.mem.files.delete('/work/proj/note.txt')
  const fresh = { ...ctx, session: { ...ctx.session, key: 'relative-create' } }
  expect((await writeTool.execute({ path: 'note.txt', content: 'created' }, fresh)).isError).not.toBe(true)
  expect(dec.decode(base.mem.files.get('/work/proj/note.txt'))).toBe('created')
  expect(base.mem.files.has('/work/proj/nested/note.txt')).toBe(false)
})
