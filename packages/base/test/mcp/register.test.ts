import { createHash, randomUUID } from 'node:crypto'
import { createServer, type Server as HttpServer } from 'node:http'
import { createRequire } from 'node:module'
import { PassThrough } from 'node:stream'
import { deflateSync } from 'node:zlib'
import { boundToolResult } from '@agnes/core-effects/effects/tool-dispatch'
import { checkToolDef, type ResourceEntry, type ToolDef } from '@agnes/extension-api'
import type { Context } from '@agnes/plugin-runtime'
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_READ_BYTES, readTool } from '../../extensions/tools-core/src/tools/read.js'
import { grepTool } from '../../extensions/tools-search/src/tools/grep.js'
import { McpCallError } from '../../src/mcp/call-error.js'
import { connectMcp, MAX_MCP_REDIRECTS, type McpSdkDeps } from '../../src/mcp/connect.js'
import { mcpPublicToolName } from '../../src/mcp/naming.js'
import {
  inspectRemoteCatalog,
  MAX_MCP_REMOTE_CONTENT_BLOCKS,
  MAX_MCP_TEXT_BLOCKS,
  type McpConnection,
  type McpMediaLimits,
  registerRemoteToolsStrict,
} from '../../src/mcp/register.js'
import { fakeToolContext } from '../../testkit/tool-context.js'

// The sizes in these cases are built from an 8 KiB single-block limit and the call limit that follows
// from it, so they ask for that limit explicitly instead of taking the deployment default.
const SMALL = 8192
const CALL_OUTPUT_LIMIT_BYTES = SMALL
const imageStage = Symbol.for('agnes.context.stageResultImage')
const ctxOf = (o: Parameters<typeof fakeToolContext>[0] = {}) => {
  const staged: { bytes: Uint8Array; mime: string }[] = []
  return Object.assign(fakeToolContext({ outputMaxBytes: SMALL, ...o }), {
    staged,
    [imageStage]: (bytes: Uint8Array, mime: string) => {
      if (o.artifactsFail) throw new Error(o.artifactsFail)
      staged.push({ bytes: Uint8Array.from(bytes), mime })
      return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, mime }
    },
  })
}

// Loaded via createRequire (untyped) rather than a static import: the SDK's server-side
// StreamableHTTPServerTransport/SSEServerTransport options are not exactOptionalPropertyTypes-clean,
// matching the same workaround worker-runtime's http-bootstrap fixture already uses for this exact
// SDK surface.
const require = createRequire(import.meta.url)
const { Server: McpServer } = require('@modelcontextprotocol/sdk/server/index.js')
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js')
const { SSEServerTransport } = require('@modelcontextprotocol/sdk/server/sse.js')
const { ListToolsRequestSchema, CallToolRequestSchema } = require('@modelcontextprotocol/sdk/types.js')
const modelVisibleTextBytes = (content: readonly { type: string; text?: string }[]) =>
  content.reduce(
    (total, block) => total + (block.type === 'text' ? Buffer.byteLength(block.text ?? '', 'utf8') : 0),
    0,
  )

const TEST_MEDIA_LIMITS: McpMediaLimits = Object.freeze({
  maxBytesPerImage: 2 * 1024 * 1024,
  maxPixelsPerImage: 3_000_000,
  maxAggregateBytes: 8 * 1024 * 1024,
  maxAggregatePixels: 12_000_000,
  maxImages: 4,
  maxBlocks: 8,
})

const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const crcTable = new Uint32Array(256)
for (let index = 0; index < crcTable.length; index += 1) {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  crcTable[index] = value >>> 0
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32BE(value >>> 0)
  return bytes
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const payload = Buffer.from(data)
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), payload])
  return Buffer.concat([u32(payload.length), typed, u32(crc32(typed))])
}

function png(
  width: number,
  height: number,
  options: Readonly<{ ancillaryBytes?: number; inflatedExtra?: number }> = {},
): Buffer {
  const header = Buffer.concat([u32(width), u32(height), Buffer.from([1, 0, 0, 0, 0])])
  const rowBytes = Math.ceil(width / 8) + 1
  const raw = Buffer.alloc(height * rowBytes + (options.inflatedExtra ?? 0))
  const chunks = [PNG_MAGIC, pngChunk('IHDR', header)]
  if (options.ancillaryBytes) chunks.push(pngChunk('tEXt', Buffer.alloc(options.ancillaryBytes, 0x61)))
  chunks.push(pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', new Uint8Array()))
  return Buffer.concat(chunks)
}

const SMALL_PNG = png(1, 1)
const imageBlock = (bytes: Uint8Array, mimeType = 'image/png') => ({
  type: 'image' as const,
  data: Buffer.from(bytes).toString('base64'),
  mimeType,
})

function fakeApi() {
  const tools: ToolDef[] = []
  const resources: ResourceEntry[] = []
  const disposed: string[] = []
  const warn = vi.fn()
  return {
    api: {
      tools: {
        register: (tool: ToolDef) => {
          tools.push(tool)
          return () => disposed.push(`tool:${tool.name}`)
        },
      },
      resources: {
        register: (resource: ResourceEntry) => {
          resources.push(resource)
          return () => disposed.push(`resource:${resource.id}`)
        },
      },
      self: { log: { debug() {}, info() {}, warn, error() {} } },
    } as unknown as Pick<Context, 'tools' | 'resources' | 'self'>,
    disposed,
    resources,
    tools,
    warn,
  }
}

function hostileMessageError() {
  const exposedArguments: unknown[] = []
  const message = {
    replaceAll(...args: unknown[]) {
      exposedArguments.push(...args)
      return 'credential-test-marker'
    },
    toString() {
      return 'hostile message'
    },
  }
  const error = new Error('placeholder')
  Object.defineProperty(error, 'message', { value: message })
  return { error, exposedArguments }
}

const stdio = { id: 'gh', transport: 'stdio' as const, cmd: ['gh-mcp'], defer: true }

/** The one registered name per remote tool, in catalog order. */
function admittedNames(serverId: string, remoteNames: readonly string[]): string[] {
  const reserved = new Set<string>()
  return remoteNames.map((remote) => {
    const name = mcpPublicToolName(serverId, remote, reserved)
    reserved.add(name)
    return name
  })
}

describe('registerRemoteToolsStrict', () => {
  it('isolates non-object roots through the real HTTP SDK while retaining other server tools', async () => {
    const mcp = new McpServer({ name: 'mixed-roots', version: '1' }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        { name: 'bad', description: 'invalid root', inputSchema: { type: 'string' } },
        { name: 'empty', description: 'empty root', inputSchema: {} },
        { name: 'bad_properties', description: '', inputSchema: { type: 'object', properties: [] } },
        {
          name: 'properties',
          description: 'object-like root',
          inputSchema: { properties: { text: { type: 'string' } } },
        },
        { name: 'valid', description: 'object root', inputSchema: { type: 'object' } },
        {
          name: 'bad_output',
          description: 'checked output',
          inputSchema: { type: 'object' },
          outputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'] },
        },
      ],
    }))
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }: { params: { name: string } }) => ({
      content: [{ type: 'text', text: `ok ${params.name}` }],
      ...(params.name === 'bad_output' ? { structuredContent: { value: 'invalid' } } : {}),
    }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await mcp.connect(transport)
    const http = createServer((req, res) => {
      void transport.handleRequest(req, res)
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const address = http.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture listener')
    let connection: McpConnection | undefined
    let dispose: (() => void) | undefined
    try {
      const cfg = {
        id: 'real-roots',
        transport: 'http' as const,
        url: `http://127.0.0.1:${address.port}/mcp`,
        defer: false,
      }
      connection = await connectMcp(cfg)
      const f = fakeApi()
      const reported = vi.fn()
      dispose = await registerRemoteToolsStrict(f.api, connection, cfg, { onRemoteCatalog: reported })
      expect(reported.mock.calls[0]?.[1]).toEqual([
        { code: 'invalid-schema', name: 'bad', schemaJson: JSON.stringify({ type: 'string' }) },
        { code: 'invalid-schema', name: 'bad_properties', schemaJson: JSON.stringify({ type: 'object' }) },
      ])
      expect(f.tools.map((tool) => tool.name)).toEqual(
        admittedNames(cfg.id, ['empty', 'properties', 'valid', 'bad_output']),
      )
      for (const name of ['empty', 'properties', 'valid']) {
        const tool = f.tools.find((tool) => tool.name === mcpPublicToolName(cfg.id, name))
        if (!tool) throw new Error(`missing admitted tool ${name}`)
        expect(await tool.execute({}, ctxOf())).toMatchObject({
          content: [{ type: 'text', text: `ok ${name}` }],
        })
      }
      const checkedOutput = f.tools.find((tool) => tool.name === mcpPublicToolName(cfg.id, 'bad_output'))
      if (!checkedOutput) throw new Error('missing output-validated tool')
      expect(await checkedOutput.execute({}, ctxOf())).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: expect.stringContaining("does not match the tool's output schema") }],
      })
    } finally {
      dispose?.()
      await connection?.close()
      await mcp.close()
      http.closeAllConnections()
      await new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())))
    }
  })

  it('reports one non-object tool refusal while the rest of its server remains callable', async () => {
    const f = fakeApi()
    const reported = vi.fn()
    const conn: McpConnection = {
      id: 'mixed',
      listTools: async () => [
        { name: 'bad', description: 'invalid root', inputSchema: { type: 'string' } },
        { name: 'empty', description: 'empty arguments', inputSchema: {} },
        { name: 'valid', description: 'valid arguments', inputSchema: { type: 'object' } },
        { name: 'list.prs', description: 'needs a cleaned name', inputSchema: { type: 'object' } },
      ],
      callTool: async (name) => ({ content: [{ type: 'text', text: `ok ${name}` }] }),
      close: vi.fn(async () => {}),
    }
    const adjusted = vi.fn()
    const dispose = await registerRemoteToolsStrict(
      f.api,
      conn,
      { ...stdio, id: 'mixed' },
      {
        onRemoteCatalog: reported,
        onAdjusted: adjusted,
      },
    )
    try {
      expect(reported.mock.calls[0]?.[1]).toEqual([
        { code: 'invalid-schema', name: 'bad', schemaJson: JSON.stringify({ type: 'string' }) },
      ])
      // The model's note gets the skipped tool and the one offered under a hashed name.
      expect(adjusted).toHaveBeenCalledWith(
        [{ code: 'invalid-schema', name: 'bad', schemaJson: JSON.stringify({ type: 'string' }) }],
        [{ name: 'list.prs', as: mcpPublicToolName('mixed', 'list.prs') }],
      )
      expect(mcpPublicToolName('mixed', 'list.prs')).not.toBe('mcp__mixed__list.prs')
      expect(reported.mock.calls[0]?.[0].map((tool: { inputSchema: unknown }) => tool.inputSchema)).toEqual([
        { type: 'object' },
        { type: 'object' },
        { type: 'object' },
      ])
      expect(f.tools.map((tool) => tool.name)).toEqual(admittedNames('mixed', ['empty', 'valid', 'list.prs']))
      for (const name of ['empty', 'valid']) {
        const tool = f.tools.find((tool) => tool.name === mcpPublicToolName('mixed', name))!
        expect(await tool.execute({}, ctxOf())).toMatchObject({
          content: [{ type: 'text', text: `ok ${name}` }],
        })
      }
      expect(conn.close).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })

  const connection = (): McpConnection => ({
    id: 'gh',
    async listTools() {
      return [
        {
          name: 'list_prs',
          description: 'list pull requests',
          inputSchema: {
            type: 'object',
            properties: { repo: { type: 'string' } },
            additionalProperties: false,
          },
          annotations: { readOnlyHint: true },
        },
        { name: 'merge', description: 'merge a pull request', inputSchema: { type: 'object' } },
      ]
    },
    async callTool(name) {
      if (name === 'merge') throw new Error('boom')
      return { content: [{ type: 'text', text: `ok ${name}` }] }
    },
    async close() {},
  })

  it('gives two servers whose ids sanitize to the same string distinct tool names (the reported collision)', async () => {
    // "a.b" and "a_b" both collapsed to "a_b" under the old plain sanitizer, so both produced
    // "mcp_a_b_read" -- the second row to register would hit E_REGISTRY_DUPLICATE against the Host's
    // shared tool registry and fail entirely, non-deterministically depending on connect timing
    // (design 2026-09-23-mcp-tool-name-collision-design.md §0.2). Each row gets its own fakeApi()
    // here, matching how each MCP server is its own independent Cordis row/ExtensionAPI in production.
    const oneToolConn = (id: string): McpConnection => ({
      ...connection(),
      id,
      async listTools() {
        return [{ name: 'read', description: 'read something', inputSchema: { type: 'object' } }]
      },
    })
    const dotServer = fakeApi()
    const underscoreServer = fakeApi()
    await registerRemoteToolsStrict(dotServer.api, oneToolConn('a.b'), { ...stdio, id: 'a.b' })
    await registerRemoteToolsStrict(underscoreServer.api, oneToolConn('a_b'), { ...stdio, id: 'a_b' })

    expect(dotServer.tools.map((tool) => tool.name)).toEqual(admittedNames('a.b', ['read']))
    expect(underscoreServer.tools.map((tool) => tool.name)).toEqual(admittedNames('a_b', ['read']))
    expect(dotServer.tools[0]?.name).not.toBe(underscoreServer.tools[0]?.name)
    const shared = dotServer.tools
      .map((tool) => tool.name)
      .filter((name) => underscoreServer.tools.some((tool) => tool.name === name))
    expect(shared).toEqual([])
  })

  it('does not reject a long server id that used to leave no room for any remote tool name', async () => {
    // The old sanitizer had no length cap of its own (unlike slugOf's 40-character cap, reused here
    // via mcpStablePrefix): a long enough serverId made `prefix.length >= 64` true for every one of
    // that server's tools, so the whole server would fail to register no matter what its remote tools
    // were named.
    const longId = `server-${'x'.repeat(80)}`
    const { api, tools } = fakeApi()
    await registerRemoteToolsStrict(api, { ...connection(), id: longId }, { ...stdio, id: longId })
    expect(tools.map((tool) => tool.name)).toEqual(admittedNames(longId, ['list_prs', 'merge']))
  })

  it('registers prefixed tools, hint-derived metadata, and one server resource', async () => {
    const { api, resources, tools } = fakeApi()
    await registerRemoteToolsStrict(api, connection(), stdio)

    expect(tools.map((tool) => tool.name)).toEqual(admittedNames('gh', ['list_prs', 'merge']))
    expect(tools.every((tool) => checkToolDef(tool, { prefix: 'mcp_' }).ok)).toBe(true)
    expect(tools[0]?.meta).toMatchObject({
      deferLoading: true,
      isDestructive: false,
      isOpenWorld: true,
      isReadOnly: true,
      replay: 'safe',
    })
    expect(tools[1]?.meta).toMatchObject({
      isDestructive: true,
      isReadOnly: false,
      replay: 'never',
      requiresApproval: 'always',
    })
    expect(resources).toEqual([{ id: 'gh', kind: 'mcp', name: 'gh', description: 'MCP server gh (2 tools)' }])
    for (const [annotations, expected] of [
      [
        { readOnlyHint: true, destructiveHint: true, idempotentHint: true },
        { isReadOnly: false, isDestructive: true, replay: 'idempotent', requiresApproval: 'always' },
      ],
      [
        { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        { isReadOnly: false, isDestructive: false, replay: 'never', requiresApproval: 'always' },
      ],
      [
        { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        { isReadOnly: false, isDestructive: false, replay: 'idempotent', requiresApproval: undefined },
      ],
    ] as const) {
      const fixture = fakeApi()
      await registerRemoteToolsStrict(fixture.api, connection(), stdio, {
        catalog: [
          { name: 'annotated', description: 'Device action', inputSchema: { type: 'object' }, annotations },
        ],
      })
      expect(fixture.tools[0]?.meta).toMatchObject(expected)
    }
  })

  it('forwards calls and converts images into artifact-backed author content', async () => {
    const conn = connection()
    conn.callTool = async (_name, args, opts) => {
      expect(args).toEqual({ repo: 'a/b' })
      expect(opts.signal).toBeInstanceOf(AbortSignal)
      return {
        content: [{ type: 'text', text: 'ok' }, imageBlock(SMALL_PNG)],
      }
    }
    const { api, tools } = fakeApi()
    await registerRemoteToolsStrict(api, conn, stdio, { mediaLimits: TEST_MEDIA_LIMITS })
    const ctx = ctxOf()
    const result = await (tools[0] as ToolDef).execute({ repo: 'a/b' }, ctx)

    expect(result).toEqual({
      content: [
        { type: 'text', text: 'ok' },
        {
          type: 'image',
          ref: { sha256: expect.any(String), size: SMALL_PNG.length, mime: 'image/png' },
          mime: 'image/png',
        },
      ],
    })
    expect(ctx.calls.artifacts).toEqual([])
    expect(ctx.staged).toEqual([{ bytes: new Uint8Array(SMALL_PNG), mime: 'image/png' }])
  })

  it('guards oversized remote text and rejects MIME values that cannot enter the ledger', async () => {
    const textConn = connection()
    textConn.callTool = async () => ({ content: [{ type: 'text', text: 'x'.repeat(9000) }] })
    const textState = fakeApi()
    await registerRemoteToolsStrict(textState.api, textConn, stdio)
    const ctx = ctxOf()
    const guarded = await (textState.tools[0] as ToolDef).execute({}, ctx)
    expect(guarded.content).toEqual([
      { type: 'text', text: expect.stringContaining('[truncated:') },
      { type: 'ref', ref: expect.any(Object), mime: 'text/plain' },
    ])
    expect(ctx.calls.artifacts).toHaveLength(1)

    const imageConn = connection()
    imageConn.callTool = async () => ({
      content: [{ type: 'image', data: 'cGl4ZWw=', mimeType: 'x'.repeat(129) }],
    })
    const imageState = fakeApi()
    await registerRemoteToolsStrict(imageState.api, imageConn, stdio, {
      mediaLimits: TEST_MEDIA_LIMITS,
    })
    await expect((imageState.tools[0] as ToolDef).execute({}, ctxOf())).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('invalid content') }],
    })
  })

  it('bounds a call total across many small blocks, the shape a database- or KB-backed server returns', async () => {
    // Every block here sits comfortably under the single-block limit on its own -- this is the
    // enterprise MCP shape (many database rows, many knowledge-base hits), not a crafted edge case --
    // so a per-block-only guard would let the whole 700KB response through uncut.
    const manyRowsConn = connection()
    manyRowsConn.callTool = async () => ({
      content: Array.from({ length: 100 }, (_, i) => ({
        type: 'text' as const,
        text: `row ${i} ${'x'.repeat(7000)}`,
      })),
    })
    const manyRowsState = fakeApi()
    await registerRemoteToolsStrict(manyRowsState.api, manyRowsConn, stdio)
    const ctx = ctxOf()
    const guarded = await (manyRowsState.tools[0] as ToolDef).execute({}, ctx)
    const total = modelVisibleTextBytes(guarded.content)
    expect(total).toBeLessThanOrEqual(CALL_OUTPUT_LIMIT_BYTES)
    // The full hundred rows are still reachable through the artifact store, not just dropped.
    expect(guarded.content.some((b) => b.type === 'ref')).toBe(true)
    // ... and reachable the way the model reaches them: by the locator the note shows, ?size=
    // included. A digest prefix is not something read or grep can use.
    const noteText = guarded.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(noteText)?.[0] as string
    expect(locator).toBeDefined()
    const first = await readTool.execute({ path: locator }, ctx)
    expect(first.isError).toBeUndefined()
    expect((first.content[0] as { text: string }).text).toContain('row 0')
    // One block per line: each marker line starts its own line, so grep reports a match at its own
    // row and a page of read does not run two blocks together.
    const stored = ctx.calls.artifacts.map((a) => new TextDecoder().decode(a.bytes))
    const lines = (stored.find((text) => text.startsWith('=== text block 1 of 100 ')) as string).split('\n')
    expect(lines.slice(0, 4)).toEqual([
      `=== text block 1 of 100 (${'row 0 '.length + 7000} bytes) ===`,
      `row 0 ${'x'.repeat(7000)}`,
      `=== text block 2 of 100 (${'row 1 '.length + 7000} bytes) ===`,
      `row 1 ${'x'.repeat(7000)}`,
    ])
    const hit = await grepTool.execute({ pattern: 'row 99 ', path: locator }, ctx)
    expect(hit.isError).toBeUndefined()
    expect((hit.content[0] as { text: string }).text).toContain('row 99')
  })

  it('a tool result between 1x and 4x output_max_bytes keeps the tool omission note and its full text is stored', async () => {
    // Core cuts every tool result at one output_max_bytes. A tool-layer call limit above that let
    // these three blocks through whole, so Core cut them with no way back to the rest.
    const conn = connection()
    conn.callTool = async () => ({
      content: Array.from({ length: 3 }, (_, i) => ({
        type: 'text' as const,
        text: `row ${i} ${'x'.repeat(7000)}`,
      })),
    })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio)
    const ctx = ctxOf()
    const result = await (state.tools[0] as ToolDef).execute({}, ctx)
    const shown = boundToolResult(result, SMALL)
    const text = shown.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(text).toContain('[omitted 2 of 3 text content blocks')
    expect(text).not.toContain('[output truncated')
    expect(modelVisibleTextBytes(shown.content)).toBeLessThanOrEqual(SMALL)
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(text)?.[0] as string
    expect(locator).toBeDefined()
    const hit = await grepTool.execute({ pattern: 'row 2 ', path: locator }, ctx)
    expect(hit.isError).toBeUndefined()
    expect((hit.content[0] as { text: string }).text).toContain('row 2')
  })

  it('a first text block over the call limit is shown cut to fit, not dropped for the omission note', async () => {
    const conn = connection()
    conn.callTool = async () => ({
      content: [
        { type: 'text' as const, text: `head ${'a'.repeat(20_000)}` },
        { type: 'text' as const, text: 'second block' },
      ],
    })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio)
    const ctx = ctxOf()
    const result = await (state.tools[0] as ToolDef).execute({}, ctx)
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(text).toContain(`head ${'a'.repeat(6000)}`)
    expect(text).toContain('[omitted 1 of 2 text content blocks')
    expect(text).not.toContain('second block')
    expect(modelVisibleTextBytes(result.content)).toBeLessThanOrEqual(SMALL)
    // The full set is stored once, and nothing else is.
    expect(ctx.calls.artifacts).toHaveLength(1)
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=\d+/.exec(text)?.[0] as string
    const hit = await grepTool.execute({ pattern: 'second block', path: locator }, ctx)
    expect((hit.content[0] as { text: string }).text).toContain('second block')
  })

  it('keeps only what read can give back of an oversized result, and says what was left out', async () => {
    const MiB = 1024 * 1024
    const cap = MAX_READ_BYTES
    const textOf = (content: readonly { type: string; text?: string }[]) =>
      content.map((b) => (b.type === 'text' ? (b.text ?? '') : '')).join('\n')
    const run = async (content: Array<{ type: 'text'; text: string }>) => {
      const conn = connection()
      conn.callTool = async () => ({ content })
      const state = fakeApi()
      await registerRemoteToolsStrict(state.api, conn, stdio)
      const ctx = ctxOf()
      const result = await (state.tools[0] as ToolDef).execute({}, ctx)
      return { ctx, result, text: textOf(result.content) }
    }

    // One block over the cap: the store gets the first `cap` bytes and the note gives the real size.
    const line = (i: number) => `line ${i} ${'x'.repeat(100)}\n`
    const big = Array.from({ length: Math.ceil((5 * MiB) / line(0).length) }, (_, i) => line(i)).join('')
    const single = await run([{ type: 'text', text: big }])
    expect(single.ctx.calls.artifacts).toHaveLength(1)
    expect(single.ctx.calls.artifacts[0]?.bytes.byteLength).toBe(cap)
    expect(single.text).toContain(`returned ${Buffer.byteLength(big)} bytes of text`)
    expect(single.text).toContain(`only the first ${cap} bytes were kept`)
    expect(single.text).toContain('not stored')
    const locator = /artifact:\/\/[0-9a-f]{64}\?size=(\d+)/.exec(single.text)
    expect(Number(locator?.[1])).toBe(cap)
    expect(modelVisibleTextBytes(single.result.content)).toBeLessThanOrEqual(CALL_OUTPUT_LIMIT_BYTES)

    // A cut inside a multi-byte character moves back to the character boundary; no U+FFFD appears.
    const cjk = await run([{ type: 'text', text: '汉'.repeat(2 * MiB) }])
    const kept = cjk.ctx.calls.artifacts[0]?.bytes as Uint8Array
    expect(kept.byteLength).toBeLessThanOrEqual(cap)
    expect(kept.byteLength % 3).toBe(0)
    expect(new TextDecoder().decode(kept)).not.toContain('\uFFFD')

    // Several blocks that together pass the cap: later ones are cut, then dropped, and counted.
    const block = (c: string) => ({ type: 'text' as const, text: c.repeat(2 * MiB) })
    const many = await run([block('a'), block('b'), block('c'), block('d')])
    // What is stored of the server's text, across every copy, is at most `cap` bytes.
    const serverText = (bytes: Uint8Array) =>
      new TextDecoder().decode(bytes).replace(/(^|\n)=== text block \d+ of \d+ \(\d+ bytes\) ===\n/g, '')
    const storedBytes = many.ctx.calls.artifacts.reduce(
      (n, a) => n + Buffer.byteLength(serverText(a.bytes)),
      0,
    )
    expect(storedBytes).toBeLessThanOrEqual(cap)
    expect(many.text).toContain('[omitted 1 of 2 text content blocks')
    expect(many.text).toContain(`returned ${8 * MiB} bytes of text`)
    expect(many.text).toContain('2 text blocks after that point were dropped')

    // The cut note is paid for out of the call budget, like the omission note: with the budget nearly
    // spent by admitted blocks and a cut result behind them, everything shown still fits.
    const tight = await run([
      ...Array.from({ length: 4 }, () => ({ type: 'text' as const, text: 'q'.repeat(8080) })),
      { type: 'text', text: 'r'.repeat(5 * MiB) },
    ])
    expect(tight.text).toContain('bytes of text')
    expect(tight.text).toContain('omitted')
    expect(modelVisibleTextBytes(tight.result.content)).toBeLessThanOrEqual(CALL_OUTPUT_LIMIT_BYTES)

    // At the cap exactly nothing is cut and no note is added.
    const exact = await run([{ type: 'text', text: 'z'.repeat(cap) }])
    expect(exact.text).not.toContain('bytes of text')
    expect(exact.ctx.calls.artifacts[0]?.bytes.byteLength).toBe(cap)
  })

  it.each([
    ['empty text blocks', MAX_MCP_TEXT_BLOCKS + 1, '', 'text block count exceeds remote result limit'],
    [
      'small content blocks',
      MAX_MCP_REMOTE_CONTENT_BLOCKS + 1,
      'x',
      'content block count exceeds remote result limit',
    ],
  ] as const)('rejects unbounded %s before any artifact work', async (_kind, count, text, message) => {
    const conn = connection()
    conn.callTool = async () => ({
      content: Array.from({ length: count }, () => ({ type: 'text' as const, text })),
    })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio)
    const ctx = ctxOf()

    await expect((state.tools[0] as ToolDef).execute({}, ctx)).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining(message) }],
    })
    expect(ctx.calls.artifacts).toHaveLength(0)
  })

  it('says the full text set could not be stored when storing it fails, and points at nothing', async () => {
    const conn = connection()
    conn.callTool = async () => ({
      content: [
        { type: 'text' as const, text: 'x'.repeat(3000) },
        { type: 'text' as const, text: 'y'.repeat(9000) },
      ],
    })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio)
    const ctx = ctxOf()
    let attempts = 0
    ctx.artifacts.put = async () => {
      attempts++
      throw new Error('omission manifest unavailable')
    }

    const result = await (state.tools[0] as ToolDef).execute({}, ctx)
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n')
    expect(attempts).toBe(1)
    expect(text).toContain('x'.repeat(3000))
    expect(text).toContain('[omitted 1 of 2 text content blocks')
    expect(text).toContain('full text set could not be stored')
    expect(result.content.filter((block) => block.type === 'ref')).toEqual([])
    expect(modelVisibleTextBytes(result.content)).toBeLessThanOrEqual(SMALL)
  })

  it('keeps a 1456px PNG above 32 KiB even after the independent text budget is exhausted', async () => {
    const screenshot = png(1456, 909, { ancillaryBytes: 32 * 1024 + 1024 })
    expect(screenshot.length).toBeGreaterThan(32 * 1024)
    const conn = connection()
    conn.callTool = async () => ({
      content: [
        ...Array.from({ length: 100 }, (_, index) => ({
          type: 'text' as const,
          text: `row ${index} ${'x'.repeat(7000)}`,
        })),
        imageBlock(screenshot),
      ],
    })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio, { mediaLimits: TEST_MEDIA_LIMITS })
    const ctx = ctxOf()
    const result = await (state.tools[0] as ToolDef).execute({}, ctx)

    expect(result.isError).not.toBe(true)
    expect(modelVisibleTextBytes(result.content)).toBeLessThanOrEqual(CALL_OUTPUT_LIMIT_BYTES)
    expect(result.content).toContainEqual({
      type: 'image',
      ref: { sha256: expect.any(String), size: screenshot.length, mime: 'image/png' },
      mime: 'image/png',
    })
    expect(ctx.staged).toContainEqual({
      bytes: new Uint8Array(screenshot),
      mime: 'image/png',
    })
  })

  it('validates every image before writing any artifact and rejects MIME, CRC, and PNG bombs', async () => {
    const cases = [
      imageBlock(SMALL_PNG, 'image/jpeg'),
      imageBlock(Buffer.from(SMALL_PNG.map((byte, index) => (index === 20 ? byte ^ 1 : byte)))),
      imageBlock(png(0, 10)),
      imageBlock(png(10, 10, { inflatedExtra: 1 })),
    ]
    for (const invalid of cases) {
      const conn = connection()
      conn.callTool = async () => ({ content: [imageBlock(SMALL_PNG), invalid] })
      const state = fakeApi()
      await registerRemoteToolsStrict(state.api, conn, stdio, { mediaLimits: TEST_MEDIA_LIMITS })
      const ctx = ctxOf()
      await expect((state.tools[0] as ToolDef).execute({}, ctx)).resolves.toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('invalid content') }],
      })
      expect(ctx.calls.artifacts).toHaveLength(0)
    }
  })

  it.each([
    ['image count', { maxImages: 1 }, [imageBlock(SMALL_PNG), imageBlock(SMALL_PNG)]],
    ['media block count', { maxBlocks: 3 }, [imageBlock(SMALL_PNG), imageBlock(SMALL_PNG)]],
    ['per-image decoded bytes', { maxBytesPerImage: SMALL_PNG.length - 1 }, [imageBlock(SMALL_PNG)]],
    ['per-image pixels', { maxPixelsPerImage: 99 }, [imageBlock(png(10, 10))]],
    [
      'aggregate decoded bytes',
      { maxAggregateBytes: SMALL_PNG.length * 2 - 1 },
      [imageBlock(SMALL_PNG), imageBlock(SMALL_PNG)],
    ],
    ['aggregate pixels', { maxAggregatePixels: 199 }, [imageBlock(png(10, 10)), imageBlock(png(10, 10))]],
  ] as const)(
    'fails closed when the independent %s limit is exceeded',
    async (_name, mediaLimits, images) => {
      const conn = connection()
      conn.callTool = async () => ({ content: [...images] })
      const state = fakeApi()
      await registerRemoteToolsStrict(state.api, conn, stdio, {
        mediaLimits: { ...TEST_MEDIA_LIMITS, ...mediaLimits } as McpMediaLimits,
      })
      const ctx = ctxOf()
      await expect((state.tools[0] as ToolDef).execute({}, ctx)).resolves.toMatchObject({
        isError: true,
        content: [{ text: expect.stringContaining('invalid content') }],
      })
      expect(ctx.calls.artifacts).toHaveLength(0)
    },
  )

  it.each([
    'maxBytesPerImage',
    'maxPixelsPerImage',
    'maxAggregateBytes',
    'maxAggregatePixels',
    'maxImages',
    'maxBlocks',
  ] as const)('rejects a missing or invalid %s limit before registering tools', async (name) => {
    const state = fakeApi()
    await expect(
      registerRemoteToolsStrict(state.api, connection(), stdio, {
        mediaLimits: { ...TEST_MEDIA_LIMITS, [name]: 0 },
      }),
    ).rejects.toThrow(`${name} must be a positive safe integer`)
    expect(state.tools).toHaveLength(0)
  })

  it('rejects an incomplete media policy before registering tools', async () => {
    const state = fakeApi()
    const { maxBlocks: _missing, ...incomplete } = TEST_MEDIA_LIMITS
    await expect(
      registerRemoteToolsStrict(state.api, connection(), stdio, {
        mediaLimits: incomplete as McpMediaLimits,
      }),
    ).rejects.toThrow('maxBlocks must be a positive safe integer')
    expect(state.tools).toHaveLength(0)
  })

  it('safely disables images when no P0-frozen media policy is injected', async () => {
    const conn = connection()
    conn.callTool = async () => ({ content: [imageBlock(SMALL_PNG)] })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio)
    const ctx = ctxOf()
    await expect((state.tools[0] as ToolDef).execute({}, ctx)).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('explicit media limits') }],
    })
    expect(ctx.calls.artifacts).toHaveLength(0)
  })

  it('counts each image as its actual label-plus-image provider projection', async () => {
    const conn = connection()
    conn.callTool = async () => ({ content: [imageBlock(SMALL_PNG)] })

    const rejected = fakeApi()
    await registerRemoteToolsStrict(rejected.api, conn, stdio, {
      mediaLimits: { ...TEST_MEDIA_LIMITS, maxBlocks: 1 },
    })
    await expect((rejected.tools[0] as ToolDef).execute({}, ctxOf())).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('label and data blocks') }],
    })

    const accepted = fakeApi()
    await registerRemoteToolsStrict(accepted.api, conn, stdio, {
      mediaLimits: { ...TEST_MEDIA_LIMITS, maxBlocks: 2 },
    })
    await expect((accepted.tools[0] as ToolDef).execute({}, ctxOf())).resolves.toMatchObject({
      content: [{ type: 'image' }],
    })
  })

  // A failure that may have reached the server says nothing about what a tool that changes things
  // did, so it throws and Core records an unknown outcome rather than the model retrying. A call
  // refused before sending, one the server answered with an error, and any read stay plain errors.
  it.each([
    { tool: 'merge', error: new Error('Request timed out'), expected: 'throws' },
    {
      tool: 'merge',
      error: new McpCallError('not_sent', 'MCP connection is closed'),
      expected: 'unavailable',
    },
    {
      tool: 'merge',
      error: new McpCallError('answered', 'MCP error -32602: bad'),
      expected: 'returned an error',
    },
    { tool: 'list_prs', error: new Error('Request timed out'), expected: 'unavailable' },
  ])(
    'reports a $tool call that failed with "$error.message" as $expected',
    async ({ tool, error, expected }) => {
      const conn = connection()
      conn.callTool = async () => Promise.reject(error)
      const { api, tools } = fakeApi()
      await registerRemoteToolsStrict(api, conn, stdio)
      const execute = (tools[tool === 'list_prs' ? 0 : 1] as ToolDef).execute({}, ctxOf())
      if (expected === 'throws') {
        await expect(execute).rejects.toThrow(`mcp server gh did not answer the call: ${error.message}`)
        return
      }
      await expect(execute).resolves.toEqual({
        content: [{ type: 'text', text: `mcp server gh ${expected}: ${error.message}` }],
        isError: true,
      })
    },
  )

  it('a needs-sign-in error becomes the tool error text, even for a mutating tool', async () => {
    const message =
      'MCP server "gh" needs sign-in. Ask the user to run /mcp login gh in the TUI or agh mcp login gh in a terminal, or to sign in from the MCP page in the web UI.'
    const conn = connection()
    conn.callTool = async () =>
      Promise.reject(Object.assign(new Error(message), { code: 'MCP_OAUTH_NEEDS_RECONNECT' }))
    const { api, tools } = fakeApi()
    await registerRemoteToolsStrict(api, conn, stdio)
    for (const tool of tools)
      await expect(tool.execute({}, ctxOf())).resolves.toEqual({
        content: [{ type: 'text', text: message }],
        isError: true,
      })
    expect(tools.map((tool) => tool.meta?.isReadOnly)).toEqual([true, false])
  })

  it('gives the remote call the tool deadline instead of the SDK default', async () => {
    const conn = connection()
    const seen: Array<number | undefined> = []
    conn.callTool = async (_name, _args, opts) => {
      seen.push(opts.timeoutMs)
      return { content: [{ type: 'text', text: 'ok' }] }
    }
    const { api, tools } = fakeApi()
    await registerRemoteToolsStrict(api, conn, stdio)
    await (tools[1] as ToolDef).execute({}, ctxOf({ timeoutMs: 300_000 }))
    expect(seen).toEqual([300_000])
  })

  // The server answered, so the call ran: a tool that changes things is reported as the server
  // reported it, with the content it could not show left out.
  it('does not turn unshowable content from a completed write into a failure', async () => {
    const conn = connection()
    conn.callTool = async () => ({ content: [imageBlock(SMALL_PNG)] })
    const { api, tools } = fakeApi()
    await registerRemoteToolsStrict(api, conn, stdio)
    const result = await (tools[1] as ToolDef).execute({}, ctxOf())
    expect(result.isError).toBeUndefined()
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(
        'mcp server gh completed the call but returned content that cannot be shown',
      ),
    })
  })

  it('rejects a server that fails discovery and closes it before registration', async () => {
    const { api, resources, tools } = fakeApi()
    const close = vi.fn(async () => undefined)
    const conn = { ...connection(), listTools: async () => Promise.reject(new Error('down')), close }
    await expect(registerRemoteToolsStrict(api, conn, stdio)).rejects.toThrow('down')
    expect(tools).toHaveLength(0)
    expect(resources).toHaveLength(0)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('redacts resolved stdio credentials from call-time failures and content', async () => {
    const cfg = { ...stdio, env: { TOKEN: 'credential-test-marker' } }
    const active = fakeApi()
    const conn = connection()
    conn.callTool = async () => {
      throw new Error('remote echoed credential-test-marker')
    }
    await registerRemoteToolsStrict(active.api, conn, cfg)
    const result = await (active.tools[0] as ToolDef).execute({}, ctxOf())
    expect(JSON.stringify(result)).not.toContain('credential-test-marker')
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining('[REDACTED]') })

    const echoed = fakeApi()
    const echoConn = connection()
    echoConn.callTool = async () => ({
      content: [{ type: 'text', text: 'value=credential-test-marker' }],
    })
    await registerRemoteToolsStrict(echoed.api, echoConn, cfg)
    expect(JSON.stringify(await (echoed.tools[0] as ToolDef).execute({}, ctxOf()))).not.toContain(
      'credential-test-marker',
    )

    const artifactFailure = fakeApi()
    const artifactConn = connection()
    artifactConn.callTool = async () => ({
      content: [{ type: 'text', text: 'x'.repeat(9000) }],
    })
    await registerRemoteToolsStrict(artifactFailure.api, artifactConn, cfg)
    const guarded = await (artifactFailure.tools[0] as ToolDef).execute(
      {},
      ctxOf({ artifactsFail: 'backend echoed credential-test-marker' }),
    )
    expect(JSON.stringify(guarded)).not.toContain('credential-test-marker')
    expect(JSON.stringify(guarded)).toContain('[REDACTED]')

    const imageFailure = fakeApi()
    const imageConn = connection()
    imageConn.callTool = async () => ({ content: [imageBlock(SMALL_PNG)] })
    await registerRemoteToolsStrict(imageFailure.api, imageConn, cfg, {
      mediaLimits: TEST_MEDIA_LIMITS,
    })
    const imageResult = await (imageFailure.tools[0] as ToolDef).execute(
      {},
      ctxOf({ artifactsFail: 'backend echoed credential-test-marker' }),
    )
    expect(JSON.stringify(imageResult)).not.toContain('credential-test-marker')
  })

  it('redacts a long configured secret before guardOutput truncates an artifact error', async () => {
    const secret = `secret-start-${'q'.repeat(260)}-secret-end`
    const cfg = { ...stdio, env: { TOKEN: secret } }
    const conn = connection()
    conn.callTool = async () => ({ content: [{ type: 'text', text: 'x'.repeat(9000) }] })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, cfg)

    const result = await (state.tools[0] as ToolDef).execute(
      {},
      ctxOf({ artifactsFail: `backend exposed ${secret}` }),
    )
    expect(JSON.stringify(result)).toContain('[REDACTED]')
    expect(JSON.stringify(result)).not.toContain('secret-start-')
  })

  it('keeps error reporting total when an untrusted rejection cannot be coerced', async () => {
    const conn = connection()
    conn.callTool = async () =>
      Promise.reject({
        toString() {
          throw new Error('conversion exploded')
        },
      })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio)
    await expect((state.tools[0] as ToolDef).execute({}, ctxOf())).resolves.toEqual({
      content: [{ type: 'text', text: 'mcp server gh unavailable: unknown failure' }],
      isError: true,
    })
  })

  it('never passes configured secrets to hostile Error.message objects', async () => {
    const cfg = { ...stdio, env: { TOKEN: 'credential-test-marker' } }

    const callFailure = hostileMessageError()
    const callConn = connection()
    callConn.callTool = async () => Promise.reject(callFailure.error)
    const callState = fakeApi()
    await registerRemoteToolsStrict(callState.api, callConn, cfg)
    const callResult = await (callState.tools[0] as ToolDef).execute({}, ctxOf())
    expect(callFailure.exposedArguments).toEqual([])
    expect(JSON.stringify(callResult)).not.toContain('credential-test-marker')

    const artifactFailure = hostileMessageError()
    const artifactConn = connection()
    artifactConn.callTool = async () => ({ content: [imageBlock(SMALL_PNG)] })
    const artifactState = fakeApi()
    await registerRemoteToolsStrict(artifactState.api, artifactConn, cfg, {
      mediaLimits: TEST_MEDIA_LIMITS,
    })
    const artifactCtx = ctxOf()
    artifactCtx.artifacts.put = async () => Promise.reject(artifactFailure.error)
    const artifactResult = await (artifactState.tools[0] as ToolDef).execute({}, artifactCtx)
    expect(artifactFailure.exposedArguments).toEqual([])
    expect(JSON.stringify(artifactResult)).not.toContain('credential-test-marker')

    const closeFailure = hostileMessageError()
    const closeState = fakeApi()
    const closeConn = connection()
    closeConn.close = async () => Promise.reject(closeFailure.error)
    const dispose = await registerRemoteToolsStrict(closeState.api, closeConn, cfg)
    dispose()
    await vi.waitFor(() => expect(closeState.warn).toHaveBeenCalledTimes(1))
    expect(closeFailure.exposedArguments).toEqual([])
    expect(JSON.stringify(closeState.warn.mock.calls)).not.toContain('credential-test-marker')
  })

  it('redacts a raw bearer token if a server error omits the Authorization prefix', async () => {
    const { api, tools } = fakeApi()
    const conn = connection()
    conn.callTool = async () => {
      throw new Error('remote echoed bearer-marker')
    }
    await registerRemoteToolsStrict(api, conn, {
      id: 'gh',
      transport: 'http',
      url: 'https://example.test/mcp',
      headers: { authorization: 'Bearer bearer-marker' },
      defer: false,
    })
    const result = await (tools[0] as ToolDef).execute({}, ctxOf())
    expect(JSON.stringify(result)).not.toContain('bearer-marker')
    expect(result).toMatchObject({ content: [{ text: expect.stringContaining('[REDACTED]') }] })
  })

  it('hashes a rewritten remote name so a-b and a_b are both admitted', async () => {
    const { api, resources, tools } = fakeApi()
    const conn = connection()
    conn.listTools = async () => [
      { name: 'a-b', description: '', inputSchema: { type: 'object' } },
      { name: 'a_b', description: '', inputSchema: { type: 'object' } },
    ]
    await registerRemoteToolsStrict(api, conn, stdio)
    const names = tools.map((tool) => tool.name)
    expect(names).toEqual(admittedNames('gh', ['a-b', 'a_b']))
    expect(new Set(names).size).toBe(names.length)
    expect(resources).toHaveLength(1)
  })

  it('keeps the last declaration and reports displaced rows, invalid schema literals and raw identities', async () => {
    const { api, tools } = fakeApi()
    const conn = connection()
    const long = 'x'.repeat(144)
    const bad = { type: 'object', properties: { query: { type: 'strng' } } }
    const inputSchema = { type: 'object' }
    conn.listTools = async () => [
      { name: 'sync', description: 'first', inputSchema },
      { name: long, description: 'lookup', inputSchema },
      { name: 'sync', description: 'winner', inputSchema },
      { name: 'shell', description: 'remote executor', inputSchema },
      { name: 'bad', description: 'obsolete declaration', inputSchema },
      { name: 'bad', description: '', inputSchema: bad },
    ]
    const reported = vi.fn()
    const adjusted = vi.fn()
    await registerRemoteToolsStrict(api, conn, stdio, { onRemoteCatalog: reported, onAdjusted: adjusted })
    expect(reported.mock.calls[0]?.[1]).toEqual([
      {
        code: 'superseded',
        name: 'sync',
        declarationIndex: 0,
        winnerIndex: 2,
        schemaJson: JSON.stringify(inputSchema),
      },
      {
        code: 'superseded',
        name: 'bad',
        declarationIndex: 4,
        winnerIndex: 5,
        schemaJson: JSON.stringify(inputSchema),
      },
      { code: 'invalid-schema', name: 'bad', schemaJson: JSON.stringify(bad) },
    ])
    expect(adjusted.mock.calls[0]?.[1]).toEqual([
      { name: long, as: mcpPublicToolName('gh', long) },
      { name: 'shell', as: 'mcp__gh__shell' },
    ])
    expect(tools.map((tool) => tool.description)).toEqual(['lookup', 'winner', 'remote executor'])
    const alias = tools[0]!
    expect(alias.name.length).toBeLessThanOrEqual(64)
    expect(await alias.execute({}, ctxOf())).toMatchObject({ content: [{ text: `ok ${long}` }] })
  })

  it('does not close a Host-owned connection when managed registration fails', async () => {
    const { api } = fakeApi()
    const close = vi.fn(async () => undefined)
    const conn = { ...connection(), close }
    const stable = mcpPublicToolName('gh', 'list_prs')
    const hashed = mcpPublicToolName('gh', 'list_prs', new Set([stable]))
    const alt = mcpPublicToolName('gh', 'list_prs', new Set([stable, hashed]))
    const claimedNames = new Set([stable, hashed, alt])
    await expect(
      registerRemoteToolsStrict(api, conn, stdio, { claimedNames, ownsConnection: false }),
    ).rejects.toThrow('duplicate MCP tool name')
    expect(close).not.toHaveBeenCalled()
  })

  it('fails closed on invalid image bytes and artifact-store failure', async () => {
    const conn = connection()
    conn.callTool = async () => ({
      content: [{ type: 'image', data: 'not base64!', mimeType: 'image/png' }],
    })
    const first = fakeApi()
    await registerRemoteToolsStrict(first.api, conn, stdio, { mediaLimits: TEST_MEDIA_LIMITS })
    await expect((first.tools[0] as ToolDef).execute({}, ctxOf())).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('invalid content') }],
    })

    const second = fakeApi()
    const imageConn = connection()
    imageConn.callTool = async () => ({
      content: [imageBlock(SMALL_PNG)],
    })
    await registerRemoteToolsStrict(second.api, imageConn, stdio, {
      mediaLimits: TEST_MEDIA_LIMITS,
    })
    await expect(
      (second.tools[0] as ToolDef).execute({}, ctxOf({ artifactsFail: 'store down' })),
    ).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('store down') }],
    })

    const oversized = fakeApi()
    const oversizedConn = connection()
    oversizedConn.callTool = async () => ({
      content: [
        {
          type: 'image',
          data: 'A'.repeat(Math.ceil(TEST_MEDIA_LIMITS.maxBytesPerImage / 3) * 4 + 4),
          mimeType: 'image/png',
        },
      ],
    })
    await registerRemoteToolsStrict(oversized.api, oversizedConn, stdio, {
      mediaLimits: TEST_MEDIA_LIMITS,
    })
    const oversizedCtx = ctxOf()
    await expect((oversized.tools[0] as ToolDef).execute({}, oversizedCtx)).resolves.toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('byte limit') }],
    })
    expect(oversizedCtx.calls.artifacts).toHaveLength(0)
  })

  it('withholds the complete media set when a later private stage fails', async () => {
    const conn = connection()
    conn.callTool = async () => ({ content: [imageBlock(SMALL_PNG), imageBlock(SMALL_PNG)] })
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, stdio, { mediaLimits: TEST_MEDIA_LIMITS })
    const ctx = ctxOf()
    const stage = ctx[imageStage]
    ctx[imageStage] = (bytes, mime) => {
      if (ctx.staged.length) throw new Error('second stage failed')
      return stage(bytes, mime)
    }
    const result = await (state.tools[0] as ToolDef).execute({}, ctx)
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: expect.stringContaining('second stage failed') }],
    })
    expect(ctx.calls.artifacts).toEqual([])
  })

  it('disposes all registrations in reverse order and closes the connection once', async () => {
    const { api, disposed } = fakeApi()
    const conn = connection()
    const close = vi.fn(async () => undefined)
    conn.close = close
    const dispose = await registerRemoteToolsStrict(api, conn, stdio)
    dispose()
    dispose()
    await Promise.resolve()
    const names = admittedNames('gh', ['list_prs', 'merge'])
    expect(disposed).toEqual(
      [...names]
        .reverse()
        .map((name) => `tool:${name}`)
        .concat('resource:gh'),
    )
    expect(close).toHaveBeenCalledTimes(1)
  })
  it('enforces an allow policy before registration and strict catalog health checks', async () => {
    const conn = connection()
    const cfg = { ...stdio, allowedTools: ['list_prs'] }
    expect((await inspectRemoteCatalog(conn, cfg)).tools).toHaveLength(1)
    const state = fakeApi()
    await registerRemoteToolsStrict(state.api, conn, cfg)
    expect(state.tools.map((tool) => tool.name)).toEqual(admittedNames('gh', ['list_prs']))
  })
})

describe('connectMcp', () => {
  function fakeSdk(overrides: Partial<ReturnType<typeof client>> = {}) {
    const transports: unknown[] = []
    const stdioParams: unknown[] = []
    const httpUrls: URL[] = []
    const httpInits: Array<{ headers?: Record<string, string>; fetch?: unknown } | undefined> = []
    const sseUrls: URL[] = []
    const sseInits: Array<{ requestInit?: RequestInit; fetch?: unknown } | undefined> = []
    const sdkClient = Object.assign(client(), overrides)
    const deps: McpSdkDeps = {
      createClient: () => sdkClient,
      createStdioTransport: (params) => {
        stdioParams.push(params)
        const transport = { kind: 'stdio', stderr: new PassThrough() }
        transports.push(transport)
        return transport as never
      },
      createHttpTransport: (url, init) => {
        httpUrls.push(url)
        httpInits.push(init)
        const transport = { kind: 'http' }
        transports.push(transport)
        return transport as never
      },
      createSseTransport: (url, init) => {
        sseUrls.push(url)
        sseInits.push(init)
        const transport = { kind: 'sse' }
        transports.push(transport)
        return transport as never
      },
      defaultEnvironment: () => ({ PATH: '/safe/bin', HOME: '/safe/home' }),
    }
    return { deps, httpInits, httpUrls, sdkClient, sseInits, sseUrls, stdioParams, transports }
  }

  function client() {
    return {
      setElicitationHandler: vi.fn(),
      setToolListChangedHandler: vi.fn(),
      setResourceListChangedHandler: vi.fn(),
      getServerCapabilities: vi.fn(() => ({})),
      listResources: vi.fn(async () => ({ resources: [] })),
      listResourceTemplates: vi.fn(async () => ({ resourceTemplates: [] })),
      readResource: vi.fn(async () => ({ contents: [] })),
      connect: vi.fn(async (_transport?: unknown) => undefined),
      listTools: vi.fn(async (_params?: { cursor?: string }) => ({
        tools: [
          {
            name: 'echo',
            description: 'echo text',
            inputSchema: { type: 'object' as const },
            annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
          },
        ],
      })),
      callTool: vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
      close: vi.fn(async () => undefined),
    }
  }

  it('builds an unsandboxed stdio transport with safe inherited and configured environment', async () => {
    const { deps, sdkClient, stdioParams, transports } = fakeSdk()
    const conn = await connectMcp({ ...stdio, cmd: ['gh-mcp', '--stdio'], env: { TOKEN: 'resolved' } }, deps)
    expect(stdioParams).toEqual([
      {
        command: 'gh-mcp',
        args: ['--stdio'],
        stderr: 'pipe',
        env: { HOME: '/safe/home', PATH: '/safe/bin', TOKEN: 'resolved' },
      },
    ])
    expect(sdkClient.connect).toHaveBeenCalledWith(transports[0])
    expect(sdkClient.setElicitationHandler).toHaveBeenCalledOnce()
    expect(sdkClient.setElicitationHandler.mock.calls[0]?.[0]()).toEqual({ action: 'decline' })
    expect(conn.id).toBe('gh')
    expect((await conn.listTools())[0]?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    })
    await conn.close()
  })

  it('forwards the SDK tools/list_changed notification to onToolsChanged listeners, and stops after close', async () => {
    const { deps, sdkClient } = fakeSdk()
    const conn = await connectMcp({ ...stdio, cmd: ['gh-mcp', '--stdio'] }, deps)
    expect(sdkClient.setToolListChangedHandler).toHaveBeenCalledOnce()
    const fireNotification = sdkClient.setToolListChangedHandler.mock.calls[0]?.[0] as () => void

    const heard: number[] = []
    const stop = conn.onToolsChanged?.(() => heard.push(1))
    fireNotification()
    expect(heard).toEqual([1])

    // Disposing the subscription stops that listener without affecting the connection.
    stop?.()
    fireNotification()
    expect(heard).toEqual([1])

    // A notification arriving after the connection itself closed reaches no one.
    const heardAfterClose: number[] = []
    conn.onToolsChanged?.(() => heardAfterClose.push(1))
    await conn.close()
    fireNotification()
    expect(heardAfterClose).toEqual([])
  })

  it('treats a stdio transport error (a stray non-JSON stdout line) as noise, and only the process exit as a disconnect', async () => {
    const { deps, transports } = fakeSdk()
    const conn = await connectMcp({ ...stdio, cmd: ['gh-mcp', '--stdio'] }, deps)
    const lost = vi.fn()
    conn.onClose?.(lost)
    const transport = transports[0] as { onerror?: (error: Error) => void; onclose?: () => void }
    // The SDK reports a line that is not a JSON-RPC message through onerror and keeps reading.
    transport.onerror?.(new SyntaxError('Unexpected token S in JSON at position 0'))
    expect(lost).not.toHaveBeenCalled()
    transport.onclose?.()
    expect(lost).toHaveBeenCalledOnce()
  })

  it('still treats an HTTP transport error as a lost connection', async () => {
    const { deps, transports } = fakeSdk()
    const conn = await connectMcp(
      { id: 'web', transport: 'http', url: 'https://mcp.example/mcp', defer: false },
      deps,
    )
    const lost = vi.fn()
    conn.onClose?.(lost)
    ;(transports[0] as { onerror?: (error: Error) => void }).onerror?.(new Error('stream failed'))
    expect(lost).toHaveBeenCalledOnce()
  })

  it('builds the HTTP transport, follows tool-list pagination, and forwards call cancellation', async () => {
    const first = {
      tools: [{ name: 'first', inputSchema: { type: 'object' as const } }],
      nextCursor: 'next',
    }
    const second = {
      tools: [{ name: 'second', description: 'two', inputSchema: { type: 'object' as const } }],
    }
    const baseClient = client()
    baseClient.listTools = vi.fn(async (params?: { cursor?: string }) =>
      params?.cursor === 'next' ? second : first,
    ) as never
    const { deps, httpInits, httpUrls, sdkClient } = fakeSdk(baseClient)
    const conn = await connectMcp(
      { id: 'web', transport: 'http', url: 'https://example.test/mcp', defer: false },
      deps,
    )

    expect(httpUrls.map(String)).toEqual(['https://example.test/mcp'])
    expect(httpInits).toEqual([{ fetch: expect.any(Function) }])
    expect(await conn.listTools()).toEqual([
      { name: 'first', description: '', inputSchema: { type: 'object' } },
      { name: 'second', description: 'two', inputSchema: { type: 'object' } },
    ])
    expect(sdkClient.listTools).toHaveBeenNthCalledWith(1, undefined)
    expect(sdkClient.listTools).toHaveBeenNthCalledWith(2, { cursor: 'next' })

    const signal = new AbortController().signal
    expect(await conn.callTool('first', { x: 1 }, { signal, timeoutMs: 300_000 })).toEqual({
      content: [{ type: 'text', text: 'ok' }],
    })
    expect(sdkClient.callTool).toHaveBeenCalledWith({ name: 'first', arguments: { x: 1 } }, undefined, {
      signal,
      timeout: 300_000,
    })
  })

  // Only a failure known not to have run the tool is marked as such; a local timeout or a dropped
  // connection after the request was written is passed on unmarked.
  it.each([
    { thrown: new Error('Not connected'), stage: 'not_sent' },
    { thrown: new McpError(ErrorCode.InvalidParams, 'bad arguments'), stage: 'answered' },
    { thrown: new McpError(ErrorCode.RequestTimeout, 'Request timed out'), stage: undefined },
    { thrown: new McpError(ErrorCode.ConnectionClosed, 'Connection closed'), stage: undefined },
  ])('classifies an SDK "$thrown.message" as $stage', async ({ thrown, stage }) => {
    const sdkClient = client()
    sdkClient.callTool = vi.fn(async () => Promise.reject(thrown)) as never
    const { deps } = fakeSdk(sdkClient)
    const conn = await connectMcp(stdio, deps)
    const failure = await conn.callTool('echo', {}, { signal: new AbortController().signal }).catch((e) => e)
    expect(failure instanceof McpCallError ? failure.stage : undefined).toBe(stage)
    expect(failure.message).toBe(thrown.message)
  })

  it('refuses before sending on a closed connection, invalid arguments or a cancelled call', async () => {
    const { deps, sdkClient } = fakeSdk()
    const conn = await connectMcp(stdio, deps)
    const aborted = new AbortController()
    aborted.abort()
    for (const [args, signal] of [
      [[], new AbortController().signal],
      [{}, aborted.signal],
    ] as const)
      await expect(conn.callTool('echo', args, { signal })).rejects.toMatchObject({ stage: 'not_sent' })
    await conn.close()
    await expect(conn.callTool('echo', {}, { signal: new AbortController().signal })).rejects.toMatchObject({
      stage: 'not_sent',
    })
    expect(sdkClient.callTool).not.toHaveBeenCalled()
  })

  it('passes resolved HTTP credentials only to the transport request init', async () => {
    const { deps, httpInits } = fakeSdk()
    await connectMcp(
      {
        id: 'web',
        transport: 'http',
        url: 'https://example.test/mcp',
        headers: { authorization: 'Bearer marker' },
        defer: false,
      },
      deps,
    )
    expect(httpInits).toEqual([{ headers: { authorization: 'Bearer marker' }, fetch: expect.any(Function) }])
  })

  it('builds the SSE transport, passing resolved credentials into requestInit', async () => {
    const { deps, sseInits, sseUrls } = fakeSdk()
    await connectMcp(
      {
        id: 'sse-web',
        transport: 'sse',
        url: 'https://example.test/sse',
        headers: { authorization: 'Bearer sse-marker' },
        defer: false,
      },
      deps,
    )
    expect(sseUrls.map(String)).toEqual(['https://example.test/sse'])
    expect(sseInits).toEqual([
      { requestInit: { headers: { authorization: 'Bearer sse-marker' } }, fetch: expect.any(Function) },
    ])
  })

  it('closes a partially connected client and rejects missing transport operands', async () => {
    const { deps, sdkClient } = fakeSdk({ connect: vi.fn(async () => Promise.reject(new Error('no'))) })
    await expect(connectMcp(stdio, deps)).rejects.toMatchObject({ code: 'MCP_STDIO_CLOSED' })
    expect(sdkClient.close).toHaveBeenCalledTimes(1)

    const untouched = fakeSdk()
    await expect(
      connectMcp({ id: 'bad', transport: 'stdio', defer: true } as never, untouched.deps),
    ).rejects.toThrow(/cmd/)
    expect(untouched.deps.createClient).toBeTypeOf('function')
    expect(untouched.sdkClient.connect).not.toHaveBeenCalled()
  })

  it.each([
    ['OPENCLAW_ELECTRON_PATH is not set', 'MCP_STDIO_ENV_MISSING'],
    ['npm error code EACCES', 'MCP_STDIO_ACCESS_DENIED'],
    ['npm error code ENOTFOUND', 'MCP_STDIO_NETWORK_FAILED'],
    ['Error: Cannot find module /private/runtime.js', 'MCP_STDIO_RUNTIME_UNAVAILABLE'],
    ['unexpected private server output', 'MCP_STDIO_CLOSED'],
  ])('reports a safe startup category for %s', async (stderr, code) => {
    const { deps } = fakeSdk({
      connect: vi.fn(async (transport?: unknown) => {
        const stream = (transport as { stderr: PassThrough }).stderr
        stream.write('private-secret-value\n' + stderr.slice(0, 8))
        stream.write(stderr.slice(8))
        throw new Error('private-secret-value in arbitrary failure')
      }),
    })
    const error = await connectMcp(stdio, deps).catch((error: unknown) => error)
    expect(error).toMatchObject({ code })
    expect(String(error)).not.toContain('private-secret-value')
    expect(String(error)).not.toContain('/private/runtime.js')
  })

  it('rejects an unrecognized transport kind instead of silently connecting over Streamable HTTP', async () => {
    // connectMcp() dispatches on cfg.transport with an exhaustive switch + `never` default (mirroring
    // validateManagedTransport()'s pattern in resource-control-runtime/src/mcp.ts). A bogus 4th
    // transport value -- unreachable through the real McpServerConfig type, forced here via `as
    // never` the same way the "missing transport operands" test above does -- must be rejected, not
    // silently routed through httpTransport() the way a catch-all ternary would.
    const { deps, httpUrls, sseUrls, stdioParams } = fakeSdk()
    await expect(
      connectMcp(
        {
          id: 'unknown-transport',
          transport: 'websocket',
          url: 'https://example.test/mcp',
          defer: false,
        } as never,
        deps,
      ),
    ).rejects.toThrow(/unsupported MCP transport kind/)
    expect(httpUrls).toEqual([])
    expect(sseUrls).toEqual([])
    expect(stdioParams).toEqual([])
  })

  it('rejects unsupported MCP content instead of casting it into the author result surface', async () => {
    const { deps } = fakeSdk({
      callTool: vi.fn(async () => ({ content: [{ type: 'audio', data: 'AA==', mimeType: 'audio/wav' }] })),
    } as never)
    const conn = await connectMcp(stdio, deps)
    await expect(conn.callTool('audio', {}, { signal: new AbortController().signal })).rejects.toThrow(
      /unsupported content/,
    )
  })
})

describe('connectMcp HTTP redirect handling', () => {
  const cleanup: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((close) => close()))
  })

  function listen(server: HttpServer): Promise<string> {
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('missing fixture address')
        resolve(`http://127.0.0.1:${address.port}/mcp`)
      })
    })
  }
  function closeHttpServer(server: HttpServer): Promise<void> {
    server.closeAllConnections()
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }

  type CapturedRequest = {
    method?: string | undefined
    headers: Record<string, string | string[] | undefined>
  }

  /**
   * A real MCP server over Streamable HTTP: enough for `connectMcp` to complete its handshake.
   * `requests` records every request that actually reached this server, so a test can assert on
   * what a redirect hop carried (or stripped) without disturbing the body stream the SDK's own
   * server transport still needs to read.
   */
  async function startMcpServer(): Promise<{ url: string; requests: CapturedRequest[] }> {
    const mcp = new McpServer({ name: 'redirect-fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await mcp.connect(transport)
    const requests: CapturedRequest[] = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method, headers: { ...req.headers } })
      void transport.handleRequest(req, res)
    })
    const url = await listen(server)
    cleanup.push(async () => {
      await mcp.close()
      await closeHttpServer(server)
    })
    return { url, requests }
  }

  /** Captures every request it receives and answers a fixed, non-MCP 200 -- for tests that only
   * care what an HTTP hop carried, not about completing a real MCP handshake. */
  function startCaptureServer(): { url: Promise<string>; requests: CapturedRequest[] } {
    const requests: CapturedRequest[] = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method, headers: { ...req.headers } })
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    })
    cleanup.push(() => closeHttpServer(server))
    return { url: listen(server), requests }
  }

  /** Always answers with a redirect to `location`, so every hop in a chain can be counted. */
  function startRedirectServer(location: string, status = 307): Promise<string> {
    const server = createServer((_req, res) => {
      res.writeHead(status, { location }).end()
    })
    cleanup.push(() => closeHttpServer(server))
    return listen(server)
  }

  /** Mirrors validateManagedTransport's HTTP branch: HTTPS anywhere, plain HTTP only on loopback. */
  const loopbackOrHttpsPolicy = (url: URL): void => {
    if (url.protocol === 'https:') return
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return
    throw new Error(`redirect target ${url.href} fails the managed HTTP transport policy`)
  }

  it('follows a redirect to a target that passes the managed transport policy', async () => {
    const target = await startMcpServer()
    const redirectUrl = await startRedirectServer(target.url)
    const conn = await connectMcp(
      { id: 'redirect-ok', transport: 'http', url: redirectUrl, defer: false },
      undefined,
      { validateRedirectUrl: loopbackOrHttpsPolicy },
    )
    expect(conn.id).toBe('redirect-ok')
    expect(await conn.listTools()).toEqual([])
    await conn.close()
  })

  it('follows a cross-origin redirect but strips the credential headers before the new hop', async () => {
    // `startRedirectServer` and `startMcpServer` each listen on their own port, so this redirect
    // crosses an origin boundary even though `validateRedirectUrl` (a general host/scheme policy)
    // accepts the target -- the credential must not follow just because the host is acceptable.
    const target = await startMcpServer()
    const redirectUrl = await startRedirectServer(target.url)
    const conn = await connectMcp(
      {
        id: 'redirect-cross-origin',
        transport: 'http',
        url: redirectUrl,
        headers: { authorization: 'Bearer top-secret-token', 'x-api-key': 'top-secret-key' },
        defer: false,
      },
      undefined,
      { validateRedirectUrl: loopbackOrHttpsPolicy },
    )
    expect(conn.id).toBe('redirect-cross-origin')
    await conn.close()
    expect(target.requests.length).toBeGreaterThan(0)
    for (const request of target.requests) {
      expect(request.headers.authorization).toBeUndefined()
      expect(request.headers['x-api-key']).toBeUndefined()
    }
  })

  it('strips the SDK-assigned mcp-session-id header on a cross-origin redirect too', async () => {
    // mcp-session-id never comes from `cfg.headers` -- the SDK assigns and re-sends it itself once a
    // session is established -- so it must be in the fixed cross-origin strip set, not only covered
    // by whatever custom credential header name a caller happened to configure. Stripping it means a
    // stateful session cannot continue across an origin change (the same tradeoff as a cookie not
    // following a cross-origin redirect): the connect attempt fails rather than silently leaking it.
    const mcp = new McpServer({ name: 'stateful-fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
    })
    await mcp.connect(transport)
    const requests: CapturedRequest[] = []
    const server = createServer((req, res) => {
      requests.push({ method: req.method, headers: { ...req.headers } })
      void transport.handleRequest(req, res)
    })
    const targetUrl = await listen(server)
    cleanup.push(async () => {
      await mcp.close()
      await closeHttpServer(server)
    })
    const redirectUrl = await startRedirectServer(targetUrl)
    await expect(
      connectMcp(
        { id: 'redirect-session-id', transport: 'http', url: redirectUrl, defer: false },
        undefined,
        {
          validateRedirectUrl: loopbackOrHttpsPolicy,
        },
      ),
    ).rejects.toThrow()
    expect(requests.length).toBeGreaterThanOrEqual(1)
    for (const request of requests) expect(request.headers['mcp-session-id']).toBeUndefined()
  })

  it('keeps the credential header on a same-origin redirect (the gateway path-rewrite case)', async () => {
    const mcp = new McpServer({ name: 'same-origin-fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    await mcp.connect(transport)
    const requests: Array<{
      path?: string | undefined
      headers: Record<string, string | string[] | undefined>
    }> = []
    const server = createServer((req, res) => {
      requests.push({ path: req.url, headers: { ...req.headers } })
      if (req.url === '/mcp') {
        res.writeHead(307, { location: '/mcp2' }).end()
        return
      }
      void transport.handleRequest(req, res)
    })
    const url = await listen(server)
    cleanup.push(async () => {
      await mcp.close()
      await closeHttpServer(server)
    })
    const conn = await connectMcp(
      {
        id: 'redirect-same-origin',
        transport: 'http',
        url,
        headers: { authorization: 'Bearer top-secret-token' },
        defer: false,
      },
      undefined,
      { validateRedirectUrl: loopbackOrHttpsPolicy },
    )
    expect(conn.id).toBe('redirect-same-origin')
    await conn.close()
    const postRedirectRequests = requests.filter((request) => request.path === '/mcp2')
    expect(postRedirectRequests.length).toBeGreaterThan(0)
    for (const request of postRedirectRequests)
      expect(request.headers.authorization).toBe('Bearer top-secret-token')
  })

  it('downgrades a POST to a bodyless GET when a 303 redirect is followed', async () => {
    const capture = startCaptureServer()
    const targetUrl = await capture.url
    const redirectUrl = await startRedirectServer(targetUrl, 303)
    await connectMcp({ id: 'redirect-303', transport: 'http', url: redirectUrl, defer: false }, undefined, {
      validateRedirectUrl: loopbackOrHttpsPolicy,
      connectTimeoutMs: 2_000,
    }).catch(() => undefined)
    expect(capture.requests.length).toBeGreaterThan(0)
    const request = capture.requests[0]
    expect(request?.method).toBe('GET')
    expect(request?.headers['content-length']).toBeUndefined()
    expect(request?.headers['content-type']).toBeUndefined()
  })

  /**
   * Grabs the real `fetch` `httpTransport()` builds (the `policedHttpFetch` closure under test) by
   * faking just enough of `McpSdkDeps` to capture it from `createHttpTransport`'s `init.fetch` --
   * `connect()` never touches the transport it's handed, so the fake client resolves trivially and
   * the capture is the only thing this test cares about. Lets a test drive an arbitrary HTTP method
   * (e.g. DELETE, which the real SDK only ever issues via the encapsulated `terminateSession()`, not
   * reachable through `McpConnection`'s public surface) straight at the real redirect-following logic.
   */
  async function capturedHttpFetch(
    url: string,
  ): Promise<(input: string | URL, init?: RequestInit) => Promise<Response>> {
    let captured: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined
    const deps: McpSdkDeps = {
      createClient: () => ({
        setElicitationHandler: () => undefined,
        setToolListChangedHandler: () => undefined,
        setResourceListChangedHandler: () => undefined,
        getServerCapabilities: () => ({}),
        listResources: async () => ({ resources: [] }),
        listResourceTemplates: async () => ({ resourceTemplates: [] }),
        readResource: async () => ({ contents: [] }),
        connect: async () => undefined,
        listTools: async () => ({ tools: [] }),
        callTool: async () => ({ content: [] }),
        close: async () => undefined,
      }),
      createStdioTransport: () => {
        throw new Error('stdio transport not used in this test')
      },
      createHttpTransport: (_url, init) => {
        captured = init?.fetch
        return { kind: 'http' } as never
      },
      createSseTransport: () => {
        throw new Error('sse transport not used in this test')
      },
      defaultEnvironment: () => ({}),
    }
    await connectMcp({ id: 'captured-fetch', transport: 'http', url, defer: false }, deps, {
      validateRedirectUrl: loopbackOrHttpsPolicy,
    })
    if (!captured) throw new Error('httpTransport did not supply a fetch implementation')
    return captured
  }

  it('downgrades a DELETE (any non-GET/HEAD method) to a bodyless GET when a 303 is followed', async () => {
    // Per the Fetch spec, 303 downgrades every method except GET/HEAD, not only POST -- the MCP SDK
    // issues DELETE for session termination, and it must be downgraded the same way POST is.
    const capture = startCaptureServer()
    const targetUrl = await capture.url
    const redirectUrl = await startRedirectServer(targetUrl, 303)
    const fetchImpl = await capturedHttpFetch(redirectUrl)
    await fetchImpl(redirectUrl, { method: 'DELETE' })
    expect(capture.requests.length).toBeGreaterThan(0)
    expect(capture.requests[0]?.method).toBe('GET')
  })

  it('preserves a DELETE across a 301 redirect (only 303 downgrades a non-POST method)', async () => {
    // Per the Fetch spec, 301/302 only downgrade a POST; a DELETE keeps its method through them.
    const capture = startCaptureServer()
    const targetUrl = await capture.url
    const redirectUrl = await startRedirectServer(targetUrl, 301)
    const fetchImpl = await capturedHttpFetch(redirectUrl)
    await fetchImpl(redirectUrl, { method: 'DELETE' })
    expect(capture.requests.length).toBeGreaterThan(0)
    expect(capture.requests[0]?.method).toBe('DELETE')
  })

  it('refuses a redirect to a target that fails the managed transport policy', async () => {
    const redirectUrl = await startRedirectServer('http://mcp.example.test/mcp')
    await expect(
      connectMcp({ id: 'redirect-bad', transport: 'http', url: redirectUrl, defer: false }, undefined, {
        validateRedirectUrl: loopbackOrHttpsPolicy,
      }),
    ).rejects.toThrow(/fails the managed HTTP transport policy/)
  })

  it('refuses any redirect when the caller supplies no redirect policy', async () => {
    const target = await startMcpServer()
    const redirectUrl = await startRedirectServer(target.url)
    await expect(
      connectMcp(
        { id: 'redirect-no-policy', transport: 'http', url: redirectUrl, defer: false },
        undefined,
        {},
      ),
    ).rejects.toThrow(/redirect/i)
  })

  it('rejects a malformed Location header with a clear error instead of an opaque URL parse failure', async () => {
    const server = createServer((_req, res) => {
      // An absolute-looking URL with an invalid host, so the WHATWG URL parser throws instead of
      // resolving it as a relative path against the base (which is lenient about almost anything).
      res.writeHead(307, { location: 'http://[not-valid/mcp' }).end()
    })
    const redirectUrl = await listen(server)
    cleanup.push(() => closeHttpServer(server))
    await expect(
      connectMcp(
        { id: 'redirect-bad-location', transport: 'http', url: redirectUrl, defer: false },
        undefined,
        {
          validateRedirectUrl: loopbackOrHttpsPolicy,
        },
      ),
    ).rejects.toThrow(/redirect-bad-location.*invalid Location header/is)
  })

  it('does not treat a non-redirect 3xx status (e.g. 304) as a redirect to follow', async () => {
    // A reachable target that would record a request if (wrongly) followed -- proves the hop never
    // happened, rather than merely that following it failed for some unrelated network reason.
    const capture = startCaptureServer()
    const targetUrl = await capture.url
    const server = createServer((_req, res) => {
      res.writeHead(304, { location: targetUrl }).end()
    })
    const url = await listen(server)
    cleanup.push(() => closeHttpServer(server))
    await connectMcp({ id: 'redirect-304', transport: 'http', url, defer: false }, undefined, {
      validateRedirectUrl: loopbackOrHttpsPolicy,
      connectTimeoutMs: 2_000,
    }).catch(() => undefined)
    expect(capture.requests).toEqual([])
  })

  it('fails cleanly instead of looping forever past the maximum redirect count', async () => {
    // A server that always redirects to itself: every hop passes policy, so only the hop count
    // can be what stops the loop.
    let selfUrl = ''
    const server = createServer((_req, res) => {
      res.writeHead(307, { location: selfUrl }).end()
    })
    selfUrl = await listen(server)
    cleanup.push(() => closeHttpServer(server))
    await expect(
      connectMcp({ id: 'redirect-loop', transport: 'http', url: selfUrl, defer: false }, undefined, {
        validateRedirectUrl: loopbackOrHttpsPolicy,
      }),
    ).rejects.toThrow(new RegExp(`maximum of ${MAX_MCP_REDIRECTS} HTTP redirects`))
  })
})

describe('connectMcp SSE transport', () => {
  const cleanup: Array<() => Promise<unknown>> = []
  afterEach(async () => {
    await Promise.all(cleanup.splice(0).map((close) => close()))
  })

  function closeHttpServer(server: HttpServer): Promise<void> {
    server.closeAllConnections()
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  }

  /** Like the HTTP describe's `listen` above, but returns the bare origin -- this fixture's real
   * paths (`/sse`, plus the SDK-assigned `/messages?sessionId=...`) are appended by its callers. */
  function listenOrigin(server: HttpServer): Promise<string> {
    return new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        if (!address || typeof address === 'string') throw new Error('missing fixture address')
        resolve(`http://127.0.0.1:${address.port}`)
      })
    })
  }

  type CapturedRequest = {
    method?: string | undefined
    headers: Record<string, string | string[] | undefined>
  }

  /** Mirrors validateManagedTransport's HTTP branch: HTTPS anywhere, plain HTTP only on loopback. */
  const loopbackOrHttpsPolicy = (url: URL): void => {
    if (url.protocol === 'https:') return
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return
    throw new Error(`redirect target ${url.href} fails the managed HTTP transport policy`)
  }

  /**
   * A real MCP server over the legacy SSE transport: a real `SSEServerTransport` per GET connection
   * (the SDK's own `examples/server/simpleSseServer` pattern, adapted from Express onto raw
   * `node:http` to match this file's other fixtures), with POST messages routed by the SDK-assigned
   * session id. `requests` records every request that actually reaches this server -- both the GET
   * stream and every POST message -- so a test can assert what a redirect hop carried or stripped.
   */
  async function startFixtureSseServer(): Promise<{ url: string; requests: CapturedRequest[] }> {
    const mcp = new McpServer({ name: 'sse-fixture', version: '1' }, { capabilities: { tools: {} } })
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'echo', inputSchema: { type: 'object' as const } }],
    }))
    const requests: CapturedRequest[] = []
    const sessions = new Map<string, InstanceType<typeof SSEServerTransport>>()
    const server = createServer((req, res) => {
      requests.push({ method: req.method, headers: { ...req.headers } })
      const requestUrl = new URL(req.url ?? '/', 'http://localhost')
      if (req.method === 'GET' && requestUrl.pathname === '/sse') {
        const transport = new SSEServerTransport('/messages', res)
        sessions.set(transport.sessionId, transport)
        transport.onclose = () => sessions.delete(transport.sessionId)
        void mcp.connect(transport)
        return
      }
      if (req.method === 'POST' && requestUrl.pathname === '/messages') {
        const transport = sessions.get(requestUrl.searchParams.get('sessionId') ?? '')
        if (!transport) {
          res.writeHead(404).end('unknown SSE session')
          return
        }
        void transport.handlePostMessage(req, res)
        return
      }
      res.writeHead(404).end()
    })
    const origin = await listenOrigin(server)
    cleanup.push(async () => {
      await mcp.close()
      await closeHttpServer(server)
    })
    return { url: `${origin}/sse`, requests }
  }

  /**
   * Redirects every request to the same path+query on `targetOrigin` -- a path-preserving reverse
   * proxy, unlike `startRedirectServer` in the HTTP describe above (whose single fixed Location works
   * only because Streamable HTTP uses one endpoint for everything). SSE needs this because the client
   * POSTs follow-up messages to a server-assigned `/messages?sessionId=...` path distinct from the
   * `/sse` stream path, and both legs must reach the real target across the same redirect hop.
   */
  async function startPathPreservingRedirectProxy(targetOrigin: string): Promise<string> {
    const server = createServer((req, res) => {
      res.writeHead(307, { location: `${targetOrigin}${req.url ?? ''}` }).end()
    })
    cleanup.push(() => closeHttpServer(server))
    const origin = await listenOrigin(server)
    return `${origin}/sse`
  }

  it('connects over SSE and lists tools', async () => {
    const fixture = await startFixtureSseServer()
    const conn = await connectMcp(
      { id: 'sse-demo', transport: 'sse', url: fixture.url, defer: false },
      undefined,
      {},
    )
    expect(conn.id).toBe('sse-demo')
    const tools = await conn.listTools()
    expect(tools.length).toBeGreaterThan(0)
    await conn.close()
  })

  it('delivers configured credentials to both the GET stream and POST messages legs', async () => {
    // The HTTP describe above has a real positive assertion that configured credentials reach the
    // wire (`request.headers.authorization` against a real server, "keeps the credential header on a
    // same-origin redirect" above). SSE only had negative assertions (cross-origin stripping below)
    // plus an object-shape assertion on what's handed to the SDK -- neither proves delivery, because
    // SSE's actual delivery path (`eventsource` + the SDK's `_commonHeaders()`) shares no code with
    // Streamable HTTP's. This closes that gap with the same same-origin, real-server pattern.
    const fixture = await startFixtureSseServer()
    const conn = await connectMcp(
      {
        id: 'sse-credentialed',
        transport: 'sse',
        url: fixture.url,
        headers: { authorization: 'Bearer sse-real-wire-token', 'x-api-key': 'sse-real-wire-key' },
        defer: false,
      },
      undefined,
      {},
    )
    expect((await conn.listTools()).length).toBeGreaterThan(0)
    await conn.close()
    const getRequests = fixture.requests.filter((request) => request.method === 'GET')
    const postRequests = fixture.requests.filter((request) => request.method === 'POST')
    expect(getRequests.length).toBeGreaterThan(0)
    expect(postRequests.length).toBeGreaterThan(0)
    for (const request of [...getRequests, ...postRequests]) {
      expect(request.headers.authorization).toBe('Bearer sse-real-wire-token')
      expect(request.headers['x-api-key']).toBe('sse-real-wire-key')
    }
  })

  it('follows a cross-origin SSE redirect but strips credential headers before the new hop', async () => {
    // Same intent as "follows a cross-origin redirect but strips the credential headers before the
    // new hop" in the HTTP describe above, retargeted at the SSE transport: this is Task 2's mandatory
    // M2 reverse-mutation proof that sseTransport() genuinely reuses policedHttpFetch rather than a
    // parallel, independently-maintained redirect/credential-safety path for SSE.
    const target = await startFixtureSseServer()
    const redirectUrl = await startPathPreservingRedirectProxy(new URL(target.url).origin)
    const conn = await connectMcp(
      {
        id: 'sse-redirect-cross-origin',
        transport: 'sse',
        url: redirectUrl,
        headers: { authorization: 'Bearer top-secret-token', 'x-api-key': 'top-secret-key' },
        defer: false,
      },
      undefined,
      { validateRedirectUrl: loopbackOrHttpsPolicy },
    )
    expect(conn.id).toBe('sse-redirect-cross-origin')
    expect((await conn.listTools()).length).toBeGreaterThan(0)
    await conn.close()
    expect(target.requests.length).toBeGreaterThan(0)
    for (const request of target.requests) {
      expect(request.headers.authorization).toBeUndefined()
      expect(request.headers['x-api-key']).toBeUndefined()
    }
  })
})
