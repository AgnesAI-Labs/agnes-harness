import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type {
  ExtensionContext,
  PluginContextFacets,
  PublicFetchResult,
  ToolContext,
  ToolDef,
  ToolResult,
} from '@agnes/extension-api'
import { type KnowledgeStore, openKnowledgeStore } from '@agnes/knowledge-store'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { knowledgePlugin } from '../src/index.js'
import { createKnowledgeRuntime, knowledgeDbPath } from '../src/runtime.js'
import { assertNoSecret, fileChange, fileUri, importSource, type SourcePorts } from '../src/sources.js'

const LIMIT = 2 * 1024 * 1024
const encode = (text: string) => new TextEncoder().encode(text)
const CREDENTIAL = 'api_key = abcdefgh12345678'

let stateDir: string
beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), 'agnes-knowledge-'))
})
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true })
})

type Files = Map<string, Uint8Array | Error>
function fakePorts(files: Files = new Map(), fetchPublic?: SourcePorts['net']['fetchPublic']) {
  const read = vi.fn(async (path: string, _opts?: { offset?: number; limit?: number }) => {
    const entry = files.get(path)
    if (entry === undefined) throw Object.assign(new Error(`no such file: ${path}`), { code: 'ENOENT' })
    if (entry instanceof Error) throw entry
    return entry
  })
  return {
    read,
    ports: {
      fs: { read },
      net: fetchPublic ? { fetchPublic } : {},
      workspaceRoot: '/ws',
      platform: 'posix',
    } satisfies SourcePorts,
  }
}

function page(over: Partial<PublicFetchResult> = {}): PublicFetchResult {
  return {
    url: 'https://example.com/guide#intro',
    statusCode: 200,
    contentType: 'text/html',
    body: { kind: 'html', content: '<h1>Guide</h1><p>Refunds take <strong>30 days</strong>.</p>' },
    truncation: { bytes: false, decoded: false },
    ...over,
  }
}

function plugin(principal: string | null = 'alice', files: Files = new Map()) {
  const tools = new Map<string, ToolDef>()
  const controller = new AbortController()
  const self = {
    extId: 'ext:agnes.knowledge/main',
    signal: controller.signal,
    info: { agnesVersion: '0.0.0', apiVersion: '5.29.0', profileName: 'default', stateDir },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as ExtensionContext
  const facets = {
    tools: {
      register: (def: ToolDef) => {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    hooks: { register: () => () => {} },
    self,
  } as unknown as PluginContextFacets
  const dispose = knowledgePlugin.apply(facets)
  const { read, ports } = fakePorts(files, async () => page())
  const ctx = {
    session: {
      key: 's1',
      lane: 'main',
      workspaceRoot: '/ws',
      toolUseId: 't1',
      depth: 0,
      generationDepth: 0,
      ...(principal === null ? {} : { principal }),
    },
    fs: ports.fs,
    net: ports.net,
    platform: { fs: { pathSep: '/', caseSensitive: true } },
    signal: new AbortController().signal,
  } as unknown as ToolContext
  const call = (name: string, args: Record<string, unknown>) =>
    tools.get(name)!.execute(args, ctx) as Promise<ToolResult & { structured?: Record<string, unknown> }>
  const db = () => openKnowledgeStore(knowledgeDbPath(stateDir, '/ws'))
  return { tools, call, read, controller, dispose, db }
}
const text = (result: ToolResult) =>
  result.content.map((block) => ('text' in block ? block.text : '')).join('')

describe('file uri', () => {
  const posix = { workspaceRoot: '/ws', platform: 'posix' } as const
  const windows = { workspaceRoot: 'C:\\ws', platform: 'win32' } as const
  it.each([
    ['docs/my notes.md', posix, 'file:docs/my%20notes.md'],
    ['资料/说明.md', posix, 'file:资料/说明.md'],
    ['./docs/a.md', posix, 'file:docs/a.md'],
    ['docs//a.md', posix, 'file:docs/a.md'],
    ['docs/a.md/', posix, 'file:docs/a.md'],
    ['/ws/docs/a.md', posix, 'file:docs/a.md'],
    ['/ws', posix, 'file:.'],
    ['../outside.md', posix, 'file:/outside.md'],
    ['/tmp/x.md', posix, 'file:/tmp/x.md'],
    ['Docs/A.md', posix, 'file:Docs/A.md'],
    ['a%b#c[d].md', posix, 'file:a%25b%23c%5Bd%5D.md'],
    ['tab\there.md', posix, 'file:tab%09here.md'],
    ['back\\slash.md', posix, 'file:back\\slash.md'],
    ['C:\\docs\\a.md', windows, 'file:C:/docs/a.md'],
    ['C:\\ws\\docs/a.md', windows, 'file:docs/a.md'],
    ['docs\\a.md', windows, 'file:docs/a.md'],
    ['D:\\x.md', windows, 'file:D:/x.md'],
  ])('%s → %s', (path, ports, uri) => {
    expect(fileUri(path, ports)).toBe(uri)
  })

  it('refuses a uri longer than 512 characters', () => {
    expect(() => fileUri(`${'a'.repeat(520)}.md`, posix)).toThrow(
      expect.objectContaining({ code: 'KB_BAD_URI' }),
    )
  })
})

describe('path import', () => {
  it('reads through ctx.fs.read with a 2 MiB + 1 limit, keeps the requested path and takes the first heading', async () => {
    const { read, ports } = fakePorts(
      new Map([['./docs/a.md', encode('intro\n# Refund policy\nRefunds take 30 days.\n')]]),
    )
    const store = openKnowledgeStore(join(stateDir, 'a.db'))
    const result = await importSource(store, { principal: 'alice' }, { path: './docs/a.md' }, ports)
    expect(read).toHaveBeenCalledWith('./docs/a.md', { limit: LIMIT + 1 })
    expect(result).toMatchObject({ uri: 'file:docs/a.md', seq: 1, created: true, trust: 'trusted' })
    const view = store.read({ uri: 'file:docs/a.md', principal: 'alice' })
    expect(view).toMatchObject({
      title: 'Refund policy',
      origin: { kind: 'file', ref: './docs/a.md' },
      trust: 'trusted',
    })
    store.close()
  })

  it('uses the file name when the file has no heading', async () => {
    const { ports } = fakePorts(new Map([['notes/plain.txt', encode('Just text.')]]))
    const store = openKnowledgeStore(join(stateDir, 'a.db'))
    await importSource(store, { principal: 'alice' }, { path: 'notes/plain.txt' }, ports)
    expect(store.read({ uri: 'file:notes/plain.txt', principal: 'alice' }).title).toBe('plain.txt')
    store.close()
  })

  it.each([
    [
      'a denied read',
      new Map([['a.md', Object.assign(new Error('denied'), { code: 'FS_DENIED' })]]),
      'FS_DENIED',
    ],
    ['a missing file', new Map(), 'ENOENT'],
    ['more than 2 MiB', new Map([['a.md', new Uint8Array(LIMIT + 1).fill(97)]]), 'KB_TOO_LARGE'],
    ['invalid UTF-8', new Map([['a.md', new Uint8Array([0x61, 0xff, 0xfe])]]), 'KB_NOT_TEXT'],
    ['a NUL byte', new Map([['a.md', new Uint8Array([0x61, 0x00, 0x62])]]), 'KB_NOT_TEXT'],
    ['a secret in the text', new Map([['a.md', encode(`# Keys\n${CREDENTIAL}\n`)]]), 'KB_SECRET_LIKE'],
  ])('refuses %s and writes nothing', async (_name, files, code) => {
    const { ports } = fakePorts(files as Files)
    const store = openKnowledgeStore(join(stateDir, 'a.db'))
    await expect(importSource(store, { principal: 'alice' }, { path: 'a.md' }, ports)).rejects.toMatchObject({
      code,
    })
    expect(store.catalog({ principal: 'alice' }).records).toBe(0)
    store.close()
  })

  it('refuses a secret in a path-derived uri', async () => {
    const path = 'password=hunter2hunter2.md'
    const { ports } = fakePorts(new Map([[path, encode('plain')]]))
    const store = openKnowledgeStore(join(stateDir, 'a.db'))
    await expect(importSource(store, { principal: 'alice' }, { path }, ports)).rejects.toMatchObject({
      code: 'KB_SECRET_LIKE',
    })
    store.close()
  })

  it.each([{ uri: 'mine' }, { title: 'Mine' }])('refuses a model-supplied %o with path', async (extra) => {
    const { read, ports } = fakePorts(new Map([['a.md', encode('text')]]))
    const store = openKnowledgeStore(join(stateDir, 'a.db'))
    await expect(
      importSource(store, { principal: 'alice' }, { path: 'a.md', ...extra }, ports),
    ).rejects.toThrow(/path/)
    expect(read).not.toHaveBeenCalled()
    store.close()
  })
})

describe('url import', () => {
  const run = async (fetchPublic: SourcePorts['net']['fetchPublic'], title?: string) => {
    const { ports } = fakePorts(new Map(), fetchPublic)
    const store = openKnowledgeStore(join(stateDir, 'w.db'))
    try {
      const result = await importSource(
        store,
        { principal: 'alice' },
        { url: 'https://example.com/guide#intro', ...(title ? { title } : {}) },
        ports,
      )
      return { result, view: store.read({ uri: result.uri, principal: 'alice' }) }
    } finally {
      store.close()
    }
  }

  it('converts HTML to Markdown, drops the fragment and marks the version untrusted', async () => {
    const { result, view } = await run(async () => page())
    expect(result).toMatchObject({ uri: 'https://example.com/guide', created: true, trust: 'untrusted' })
    expect(view.origin).toEqual({ kind: 'web', ref: 'https://example.com/guide' })
    expect(view.title).toBe('https://example.com/guide')
    expect(view.lines.map((line) => line.text).join('\n')).toContain('Refunds take **30 days**.')
  })

  it('keeps a given title', async () => {
    const { view } = await run(async () => page(), 'Guide')
    expect(view.title).toBe('Guide')
  })

  it.each([
    ['a 404', async () => page({ statusCode: 404 }), 'KB_FETCH_FAILED', '404'],
    [
      'a timeout',
      async () => {
        throw Object.assign(new Error('timed out'), { code: 'WEB_FETCH_TIMEOUT' })
      },
      'KB_FETCH_FAILED',
      'WEB_FETCH_TIMEOUT',
    ],
    [
      'a declared size over 2 MiB',
      async () => {
        throw Object.assign(new Error('too large'), { code: 'WEB_FETCH_TOO_LARGE' })
      },
      'KB_TOO_LARGE',
      '',
    ],
    [
      'a byte cut',
      async () => page({ truncation: { bytes: true, decoded: false } }),
      'KB_SOURCE_TRUNCATED',
      '',
    ],
    [
      'a decoded cut',
      async () => page({ truncation: { bytes: false, decoded: true } }),
      'KB_SOURCE_TRUNCATED',
      '',
    ],
    ['no public fetch', undefined, 'KB_FETCH_FAILED', ''],
  ])('maps %s and writes nothing', async (_name, fetchPublic, code, detail) => {
    const { ports } = fakePorts(new Map(), fetchPublic as SourcePorts['net']['fetchPublic'])
    const store = openKnowledgeStore(join(stateDir, 'w.db'))
    const failure = importSource(store, { principal: 'alice' }, { url: 'https://example.com/x' }, ports)
    await expect(failure).rejects.toMatchObject({ code })
    await expect(failure).rejects.toThrow(detail)
    expect(store.catalog({ principal: 'alice' }).records).toBe(0)
    store.close()
  })
})

describe('text, turns and deletion', () => {
  it('writes chat text untrusted with the uri as default title, and checks secrets in every field', async () => {
    const { ports } = fakePorts()
    const store = openKnowledgeStore(join(stateDir, 't.db'))
    const writer = { principal: 'alice' }
    expect(await importSource(store, writer, { uri: 'notes/a', text: 'hello' }, ports)).toMatchObject({
      trust: 'untrusted',
    })
    expect(store.read({ uri: 'notes/a', principal: 'alice' }).title).toBe('notes/a')
    for (const args of [
      { uri: 'notes/b', text: CREDENTIAL },
      { uri: 'notes/b', text: 'x', title: CREDENTIAL },
      { uri: 'sk-abcdefghijklmnopqrstuv', text: 'x' },
      { uri: 'notes/b', turns: [{ role: 'user' as const, text: CREDENTIAL }] },
    ])
      await expect(importSource(store, writer, args, ports)).rejects.toMatchObject({ code: 'KB_SECRET_LIKE' })
    expect(store.catalog({ principal: 'alice' }).records).toBe(1)
    store.close()
  })

  it('takes effectiveAt as an ISO date and refuses an impossible one', async () => {
    const { ports } = fakePorts()
    const store = openKnowledgeStore(join(stateDir, 't.db'))
    const writer = { principal: 'alice' }
    await importSource(store, writer, { uri: 'n', text: 'v1', effectiveAt: '2026-01-02' }, ports)
    expect(store.read({ uri: 'n', principal: 'alice' }).effectiveAt).toBe('2026-01-02T00:00:00.000Z')
    await expect(
      importSource(store, writer, { uri: 'n', text: 'v2', effectiveAt: '2026-02-30' }, ports),
    ).rejects.toMatchObject({ code: 'KB_BAD_TIME' })
    store.close()
  })

  it.each([
    [{ uri: 'n' }],
    [{ uri: 'n', text: 'a', url: 'https://example.com' }],
    [{ text: 'a' }],
    [{ url: 'https://example.com', uri: 'n' }],
  ])('refuses %o', async (args) => {
    const { ports } = fakePorts()
    const store = openKnowledgeStore(join(stateDir, 't.db'))
    await expect(importSource(store, { principal: 'alice' }, args, ports)).rejects.toThrow()
    expect(store.catalog({ principal: 'alice' }).records).toBe(0)
    store.close()
  })
})

describe('file change', () => {
  const hashOf = async (body: string) => {
    const { ports } = fakePorts(new Map([['a.md', encode(body)]]))
    const store = openKnowledgeStore(join(stateDir, 'f.db'))
    await importSource(store, { principal: 'alice' }, { path: 'a.md' }, ports)
    const hash = store.read({ uri: 'file:a.md', principal: 'alice' }).contentHash
    store.close()
    return hash
  }
  it.each([
    ['the same bytes with CRLF and a BOM', new Map([['a.md', encode('\uFEFF# T\r\nbody\r\n')]]), undefined],
    ['changed bytes', new Map([['a.md', encode('# T\nother\n')]]), 'modified'],
    ['a missing file', new Map(), 'missing'],
    ['a denied read', new Map([['a.md', Object.assign(new Error('no'), { code: 'FS_DENIED' })]]), undefined],
    ['an oversized file', new Map([['a.md', new Uint8Array(LIMIT + 1).fill(97)]]), undefined],
    ['non-UTF-8 bytes', new Map([['a.md', new Uint8Array([0xff])]]), undefined],
  ])('reports %s as %s', async (_name, files, expected) => {
    const hash = await hashOf('# T\nbody\n')
    const { read, ports } = fakePorts(files as Files)
    expect(await fileChange('a.md', hash, ports)).toBe(expected)
    expect(read).toHaveBeenCalledWith('a.md', { limit: LIMIT + 1 })
  })
})

it('assertNoSecret ignores absent values and refuses secret-like ones', () => {
  expect(() => assertNoSecret(undefined, 'plain')).not.toThrow()
  expect(() => assertNoSecret('plain', CREDENTIAL)).toThrow(
    expect.objectContaining({ code: 'KB_SECRET_LIKE' }),
  )
})

describe('runtime', () => {
  it('hashes the workspace root verbatim', () => {
    expect(knowledgeDbPath('/s', '/a/b')).not.toBe(knowledgeDbPath('/s', '/a/b/'))
    expect(knowledgeDbPath('/s', '/a/b')).toMatch(/^\/s\/[0-9a-f]{64}\.db$/)
  })

  it('opens one store per workspace under stateDir and reads the principal per call', () => {
    const controller = new AbortController()
    const runtime = createKnowledgeRuntime({
      info: { stateDir },
      signal: controller.signal,
    } as unknown as ExtensionContext)
    const session = { key: 's', lane: 'main', workspaceRoot: '/ws' }
    expect(runtime.store(session)).toBe(runtime.store({ ...session, key: 'other' }))
    expect(runtime.store({ ...session, workspaceRoot: '/ws2' })).not.toBe(runtime.store(session))
    expect(
      readdirSync(stateDir)
        .filter((name) => name.endsWith('.db'))
        .sort(),
    ).toEqual(
      [knowledgeDbPath(stateDir, '/ws'), knowledgeDbPath(stateDir, '/ws2')]
        .map((path) => basename(path))
        .sort(),
    )
    expect(runtime.reader(session)).toEqual({ principal: '' })
    expect(runtime.reader({ ...session, principal: 'alice' })).toEqual({ principal: 'alice' })
    expect(runtime.writer({ ...session, principal: 'alice' })).toEqual({ principal: 'alice' })
    expect(() => runtime.writer(session)).toThrow(expect.objectContaining({ code: 'KB_NO_PRINCIPAL' }))
    runtime.dispose()
  })

  it('says why when the host gives no private directory', () => {
    const runtime = createKnowledgeRuntime({
      info: {},
      signal: new AbortController().signal,
    } as unknown as ExtensionContext)
    expect(() => runtime.store({ key: 's', lane: 'main', workspaceRoot: '/ws' })).toThrow(/private directory/)
  })

  it('closes every connection when the plugin is unloaded and refuses later calls', () => {
    const controller = new AbortController()
    const runtime = createKnowledgeRuntime({
      info: { stateDir },
      signal: controller.signal,
    } as unknown as ExtensionContext)
    const session = { key: 's', lane: 'main', workspaceRoot: '/ws' }
    const store: KnowledgeStore = runtime.store(session)
    controller.abort()
    expect(() => store.catalog({ principal: '' })).toThrow()
    expect(() => runtime.store(session)).toThrow(/unloaded/)
  })
})

describe('write tools', () => {
  it('registers knowledge_ingest and knowledge_claim with write metadata', () => {
    const { tools } = plugin()
    for (const name of ['knowledge_ingest', 'knowledge_claim']) {
      expect(tools.get(name)!.meta).toMatchObject({
        isReadOnly: false,
        isDestructive: false,
        isConcurrencySafe: false,
        isOpenWorld: false,
        replay: 'never',
        requiresApproval: 'never',
        deferLoading: 'auto',
        presentation: { title: expect.any(String) },
      })
    }
  })

  it('imports a workspace file under the session principal', async () => {
    const { call, db } = plugin(
      'alice',
      new Map([['docs/a.md', encode('# Policy\nRefunds take 30 days.\n')]]),
    )
    const result = await call('knowledge_ingest', { path: 'docs/a.md' })
    expect(result.isError).toBeFalsy()
    expect(result.structured).toMatchObject({
      uri: 'file:docs/a.md',
      seq: 1,
      created: true,
      trust: 'trusted',
    })
    expect(text(result)).toContain('file:docs/a.md')
    const store = db()
    expect(store.catalog({ principal: 'alice' }).current).toHaveLength(1)
    expect(store.catalog({ principal: '' }).current).toHaveLength(0)
    store.close()
  })

  it('imports a web page through ctx.net.fetchPublic', async () => {
    const { call } = plugin()
    const result = await call('knowledge_ingest', { url: 'https://example.com/guide' })
    expect(result.structured).toMatchObject({ uri: 'https://example.com/guide', trust: 'untrusted' })
  })

  it('refuses every write without a session principal and reads nothing', async () => {
    const { call, read } = plugin(null, new Map([['a.md', encode('x')]]))
    for (const [name, args] of [
      ['knowledge_ingest', { path: 'a.md' }],
      ['knowledge_ingest', { uri: 'n', text: 'x' }],
      ['knowledge_claim', { op: 'retract', id: 1, reason: 'wrong' }],
    ] as const) {
      const result = await call(name, args)
      expect(result).toMatchObject({ isError: true, structured: { code: 'KB_NO_PRINCIPAL' } })
      expect(text(result)).toContain('KB_NO_PRINCIPAL')
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('returns the original error of a denied read', async () => {
    const denied = Object.assign(new Error('outside the allowed folders'), { code: 'FS_DENIED' })
    const { call } = plugin('alice', new Map([['a.md', denied]]))
    const result = await call('knowledge_ingest', { path: 'a.md' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('FS_DENIED')
  })

  it('adds, corrects and retracts claims under the session principal', async () => {
    const { call } = plugin()
    await call('knowledge_ingest', {
      uri: 'notes/refunds',
      text: 'Refunds take 30 days.\n\nRefunds take 14 days.',
    })
    const evidence = (quote: string, line: number) => ({
      cite: `[kb:notes/refunds@v1#L${line}-${line}]`,
      quote,
    })
    const added = await call('knowledge_claim', {
      op: 'add',
      subject: 'Refund period',
      text: 'Refunds take 30 days.',
      origin: 'source',
      evidence: evidence('30 days', 1),
    })
    expect(added.isError).toBeFalsy()
    expect(added.structured).toEqual({ id: expect.any(Number), status: 'current' })
    const corrected = await call('knowledge_claim', {
      op: 'correct',
      id: added.structured!.id,
      reason: 'The policy changed.',
      subject: 'Refund period',
      text: 'Refunds take 14 days.',
      origin: 'source',
      evidence: evidence('14 days', 3),
    })
    expect(corrected.structured).toEqual({ id: expect.any(Number), status: 'current' })
    expect(corrected.structured!.id).not.toBe(added.structured!.id)
    const again = await call('knowledge_claim', {
      op: 'correct',
      id: added.structured!.id,
      reason: 'x',
      subject: 's',
      text: 't',
      origin: 'user',
      evidence: evidence('14 days', 3),
    })
    expect(again.structured).toEqual({ code: 'KB_CONFLICT' })
    const retracted = await call('knowledge_claim', {
      op: 'retract',
      id: corrected.structured!.id,
      reason: 'Withdrawn.',
    })
    expect(retracted.structured).toEqual({ id: corrected.structured!.id, status: 'retracted' })
  })

  it.each([
    [{ subject: CREDENTIAL }],
    [{ text: CREDENTIAL }],
    [{ evidence: { cite: '[kb:notes/x@v1#L1-1]', quote: CREDENTIAL } }],
  ])('refuses a secret-like claim %o', async (override) => {
    const { call } = plugin()
    const result = await call('knowledge_claim', {
      op: 'add',
      subject: 's',
      text: 't',
      origin: 'user',
      evidence: { cite: '[kb:notes/x@v1#L1-1]', quote: 'q' },
      ...override,
    })
    expect(result.structured).toEqual({ code: 'KB_SECRET_LIKE' })
  })

  it('refuses a secret-like retraction reason', async () => {
    const { call } = plugin()
    const result = await call('knowledge_claim', { op: 'retract', id: 1, reason: CREDENTIAL })
    expect(result.structured).toEqual({ code: 'KB_SECRET_LIKE' })
  })

  it('closes its stores on unload and answers later calls with a clear error', async () => {
    const { call, controller } = plugin()
    expect((await call('knowledge_ingest', { uri: 'n', text: 'x' })).isError).toBeFalsy()
    controller.abort()
    const result = await call('knowledge_ingest', { uri: 'n', text: 'y' })
    expect(result.isError).toBe(true)
    expect(text(result)).toMatch(/unloaded/)
  })
})
