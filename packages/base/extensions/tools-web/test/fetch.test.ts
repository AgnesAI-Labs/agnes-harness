import { readFileSync } from 'node:fs'
import { bundledExtensionManifest, checkManifest, type PublicFetchResult } from '@agnes/extension-api'
import { describe, expect, it, vi } from 'vitest'
import { fakeToolContext } from '../../../testkit/tool-context.js'
import { webFetchTool } from '../src/fetch.js'
import { renderHtml } from '../src/render.js'

const result = (content: string, kind: 'html' | 'text' = 'html'): PublicFetchResult => ({
  url: 'https://example.com/final',
  statusCode: 200,
  contentType: 'text/html',
  body: { kind, content },
  truncation: { bytes: false, decoded: false },
})

describe('web_fetch tool', () => {
  it('registers a valid manifest and stable model schema', () => {
    expect(
      checkManifest(
        bundledExtensionManifest(
          JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')),
        ),
      ).ok,
    ).toBe(true)
    const schema = JSON.parse(
      readFileSync(new URL('../../../fixtures/tool-schemas/web_fetch.json', import.meta.url), 'utf8'),
    )
    expect(webFetchTool.parameters).toMatchObject(schema)
    expect(webFetchTool.meta).toMatchObject({ isOpenWorld: true, replay: 'never' })
  })
  it('renders HTML without active content, remote images or dangerous links', () => {
    const text = renderHtml(
      '<h1>Title</h1><script>secret()</script><p hidden>hidden</p><p>中文 <a href="/next">next</a><a href="javascript:evil()">bad</a><img src="https://tracker" alt="picture"></p><table><tr><th colspan="99999999">A</th></tr><tr><td>B</td></tr></table>',
      'https://example.com/path',
    )
    expect(text).toContain('# Title')
    expect(text).toContain('中文')
    expect(text).toContain('https://example.com/next')
    expect(text).toContain('| A |')
    expect(text).not.toMatch(/secret|hidden|javascript|tracker|<table|!\[/u)
    expect(text.length).toBeLessThan(500)
  })
  it('rejects pathological nesting rather than returning raw markup', () => {
    expect(() => renderHtml(`${'<div>'.repeat(600)}x`, 'https://example.com')).toThrow(
      'WEB_CONVERSION_FAILED',
    )
    expect(() => renderHtml('<div/>'.repeat(600), 'https://example.com')).toThrow('WEB_CONVERSION_FAILED')
  })
  it.each([200, 204, 206, 302, 403, 404, 429, 500, 503])(
    'preserves HTTP %s response text and distinguishes HTTP responses from retrieval failures',
    async (statusCode) => {
      const ctx = fakeToolContext()
      ctx.net.fetchPublic = vi.fn(async () => ({ ...result('response body', 'text'), statusCode }))
      const output = await webFetchTool.execute({ url: 'https://example.com' }, ctx)
      const failed = statusCode < 200 || statusCode >= 300
      expect(JSON.stringify(output.content)).toContain('response body')
      expect(JSON.stringify(output.content).includes('non-success response')).toBe(failed)
      expect(output.details).toMatchObject({ statusCode, truncated: false })
      expect(output.isError).toBeUndefined()
      if (failed) expect(output.structured).toMatchObject({ statusCode, kind: 'http_response' })
      else expect(output.structured).toBeUndefined()
    },
  )
  it.each([
    [404, false],
    [410, false],
    [404, true],
  ] as const)('bounds HTTP %s output even if artifacts fail: %s', async (statusCode, fail) => {
    // The page is sized against an 8 KiB limit, so the case asks for it rather than the default.
    const ctx = fakeToolContext({ outputMaxBytes: 8192, ...(fail ? { artifactsFail: 'offline' } : {}) })
    ctx.net.fetchPublic = async () => ({
      ...result('正文'.repeat(10_000), 'text'),
      statusCode,
      truncation: { bytes: true, decoded: false },
    })
    const output = await webFetchTool.execute({ url: 'https://example.com' }, ctx)
    expect(output.details).toMatchObject({
      truncated: true,
      truncation: { bytes: true, decoded: false, output: true },
    })
    const text = output.content
      .filter((v) => v.type === 'text')
      .map((v) => v.text)
      .join('')
    expect(new TextEncoder().encode(text).length).toBeLessThan(8192)
    expect(text).toContain('stored text is also partial')
    // The cut in figures: those of the notice, what is shown, and the stored copy when there is one.
    const note = /\n\[truncated: (\d+) bytes, (\d+) lines;[^\n]*\]\n/.exec(text)
    if (!note) throw new Error('missing truncation notice')
    const bytes = (value: string) => new TextEncoder().encode(value).length
    const head = text.slice(0, note.index),
      tail = text.slice(note.index + note[0].length)
    const ref = output.content.find((block) => block.type === 'ref')
    expect(output.structured).toEqual({
      statusCode,
      url: 'https://example.com/final',
      kind: 'http_response',
      ...(fail
        ? {}
        : {
            total_bytes: expect.any(Number),
            offset: 0,
            length: expect.any(Number),
            next_cursor: expect.any(Number),
            artifact_uri: expect.stringMatching(/^artifact:\/\//),
          }),
      truncation: {
        totalBytes: Number(note[1]),
        totalLines: Number(note[2]),
        shownBytes: bytes(head) + bytes(tail),
        shownLines: head.split('\n').length + tail.split('\n').length,
        storedBytes: fail ? 0 : Number(note[1]),
        ...(ref?.type === 'ref' ? { uri: `artifact://${ref.ref.sha256}?size=${ref.ref.size}` } : {}),
      },
    })
    expect(ref === undefined).toBe(fail)
  })
  // A subagent child offered no read or grep was told to call read for the rest of a long page.
  it.each([
    [['read', 'grep'], 'call read with that full path, ?size= included, and an offset/limit, or grep'],
    [['read'], 'call read with that full path, ?size= included, and an offset/limit]'],
    [['grep'], 'To search it, grep that full path, ?size= included]'],
    [['shell'], 'No tool offered in this request can read it: work from what is shown here'],
  ])('names only offered tools to read the rest of a truncated page: %j', async (offered, hint) => {
    const base = fakeToolContext({ outputMaxBytes: 8192 })
    const ctx = {
      ...base,
      net: {
        ...base.net,
        fetchPublic: async () => result('正文'.repeat(10_000), 'text'),
      },
      tools: {
        ...base.tools,
        availability: (name: string) =>
          (offered as string[]).includes(name)
            ? { status: 'offered' as const, message: 'offered' }
            : { status: 'unavailable' as const, message: 'not offered' },
      },
    }
    const output = await webFetchTool.execute({ url: 'https://example.com' }, ctx)
    const text = output.content.map((v) => (v.type === 'text' ? v.text : '')).join('')
    expect(text).toContain('full output stored at artifact://')
    expect(text).toContain(hint)
    if (!offered.includes('read')) expect(text).not.toContain('call read')
    if (!offered.includes('grep')) expect(text).not.toContain('grep that')
  })
  // A code-mode preset (ptc) reports read and grep as `mode`-unavailable though run_code calls
  // them, and was told nothing could read the stored page.
  type Reach =
    | 'deferred'
    | 'mode'
    | 'unknown'
    | 'request_selection'
    | 'policy'
    | 'catalog'
    | 'model_capability'
  it.each<[Reach, Reach, string]>([
    ['mode', 'mode', 'call read with that full path, ?size= included, and an offset/limit, or grep'],
    ['unknown', 'unknown', 'call read with that full path, ?size= included, and an offset/limit, or grep'],
    ['policy', 'mode', 'To search it, grep that full path, ?size= included]'],
    [
      'deferred',
      'request_selection',
      'load read with tool_describe, then call it with that full path, ?size= included, and an offset/limit]',
    ],
    ['catalog', 'deferred', 'load grep with tool_describe, then grep that full path, ?size= included]'],
    ['request_selection', 'model_capability', 'No tool offered in this request can read it'],
  ])('reads a truncated page with read %s and grep %s', async (read, grep, hint) => {
    const base = fakeToolContext({ outputMaxBytes: 8192 })
    const state = (reach: Reach) =>
      reach === 'deferred'
        ? { status: 'deferred' as const, message: 'deferred' }
        : { status: 'unavailable' as const, reason: reach, message: 'unavailable' }
    const ctx = {
      ...base,
      net: { ...base.net, fetchPublic: async () => result('正文'.repeat(10_000), 'text') },
      tools: {
        ...base.tools,
        availability: (name: string) =>
          name === 'read'
            ? state(read)
            : name === 'grep'
              ? state(grep)
              : { status: 'offered' as const, message: 'offered' },
      },
    }
    const output = await webFetchTool.execute({ url: 'https://example.com' }, ctx)
    const text = output.content.map((v) => (v.type === 'text' ? v.text : '')).join('')
    expect(text).toContain(hint)
  })
  it('does not fall back to ambient fetch when the host is old', async () => {
    const output = await webFetchTool.execute({ url: 'https://example.com' }, fakeToolContext())
    expect(output.isError).toBe(true)
    expect(JSON.stringify(output.content)).toContain('WEB_FETCH_UNAVAILABLE')
  })
  it('preserves network policy, capability denial and caller cancellation', async () => {
    const ctx = fakeToolContext()
    ctx.net.fetchPublic = async () => {
      throw Object.assign(new Error('Destination refused https://example.test/?q=private-marker'), {
        code: 'WEB_BLOCKED_URL',
      })
    }
    expect(await webFetchTool.execute({ url: 'https://example.com' }, ctx)).toMatchObject({
      isError: true,
      structured: { code: 'WEB_BLOCKED_URL' },
      content: [{ type: 'text', text: expect.not.stringContaining('private-marker') }],
    })
    ctx.net.fetchPublic = async () => {
      throw Object.assign(new Error('denied'), { code: 'E_CAPABILITY_UNDECLARED' })
    }
    await expect(webFetchTool.execute({ url: 'https://example.com' }, ctx)).rejects.toThrow('denied')
    const ac = new AbortController()
    ac.abort(new Error('stop'))
    await expect(
      webFetchTool.execute({ url: 'https://example.com' }, { ...ctx, signal: ac.signal }),
    ).rejects.toThrow('stop')
    expect(ctx.calls.artifacts).toHaveLength(0)
  })
})
