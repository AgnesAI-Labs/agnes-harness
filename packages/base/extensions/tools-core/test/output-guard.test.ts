import type { ArtifactRef } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import {
  byteLength,
  callOutputLimitBytes,
  type GuardedBlock,
  guardOutput,
  guardOutputSet,
  OUTPUT_LIMITS,
  outputLimits,
  parseSpillLocator,
  refBlock,
  spillLocator,
} from '../src/guards/output.js'
import { canCollapse, collapseRepeatedLines } from '../src/guards/repeated-output.js'
import { readTool } from '../src/tools/read.js'

// These cases were written against an 8 KiB limit, and the sizes below are built from it, so they
// ask for that limit explicitly instead of taking the deployment default.
const SMALL = 8192
const { maxBytes, maxLines, headBytes, tailBytes } = outputLimits(SMALL)
const CALL_OUTPUT_LIMIT_BYTES = SMALL
const ctxOf = (o: Parameters<typeof fakeToolContext>[0] = {}) =>
  fakeToolContext({ outputMaxBytes: SMALL, ...o })

// What the note may add to a cut result. It carries the locator and the way back to the text, so it
// is longer than a bare "stored as artifact"; the bound is on the note, not on the cut text.
const NOTE_ROOM = 320

describe('guardOutput', () => {
  it('collapses only adjacent numeric variants, retaining errors, status and the final screen with one-call recovery', async () => {
    const tail = Array.from({ length: 40 }, (_, i) => `tail ${i}中\r\n`).join('')
    const text =
      'Error E1\nError E2\nError E2\n' +
      'build 1 at 12:30:01 50%\n'.repeat(70) +
      'different\n[exit 1]\n' +
      tail
    const ctx = ctxOf({ collapseRepeatedOutput: true })
    const result = await guardOutput(ctx, text, { collapse: true })
    expect(result.text).toContain('Error E1\nError E2\n')
    expect(result.text).toContain('… repeated 69 times …')
    expect(result.text).toContain('different\n[exit 1]\n')
    expect(result.text.endsWith(tail)).toBe(true)
    expect(result.truncated).toBe(false)
    const read = await readTool.execute({ path: spillLocator(result.ref!) }, ctx)
    const restored = (read.content[0] as { text: string }).text
    expect(restored).toContain('build 1 at 12:30:01 50%')
    expect(restored).toContain('tail 39中')
    expect(restored).not.toContain('call read again')
    const numbered = restored
      .split('\n')
      .filter((line) => /^\d+\t/.test(line))
      .map((line) => line.replace(/^\d+\t/, ''))
    expect(numbered.join('\n')).toBe(text.replace(/\n$/, ''))
    expect(new TextDecoder().decode(await ctx.artifacts.get(result.ref!))).toBe(text)
    expect(await guardOutput(ctxOf(), text, { collapse: true })).toEqual({ text, truncated: false })
    expect(
      collapseRepeatedLines('compiling source 1\ncompiling source 2\ncompiling source 3\n' + tail),
    ).toContain('… repeated 2 times …')
    const distinct = 'alpha\nbeta\ngamma\n' + tail
    expect(collapseRepeatedLines(distinct)).toBe(distinct)
    const restricted = ctxOf({ collapseRepeatedOutput: true })
    Object.assign(restricted.tools, { availability: () => ({ status: 'unavailable', reason: 'policy' }) })
    expect(await guardOutput(restricted, text, { collapse: true })).toEqual({ text, truncated: false })
    const failed = ctxOf({ collapseRepeatedOutput: true, artifactsFail: 'offline' })
    expect(await guardOutput(failed, text, { collapse: true })).toEqual({ text, truncated: false })
  })

  it('collapses before truncation and stores the original rather than the collapsed view', async () => {
    const text = 'compiling source\n'.repeat(1000) + 'x'.repeat(10000) + '\n[exit 0]'
    const ctx = ctxOf({ collapseRepeatedOutput: true })
    const result = await guardOutput(ctx, text, { collapse: true })
    expect(result.truncated).toBe(true)
    expect(result.text).toContain('… repeated')
    expect(result.text.endsWith('[exit 0]')).toBe(true)
    expect(new TextDecoder().decode(await ctx.artifacts.get(result.ref!))).toBe(text)
  })

  it.each([
    ['plain lines', 'step 1\nstep 2\n', 'warning\n', false, true],
    ['a bracketed log', '[12:00:01] step 1\n[12:00:02] step 2\n', '', false, true],
    ['a log that ends in JSON', 'step 1\n[\n  1,\n  2\n]\n', '', false, true],
    ['a JSON array', '\n [\n  1,\n  2\n]\n', '', false, false],
    ['a JSON object after a byte order mark', '\ufeff{\n  "a": 1\n}\r\n', '', false, false],
    ['JSON on stderr only', 'step 1\n', '{ "a": 1 }', false, false],
    ['JSON records', '{"id":1}\n{"id":2}\n', '', false, false],
    ['JSON arrays on stderr', '', '[1, 2]\r\n[3, 4]\r\n', false, false],
    ['only a part of the output', 'step 1\nstep 2\n', '', true, false],
  ])('decides from the raw streams whether %s may collapse', (_name, stdout, stderr, partial, expected) => {
    expect(canCollapse({ stdout, stderr }, partial)).toBe(expected)
  })

  it('passes small output through without touching the artifact store', async () => {
    const ctx = ctxOf()
    const r = await guardOutput(ctx, 'hello')
    expect(r).toEqual({ text: 'hello', truncated: false })
    expect(ctx.calls.artifacts).toHaveLength(0)
  })

  it('passes output that sits exactly on both limits', async () => {
    const ctx = ctxOf()
    const text = `${'x'.repeat(maxBytes - maxLines + 1)}${'\n'.repeat(maxLines - 1)}`
    expect(text.length).toBe(maxBytes)
    expect(text.split('\n')).toHaveLength(maxLines)
    expect((await guardOutput(ctx, text)).truncated).toBe(false)
    expect(ctx.calls.artifacts).toHaveLength(0)
  })

  it('spills over the character limit, keeping head and tail', async () => {
    const ctx = ctxOf()
    const big = 'x'.repeat(maxBytes + 1)
    const r = await guardOutput(ctx, big)
    expect(r.truncated).toBe(true)
    expect(r.ref?.size).toBe(big.length)
    expect(r.page).toMatchObject({
      total_bytes: big.length,
      offset: 0,
      length: headBytes,
      next_cursor: headBytes,
    })
    const next = await readTool.execute(
      { path: r.page!.artifact_uri + '&cursor=' + r.page!.next_cursor },
      ctx,
    )
    expect(next.structured).toMatchObject({ pagedSource: true, offset: headBytes, next_cursor: null })
    expect(next.content[0]).toEqual({ type: 'text', text: big.slice(headBytes) })
    expect(ctx.calls.artifacts).toHaveLength(1)
    expect(r.text.startsWith('x'.repeat(headBytes))).toBe(true)
    expect(r.text.endsWith('x'.repeat(tailBytes))).toBe(true)
    expect(r.text).toContain('[truncated')
    // Which limit was hit is part of the message, so the model is told why it lost the middle.
    expect(r.text).toContain(`over the ${maxBytes}-byte limit`)
    expect(r.text).not.toContain('line limit')
    const secretPayload =
      'a'.repeat(headBytes - 9) + ' sk_live_51SplitCursorSecret9999 ' + 'z'.repeat(maxBytes)
    const secretSpill = await guardOutput(ctx, secretPayload)
    const maskedPage = await readTool.execute(
      { path: secretSpill.page!.artifact_uri + '&cursor=' + secretSpill.page!.next_cursor },
      ctx,
    )
    expect(maskedPage.content[0]).toMatchObject({ type: 'text' })
    expect((maskedPage.content[0] as { text: string }).text).not.toContain('SplitCursorSecret9999')
    expect(
      (maskedPage.details as { pageEvidence?: unknown[] } | undefined)?.pageEvidence?.length,
    ).toBeGreaterThan(0)
  })

  it('counts the clipped stderr preview in the displayed bytes and lines', async () => {
    const stderr = '错误\n'.repeat(maxBytes)
    const result = await guardOutput(ctxOf(), `${'o'.repeat(maxBytes)}\n[stderr]\n${stderr}`, { stderr })
    const displayed = result.text.split(/\n\[truncated: [^\n]*\]\n/)
    expect(displayed).toHaveLength(2)
    expect(displayed[1]).toMatch(/^\[stderr\]\n/)
    expect(result.truncation).toMatchObject({
      shownBytes: displayed.reduce((sum, part) => sum + byteLength(part), 0),
      shownLines: displayed.reduce((sum, part) => sum + part.split('\n').length, 0),
    })
  })

  it('refuses cursor pages whose redaction index exceeds its span budget', async () => {
    const ctx = ctxOf()
    const colored = Buffer.from('public\n' + '\x1b[31mx\x1b[0m'.repeat(8400))
    const coloredUri = spillLocator(await ctx.artifacts.put(colored))
    const first = await readTool.execute({ path: coloredUri + '&cursor=0' }, ctx)
    expect(first.content[0]).toMatchObject({ text: expect.stringContaining('public') })
    expect(first.isError).not.toBe(true)
    for (const value of ['password=fixture ', '\u200b']) {
      const bytes = new TextEncoder().encode(value.repeat(20_000))
      const uri = spillLocator(await ctx.artifacts.put(bytes))
      for (const offset of [0, 3]) {
        const page = await readTool.execute({ path: uri + '&cursor=' + offset }, ctx)
        expect(page).toMatchObject({ isError: true, details: { code: 'FS_ARTIFACT_READ' } })
        expect(page.content[0]).toMatchObject({ text: expect.stringContaining('span budget') })
      }
    }
  })

  it('budgets masked cursor pages in source coordinates and reuses the artifact scan', async () => {
    const ctx = ctxOf({ outputMaxBytes: 64 })
    const publicText = '中🙂remainder/'.repeat(30)
    const source =
      'x'.repeat(48) + ' ark-' + 'synthetic'.repeat(4) + ' ' + 'password=x '.repeat(4) + publicText
    const ref = await ctx.artifacts.put(new TextEncoder().encode(source))
    const uri = spillLocator(ref)
    const page = (offset: number) => readTool.execute({ path: uri + '&cursor=' + offset }, ctx)
    // A truncated UTF-8 prefix consumes three source bytes but renders as a single replacement.
    // A stray byte also renders as a replacement, expanding the displayed page.
    const malformed = Buffer.concat([
      Buffer.alloc(60, 97),
      Buffer.from([0xf0, 0x90, 0x80, 0xff, 0x80]),
      Buffer.from(' ark-' + 'synthetic'.repeat(9) + ' 中🙂end'),
    ])
    const malformedUri = spillLocator(await ctx.artifacts.put(malformed))
    let malformedText = ''
    let badOffset = 0
    do {
      const result = await readTool.execute({ path: malformedUri + '&cursor=' + badOffset }, ctx)
      const block = result.content[0] as { text: string }
      expect(result.isError).not.toBe(true)
      expect(byteLength(block.text)).toBeLessThanOrEqual(ctx.outputMaxBytes)
      malformedText += block.text
      const end = (result.structured as { next_cursor: number | null }).next_cursor ?? malformed.length
      expect(end).toBeGreaterThan(badOffset)
      badOffset = end
    } while (badOffset < malformed.length)
    expect(malformedText).toBe('a'.repeat(60) + '��� [REDACTED][REDACTED] 中🙂end')
    const first = await page(0)
    expect(first.content[0]).toMatchObject({ text: 'x'.repeat(48) + ' [REDACTED]' })
    expect(first.details).toMatchObject({ pageEvidence: [{ kind: 'vendor', count: 1 }] })
    let cursor = (first.structured as { next_cursor: number }).next_cursor
    let rendered = ''
    const decode = vi.spyOn(TextDecoder.prototype, 'decode')
    try {
      while (cursor < ref.size) {
        const next = await page(cursor)
        const text = (next.content[0] as { text: string }).text
        expect(byteLength(text)).toBeLessThanOrEqual(ctx.outputMaxBytes)
        rendered += text
        const end = (next.structured as { next_cursor: number | null }).next_cursor ?? ref.size
        expect(end).toBeGreaterThan(cursor)
        cursor = end
      }
      expect(decode.mock.calls.every(([input]) => (input?.byteLength ?? 0) < ref.size)).toBe(true)
    } finally {
      decode.mockRestore()
    }
    expect(rendered).toContain('password=[REDACTED] '.repeat(4) + publicText)
  })

  it('spills over the line limit even when the text is small, and says so', async () => {
    const ctx = ctxOf()
    // Short lines, so the character limit is nowhere near reached and only the line count can be
    // what triggered the spill.
    const r = await guardOutput(ctx, Array.from({ length: maxLines + 1 }, () => 'x').join('\n'))
    expect(r.truncated).toBe(true)
    expect(r.text).toContain(`over the ${maxLines}-line limit`)
    expect(r.text).not.toContain('character')
  })

  it('names both limits when both are exceeded', async () => {
    const ctx = ctxOf()
    const r = await guardOutput(ctx, `${'y'.repeat(maxBytes)}\n`.repeat(maxLines))
    expect(r.text).toContain(`over the ${maxBytes}-byte and ${maxLines}-line limits`)
  })

  it('never returns more text than it was given', async () => {
    // Head and tail are cut from the same string, so on a text shorter than head+tail they would
    // overlap and the "truncated" output would repeat the middle — longer than the original.
    const ctx = ctxOf()
    const many = '\n'.repeat(maxLines)
    const r = await guardOutput(ctx, many)
    expect(r.truncated).toBe(true)
    expect(r.text.length).toBeLessThan(many.length + NOTE_ROOM)
    expect(r.text.replaceAll('\n', '').startsWith('[truncated')).toBe(true)
  })

  it('drops the middle rather than sampling it twice', async () => {
    const ctx = ctxOf()
    const text = `${'A'.repeat(headBytes)}${'B'.repeat(5000)}${'C'.repeat(tailBytes)}`
    const r = await guardOutput(ctx, text)
    expect(r.text).not.toContain('B')
    expect(r.text.startsWith('A'.repeat(headBytes))).toBe(true)
    expect(r.text.endsWith('C'.repeat(tailBytes))).toBe(true)
    expect(r.text.length).toBeLessThanOrEqual(headBytes + tailBytes + NOTE_ROOM)
  })

  it('stores the whole text, not the truncated view', async () => {
    const ctx = ctxOf()
    const text = `${'A'.repeat(headBytes)}${'B'.repeat(5000)}${'C'.repeat(tailBytes)}`
    const r = await guardOutput(ctx, text)
    const stored = new TextDecoder().decode(ctx.calls.artifacts[0]?.bytes as Uint8Array)
    expect(stored).toBe(text)
    expect(ctx.calls.artifacts[0]?.mime).toBe('text/plain')
    // The note names the stored text by the locator read and grep accept, and says how to use it.
    const ref = r.ref as ArtifactRef
    expect(r.text).toContain(
      `full output stored at ${spillLocator(ref)}. To read the rest, call read with that full path, ?size= included`,
    )
    expect(parseSpillLocator(spillLocator(ref))).toEqual({
      sha256: ref.sha256,
      size: ref.size,
      mime: 'text/plain',
    })
  })

  it('passes an explicit mime through to the artifact store', async () => {
    const ctx = ctxOf()
    await guardOutput(ctx, 'z'.repeat(maxBytes + 1), { mime: 'text/x-diff' })
    expect(ctx.calls.artifacts[0]?.mime).toBe('text/x-diff')
  })

  it('bounds a stored artifact and keeps decodable UTF-8 at both ends of the omitted middle', async () => {
    const ctx = ctxOf()
    const text = 'prefix' + '界🌲'.repeat(2_400_000) + 'suffix'
    const result = await guardOutput(ctx, text)
    const bytes = await ctx.artifacts.get(result.ref!)
    expect(bytes.byteLength).toBeLessThanOrEqual(16 * 1024 * 1024)
    expect(result.page?.total_bytes).toBe(bytes.byteLength)
    const stored = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    expect(stored.startsWith('prefix界🌲')).toBe(true)
    expect(stored.endsWith('界🌲suffix')).toBe(true)
    expect(stored).toContain('[artifact size limit reached; middle omitted]')
    const log = ('progress ' + 'x'.repeat(16_384) + '\n').repeat(1024)
    const bounded = await guardOutput(ctxOf({ collapseRepeatedOutput: true }), log, { collapse: true })
    expect(bounded.text).toContain('bounded output stored')
    expect(bounded.truncation?.totalBytes).toBe(byteLength(log))
  })

  it('does not split a surrogate pair at the head or tail boundary', async () => {
    const ctx = ctxOf()
    // An emoji straddling the head cut and another straddling the tail cut.
    const text = `${'a'.repeat(headBytes - 1)}😀${'b'.repeat(5000)}😀${'c'.repeat(tailBytes - 1)}`
    const r = await guardOutput(ctx, text)
    for (const code of [...r.text].map((c) => c.codePointAt(0) as number))
      expect(code < 0xd800 || code > 0xdfff).toBe(true)
  })

  it('still truncates when the artifact store fails, and says the text was not stored', async () => {
    // Failing open here would put the whole unbounded output into the model's context, which is the
    // one thing this guard exists to prevent.
    const ctx = ctxOf({ artifactsFail: 'artifact store offline' })
    const big = 'x'.repeat(maxBytes + 1)
    const r = await guardOutput(ctx, big)
    expect(r.truncated).toBe(true)
    expect(r.ref).toBeUndefined()
    expect(r.text.length).toBeLessThanOrEqual(headBytes + tailBytes + NOTE_ROOM)
    expect(r.text).toContain('could not be stored')
    expect(r.text).toContain('artifact store offline')
  })

  it('cuts a huge store failure message instead of letting the note grow past the limits', async () => {
    // The note is the only part of a guarded result no limit applies to, and the message inside it
    // is written by whichever backend just failed. Uncut, a storage outage becomes the unbounded
    // context this guard exists to prevent.
    const ctx = ctxOf({ artifactsFail: `store offline ${'m'.repeat(100 * 1024)}` })
    const r = await guardOutput(ctx, 'x'.repeat(maxBytes + 1))
    expect(r.text.length).toBeLessThanOrEqual(headBytes + tailBytes + 400)
    // The message is cut, not dropped: the reason for the failure still reaches the model.
    expect(r.text).toContain('store offline')
  })

  // A rejection from an artifact backend is an arbitrary value, not necessarily an Error. These
  // three shapes make the conversion to text throw, and the guard is called outside every `try` in
  // the tools, so a throw here leaves `execute()` and ends the turn — on the exact path taken when
  // storage is already failing.
  const refuseToConvert = (): never => {
    throw new Error('nope')
  }
  const hostile: [string, () => unknown][] = [
    ['a null-prototype rejection', () => Object.create(null)],
    ['a rejection whose Symbol.toPrimitive throws', () => ({ [Symbol.toPrimitive]: refuseToConvert })],
    ['a rejection whose toString throws', () => ({ toString: refuseToConvert })],
  ]

  for (const [what, make] of hostile)
    it(`describes ${what} instead of throwing out of the guard`, async () => {
      const ctx = ctxOf()
      ctx.artifacts.put = () => Promise.reject(make())
      const r = await guardOutput(ctx, 'x'.repeat(maxBytes + 1))
      expect(r.truncated).toBe(true)
      expect(r.ref).toBeUndefined()
      expect(r.text).toContain('could not be stored')
      expect(r.text.length).toBeLessThanOrEqual(headBytes + tailBytes + 400)
    })

  it('does not leave a lone surrogate in the cut store failure message', async () => {
    // The message is cut at a fixed code-unit count like the head and the tail are, so it needs the
    // same trimming: a cut landing inside a surrogate pair leaves a half that is not valid text.
    // Every offset mod 2 is covered, so the cut lands both between pairs and inside one.
    const messages = [
      ...[0, 1, 2, 3].map((pad) => `${'p'.repeat(pad)}${'\u{1f600}'.repeat(500)}`),
      '\ud800',
      '\udc00',
    ]
    for (const m of messages) {
      const ctx = ctxOf({ artifactsFail: m })
      const r = await guardOutput(ctx, 'x'.repeat(maxBytes + 1))
      for (const code of [...r.text].map((c) => c.codePointAt(0) as number))
        expect(code < 0xd800 || code > 0xdfff, JSON.stringify(m.slice(0, 8))).toBe(true)
    }
  })

  it('keeps the limits at the documented values', () => {
    // One number moves all three. A cut keeps five eighths of the limit, split evenly between the head
    // and the tail: a command's error or a test run's summary is usually at the end.
    expect(outputLimits(8192)).toEqual({ maxBytes: 8192, maxLines: 2000, headBytes: 2560, tailBytes: 2560 })
    expect(outputLimits(32768)).toMatchObject({ headBytes: 10240, tailBytes: 10240 })
    expect(OUTPUT_LIMITS).toEqual(outputLimits(32768))
  })

  it('takes its limit from the context: head, tail and the call limit follow it', async () => {
    const ctx = ctxOf({ outputMaxBytes: 16384 })
    const r = await guardOutput(ctx, `${'h'.repeat(5120)}${'m'.repeat(9000)}${'t'.repeat(5120)}`)
    expect(r.text.startsWith('h'.repeat(5120))).toBe(true)
    expect(r.text.endsWith('t'.repeat(5120))).toBe(true)
    expect(r.text).not.toContain('m'.repeat(9000))
    expect(r.text).toContain('over the 16384-byte limit')
    expect(callOutputLimitBytes(ctx)).toBe(16384)
  })

  it('says how much of the start and the end of a cut text it kept', async () => {
    const ctx = ctxOf({ outputMaxBytes: 16384 })
    const text = `${'中'.repeat(3000)}${'m'.repeat(9000)}${'t'.repeat(2048)}`
    const r = await guardOutput(ctx, text)
    const kept = r.kept as { head: number; tail: number }
    expect(r.text.startsWith(text.slice(0, kept.head))).toBe(true)
    expect(r.text.endsWith(text.slice(text.length - kept.tail))).toBe(true)
    // 5120 bytes each: 1706 three-byte characters at the start, 3072 m and 2048 t at the end.
    expect(kept).toEqual({ head: 1706, tail: 5120 })
    expect((await guardOutput(ctx, 'short')).kept).toBeUndefined()
  })
})

describe('refBlock', () => {
  it('builds a ref content block, defaulting the mime to the artifact mime', async () => {
    const ctx = ctxOf()
    const ref = await ctx.artifacts.put(new TextEncoder().encode('x'), { mime: 'text/plain' })
    expect(refBlock(ref)).toEqual({ type: 'ref', ref, mime: 'text/plain' })
    expect(refBlock(ref, 'text/x-diff').mime).toBe('text/x-diff')
  })
})

describe('guardOutput measures bytes, not UTF-16 code units', () => {
  // A limit counted in code units lets a CJK result through at about three times the payload an
  // ASCII one gets, because each CJK character is three UTF-8 bytes and each ASCII character is
  // one. Bytes are also the better stand-in for what the limit is really protecting — tokens —
  // since characters-per-token swings by script while bytes-per-token barely moves.
  it('truncates CJK and ASCII at the same real size', async () => {
    const ctx = ctxOf()
    const cjkOverBudget = '中'.repeat(Math.ceil(maxBytes / 3) + 10)
    const asciiSameCount = 'a'.repeat(cjkOverBudget.length)
    expect(Buffer.byteLength(cjkOverBudget, 'utf8')).toBeGreaterThan(maxBytes)
    expect(Buffer.byteLength(asciiSameCount, 'utf8')).toBeLessThanOrEqual(maxBytes)
    expect((await guardOutput(ctx, cjkOverBudget)).truncated).toBe(true)
    expect((await guardOutput(ctx, asciiSameCount)).truncated).toBe(false)
  })

  it('never cuts a multi-byte character in half', async () => {
    const ctx = ctxOf()
    const r = await guardOutput(ctx, '中'.repeat(maxBytes))
    expect(r.truncated).toBe(true)
    // A byte-level cut landing mid-character would leave U+FFFD once the string is read back.
    expect(r.text).not.toContain('�')
    expect(Buffer.byteLength(r.text, 'utf8')).toBeLessThanOrEqual(maxBytes)
  })
})

describe('guardOutput does not eat a byte-order mark', () => {
  // TextDecoder defaults to ignoreBOM:false, which strips a leading EF BB BF from *every* decode
  // call rather than only from a genuine document start. Both cuts decode from byte 0 of their
  // subarray, so without the flag a truncated Windows-authored file silently loses its first
  // character -- the same class of quiet rewrite the envelope scrub exists to prevent.
  it('keeps a leading U+FEFF through truncation', async () => {
    const ctx = ctxOf()
    const text = `﻿${'a'.repeat(maxBytes + 8)}`
    const r = await guardOutput(ctx, text)
    expect(r.truncated).toBe(true)
    expect(r.text.charCodeAt(0)).toBe(0xfeff)
  })

  it('keeps a U+FEFF sitting at the first byte the tail cut keeps', async () => {
    const ctx = ctxOf()
    // Build the text first, then compute where cutTail will actually start from its real byte
    // length -- inserting the mark shifts everything after it, so deriving the offset from the
    // pre-insertion length puts the mark in the discarded middle instead, where losing it is
    // correct behaviour rather than the bug.
    const filler = `${'a'.repeat(maxBytes)}${'b'.repeat(500)}`
    const withMark = (at: number) => `${filler.slice(0, at)}\ufeff${filler.slice(at)}`
    let text = withMark(0)
    for (let i = 0; i < 4; i++) {
      const start = Math.max(headBytes, byteLength(text) - tailBytes)
      text = withMark(start)
      if (byteLength(text) - tailBytes <= start) break
    }
    const r = await guardOutput(ctx, text)
    expect(r.truncated).toBe(true)
    expect(r.text).toContain('\ufeff')
  })
})

describe('guardOutputSet', () => {
  it('keeps the call limit at its documented value', () => {
    expect(callOutputLimitBytes({ outputMaxBytes: 8192 })).toBe(8192)
  })

  it('passes a small set through untouched, without spending the artifact store', async () => {
    const ctx = ctxOf()
    const input: GuardedBlock[] = [
      { kind: 'text', text: 'hello' },
      { kind: 'text', text: 'world' },
    ]
    const out = await guardOutputSet(ctx, input)
    expect(out).toEqual({
      blocks: [
        { type: 'text', text: 'hello' },
        { type: 'text', text: 'world' },
      ],
      omitted: 0,
    })
    expect(ctx.calls.artifacts).toHaveLength(0)
  })

  it('bounds the sum across blocks, not just each one', async () => {
    const ctx = ctxOf()
    // Ten blocks of 7KB: every one is under the single-block limit on its own, but their sum
    // (70KB) is well over the 8KB call limit, so a per-block-only check would let all of them
    // through -- exactly the shape an MCP server wrapping a database returns as "many rows".
    const input: GuardedBlock[] = Array.from({ length: 10 }, () => ({
      kind: 'text' as const,
      text: 'a'.repeat(7 * 1024),
    }))
    const out = await guardOutputSet(ctx, input)
    const total = out.blocks.reduce((n, b) => n + (b.type === 'text' ? byteLength(b.text) : 0), 0)
    expect(total).toBeLessThanOrEqual(CALL_OUTPUT_LIMIT_BYTES)
    expect(out.omitted).toBeGreaterThan(0)
    // The full ten blocks are still reachable -- hitting the call limit loses the inline view,
    // not the data.
    expect(out.ref).toBeDefined()
    // Reachable by what the model is actually shown: the note carries the whole locator, ?size=
    // included, which is the only form read and grep accept. A digest prefix cannot be turned back
    // into a reference.
    const note = out.blocks.find((b) => b.type === 'text' && b.text.includes('[omitted'))
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec((note as { text: string }).text)?.[0]
    expect(locator).toBe(spillLocator(out.ref as ArtifactRef))
    const ref = parseSpillLocator(locator as string) as ArtifactRef
    const stored = JSON.parse(new TextDecoder().decode(await ctx.artifacts.get(ref)))
    expect(stored).toHaveLength(10)
  })

  it('charges the budget for passthrough blocks too, the gap codex leaves open', async () => {
    const ctx = ctxOf()
    // A passthrough block (already converted to an artifact ref, e.g. an MCP image) that alone
    // spends the whole call budget must still block a smaller text block from slipping in after
    // it. A budget that only charges text blocks is not really a budget: codex bounds its text
    // items exactly this way and lets image and encrypted blocks through for free.
    const input: GuardedBlock[] = [
      {
        kind: 'passthrough',
        bytes: CALL_OUTPUT_LIMIT_BYTES,
        content: { type: 'text', text: 'spends it all' },
      },
      { kind: 'text', text: 'a'.repeat(1024) },
    ]
    const out = await guardOutputSet(ctx, input)
    expect(out.blocks).toContainEqual({ type: 'text', text: 'spends it all' })
    expect(out.blocks.some((b) => b.type === 'text' && b.text === 'a'.repeat(1024))).toBe(false)
    expect(out.omitted).toBe(1)
  })

  it('drops a block that cannot be afforded and everything after it, keeping order', async () => {
    const ctx = ctxOf()
    // Declared costs rather than text, so the numbers are exact and not entangled with guardOutput's
    // own head/tail truncation of an oversized text block.
    const spend = (bytes: number, tag: string): GuardedBlock => ({
      kind: 'passthrough',
      bytes,
      content: { type: 'text', text: tag },
    })
    const input: GuardedBlock[] = [
      spend(CALL_OUTPUT_LIMIT_BYTES - 100, 'first'),
      spend(200, 'second'), // only 100 bytes of budget remain -- does not fit
      spend(50, 'third'), // would fit alone, but arrives after the budget is already spent
    ]
    const out = await guardOutputSet(ctx, input)
    expect(out.blocks).toContainEqual({ type: 'text', text: 'first' })
    expect(out.blocks.some((b) => b.type === 'text' && (b.text === 'second' || b.text === 'third'))).toBe(
      false,
    )
    expect(out.omitted).toBe(2)
  })

  it('charges a text block its truncated size, not its original size', async () => {
    const ctx = ctxOf()
    // A block already cut down to a few KB by its own single-block guard should spend the
    // aggregate budget as that few KB, not as the far larger size it arrived at.
    const input: GuardedBlock[] = [{ kind: 'text', text: 'x'.repeat(maxBytes * 10) }]
    const out = await guardOutputSet(ctx, input)
    expect(out.omitted).toBe(0)
    const textBlock = out.blocks.find((b) => b.type === 'text')
    expect(textBlock).toBeDefined()
    expect(byteLength((textBlock as { text: string }).text)).toBeLessThan(headBytes + tailBytes + NOTE_ROOM)
  })

  it('still bounds the result when the full-set artifact store is unavailable', async () => {
    const ctx = ctxOf({ artifactsFail: 'set store offline' })
    const input: GuardedBlock[] = Array.from({ length: 10 }, () => ({
      kind: 'text' as const,
      text: 'a'.repeat(7 * 1024),
    }))
    const out = await guardOutputSet(ctx, input)
    expect(out.omitted).toBeGreaterThan(0)
    expect(out.ref).toBeUndefined()
    const note = out.blocks.find((b) => b.type === 'text' && b.text.includes('could not be stored'))
    expect(note).toBeDefined()
    expect((note as { text: string }).text).toContain('set store offline')
  })
})
