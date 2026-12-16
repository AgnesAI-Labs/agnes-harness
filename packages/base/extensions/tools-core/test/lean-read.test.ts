import { checkToolDef } from '@agnes/extension-api'
import { Value } from '@sinclair/typebox/value'
import sharp from 'sharp'
import { describe, expect, it } from 'vitest'
import { type FakeToolContext, fakeToolContext } from '../../../testkit/tool-context.js'

const LEAN_TOOLS = ['read', 'write', 'edit', 'shell', 'agent', 'stop']

// A lean session: only the lean tools are offered, and opening a directory as a file fails the way a
// filesystem fails it. The memory filesystem reports a directory as missing, and backends differ on
// the code (EISDIR from a plain open, ENOTDIR from the local no-follow open), so a case can pick it.
// The cases are sized against an 8 KiB limit, so they ask for it explicitly.
function ctxOf(o: Parameters<typeof fakeToolContext>[0] = {}, directoryCode = 'EISDIR') {
  const ctx = fakeToolContext({ outputMaxBytes: 8192, ...o })
  ctx.tools.availability = (name) =>
    LEAN_TOOLS.includes(name)
      ? { status: 'offered', message: '' }
      : { status: 'unavailable', reason: 'catalog', message: 'not in this tool set' }
  const read = ctx.fs.read.bind(ctx.fs)
  ctx.fs.read = async (path, opts) => {
    const kind = await ctx.fs.stat(path).then(
      (s) => s.kind,
      () => undefined,
    )
    if (kind === 'dir') throw Object.assign(new Error('directory'), { code: directoryCode })
    return read(path, opts)
  }
  return ctx
}

/** Names of tools a lean session does not have, as a failure text would call for them. */
const ABSENT_TOOL = /\b(ls|grep|find|job_output|tool_describe)\b/

import { byteLength, outputLimits, spillLocator } from '../src/guards/output.js'
import { MAX_ARTIFACT_READ_BYTES, MAX_READ_BYTES, readTool } from '../src/lean/read.js'

const textOf = (r: { content: { type: string }[] }): string =>
  (r.content[0] as { type: 'text'; text: string }).text

/** The page without the header line that names the source and the range. */
const rowsOf = (r: { content: { type: string }[] }): string => textOf(r).replace(/^.*\n/, '')

describe('read attachments', () => {
  it.each([
    ['UTF-8', 'text/plain', new TextEncoder().encode('第一行\n第二行\n第三行'), false],
    [
      'UTF-16',
      'text/plain',
      Uint8Array.from(
        Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第一行\n第二行\n第三行', 'utf16le')]),
      ),
      false,
    ],
    [
      'CSV with an Excel MIME',
      'application/vnd.ms-excel',
      new TextEncoder().encode('name,value\n兔子,2\n猫,3'),
      false,
    ],
    [
      'TSV with an Excel MIME',
      'application/vnd.ms-excel',
      new TextEncoder().encode('name\tvalue\n兔子\t2\n猫\t3'),
      false,
    ],
    [
      'binary Excel',
      'application/vnd.ms-excel',
      Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1),
      true,
    ],
    [
      'Office archive',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      Uint8Array.of(0x50, 0x4b, 0x03, 0x04),
      true,
    ],
    ['empty file', 'application/octet-stream', new Uint8Array(), false],
    ['PDF with a misleading MIME', 'text/plain', new TextEncoder().encode('%PDF-1.7\ncontent'), true],
    ['video', 'video/mp4', new TextEncoder().encode('placeholder'), true],
    ['archive', 'application/zip', new TextEncoder().encode('placeholder'), true],
    ['invalid UTF-8', 'text/plain', Uint8Array.of(0xff, 0xff), true],
    ['binary', 'text/plain', Uint8Array.of(65, 0, 66), true],
  ])(
    'reads uploaded %s honestly and never falls through to the workspace',
    async (_label, mimeType, bytes, rejected) => {
      const base = ctxOf()
      const ctx = {
        ...base,
        session: {
          ...base.session,
          readAttachment: async () => ({
            name: 'uploaded',
            mimeType: mimeType as string,
            bytes: bytes as Uint8Array,
          }),
        },
      }
      const result = await readTool.execute({ path: 'session-file://3/1', offset: 2, limit: 1 }, ctx)
      expect(result.isError === true).toBe(rejected)
      if (['Office archive', 'PDF with a misleading MIME', 'archive'].includes(_label as string))
        expect(textOf(result)).toContain('document-reading tool')
      const more = '\n[1 more lines; continue with offset=3]'
      if (_label === 'UTF-8' || _label === 'UTF-16') expect(rowsOf(result)).toBe(`2\t第二行${more}`)
      if (_label === 'CSV with an Excel MIME') expect(rowsOf(result)).toBe(`2\t兔子,2${more}`)
      if (_label === 'TSV with an Excel MIME') expect(rowsOf(result)).toBe(`2\t兔子\t2${more}`)
      expect(base.calls.read).toEqual([])
    },
  )

  it.each([
    ['ATTACHMENT_TOO_LARGE', '100 MiB', 'bounded client windows'],
    ['ATTACHMENT_HASH_MISMATCH', 'integrity', 'upload it again'],
    ['ATTACHMENT_UNAVAILABLE', 'unavailable', 'session-file://list'],
    ['ATTACHMENT_DATA', 'invalid', 'text export'],
  ])('reports a refused original %s without reflecting backend text', async (code, cause, next) => {
    const ctx = ctxOf()
    ctx.session.readAttachment = async () => {
      throw Object.assign(new Error('/private/backend sk-private-backend-value-123456789'), { code })
    }
    const result = await readTool.execute({ path: 'session-file://3/1' }, ctx)
    expect(result.details).toMatchObject({ code })
    expect(textOf(result)).toContain(cause)
    expect(textOf(result)).toContain(next)
    expect(JSON.stringify(result)).not.toContain('/private/backend')
    expect(ctx.calls.read).toEqual([])
  })

  it('pages a long attachment line without losing its middle or confusing list offsets', async () => {
    const base = ctxOf()
    const bytes = new TextEncoder().encode('中'.repeat(12000))
    const ctx = {
      ...base,
      session: {
        ...base.session,
        readAttachment: async (input: { path: string }) => ({
          name: 'long.txt',
          mimeType: 'text/plain',
          bytes:
            input.path === 'session-file://list'
              ? new TextEncoder().encode(
                  '21. session-file://3/1\n[read session-file://list with offset=22 to continue]',
                )
              : bytes,
        }),
      },
    }
    let offset = 1
    let reconstructed = ''
    for (let attempt = 0; attempt < 20; attempt++) {
      const result = await readTool.execute({ path: 'session-file://3/1', offset }, ctx)
      const page = textOf(result)
      expect(byteLength(page)).toBeLessThanOrEqual(ctx.outputMaxBytes)
      reconstructed += page
        .split('\n')
        .filter((row) => /^\d+\t/u.test(row))
        .map((row) => row.slice(row.indexOf('\t') + 1))
        .join('')
      const next = /offset=(\d+)/u.exec(page)
      if (!next) break
      offset = Number(next[1])
    }
    expect(reconstructed).toBe('中'.repeat(12000))
    expect(textOf(await readTool.execute({ path: 'SESSION-FILE://list', offset: 21 }, ctx))).toContain(
      'offset=22',
    )
    expect((await readTool.execute({ path: 'session-file://3/1' }, base)).isError).toBe(true)
    expect(base.calls.read).toEqual([])
  })
})

describe('read', () => {
  it('protects continuation pages that start inside multiline credentials and preserves public lines', async () => {
    const data = [
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'SYNTHETIC_PAGE_BODY',
      '-----END ' + 'PRIVATE KEY-----',
      'public note',
    ].join('\n')
    const ctx = ctxOf({ files: { 'page.txt': data } })
    const page = textOf(await readTool.execute({ path: 'page.txt', offset: 2 }, ctx))
    expect(page).not.toContain('SYNTHETIC_PAGE_BODY')
    expect(page).toContain('4\tpublic note')
  })

  it('preserves public rows across pages and reports source evidence for each kind of read', async () => {
    const text = [
      'first',
      '{"key":"workspace"}',
      '-----BEGIN ' + 'PRIVATE KEY-----',
      'MIIEabcdefghijk12345678',
      '-----END ' + 'PRIVATE KEY-----',
      '[REDACTED:pem]',
    ].join('\n')
    const bytes = new TextEncoder().encode(text)
    const base = ctxOf({ files: { 'sample.txt': text } })
    const ctx = {
      ...base,
      session: {
        ...base.session,
        readAttachment: async () => ({ name: 'a', mimeType: 'text/plain', bytes }),
      },
    }
    const artifact = spillLocator(await ctx.artifacts.put(bytes, { mime: 'text/plain' }))
    for (const path of ['sample.txt', 'session-file://2/1', artifact]) {
      for (const offset of [1, 2])
        expect(textOf(await readTool.execute({ path, offset }, ctx))).toContain('2\t{"key":"workspace"}')
      const page = await readTool.execute({ path, offset: 4, limit: 1 }, ctx)
      expect(textOf(page)).not.toContain('MIIE')
      expect(page.details).toMatchObject({ pageEvidence: [{ kind: 'pem', material: true, count: 1 }] })
      expect((await readTool.execute({ path, offset: 6 }, ctx)).details).toBeUndefined()
    }
  })

  it('reads mixed-case artifact URIs through the artifact store', async () => {
    const ctx = ctxOf()
    const uri = spillLocator(await ctx.artifacts.put(new TextEncoder().encode('stored text')))
    const page = await readTool.execute({ path: uri.replace('artifact:', 'ArTiFaCt:') + '&cursor=0' }, ctx)
    expect(textOf(page)).toBe('stored text')
    expect(ctx.calls.read).toEqual([])
  })

  it('masks a first-page credential crossing a wrapped row and counts it once', async () => {
    const ctx = ctxOf()
    const source = ' '.repeat(2038) + 'sk_live_51SplitSecret9999 next row'
    const uri = spillLocator(await ctx.artifacts.put(new TextEncoder().encode(source)))
    const page = await readTool.execute({ path: uri }, ctx)
    expect(textOf(page)).toContain('next row')
    expect(textOf(page)).not.toMatch(/sk_live|SplitSecret/)
    expect(page.details).toMatchObject({ pageEvidence: [{ kind: 'sk', count: 1 }] })
  })

  it('retains assignment evidence when the value begins a wrapped row', async () => {
    const ctx = ctxOf()
    const bytes = Buffer.from(' '.repeat(2048 - 'password='.length) + 'password=opaque-fixture rest')
    const page = await readTool.execute({ path: spillLocator(await ctx.artifacts.put(bytes)) }, ctx)
    expect(textOf(page)).toContain('2\t[REDACTED] rest')
    expect(page.details).toMatchObject({ pageEvidence: [{ kind: 'assigned', count: 1 }] })
  })
  it('bounds the first page index of an uploaded text attachment', async () => {
    const base = ctxOf()
    const bytes = Buffer.from('password=fixture '.repeat(9000))
    const page = await readTool.execute(
      { path: 'session-file://2/1' },
      {
        ...base,
        session: {
          ...base.session,
          readAttachment: async () => ({ bytes, name: 'log', mimeType: 'text/plain' }),
        },
      },
    )
    expect(page.isError).toBe(true)
    expect(textOf(page)).not.toContain('password=fixture')
  })

  it('has a complete definition', () => {
    expect(checkToolDef(readTool)).toEqual({ ok: true })
    expect(readTool.name).toBe('read')
  })

  it('declares itself read-only, replay-safe and never in need of approval', () => {
    expect(readTool.meta).toEqual({
      resultPolicy: { volatility: 'volatile', rereadCost: 'cheap' },
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
      replay: 'safe',
      costHint: {},
      deferLoading: false,
      requiresApproval: 'never',
      paths: [
        { arg: 'path', access: 'read', nonWorkspaceSchemes: ['artifact', 'session-file', 'session-image'] },
        { arg: 'save_to', access: 'write' },
      ],
    })
  })

  it('shows the model path, offset and limit, each described, and one static description', () => {
    expect(Object.keys(readTool.modelParameters?.properties ?? {})).toEqual(['path', 'offset', 'limit'])
    for (const field of Object.values(readTool.modelParameters?.properties ?? {}))
      expect((field as { description?: string }).description).toBeTruthy()
    expect(readTool.description).toContain('each line starts with its line number and a tab')
    expect(readTool.description).not.toMatch(/session-|save_to|max_edge|artifact/)
  })

  it('returns numbered lines under a header naming the path and range, and honours offset/limit', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'l1\nl2\nl3\nl4' } })
    const all = await readTool.execute({ path: 'a.txt' }, ctx)
    expect(all.content[0]).toEqual({
      type: 'text',
      text: 'a.txt, lines 1-4 of 4\n1\tl1\n2\tl2\n3\tl3\n4\tl4',
    })
    const part = await readTool.execute({ path: 'a.txt', offset: 2, limit: 2 }, ctx)
    // A page ended by limit says where to continue, the same as one ended by the size of the output.
    expect(textOf(part)).toBe('a.txt, lines 2-3 of 4\n2\tl2\n3\tl3\n[1 more lines; continue with offset=4]')
    expect(textOf(await readTool.execute({ path: 'a.txt', offset: 3, limit: 2 }, ctx))).toBe(
      'a.txt, lines 3-4 of 4\n3\tl3\n4\tl4',
    )
  })

  it('stops a page at 2,000 lines when no limit is given', async () => {
    const ctx = ctxOf({ outputMaxBytes: 65536, files: { 'a.txt': 'x\n'.repeat(2500) } })
    const page = textOf(await readTool.execute({ path: 'a.txt' }, ctx))
    expect(page.startsWith('a.txt, lines 1-2000 of 2500\n')).toBe(true)
    expect(page.endsWith('\n[500 more lines; continue with offset=2001]')).toBe(true)
  })

  it('counts a negative offset from the end', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'l1\nl2\nl3\nl4\n' } })
    expect(textOf(await readTool.execute({ path: 'a.txt', offset: -2 }, ctx))).toBe(
      'a.txt, lines 3-4 of 4\n3\tl3\n4\tl4',
    )
    expect(textOf(await readTool.execute({ path: 'a.txt', offset: -3, limit: 1 }, ctx))).toBe(
      'a.txt, lines 2-2 of 4\n2\tl2\n[2 more lines; continue with offset=3]',
    )
    // Further back than the file is long is the whole file.
    expect(rowsOf(await readTool.execute({ path: 'a.txt', offset: -99 }, ctx))).toBe(
      '1\tl1\n2\tl2\n3\tl3\n4\tl4',
    )
  })

  it('takes offset and limit written as strings, and still refuses what is not a number', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'l1\nl2\nl3\nl4' } })
    const args = { path: 'a.txt', offset: '2', limit: '1' }
    expect(Value.Check(readTool.parameters, args)).toBe(true)
    expect(rowsOf(await readTool.execute(args, ctx))).toBe('2\tl2\n[2 more lines; continue with offset=3]')
    expect(rowsOf(await readTool.execute({ path: 'a.txt', offset: '-1' }, ctx))).toBe('4\tl4')
    for (const bad of [{ offset: 'two' }, { limit: '0' }, { limit: 0 }, { offset: 1.5 }, { limit: '' }])
      expect(Value.Check(readTool.parameters, { path: 'a.txt', ...bad })).toBe(false)
  })

  it('treats a trailing newline as ending the last line, not starting an empty one', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'l1\nl2\n', 'b.txt': 'l1\nl2\n\n' } })
    expect(rowsOf(await readTool.execute({ path: 'a.txt' }, ctx))).toBe('1\tl1\n2\tl2')
    // A genuinely blank final line is still shown; only the terminator is dropped.
    expect(rowsOf(await readTool.execute({ path: 'b.txt' }, ctx))).toBe('1\tl1\n2\tl2\n3\t')
  })

  it('leaves the carriage return of a CRLF line ending out of what it shows', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'l1\r\nl2\r\n', 'b.txt': 'in\rside\r\n' } })
    const r = await readTool.execute({ path: 'a.txt' }, ctx)
    expect(rowsOf(r)).toBe('1\tl1\n2\tl2')
    expect(r.structured).toMatchObject({ sourceObservation: { viewComplete: true } })
    // Only the one that ends the line: a carriage return inside a line is content.
    expect(rowsOf(await readTool.execute({ path: 'b.txt' }, ctx))).toBe('1\tin\rside')
  })

  it('answers an offset past the end with the closing lines and the total, not an error', async () => {
    const ctx = ctxOf({
      files: { 'a.txt': 'l1\nl2', 'long.txt': Array.from({ length: 250 }, (_, i) => `r${i + 1}`).join('\n') },
    })
    const r = await readTool.execute({ path: 'a.txt', offset: 9 }, ctx)
    expect(r.isError).toBeUndefined()
    expect(textOf(r)).toBe(
      'a.txt, lines 1-2 of 2\n[offset 9 is past the end; the file has 2 lines, shown from line 1]\n1\tl1\n2\tl2',
    )
    const long = textOf(await readTool.execute({ path: 'long.txt', offset: 251 }, ctx))
    expect(long.startsWith('long.txt, lines 151-250 of 250\n[offset 251 is past the end;')).toBe(true)
    expect(long.endsWith('\n250\tr250')).toBe(true)
    expect(long).toContain('\n151\tr151\n')
    expect(long).not.toContain('\n150\tr150\n')
  })

  it('lists a directory: a header, one entry per line, marks for kinds, paging and no denied names', async () => {
    const ctx = ctxOf({
      files: { 'src/lib/x.ts': '', 'src/index.ts': '', 'src/b.ts': '', 'secrets/key.txt': '', 'top.txt': '' },
      entries: { '/work/proj/src': [{ name: 'link', kind: 'symlink' }] },
    })
    const listed = await readTool.execute({ path: 'src' }, ctx)
    expect(listed.isError).toBeUndefined()
    expect(textOf(listed)).toBe('src/, entries 1-4 of 4\nb.ts\nindex.ts\nlib/\nlink@')
    expect(textOf(await readTool.execute({ path: 'src/', offset: 2, limit: 2 }, ctx))).toBe(
      'src/, entries 2-3 of 4\nindex.ts\nlib/\n[1 more entries; continue with offset=4]',
    )
    expect(textOf(await readTool.execute({ path: 'src', offset: -1 }, ctx))).toBe(
      'src/, entries 4-4 of 4\nlink@',
    )
    const root = textOf(await readTool.execute({ path: '/work/proj' }, ctx))
    expect(root).toBe(
      '/work/proj/, entries 1-2 of 2\nsrc/\ntop.txt\n[1 entries not listed: denied by policy]',
    )
    const denied = await readTool.execute({ path: 'secrets' }, ctx)
    expect(denied.isError).toBe(true)
    expect(textOf(denied)).toContain('denied by policy')
    expect(textOf(denied)).not.toContain('key.txt')
    const outside = await readTool.execute(
      { path: '/elsewhere' },
      ctxOf({ files: { '/elsewhere/a.txt': '' } }),
    )
    expect(outside.details).toMatchObject({ code: 'FS_OUTSIDE_WORKSPACE' })
    expect(textOf(outside)).not.toContain('a.txt')
  })

  it.each(['EISDIR', 'ENOTDIR'])('lists a directory whose open fails with %s', async (code) => {
    const ctx = ctxOf({ files: { 'src/a.ts': '', 'src/lib/x.ts': '', 'top.txt': 'x' } }, code)
    expect(textOf(await readTool.execute({ path: 'src' }, ctx))).toBe('src/, entries 1-2 of 2\na.ts\nlib/')
    // A file in the place of a directory is still the failure it is.
    const under = ctxOf({ files: { 'top.txt': 'x' }, readErrors: { 'top.txt/x': { code: 'ENOTDIR' } } })
    const failed = await readTool.execute({ path: 'top.txt/x' }, under)
    expect(failed.details).toMatchObject({ code: 'ENOTDIR' })
  })

  it('sends a lean session only to tools it has', async () => {
    const ctx = ctxOf({
      files: { 'src/config.ts': '', 'b.bin': 'ab\u0000cd', 'd/x.txt': '' },
      readErrors: { 'a.txt/x': { code: 'ENOTDIR' }, 'locked.txt': { code: 'EACCES' } },
      listErrors: { '/work/proj/d': { code: 'EACCES' } },
    })
    for (const path of [
      'src/confg.ts',
      'nowhere/at/all.ts',
      'a.txt/x',
      'locked.txt',
      'b.bin',
      'd',
      'secrets',
    ]) {
      const result = await readTool.execute({ path }, ctx)
      expect(result.isError).toBe(true)
      expect(textOf(result)).not.toMatch(ABSENT_TOOL)
    }
    // The shared failure text names ls only for a session that has it.
    const standard = fakeToolContext({ readErrors: { 'a.txt/x': { code: 'ENOTDIR' } } })
    expect(textOf(await readTool.execute({ path: 'a.txt/x' }, standard))).toContain('use ls on its parent')
    expect(textOf(await readTool.execute({ path: 'a.txt/x' }, ctx))).toContain(
      'a path component is not a directory; check its parent and correct the path',
    )
  })

  it('shows 500 directory entries when no limit is given', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 501 }, (_, i) => [`d/f${String(i).padStart(3, '0')}.txt`, '']),
    )
    const page = textOf(await readTool.execute({ path: 'd' }, ctxOf({ outputMaxBytes: 65536, files })))
    expect(page.startsWith('d/, entries 1-500 of 501\n')).toBe(true)
    expect(page.endsWith('\nf499.txt\n[1 more entries; continue with offset=501]')).toBe(true)
  })

  it('names the resolved path of a missing file, close names beside it, and what to do next', async () => {
    const ctx = ctxOf({
      files: {
        'src/config.ts': '',
        'src/config.test.ts': '',
        'src/confg.ts': '',
        'src/zzz.ts': '',
        'src/unrelated.md': '',
        'secrets/token.txt': '',
      },
    })
    const next =
      'Do not look for it outside the workspace; if none of these is the file, read the directory to list it or search for the name with a shell command.'
    const near = textOf(await readTool.execute({ path: 'src/confg.tsx' }, ctx))
    expect(near).toBe(
      `read failed (ENOENT): /work/proj/src/confg.tsx does not exist. Similar names in /work/proj/src: confg.ts, config.ts. ${next}`,
    )
    // A missing directory names the nearest level that exists and what is close to the missing one.
    const deep = textOf(await readTool.execute({ path: 'scr/deep/config.ts' }, ctx))
    expect(deep).toContain('/work/proj/scr/deep/config.ts does not exist.')
    expect(deep).toContain('The nearest existing directory is /work/proj. Similar names in /work/proj: src.')
    expect(deep.endsWith(next)).toBe(true)
    // Names the path-deny rules refuse are never offered, beside the path or under a denied one.
    expect(textOf(await readTool.execute({ path: 'secret' }, ctx))).not.toContain('secrets')
    const inside = textOf(await readTool.execute({ path: 'secrets/token.tx' }, ctx))
    expect(inside).not.toContain('token.txt')
    expect(inside.endsWith(next)).toBe(true)
    const outside = textOf(
      await readTool.execute(
        { path: '/elsewhere/nope.txt' },
        ctxOf({ files: { '/elsewhere/note.txt': '' } }),
      ),
    )
    expect(outside).not.toContain('note.txt')
  })

  it('reports missing file and binary file as errors', async () => {
    const ctx = ctxOf({ files: { 'b.bin': 'ab\u0000cd' } })
    const missing = await readTool.execute({ path: 'nope' }, ctx)
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toContain('ENOENT')
    const bin = await readTool.execute({ path: 'b.bin' }, ctx)
    expect(bin.isError).toBe(true)
    expect(bin.details).toMatchObject({ code: 'FS_BINARY' })
    expect(textOf(bin)).toBe(
      'binary file (5 bytes, unrecognized format); read shows text only. Inspect it in the shell with file or xxd.',
    )
    const pdf = ctxOf({ files: { 'doc.pdf': '%PDF-1.7\n\u0000' } })
    expect(textOf(await readTool.execute({ path: 'doc.pdf' }, pdf))).toContain('(10 bytes, PDF document)')
  })

  it.each([
    ['ENOTDIR', 'not a directory', 'correct the path'],
    ['EACCES', 'permission denied', 'accessible path'],
    ['E_FS_DENIED', 'denied by file policy', 'allowed path'],
  ])('reports %s with safe path and recovery, without backend details', async (code, cause, next) => {
    const ctx = ctxOf({
      readErrors: { 'a.txt': { code, message: '/private/secret-root sk-private-backend-value-123456789' } },
    })
    const result = await readTool.execute({ path: 'a.txt' }, ctx)
    expect(result.details).toMatchObject({ code })
    expect(textOf(result)).toContain('a.txt')
    expect(textOf(result)).toContain(cause)
    expect(textOf(result)).toContain(next)
    expect(JSON.stringify(result)).not.toContain('/private/secret-root')
    expect(JSON.stringify(result)).not.toContain('sk-private')
  })

  it('names a missing file under a content-addressed directory instead of redacting the line', async () => {
    const digest = 'a'.repeat(24) + '627f3aad5d82e1c66e1a9ff7c70ee206617dc9a6219fb0c'
    const path = `fde-output/data-report/${digest}/4-report.md`
    const result = await readTool.execute({ path }, ctxOf())
    expect(result.details).toMatchObject({ code: 'ENOENT' })
    expect(textOf(result)).toContain(path)
    expect(textOf(result)).toContain('does not exist')
    expect(textOf(result)).not.toContain('REDACTED')
    // A credential shape in the path is still withheld, digest segment or not.
    const leaky = await readTool.execute({ path: `${digest}/sk-live-abcdefghijklmnop.md` }, ctxOf())
    expect(JSON.stringify(leaky)).not.toContain('sk-live-abcdefghijklmnop')
  })

  it('scans only the first 8 KB for the NUL that marks a binary file', async () => {
    // The bound is what keeps the check cheap on a large file. It is pinned rather than left
    // implicit: a NUL past it is not detected, and that is a known consequence, not an accident.
    const ctx = ctxOf({
      files: { 'late.bin': `${'a'.repeat(8192)}\u0000`, 'early.bin': `${'a'.repeat(8191)}\u0000` },
    })
    expect((await readTool.execute({ path: 'late.bin' }, ctx)).isError).toBeUndefined()
    expect((await readTool.execute({ path: 'early.bin' }, ctx)).isError).toBe(true)
  })

  it('hands the filesystem the path it was given, unchanged', async () => {
    // Rewriting the path here would mean the layer that enforces the workspace boundary checks one
    // string while the tool opens another.
    const ctx = ctxOf({ files: { '/work/proj/a.txt': 'x' } })
    await readTool.execute({ path: './a.txt' }, ctx)
    expect(ctx.calls.read[0]?.path).toBe('./a.txt')
  })

  it('bounds how many bytes it pulls off the filesystem', async () => {
    const ctx = ctxOf({ files: { 'big.txt': 'a'.repeat(MAX_READ_BYTES + 100) } })
    const r = await readTool.execute({ path: 'big.txt' }, ctx)
    // The read itself is capped, so the process never holds the whole file.
    expect(ctx.calls.read[0]?.opts?.limit).toBe(MAX_READ_BYTES + 1)
    expect(r.structured).toEqual({ sourceObservation: { captureComplete: false, viewComplete: false } })
    expect(textOf(r)).toContain(`only the first ${MAX_READ_BYTES} bytes`)
    expect(byteLength(textOf(r))).toBeLessThanOrEqual(outputLimits(8192).maxBytes)
  })

  it('cuts the byte-capped text back to a line boundary instead of showing a half line', async () => {
    // The cap lands wherever 4 MiB lands, almost always mid-line. Numbering that fragment as if it
    // were a whole line invites an edit against text the file does not contain, so it is dropped.
    const width = 10
    const line = 'x'.repeat(width - 1)
    const lastWhole = Math.floor(MAX_READ_BYTES / width)
    expect(Number.isInteger(MAX_READ_BYTES / width)).toBe(false)
    const ctx = ctxOf({ files: { 'big.txt': `${line}\n`.repeat(lastWhole + 10) } })
    const page = textOf(await readTool.execute({ path: 'big.txt', offset: lastWhole - 2 }, ctx))
    expect(page.slice(page.lastIndexOf('\n') + 1)).toBe(`${lastWhole}\t${line}`)
    // The line the cap fell inside is absent entirely, not shown truncated.
    expect(page).not.toContain(`${lastWhole + 1}\t`)
  })

  it('pages a long file instead of cutting it, and never stores it', async () => {
    const lines = Array.from({ length: 400 }, (_, i) => `row ${i + 1} ${'a'.repeat(80)}`)
    const ctx = ctxOf({ files: { 'long.txt': lines.join('\n') } })
    const observed = await readTool.execute({ path: 'long.txt' }, ctx)
    expect(observed.structured).toEqual({
      sourceObservation: {
        captureComplete: true,
        viewComplete: false,
        version: expect.stringMatching(/^sha256:/),
      },
    })
    const first = textOf(observed)
    expect(byteLength(first)).toBeLessThanOrEqual(outputLimits(8192).maxBytes)
    expect(first).not.toContain('[truncated')
    const next = Number(/more lines; continue with offset=(\d+)\]$/.exec(first)?.[1])
    // The next page starts at the line after the last one shown: nothing is lost in between.
    expect(first).toContain(`${next - 1}\trow ${next - 1} `)
    expect(rowsOf(await readTool.execute({ path: 'long.txt', offset: next, limit: 1 }, ctx))).toContain(
      `${next}\t${lines[next - 1]}\n[`,
    )
    expect(ctx.calls.artifacts).toHaveLength(0)
    // The page is as large as the context allows, not a fixed 8 KiB.
    const wide = ctxOf({ outputMaxBytes: 16384, files: { 'long.txt': lines.join('\n') } })
    const page = textOf(await readTool.execute({ path: 'long.txt' }, wide))
    expect(byteLength(page)).toBeGreaterThan(8192)
    expect(byteLength(page)).toBeLessThanOrEqual(16384)
  })

  it('cuts a line too long for a page and says so, keeping real line numbers', async () => {
    const ctx = ctxOf({ files: { 'min.js': `a\n${'z'.repeat(5000)}\nc` } })
    const page = textOf(await readTool.execute({ path: 'min.js' }, ctx))
    expect(page).toContain('2\tzzz')
    expect(page).toContain('[line cut at 2048 of 5000 bytes]')
    expect(page.endsWith('3\tc')).toBe(true)
  })

  it('does not attach a ref when the output fits', async () => {
    const ctx = ctxOf({ files: { 'a.txt': 'short' } })
    const r = await readTool.execute({ path: 'a.txt' }, ctx)
    expect(r.content).toHaveLength(1)
  })

  it('decodes invalid utf-8 instead of throwing', async () => {
    const ctx = ctxOf({ files: { 'a.txt': new Uint8Array([0xff, 0xfe, 0x41]) } })
    const r = await readTool.execute({ path: 'a.txt' }, ctx)
    expect(r.isError).toBeUndefined()
    expect(textOf(r)).toContain('A')
  })
})

describe('read of an artifact the output guard stored', () => {
  const enc = new TextEncoder()
  const store = async (ctx: FakeToolContext, text: string | Uint8Array): Promise<string> =>
    spillLocator(
      await ctx.artifacts.put(typeof text === 'string' ? enc.encode(text) : text, { mime: 'text/plain' }),
    )
  const sha = 'a'.repeat(64)

  // Reads to the end the way a model would: follow the continuation hint until there is none. Every
  // page has to fit the output limit.
  async function readAll(ctx: FakeToolContext, path: string): Promise<string[]> {
    const rows: string[] = []
    for (let offset = 1; ; ) {
      const text = textOf(await readTool.execute({ path, offset }, ctx))
      expect(byteLength(text)).toBeLessThanOrEqual(outputLimits(8192).maxBytes)
      rows.push(
        ...text
          .split('\n')
          .filter((l) => /^\d+\t/.test(l))
          .map((l) => l.replace(/^\d+\t/, '')),
      )
      const next = /continue with offset=(\d+)\]$/.exec(text)
      if (!next) return rows
      offset = Number(next[1])
    }
  }

  it('pages a stored output back in full: many lines, a few huge lines, wide characters', async () => {
    const ctx = ctxOf()
    const many = Array.from({ length: 133 }, (_, i) => `line ${i + 1} ${'x'.repeat(70)}`).join('\n')
    expect((await readAll(ctx, await store(ctx, many))).join('\n')).toBe(many)
    // A JSON result is tens of KB on a handful of lines: paging by line alone would leave most of it
    // out of reach, so long lines are shown as several.
    const huge = Array.from({ length: 8 }, (_, i) => `${i}:${'ab'.repeat(2400)}`).join('\n')
    expect((await readAll(ctx, await store(ctx, huge))).join('')).toBe(huge.replaceAll('\n', ''))
    const wide = '中'.repeat(5000)
    expect((await readAll(ctx, await store(ctx, wide))).join('')).toBe(wide)
    expect(ctx.calls.read).toHaveLength(0)
    expect(ctx.calls.artifacts).toHaveLength(3) // the pages were not put back into the store
  })

  it('honours offset and limit and reports a range past the end', async () => {
    const ctx = ctxOf()
    const path = await store(ctx, 'a\nb\nc\nd')
    expect(textOf(await readTool.execute({ path, offset: 2, limit: 2 }, ctx))).toBe(
      `${path}, lines 2-3 of 4\n2\tb\n3\tc\n[1 more lines; continue with offset=4]`,
    )
    expect(rowsOf(await readTool.execute({ path, offset: 9 }, ctx))).toBe(
      '[offset 9 is past the end; the artifact has 4 lines, shown from line 1]\n1\ta\n2\tb\n3\tc\n4\td',
    )
  })

  it.each([
    ['a locator without its size', `artifact://${sha}`, 'missing its ?size=', 0],
    ['a locator with a stray parameter', `artifact://${sha}?size=3&x=1`, 'artifact locator', 0],
    ['a size no number holds exactly', `artifact://${sha}?size=99999999999999999999`, 'artifact locator', 0],
    ['an artifact that is not stored', `artifact://${sha}?size=3`, 'artifact not found', 1],
    [
      'an artifact too large to hold',
      `artifact://${sha}?size=${MAX_ARTIFACT_READ_BYTES + 1}`,
      'too large',
      0,
    ],
  ])('refuses %s', async (_why, path, message, asked) => {
    const ctx = ctxOf()
    const r = await readTool.execute({ path }, ctx)
    expect(r.isError).toBe(true)
    expect(textOf(r)).toContain(message)
    expect(r.details).toMatchObject({ code: 'FS_ARTIFACT_READ' })
    // A refusal that can be decided from the locator alone never reaches the store.
    expect(ctx.calls.artifactGets).toHaveLength(asked)
  })

  it('refuses a stored size that is wrong and content that is not text', async () => {
    const ctx = ctxOf()
    const wrongSize = (await store(ctx, 'hello')).replace(/size=5$/, 'size=6')
    expect(textOf(await readTool.execute({ path: wrongSize }, ctx))).toContain('size mismatch')
    const binary = await readTool.execute({ path: await store(ctx, new Uint8Array([97, 0, 98])) }, ctx)
    expect(binary.isError).toBe(true)
    expect(textOf(binary)).toContain('binary')
    // A store may reject with something that is not an Error; that must come back as a failed read,
    // not escape execute() and end the turn.
    ctx.artifacts.get = () => Promise.reject(null)
    const hostile = await readTool.execute({ path: `artifact://${sha}?size=3` }, ctx)
    expect(hostile.isError).toBe(true)
    expect(textOf(hostile)).toContain('read failed')
  })
})

it('reads session images through the session port and fails closed on older runtimes', async () => {
  const ctx = ctxOf()
  const path = 'session-image://12/1,34/2'
  expect((await readTool.execute({ path }, ctx)).isError).toBe(true)
  expect(ctx.calls.read).toEqual([])
  const content = [{ type: 'text' as const, text: 'image index' }]
  const withImages = {
    ...ctx,
    session: {
      ...ctx.session,
      readImages: async (input: { path: string; offset?: number; limit?: number }) => {
        expect(input).toEqual({ path: 'session-image://list', offset: 21, limit: 5 })
        return { content }
      },
    },
  }
  expect(await readTool.execute({ path: 'Session-Image://list', offset: 21, limit: 5 }, withImages)).toEqual({
    content,
  })
  expect(ctx.calls.read).toEqual([])
})

it('reads confined local PNG/JPEG bytes as model images, downsizes them, and falls back honestly for text models', async () => {
  for (const format of ['png', 'jpeg'] as const) {
    const bytes = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: 'red' } })
      .toFormat(format)
      .toBuffer()
    const base = ctxOf({ cwd: '/w', files: { '/w/picture': bytes } })
    const received: Uint8Array[] = []
    const ctx = {
      ...base,
      session: {
        ...base.session,
        imageInputPolicy: async () => ({
          supported: true,
          maxWidth: 100,
          maxHeight: 100,
          maxBytes: 100000,
          maxPixels: 10000,
        }),
        imageInput: async ({ bytes, mimeType }: { bytes: Uint8Array; mimeType: string }) => {
          received.push(bytes)
          const ref = await base.artifacts.put(bytes, { mime: mimeType })
          return { content: [{ type: 'image' as const, ref, mime: mimeType }] }
        },
      },
    }
    const result = await readTool.execute({ path: 'picture' }, ctx)
    expect(result.content[0]?.type).toBe('image')
    expect(await sharp(received[0]).metadata()).toMatchObject({ width: 100, height: 50 })
    expect(base.calls.read[0]?.path).toBe('picture')
    const attachmentContext = {
      ...ctx,
      session: {
        ...ctx.session,
        readAttachment: async () => ({ bytes, name: `uploaded.${format}`, mimeType: `image/${format}` }),
      },
    }
    const readsBefore = [...base.calls.read]
    const uploaded = await readTool.execute({ path: 'session-file://3/1' }, attachmentContext)
    expect(uploaded.content[0]?.type).toBe('image')
    expect(await sharp(received[1]).metadata()).toMatchObject({ width: 100, height: 50 })
    expect(base.calls.read).toEqual(readsBefore)
    const refusedUpload = await readTool.execute(
      { path: 'session-file://3/1' },
      {
        ...attachmentContext,
        session: {
          ...attachmentContext.session,
          imageInputPolicy: async () => ({
            supported: false,
            maxWidth: 100,
            maxHeight: 100,
            maxBytes: 100000,
            maxPixels: 10000,
          }),
        },
      },
    )
    expect(textOf(refusedUpload)).toContain('pixels were not inspected')
    expect(received).toHaveLength(2)
    const fallback = await readTool.execute(
      { path: 'picture' },
      {
        ...ctx,
        session: {
          ...ctx.session,
          imageInputPolicy: async () => ({
            supported: false,
            maxWidth: 100,
            maxHeight: 100,
            maxBytes: 100000,
            maxPixels: 10000,
          }),
        },
      },
    )
    expect(textOf(fallback)).toContain('pixels were not inspected')
    expect(received).toHaveLength(2)
    base.mem.files.set('/w/picture', Uint8Array.of(0x89, 0x50, 0x4e, 0x47))
    expect((await readTool.execute({ path: 'picture' }, ctx)).isError).toBe(true)
  }
})

it('copies authorized originals with the writing policy and verifies the actual exclusive-create receipt', async () => {
  const { resolveToolCallPolicy } = await import('@agnes/extension-api')
  const { createHash } = await import('node:crypto')
  const sha256Hex = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
  const bytes = new Uint8Array([0, 1, 250, 255])
  const base = ctxOf()
  const files = new Map<string, Uint8Array>()
  const ctx = {
    ...base,
    session: {
      ...base.session,
      readAttachment: async () => ({ bytes, name: 'original.bin', mimeType: 'application/octet-stream' }),
    },
    fs: {
      ...base.fs,
      resolveResource: async (raw: string) => base.cwd + '/' + raw,
      create: async (path: string, content: Uint8Array) => {
        if (files.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
        files.set(path, content.slice())
        return { size: content.length, sha256: sha256Hex(content) }
      },
    },
  }
  expect(resolveToolCallPolicy(readTool, { path: 'session-file://3/1' }).isReadOnly).toBe(true)
  const args = { path: 'session-file://3/1', save_to: 'copies/original.bin' }
  expect(resolveToolCallPolicy(readTool, args)).toMatchObject({
    isReadOnly: false,
    isDestructive: true,
    requiresApproval: 'destructive',
    replay: 'never',
  })
  const copied = await readTool.execute(args, ctx)
  expect(copied.isError).not.toBe(true)
  expect(copied.details).toMatchObject({ size: bytes.length, sha256: sha256Hex(bytes) })
  expect([...files.values()]).toEqual([bytes])
  const windows = {
    ...ctx,
    cwd: 'C:/Work',
    platform: { ...base.platform, fs: { caseSensitive: false, pathSep: '\\' as const } },
    fs: { ...ctx.fs, resolveResource: async () => 'c:\\work\\copies\\original.bin' },
  }
  expect((await readTool.execute(args, windows)).isError).not.toBe(true)
  const unc = {
    ...windows,
    cwd: '\\\\server\\share\\work',
    fs: { ...ctx.fs, resolveResource: async () => '\\\\server\\share\\work\\copies\\original.bin' },
  }
  expect((await readTool.execute(args, unc)).isError).not.toBe(true)
  const alias = {
    ...windows,
    fs: { ...ctx.fs, resolveResource: async () => 'C:\\Work\\other\\original.bin' },
  }
  expect((await readTool.execute(args, alias)).isError).toBe(true)
  expect(files.size).toBe(3)
  expect((await readTool.execute(args, ctx)).isError).toBe(true)
  expect(
    (
      await readTool.execute(
        { ...args, save_to: 'another' },
        { ...ctx, fs: { ...ctx.fs, create: async () => ({ size: 1, sha256: 'a'.repeat(64) }) } },
      )
    ).isError,
  ).toBe(true)
  expect((await readTool.execute(args, { ...ctx, fs: base.fs })).isError).toBe(true)
})

it.each([
  '/absolute',
  '../escape',
  'a/../b',
  'a//b',
  'C:/drive',
  'a\\b',
  'a/CON.txt',
  'LPT1',
  'nul',
  'a/x.',
  'a/x ',
  'a/COM¹.txt',
  'a/b:stream',
  'a/\u0000x',
])('refuses save_to %s before reading an original', async (save_to) => {
  const base = ctxOf()
  const result = await readTool.execute({ path: 'session-file://3/1', save_to }, base)
  expect(result.isError).toBe(true)
  expect(base.calls.read).toEqual([])
  expect(base.mem.files.size).toBe(0)
})
