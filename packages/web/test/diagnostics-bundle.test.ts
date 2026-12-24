import { inflateRawSync } from 'node:zlib'
import {
  attachmentLink,
  type EventEnvelope,
  remoteFrontendSessionPath,
  rpcError,
  type UITimeline,
} from '@agnes/protocol'
import { JsonRpcError } from '@agnes/sdk/browser'
import { REDACTED } from '@agnes/web-foundation/diagnostics-redact'
import type { BrowserLog, DiagnosticsInclude } from '@agnes/web-units'
import { describe, expect, it } from 'vitest'
import {
  type CollectInput,
  collectDiagnostics,
  DIAGNOSTICS_LIMITS,
  diagnosticsFileName,
  type RpcCall,
} from '../src/diagnostics-bundle.js'

// Minimal reader: EOCD -> central directory -> local header -> (inflated) data, decoded as UTF-8.
function readZip(zip: Uint8Array): Map<string, string> {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  let eocd = zip.length - 22
  while (v.getUint32(eocd, true) !== 0x06054b50) eocd--
  const count = v.getUint16(eocd + 10, true)
  let p = v.getUint32(eocd + 16, true)
  const out = new Map<string, string>()
  for (let i = 0; i < count; i++) {
    const method = v.getUint16(p + 10, true)
    const csize = v.getUint32(p + 20, true)
    const nameLen = v.getUint16(p + 28, true)
    const extraLen = v.getUint16(p + 30, true)
    const commentLen = v.getUint16(p + 32, true)
    const local = v.getUint32(p + 42, true)
    const name = new TextDecoder().decode(zip.subarray(p + 46, p + 46 + nameLen))
    const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true)
    const raw = zip.subarray(start, start + csize)
    out.set(name, new TextDecoder().decode(method === 8 ? inflateRawSync(raw) : raw))
    p += 46 + nameLen + extraLen + commentLen
  }
  return out
}

const ALL: DiagnosticsInclude = { conversation: true, logs: true, system: true }
const NOW = new Date(Date.UTC(2026, 8, 24, 1, 2, 3))
const P = '_agnes/v1/'
// Fake credentials are concatenated so no literal token shape sits in this file for the secrets guard.
const SECRET_PROJECTION = 'sk-' + 'proj'.repeat(6)
const SECRET_EVENT = 'ghp_' + 'e'.repeat(36)
const SECRET_BROWSER = 'xoxb-' + 'b'.repeat(20)
const SECRET_CONFIG = 'AIza' + 'c'.repeat(30)
const SECRET_ERROR = 'sk-' + 'err'.repeat(8)
const CLOUD_KEY = `agh_sk_${'synthetic-0123'.repeat(3)}`
const OPAQUE_CLOUD_KEY = 'synthetic-opaque-key'
const NUMERIC_CLOUD_KEY = '91736120540719032764'
const CLOUD_TICKET = `m0ck.${'n'.repeat(22)}.${'S1g-_'.repeat(8)}xyz`
const cloudPath = (ticket: string) => `/_agnes/remote-access/${ticket}/_agnes/remote-frontend/ws`
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function ev(seq: number, type: string, data: unknown, extra: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    seq,
    ts: '2026-09-24T01:00:00.000Z',
    id: `ev-${seq}`,
    type,
    data,
    actor: { kind: 'system' },
    origin: 'system',
    trust: 'trusted',
    ...extra,
  } as EventEnvelope
}

const collectResult = {
  collectedAt: '2026-09-24T01:02:03.000Z',
  agh: { version: '9.9.9' },
  runtime: {
    platform: 'darwin',
    arch: 'arm64',
    osRelease: '25.0.0',
    node: '24.10.0',
    pid: 42,
    uptimeMs: 1000,
  },
  logs: [
    { name: 'daemon.jsonl', size: 10, text: '{"kind":"daemon"}\n', truncated: false, missing: false },
    { name: 'host.jsonl', size: 16, text: '{"kind":"host"}\n', truncated: false, missing: false },
    { name: 'runtime.jsonl', size: 19, text: '{"kind":"runtime"}\n', truncated: false, missing: false },
  ],
}
const apisResult = {
  profile: { name: 'default', resolvedProfileHash: null, presets: { default: 'p', allowed: ['p'] } },
  families: [],
}

type Handler = (params: Record<string, unknown>) => unknown
const notFound = () => {
  throw new JsonRpcError(rpcError('METHOD_NOT_FOUND', { method: 'x' }))
}

function fake(handlers: Record<string, Handler>) {
  const calls: { method: string; params: Record<string, unknown> }[] = []
  const call: RpcCall = async (method, params) => {
    calls.push({ method, params: params as Record<string, unknown> })
    const handler = handlers[method.slice(P.length)]
    if (!handler) return notFound()
    return handler(params as Record<string, unknown>)
  }
  return { call, calls }
}

const ledger =
  (pages: EventEnvelope[][]): Handler =>
  ({ afterSeq }) => {
    const index = pages.findIndex((page) => (page[0]?.seq ?? 0) > (afterSeq as number))
    const page = pages[index] ?? []
    const last = pages.at(-1)?.at(-1)?.seq ?? 0
    const next = index === pages.length - 1 ? null : (page.at(-1)?.seq ?? null)
    return { events: page, lastSeq: last, nextAfterSeq: next }
  }

const browserLog: BrowserLog = { collectedAt: NOW.toISOString(), entries: [], dropped: 0, limit: 1000 }

function input(call: RpcCall, over: Partial<CollectInput> = {}): CollectInput {
  return {
    call,
    sessionId: 'abc-123_DEF456',
    sessionTitle: 'a title',
    projection: { sessionId: 'abc-123_DEF456', upto: 0, generation: 1, opState: null, nodes: [], turns: [] },
    projectionHasEarlier: false,
    browserLog,
    browser: { origin: 'http://127.0.0.1:4177' },
    now: NOW,
    ...over,
  }
}

const standard = (pages: EventEnvelope[][] = [[ev(1, 'user/message', { text: 'hi' })]]) => ({
  'diagnostics.collect': () => collectResult,
  'apis.list': () => apisResult,
  'config.get': () => ({ profile: 'default' }),
  'diagnostics.events': ledger(pages),
})

describe('diagnosticsFileName', () => {
  it('takes the first 8 alphanumerics after the last ":" and a UTC stamp', () => {
    const id = 'agnes:local:local-dev:cli:session:69270ffe-6369-4836-99f2-4b999006690c'
    expect(diagnosticsFileName(id, NOW)).toBe('agh-diagnostics-69270ffe-20260924-010203.zip')
  })

  it('falls back to the whole id when there is no ":"', () => {
    expect(diagnosticsFileName('abc-123_DEF456', NOW)).toBe('agh-diagnostics-abc123DE-20260924-010203.zip')
  })

  it('uses "application" for a null session id', () => {
    expect(diagnosticsFileName(null, NOW)).toBe('agh-diagnostics-application-20260924-010203.zip')
  })
})

describe('collectDiagnostics', () => {
  it('pages the ledger until nextAfterSeq is null', async () => {
    const pages = [
      [ev(1, 'user/message', {}), ev(2, 'turn/start', {})],
      [ev(3, 'user/message', {}), ev(4, 'turn/end', {})],
      [ev(5, 'user/message', {})],
    ]
    const { call, calls } = fake(standard(pages))
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    const files = readZip(out.zip)
    expect(files.get('events.jsonl')?.trim().split('\n')).toHaveLength(5)
    expect(out.bundle.events).toEqual({ file: 'events.jsonl', count: 5, lastSeq: 5, truncated: false })
    const paged = calls.filter((c) => c.method === `${P}diagnostics.events`).map((c) => c.params)
    expect(paged.map((p) => p.afterSeq)).toEqual([0, 2, 4])
    for (const p of paged) {
      expect(p).toMatchObject({ sessionId: 'abc-123_DEF456', limit: 500, maxBytes: 1048576 })
    }
    expect(out.fileName).toBe('agh-diagnostics-abc123DE-20260924-010203.zip')
    // spec §5 write order
    expect([...files.keys()]).toEqual([
      'index.html',
      'system.json',
      'trace.json',
      'logs/daemon-request-audit.jsonl',
      'logs/host.jsonl',
      'logs/daemon-runtime.jsonl',
      'logs/browser.json',
      'events.jsonl',
    ])
    expect(out.bundle.version).toBe('9.9.9')
  })

  it('redacts every text file', async () => {
    const cloudEndpoint = (ticket: string) => `https://cloud.example${cloudPath(ticket)}`
    const escapedEndpoint = (ticket: string) =>
      JSON.stringify({ endpoint: cloudEndpoint(ticket) }).replaceAll('/', '\\/')
    const cloudKeyDict = (key: string) => `{'AGH_CLOUD_KEY': '${key}', 'region': 'east'}`
    const unicodeEndpoint = (ticket: string) => escapedEndpoint(ticket).replaceAll('\\/', '\\u002f')
    const indentedCloudKey = (key: string) =>
      `{"AGH_CLOUD_KEY":\n${' '.repeat(24)}"${key}","operationId":9007199254740993,"sample":1e400}`
    const splitCloudKey = (key: string) => `AGH_CLOUD_KEY:\n"${key}"`
    const numericKeyRecord = `{"AGH_CLOUD_KEY":${NUMERIC_CLOUD_KEY},"firstToken":12}`
    const ordinaryLink = 'https://docs.example/reference/_agnes/remote-access/overview'
    const publishedEndpoint = `https://cloud.example${remoteFrontendSessionPath(CLOUD_TICKET)}/_agnes/remote-frontend/ws`
    const windowsEndpoint = (ticket: string) =>
      `https://cloud.example${cloudPath(ticket).replaceAll('/', '\\')}`
    const prefixedJson = (ticket: string) => `request failed: ${unicodeEndpoint(ticket)}`
    const query = 'synthetic-query-value'
    const queriedEndpoint = (ticket: string, path: string) => `${cloudEndpoint(ticket)}?path=${path}`
    const runtimeMessage = (key: string, ticket: string) =>
      `${'log line\n'.repeat(16_000)}${key}\nGET ${cloudPath(ticket)} rejected\n${escapedEndpoint(ticket)}`
    const runtimeText =
      [
        {
          kind: 'worker.stderr',
          AGH_CLOUD_KEY: OPAQUE_CLOUD_KEY,
          message: runtimeMessage(CLOUD_KEY, CLOUD_TICKET),
        },
        { kind: 'worker.stderr', message: JSON.stringify({ url: queriedEndpoint(CLOUD_TICKET, query) }) },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n') + '\n'
    const { call } = fake({
      ...standard([
        [
          ev(1, 'tool/result', {
            content: [
              { type: 'text', text: `token ${SECRET_EVENT}` },
              { type: 'text', text: escapedEndpoint(CLOUD_TICKET) },
              { type: 'text', text: cloudKeyDict(OPAQUE_CLOUD_KEY) },
              { type: 'text', text: unicodeEndpoint(CLOUD_TICKET) },
              { type: 'text', text: indentedCloudKey(OPAQUE_CLOUD_KEY) },
              { type: 'text', text: splitCloudKey(OPAQUE_CLOUD_KEY) },
              { type: 'text', text: numericKeyRecord },
              { type: 'text', text: windowsEndpoint(CLOUD_TICKET) },
              { type: 'text', text: prefixedJson(CLOUD_TICKET) },
            ],
            details: { timings: { [cloudEndpoint(CLOUD_TICKET)]: 21, [cloudEndpoint(REDACTED)]: 22 } },
          }),
          ev(2, 'user/message', { text: `cloud rejected ${CLOUD_KEY} for ${cloudPath(CLOUD_TICKET)}` }),
        ],
      ]),
      'config.get': () => ({
        profile: 'default',
        provider: {
          note: `key ${SECRET_CONFIG}`,
          AGH_CLOUD_KEY: OPAQUE_CLOUD_KEY,
          endpoint: publishedEndpoint,
          helpUrl: ordinaryLink,
        },
      }),
      'diagnostics.collect': () => ({
        ...collectResult,
        logs: collectResult.logs.map((log) =>
          log.name === 'runtime.jsonl' ? { ...log, text: runtimeText, size: runtimeText.length } : log,
        ),
      }),
    })
    const projection = {
      sessionId: 'abc-123_DEF456',
      upto: 1,
      generation: 1,
      opState: null,
      nodes: [
        {
          kind: 'context',
          id: 'n1',
          seq: 1,
          text: `leaked ${SECRET_PROJECTION} and ${CLOUD_KEY}\n${cloudKeyDict(OPAQUE_CLOUD_KEY)}\n${unicodeEndpoint(CLOUD_TICKET)}`,
        },
      ],
      turns: [],
    } as UITimeline
    const log: BrowserLog = {
      ...browserLog,
      entries: [{ ts: NOW.toISOString(), level: 'log', text: `slack ${SECRET_BROWSER}` }],
    }
    const out = await collectDiagnostics(
      input(call, { projection, browserLog: log, projectionHasEarlier: true }),
      ALL,
      new AbortController().signal,
    )
    const files = readZip(out.zip)
    expect(files.size).toBe(9)
    for (const [name, text] of files) {
      for (const secret of [
        SECRET_PROJECTION,
        SECRET_EVENT,
        SECRET_BROWSER,
        SECRET_CONFIG,
        CLOUD_KEY,
        OPAQUE_CLOUD_KEY,
        NUMERIC_CLOUD_KEY,
        CLOUD_TICKET,
        query,
      ]) {
        expect(text.includes(secret), `${name} contains an unredacted fixture credential`).toBe(false)
      }
    }
    expect(files.get('events.jsonl')).toContain(`cloud rejected ${REDACTED} for ${cloudPath(REDACTED)}`)
    const toolResult = JSON.parse(files.get('events.jsonl')?.split('\n')[0] ?? '{}').data
    expect(JSON.parse(toolResult.content[1].text)).toEqual({ endpoint: cloudEndpoint(REDACTED) })
    expect(toolResult.content[2].text).toBe(cloudKeyDict(REDACTED))
    expect(JSON.parse(toolResult.content[3].text)).toEqual({ endpoint: cloudEndpoint(REDACTED) })
    expect(toolResult.content[4].text).toBe(
      `{"AGH_CLOUD_KEY":"${REDACTED}","operationId":9007199254740993,"sample":1e400}`,
    )
    expect(toolResult.content[5].text).toBe(splitCloudKey(REDACTED))
    expect(JSON.parse(toolResult.content[6].text)).toEqual({ AGH_CLOUD_KEY: REDACTED, firstToken: 12 })
    expect(toolResult.content[7].text).toBe(windowsEndpoint(REDACTED))
    expect(toolResult.content[8].text).toBe(prefixedJson(REDACTED))
    expect(Object.values(toolResult.details.timings).sort()).toEqual([21, 22])
    expect(toolResult.details.timings[cloudEndpoint(REDACTED)]).toBe(22)
    expect(files.get('system.json')).toContain(`"AGH_CLOUD_KEY": "${REDACTED}"`)
    expect(files.get('system.json')).toContain(cloudEndpoint(REDACTED))
    expect(files.get('system.json')).toContain(ordinaryLink)
    const runtimeLog = files.get('logs/daemon-runtime.jsonl') ?? ''
    expect(runtimeLog.endsWith('\n')).toBe(true)
    const [runtime, nestedRuntime] = runtimeLog
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(runtime.AGH_CLOUD_KEY).toBe(REDACTED)
    const runtimeLines = runtime.message.split('\n')
    expect(runtimeLines.slice(0, -1).join('\n')).toBe(
      `${'log line\n'.repeat(16_000)}${REDACTED}\nGET ${cloudPath(REDACTED)} rejected`,
    )
    expect(JSON.parse(runtimeLines.at(-1))).toEqual({ endpoint: cloudEndpoint(REDACTED) })
    expect(JSON.parse(nestedRuntime.message)).toEqual({ url: queriedEndpoint(REDACTED, REDACTED) })
    expect(files.get('index.html')).toContain(cloudEndpoint(REDACTED))
    expect(files.get('index.html')).toContain(ordinaryLink)
    expect(files.get('index.html')).toContain(`GET ${cloudPath(REDACTED)} rejected`)
    expect(files.get('index.html')).toContain(`and ${REDACTED}`)
  })

  it('exports computer dispatch status without raw input across ledger pages or the trace', async () => {
    const raw = { key: 'PRIVATE_KEY', title: 'PRIVATE_TITLE', point: [719283, 456789], text: 'PRIVATE_TEXT' }
    const toolUseId = 'cu'
    const name = 'computer_use'
    const { call } = fake(
      standard([
        [ev(1, 'tool/call', { toolUseId, name, args: { request: { action: 'click', ...raw } } })],
        [
          ev(2, 'x/core/computer-action', {
            v: 1,
            toolUseId,
            action: 'click',
            callSeq: 1,
            phase: 'settled',
            revision: 1,
            outcome: 'unknown',
            detail: raw,
          }),
          ev(3, 'tool/result', {
            toolUseId,
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(raw) }],
            structured: raw,
          }),
          ev(4, 'tool/result', { toolUseId: 'other', content: [{ type: 'text', text: 'ordinary output' }] }),
          ev(
            5,
            'x/core/computer-action',
            { toolUseId, action: raw.text },
            { origin: 'model', trust: 'untrusted' },
          ),
          ev(6, 'x/approval/review', { toolUseId, review: { scopePreview: { args: JSON.stringify(raw) } } }),
        ],
      ]),
    )
    const source = input(call)
    if (!source.projection) throw Error('Missing test projection')
    source.projection.nodes.push({
      kind: 'tool',
      id: 'node',
      seq: 1,
      name,
      toolUseId,
      summary: name,
      status: 'failed',
      computerAction: {
        ...raw,
        action: 'click',
        phase: 'settled',
        outcome: 'unknown',
        errorCode: 'USER_BUSY',
      },
      argsPreview: JSON.stringify(raw),
      resultPreview: raw.title,
    })
    const out = await collectDiagnostics(source, ALL, new AbortController().signal)
    const files = readZip(out.zip)
    for (const [file, text] of files) expect(text.match(/PRIVATE_|719283|456789/), file).toBeNull()
    expect(files.get('events.jsonl')).toContain('ordinary output')
    expect(files.get('trace.json')).toContain('USER_BUSY')
    expect(files.get('trace.json')).toContain('unknown')
    expect(JSON.stringify(source.projection)).toContain('PRIVATE_KEY')
  })

  it('omits inline base64 media from trace.json and index.html without touching the live projection', async () => {
    const b64 = 'iVBORw0KGgo' + 'Q'.repeat(64)
    const image = { type: 'image', mimeType: 'image/png', data: b64 }
    const pdf = { type: 'document', source: { type: 'base64', data: b64 } }
    const projection = {
      sessionId: 'abc-123_DEF456',
      upto: 1,
      generation: 1,
      opState: null,
      nodes: [{ kind: 'user', id: 'n1', seq: 1, actorLabel: 'u', content: [image, pdf] }],
      turns: [],
    } as unknown as UITimeline
    const { call } = fake(standard())
    const out = await collectDiagnostics(input(call, { projection }), ALL, new AbortController().signal)
    const files = readZip(out.zip)
    for (const name of ['trace.json', 'index.html']) {
      expect(files.get(name)).toContain('[OMITTED:image:base64]')
      expect(files.get(name)).toContain('[OMITTED:binary:base64]')
      expect(files.get(name)).not.toContain(b64)
    }
    expect(image.data).toBe(b64)
  })

  it('drops a projection built for another session and warns, still packaging the ledger', async () => {
    // While a session switch loads, the Web still shows (and holds) the previous session's projection.
    const projection = {
      sessionId: 'previous-session',
      upto: 1,
      generation: 1,
      opState: null,
      nodes: [{ kind: 'context', id: 'n1', seq: 1, text: 'previous session text' }],
      turns: [],
    } as UITimeline
    const { call } = fake(standard())
    const out = await collectDiagnostics(input(call, { projection }), ALL, new AbortController().signal)
    const files = readZip(out.zip)
    expect(files.has('trace.json')).toBe(false)
    expect(files.get('index.html')).not.toContain('previous session text')
    expect(files.has('events.jsonl')).toBe(true)
    expect(out.bundle.warnings).toContainEqual({ source: 'trace', reason: 'unavailable' })
  })

  it('flags a trace that holds only the loaded window of a longer session', async () => {
    const { call } = fake(standard())
    const out = await collectDiagnostics(
      input(call, { projectionHasEarlier: true }),
      ALL,
      new AbortController().signal,
    )
    const files = readZip(out.zip)
    expect(files.has('trace.json')).toBe(true)
    expect(out.bundle.warnings).toContainEqual(
      expect.objectContaining({
        source: 'trace',
        reason: 'truncated',
        detail: 'Only the 0 most recently loaded nodes are included. Earlier history is not included.',
      }),
    )
    expect(files.get('diagnostic-export-warnings.json')).toContain('"source": "trace"')
  })

  it('degrades METHOD_NOT_FOUND to unavailable and keeps packaging', async () => {
    const { call } = fake({
      'apis.list': () => {
        throw new Error(`boom ${SECRET_ERROR}`)
      },
      'config.get': () => {
        throw new JsonRpcError(rpcError('METHOD_NOT_FOUND', { code: 'NOT_REGISTERED' }))
      },
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    const files = readZip(out.zip)
    for (const name of ['index.html', 'trace.json', 'logs/browser.json', 'system.json']) {
      expect(files.has(name), name).toBe(true)
    }
    expect(files.has('events.jsonl')).toBe(false)
    expect(out.bundle.warnings).toEqual(
      expect.arrayContaining([
        { source: 'diagnostics.collect', reason: 'unavailable' },
        { source: 'config.get', reason: 'unavailable' },
        { source: 'diagnostics.events', reason: 'unavailable' },
        expect.objectContaining({ source: 'apis.list', reason: 'failed' }),
      ]),
    )
    const failed = out.bundle.warnings.find((w) => w.source === 'apis.list')
    expect(failed?.detail).toContain('boom')
    expect(failed?.detail).not.toContain(SECRET_ERROR)
    expect(JSON.parse(files.get('diagnostic-export-warnings.json') ?? '[]')).toEqual(out.bundle.warnings)
    expect(out.bundle.version).toBe('unknown')
  })

  it('treats SESSION_NOT_FOUND on the ledger as unavailable', async () => {
    const { call } = fake({
      ...standard(),
      'diagnostics.events': () => {
        throw new JsonRpcError(rpcError('SESSION_NOT_FOUND'))
      },
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(out.bundle.warnings).toEqual([{ source: 'diagnostics.events', reason: 'unavailable' }])
  })

  it('truncates ledger over ledgerBytes', async () => {
    const big = (seq: number) => ev(seq, 'user/message', { text: 'x'.repeat(100) })
    const { call } = fake(
      standard([
        [big(1), big(2)],
        [big(3), big(4)],
      ]),
    )
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal, {
      ledgerBytes: 600,
    })
    expect(out.bundle.events?.truncated).toBe(true)
    expect(out.bundle.events?.count).toBeLessThan(4)
    expect(out.bundle.events?.count).toBeGreaterThan(0)
    expect(out.bundle.warnings).toContainEqual({ source: 'diagnostics.events', reason: 'truncated' })
    const lines = readZip(out.zip).get('events.jsonl')?.trim().split('\n') ?? []
    expect(lines).toHaveLength(out.bundle.events?.count ?? -1)
  })

  it('include toggles files', async () => {
    const { call, calls } = fake(standard())
    const out = await collectDiagnostics(
      input(call),
      { conversation: false, logs: true, system: false },
      new AbortController().signal,
    )
    const files = readZip(out.zip)
    for (const name of ['trace.json', 'events.jsonl', 'system.json'])
      expect(files.has(name), name).toBe(false)
    expect(files.has('logs/browser.json')).toBe(true)
    expect(files.has('logs/daemon-request-audit.jsonl')).toBe(true)
    expect(calls.some((c) => c.method === `${P}diagnostics.events`)).toBe(false)
    expect(out.bundle.trace).toBeUndefined()
    expect(out.bundle.system).toBeUndefined()
  })

  it('no session: no ledger, no trace, application file name', async () => {
    const { call, calls } = fake(standard())
    const out = await collectDiagnostics(
      input(call, { sessionId: null, sessionTitle: null, projection: undefined }),
      ALL,
      new AbortController().signal,
    )
    expect(calls.some((c) => c.method === `${P}diagnostics.events`)).toBe(false)
    expect(readZip(out.zip).has('trace.json')).toBe(false)
    expect(out.fileName).toBe('agh-diagnostics-application-20260924-010203.zip')
    expect(out.bundle.include.conversation).toBe(false)
  })

  it('extracts artifact metadata deduplicated by (lane, sha256)', async () => {
    const media = {
      media: { manifest: [{ sha256: SHA_A, mime: 'image/png', artifactUri: `artifact://${SHA_A}` }] },
    }
    const toolResult = {
      toolUseId: 't1',
      content: [
        { type: 'resource_link', uri: `artifact://${SHA_B}`, mimeType: 'image/jpeg', name: 'artifact' },
      ],
      isError: false,
    }
    const { call } = fake(
      standard([
        [
          ev(1, 'request/header', media),
          ev(2, 'tool/result', toolResult, { origin: 'tool:computer_use', trust: 'untrusted' }),
          ev(3, 'request/header', media),
        ],
      ]),
    )
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(out.bundle.artifacts).toEqual([
      {
        sha256: SHA_A,
        mime: 'image/png',
        lane: 'main',
        seq: 1,
        source: 'request-media',
        uri: `artifact://${SHA_A}`,
      },
      {
        sha256: SHA_B,
        mime: 'image/jpeg',
        lane: 'main',
        seq: 2,
        source: 'tool-result',
        uri: `artifact://${SHA_B}`,
      },
    ])
  })

  it('rejects with AbortError when the user aborts mid-ledger', async () => {
    const controller = new AbortController()
    const { call } = fake({
      ...standard(),
      'diagnostics.events': ({ afterSeq }) => {
        if (afterSeq === 0) return { events: [ev(1, 'user/message', {})], lastSeq: 9, nextAfterSeq: 1 }
        controller.abort()
        return new Promise(() => {})
      },
    })
    await expect(collectDiagnostics(input(call), ALL, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
  })

  it.each([false, true])(
    'times out an RPC and still packages (transport honors abort: %s)',
    async (honorsAbort) => {
      const methods: string[] = []
      let lateRefusal: ((error: unknown) => void) | undefined
      const call: RpcCall = (method, _params, options) => {
        methods.push(method)
        return new Promise((_resolve, reject) => {
          if (method === `${P}diagnostics.collect`) lateRefusal = reject
          if (honorsAbort)
            options?.signal?.addEventListener(
              'abort',
              () => reject(new DOMException('cancelled', 'AbortError')),
              { once: true },
            )
        })
      }
      const out = await collectDiagnostics(input(call), ALL, new AbortController().signal, { rpcMs: 20 })
      lateRefusal?.(new JsonRpcError(rpcError('INVALID_PARAMS')))
      await Promise.resolve()
      expect(methods.filter((method) => method === `${P}diagnostics.collect`)).toHaveLength(1)
      expect(out.bundle.warnings).toEqual(
        expect.arrayContaining([
          { source: 'diagnostics.collect', reason: 'timeout' },
          { source: 'diagnostics.events', reason: 'timeout' },
        ]),
      )
      expect(readZip(out.zip).has('index.html')).toBe(true)
    },
  )

  it('packages what it has when the total budget runs out', async () => {
    const call: RpcCall = () => new Promise(() => {})
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal, { totalMs: 30 })
    expect(out.bundle.warnings).toContainEqual({ source: 'collect', reason: 'timeout' })
    expect(readZip(out.zip).has('trace.json')).toBe(true)
  })

  it('keeps paging across an all-chunk page with no events', async () => {
    const { call, calls } = fake({
      ...standard(),
      'diagnostics.events': ({ afterSeq }) =>
        afterSeq === 0
          ? { events: [ev(1, 'user/message', {})], lastSeq: 6, nextAfterSeq: 1 }
          : afterSeq === 1
            ? { events: [], lastSeq: 6, nextAfterSeq: 5 }
            : { events: [ev(6, 'turn/end', {})], lastSeq: 6, nextAfterSeq: null },
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    const paged = calls.filter((c) => c.method === `${P}diagnostics.events`).map((c) => c.params.afterSeq)
    expect(paged).toEqual([0, 1, 5])
    expect(out.bundle.events).toEqual({ file: 'events.jsonl', count: 2, lastSeq: 6, truncated: false })
  })

  it('stops as truncated when the cursor does not advance', async () => {
    const { call, calls } = fake({
      ...standard(),
      'diagnostics.events': ({ afterSeq }) =>
        afterSeq === 0
          ? { events: [ev(1, 'user/message', {}), ev(2, 'turn/end', {})], lastSeq: 9, nextAfterSeq: 2 }
          : { events: [], lastSeq: 9, nextAfterSeq: 2 },
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(calls.filter((c) => c.method === `${P}diagnostics.events`)).toHaveLength(2)
    expect(out.bundle.events).toMatchObject({ count: 2, truncated: true })
    expect(out.bundle.warnings).toContainEqual({ source: 'diagnostics.events', reason: 'truncated' })
  })

  it('keeps earlier pages when a later ledger page fails', async () => {
    const { call } = fake({
      ...standard(),
      'diagnostics.events': ({ afterSeq }) => {
        if (afterSeq === 0) return { events: [ev(1, 'user/message', {})], lastSeq: 9, nextAfterSeq: 1 }
        throw new Error('scan failed')
      },
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(out.bundle.events).toEqual({ file: 'events.jsonl', count: 1, lastSeq: 1, truncated: true })
    expect(readZip(out.zip).get('events.jsonl')?.trim().split('\n')).toHaveLength(1)
    expect(out.bundle.warnings).toContainEqual(
      expect.objectContaining({ source: 'diagnostics.events', reason: 'failed' }),
    )
  })

  it('exports runtime output separately from request audit and redacts ZIP and viewer content', async () => {
    const { call } = fake({
      ...standard(),
      'diagnostics.collect': () => ({
        ...collectResult,
        logs: [
          ...collectResult.logs.filter((log) => log.name !== 'runtime.jsonl'),
          {
            name: 'runtime.jsonl',
            size: 80,
            truncated: true,
            missing: false,
            text: JSON.stringify({ kind: 'worker.stderr', password: SECRET_ERROR }),
          },
        ],
      }),
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(out.bundle.logs?.runtime).toMatchObject({ missing: false, truncated: true })
    const files = readZip(out.zip)
    expect(files.get('logs/daemon-runtime.jsonl')).toContain('worker.stderr')
    expect(files.get('logs/daemon-request-audit.jsonl')).not.toContain('worker.stderr')
    expect(files.get('index.html')).toContain('worker.stderr')
    expect(files.get('index.html')).toContain('Daemon request audit')
    expect(files.get('index.html')).toContain('Daemon runtime')
    expect(out.bundle.logs?.requestAudit?.text).toContain('daemon')
    for (const value of files.values()) expect(value).not.toContain(SECRET_ERROR)
  })

  it.each(['INVALID_PARAMS', 'CAPABILITY_DENIED', 'INTERNAL_ERROR', 'METHOD_NOT_FOUND', 'transport'])(
    'retries legacy diagnostics.collect only for INVALID_PARAMS (%s)',
    async (code) => {
      const { call, calls } = fake({
        ...standard(),
        'diagnostics.collect': (params) => {
          if (!params.runtimeLog)
            return {
              ...collectResult,
              logs: collectResult.logs.filter((log) => log.name !== 'runtime.jsonl'),
            }
          if (code === 'transport') throw new Error('disconnected')
          throw new JsonRpcError(rpcError(code as 'INVALID_PARAMS'))
        },
      })
      const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
      const requests = calls.filter((call) => call.method === `${P}diagnostics.collect`)
      expect(requests.map((call) => call.params)).toEqual(
        code === 'INVALID_PARAMS' ? [{ runtimeLog: true }, {}] : [{ runtimeLog: true }],
      )
      if (code === 'INVALID_PARAMS') {
        expect(out.bundle.logs?.runtime?.missing).toBe(true)
        expect(out.bundle.warnings).toEqual([
          { source: 'logs', reason: 'unavailable', detail: 'runtime.jsonl' },
        ])
        expect(readZip(out.zip).has('logs/daemon-runtime.jsonl')).toBe(false)
        expect(out.bundle.version).toBe('9.9.9')
      }
      if (code !== 'INVALID_PARAMS')
        expect(out.bundle.warnings).toContainEqual(expect.objectContaining({ source: 'diagnostics.collect' }))
    },
  )

  it('keeps missing logs in the bundle and warns', async () => {
    const missing = { size: 0, text: '', truncated: false, missing: true }
    const { call } = fake({
      ...standard(),
      'diagnostics.collect': () => ({
        ...collectResult,
        logs: [
          { name: 'daemon.jsonl', ...missing },
          { name: 'host.jsonl', ...missing },
          { name: 'runtime.jsonl', ...missing },
        ],
      }),
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(out.bundle.logs?.requestAudit?.missing).toBe(true)
    expect(out.bundle.logs?.host?.missing).toBe(true)
    expect(out.bundle.logs?.runtime?.missing).toBe(true)
    expect(out.bundle.warnings).toContainEqual(
      expect.objectContaining({ source: 'logs', reason: 'unavailable' }),
    )
    const files = readZip(out.zip)
    expect(files.has('logs/daemon-request-audit.jsonl')).toBe(false)
    expect(files.has('logs/daemon-runtime.jsonl')).toBe(false)
    expect(files.has('logs/browser.json')).toBe(true)
  })

  // The reader should know the ledger was imported, but not from where on disk or under what id.
  it.each([
    [{ source: 'codex', sourceId: 'sess-private', cwd: '/work/private-repo' }, ['imported from codex']],
    [{ source: 'elsewhere', sourceId: 'sess-private', cwd: '/work/private-repo' }, ['imported from unknown']],
    [undefined, []],
  ])('names an imported session only by its source (%o)', async (imported, details) => {
    const start = { key: 'k', resolvedProfileHash: null, preset: null, agnesVersion: '1', imported }
    const { call } = fake({ 'diagnostics.events': ledger([[ev(1, 'session/start', start)]]) })
    const out = await collectDiagnostics(
      input(call),
      { conversation: true, logs: false, system: false },
      new AbortController().signal,
    )
    expect(out.bundle.warnings.filter((w) => w.reason === 'imported')).toEqual(
      details.map((detail) => ({ source: 'session', reason: 'imported', detail })),
    )
    expect(JSON.stringify(out.bundle.warnings)).not.toMatch(/sess-private|private-repo/)
  })

  it('does not warn about diagnostics.collect when neither logs nor system is selected', async () => {
    const { call, calls } = fake({ 'diagnostics.events': ledger([[ev(1, 'user/message', {})]]) })
    const out = await collectDiagnostics(
      input(call),
      { conversation: true, logs: false, system: false },
      new AbortController().signal,
    )
    expect(calls.some((c) => c.method === `${P}diagnostics.collect`)).toBe(true)
    expect(out.bundle.warnings).toEqual([])
  })

  it('classifies a stray AbortError from the transport as failed, not a user abort', async () => {
    const { call } = fake({
      ...standard(),
      'config.get': () => {
        throw new DOMException('socket reset', 'AbortError')
      },
    })
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
    expect(out.bundle.warnings).toContainEqual(
      expect.objectContaining({ source: 'config.get', reason: 'failed' }),
    )
  })

  it('skips entries past the zip byte cap with a limit warning', async () => {
    const { call } = fake(standard())
    const out = await collectDiagnostics(input(call), ALL, new AbortController().signal, { zipBytes: 10 })
    const files = readZip(out.zip)
    expect([...files.keys()]).toEqual(['index.html', 'diagnostic-export-warnings.json'])
    expect(out.bundle.warnings).toEqual(
      expect.arrayContaining([
        { source: 'system.json', reason: 'limit' },
        { source: 'events.jsonl', reason: 'limit' },
      ]),
    )
    expect(DIAGNOSTICS_LIMITS.zipBytes).toBe(64 * 1024 * 1024)
  })
})

it('collects paged user/inbox original and thumbnail references into the offline ZIP without inline bytes', async () => {
  const original = { sha256: 'c'.repeat(64), size: 20000000, mime: 'image/png' }
  const thumb = { sha256: 'd'.repeat(64), size: 10000, mime: 'image/jpeg' }
  const content = [
    attachmentLink(original, 'photo.png', { image: { width: 100, height: 100 }, thumbnail: thumb }),
    { type: 'file', data: btoa('private original bytes'), name: 'inline.txt', mimeType: 'text/plain' },
  ]
  const { call } = fake(
    standard([
      [ev(1, 'user/message', { content })],
      [ev(2, 'inbox', { items: [{ content }] }, { lane: 'review' })],
    ]),
  )
  const out = await collectDiagnostics(input(call), ALL, new AbortController().signal)
  expect(out.bundle.artifacts.map(({ lane, sha256, source }) => ({ lane, sha256, source }))).toEqual([
    { lane: 'main', sha256: original.sha256, source: 'user-attachment' },
    { lane: 'main', sha256: thumb.sha256, source: 'attachment-thumbnail' },
    { lane: 'review', sha256: original.sha256, source: 'inbox-attachment' },
    { lane: 'review', sha256: thumb.sha256, source: 'attachment-thumbnail' },
  ])
  const files = readZip(out.zip)
  expect(files.get('index.html')).toContain(original.sha256)
  for (const text of files.values()) expect(text).not.toContain(btoa('private original bytes'))
  expect(files.get('events.jsonl')).toContain('[OMITTED:file:base64]')
})
