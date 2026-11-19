import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { release } from 'node:os' // guards-allow-platform: diagnostics report
import { join } from 'node:path'
import {
  type PackageAdminAuthorityResolver,
  requireLocalAdminAuthority,
} from '@agnes/daemon-admin/packages/index'
import type { CallContext, LocalEndpoint } from '@agnes/daemon-foundation/local/endpoint'
import type { Registry } from '@agnes/daemon-foundation/registry'
import { memoryPrivateEvent } from '@agnes/extension-api'
import { redactDetail } from '@agnes/host'
import {
  administerObservability,
  DIAGNOSTIC_JOURNAL_LIMIT,
  observabilityHome,
  readDiagnosticJournal,
} from '@agnes/observability'
import {
  type DiagnosticsCollectParams,
  type DiagnosticsCollectResult,
  type DiagnosticsEventsParams,
  type DiagnosticsEventsResult,
  type DiagnosticsExportParams,
  type DiagnosticsExportResult,
  type EventEnvelope,
  rpcError,
} from '@agnes/protocol'
import type {
  AdminObservabilityParams,
  AdminObservabilityResult,
  AdminTelemetryParams,
  AdminTelemetryResult,
} from '@agnes/protocol/gen/app-server'
import type { SessionEntry } from '../sessions.js'
import { type ObserverOwnerAdminPort, registerObserver } from './observer.js'
import { type ObserverLocalUsagePort, registerObserverUsage } from './observer-usage.js'

// Injected into the daemon bundle by cli/tools/build-local.ts and sea/build.mjs; absent from source runs.
declare const AGNES_VERSION: string | undefined

const TAIL_BYTES = 1024 * 1024
const LOGS = ['daemon.jsonl', 'host.jsonl'] as const
type Log = DiagnosticsCollectResult['logs'][number]

// Same semantics as cli/src/commands/export.ts sanitizeExportValue; the daemon does not depend on cli.
function sanitize(value: unknown): unknown {
  if (value instanceof Uint8Array) return `[OMITTED:binary:${value.byteLength} bytes]`
  if (Array.isArray(value)) return value.map(sanitize)
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  if (
    (record.type === 'image' || record.type === 'audio' || record.type === 'file') &&
    typeof record.data === 'string'
  )
    return { ...record, data: `[OMITTED:${record.type}:base64]` }
  if (record.type === 'base64' && typeof record.data === 'string')
    return { ...record, data: '[OMITTED:binary:base64]' }
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [key, sanitize(child)]))
}

function localOwner(c: CallContext): void {
  if (c.conn.authKind !== 'local' || c.conn.credentialKind !== 'local')
    throw rpcError('CAPABILITY_DENIED', { reason: 'local owner required' })
}

function redactLine(line: string): string {
  try {
    const row = JSON.parse(line) as unknown
    if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new TypeError('not a row')
    const record = row as Record<string, unknown>
    return JSON.stringify(redactDetail(record))
  } catch {
    return JSON.stringify({ at: null, kind: 'unparseable' })
  }
}

async function readTail(
  dataDir: string | undefined,
  name: Log['name'],
  budget = TAIL_BYTES,
  fileName: string = name,
): Promise<Log> {
  const missing: Log = { name, size: 0, text: '', truncated: false, missing: true }
  if (dataDir === undefined) return missing
  let fh: Awaited<ReturnType<typeof open>> | undefined
  try {
    const path = join(dataDir, 'audit', fileName)
    const before = await lstat(path)
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) return missing
    fh = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const after = await fh.stat()
    if (!after.isFile() || after.nlink !== 1 || after.dev !== before.dev || after.ino !== before.ino) {
      await fh.close()
      return missing
    }
  } catch (error) {
    await fh?.close().catch(() => undefined)
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing
    throw error
  }
  try {
    const { size } = await fh.stat()
    const start = Math.max(0, size - budget)
    const buf = Buffer.alloc(size - start)
    const { bytesRead } = await fh.read(buf, 0, buf.length, start)
    let text = buf.subarray(0, bytesRead).toString('utf8')
    // A tail that starts mid-file starts mid-line: drop everything up to the first newline.
    if (start > 0) text = text.slice(text.indexOf('\n') + 1 || text.length)
    const lines = text.split('\n').filter((line) => line.length > 0)
    return { name, size, text: lines.map(redactLine).join('\n'), truncated: start > 0, missing: false }
  } finally {
    await fh.close()
  }
}

/** Runtime output and request audit remain separate; rotation shares one raw-byte budget. */
async function runtimeTail(dataDir: string | undefined): Promise<Log> {
  const live = await readTail(dataDir, 'runtime.jsonl')
  const previous = await readTail(
    dataDir,
    'runtime.jsonl',
    Math.max(0, TAIL_BYTES - live.size),
    'runtime.jsonl.1',
  )
  return {
    name: 'runtime.jsonl',
    size: previous.size + live.size,
    text: [previous.text, live.text].filter(Boolean).join('\n'),
    truncated: previous.truncated || live.truncated,
    missing: previous.missing && live.missing,
  }
}

export function registerDiagnostics(
  endpoint: LocalEndpoint,
  deps: {
    observability?: (
      input: AdminObservabilityParams,
      context: CallContext,
    ) => Promise<AdminObservabilityResult>
    observer?: ObserverOwnerAdminPort
    usage?: ObserverLocalUsagePort
    authority: PackageAdminAuthorityResolver
    readOnly(context: CallContext): Promise<boolean>
    administerTelemetry?: (input: AdminTelemetryParams) => Promise<AdminTelemetryResult>
    requireSessionOwner: (method: string, sessionId: string, c: CallContext) => void
    registry: Pick<Registry<SessionEntry>, 'require' | 'get'>
    sessionSnapshot?: (
      key: string,
    ) => { lastSeq: number; loop?: { id: string; version: string }; pluginGenerationId?: string } | undefined
    dataDir?: string
    home?: string
    profileHash?: string
    compositionHash?: string
    telemetry?: DiagnosticsExportResult['telemetry'] | (() => DiagnosticsExportResult['telemetry'])
    exporterHealth?: () => Promise<Pick<AdminObservabilityResult, 'workerHealth' | 'workerState'>>
    generations?: () => Promise<unknown> | unknown
    doctor?: () =>
      | Promise<readonly { name: string; status: string }[]>
      | readonly { name: string; status: string }[]
  },
): void {
  registerObserverUsage(endpoint, deps)
  registerObserver(endpoint, deps)
  const administerTelemetry = deps.administerTelemetry
  if (administerTelemetry)
    endpoint.register('_agnes/v1/admin.telemetry', async (params, c) => {
      const input = params as AdminTelemetryParams
      const write = input.settings !== undefined
      requireLocalAdminAuthority(c, deps.authority, write)
      if (write && (await deps.readOnly(c)))
        throw rpcError('SEMANTIC_REJECTED', { reason: 'E_ADMIN_READ_ONLY' })
      return administerTelemetry(input)
    })

  endpoint.register('_agnes/v1/admin.observability', async (params, c) => {
    const input = params as AdminObservabilityParams
    requireLocalAdminAuthority(c, deps.authority, false)
    if (input.settings && !input.test) requireLocalAdminAuthority(c, deps.authority, true)
    if (input.test) requireLocalAdminAuthority(c, deps.authority, true)
    if ((input.settings || input.test) && (await deps.readOnly(c)))
      throw rpcError('SEMANTIC_REJECTED', { reason: 'E_ADMIN_READ_ONLY' })
    try {
      const result = deps.observability
        ? await deps.observability(input, c)
        : await administerObservability(input, deps.home)
      return { ...result, ...(deps.exporterHealth ? await deps.exporterHealth() : {}) }
    } catch (error) {
      if (deps.observability) {
        const reasons = [
          'observerPolicyUnknown',
          'observerRevisionChanged',
          'observerMutationPending',
          'observerSetupChanged',
          'storageBlocked',
          'observerPolicyUnavailable',
          'observerBindingUnsafe',
          'observerFormatUnsupported',
          'observerFenceUnavailable',
          'receiverUnverified',
        ]
        throw rpcError('SEMANTIC_REJECTED', {
          reason:
            error instanceof Error && reasons.includes(error.message)
              ? error.message
              : 'observerPolicyUnavailable',
        })
      }
      throw rpcError('INVALID_PARAMS', { reason: 'invalid observability settings' })
    }
  })
  endpoint.register('_agnes/v1/diagnostics.export', async (params, c): Promise<DiagnosticsExportResult> => {
    localOwner(c)
    const { sessionId, diagnosticId, limit = 100 } = params as DiagnosticsExportParams
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    let session: DiagnosticsExportResult['session']
    if (sessionId) {
      deps.requireSessionOwner('diagnostics.export', sessionId, c)
      const found = deps.registry.get(sessionId)?.session ?? deps.sessionSnapshot?.(sessionId)
      if (!found) throw rpcError('SESSION_NOT_FOUND', { sessionId })
      session = {
        idHash: hash(sessionId),
        lastSeq: found.lastSeq,
        ...(found.loop ? { loopIdHash: hash(found.loop.id), loopVersionHash: hash(found.loop.version) } : {}),
        ...(found.pluginGenerationId ? { generationIdHash: hash(found.pluginGenerationId) } : {}),
      }
    }
    const audit: DiagnosticsExportResult['audit'] = []
    for (const name of LOGS) {
      const log = await readTail(deps.dataDir, name)
      for (const line of log.text.split('\n')) {
        try {
          const row = JSON.parse(line) as {
            at?: string
            kind?: string
            detail?: { diagnosticId?: string; traceId?: string; spanId?: string }
          }
          if (
            !row.at ||
            !Number.isFinite(Date.parse(row.at)) ||
            !row.kind ||
            ![
              'daemon.request_failed',
              'plugin.tree.reverted',
              'profile.resolved',
              'host.ready',
              'host.closed',
              'host.teardown_finished',
              'session.recovered',
              'startup.failed',
              'secret.resolved',
              'extension.service-call',
            ].includes(row.kind)
          )
            continue
          const d = row.detail
          audit.push({
            at: new Date(row.at).toISOString(),
            kind: row.kind,
            ...(d?.diagnosticId && /^[a-f0-9-]{36}$/.test(d.diagnosticId)
              ? { diagnosticId: d.diagnosticId }
              : {}),
            ...(d?.traceId && /^[a-f0-9]{32}$/.test(d.traceId) ? { traceId: d.traceId } : {}),
            ...(d?.spanId && /^[a-f0-9]{16}$/.test(d.spanId) ? { spanId: d.spanId } : {}),
          })
        } catch {
          /* Arbitrary audit values and unparseable bytes never enter an issue bundle. */
        }
      }
    }
    audit.sort((a, b) => a.at.localeCompare(b.at))
    let generations: DiagnosticsExportResult['generations'] = { available: false, current: null, items: [] }
    try {
      const value = (await deps.generations?.()) as
        | {
            currentGenerationId?: string
            generations?: Array<{ id: string; state: string; boundSessions: number }>
          }
        | undefined
      if (value && Array.isArray(value.generations))
        generations = {
          available: true,
          current: value.currentGenerationId ? hash(value.currentGenerationId) : null,
          items: value.generations
            .slice(0, 512)
            .filter(
              (row) =>
                typeof row.id === 'string' &&
                ['active', 'draining', 'failed'].includes(row.state) &&
                Number.isInteger(row.boundSessions) &&
                row.boundSessions >= 0,
            )
            .map((row) => ({
              idHash: hash(row.id),
              state: row.state as 'active' | 'draining' | 'failed',
              boundSessions: row.boundSessions,
            })),
        }
    } catch {
      /* An unavailable worker remains explicit; exporting does not start or replace it. */
    }
    const sections = (await deps.doctor?.()) ?? [
      { name: 'daemon', status: 'ok' },
      { name: 'worker', status: 'unavailable' },
    ]
    const telemetry = typeof deps.telemetry === 'function' ? deps.telemetry() : deps.telemetry
    return {
      schemaVersion: 1,
      ...(telemetry ? { telemetry } : {}),
      collectedAt: new Date(c.clock()).toISOString(),
      agh: { version: typeof AGNES_VERSION === 'string' ? AGNES_VERSION : 'dev' },
      runtime: {
        platform: process.platform, // guards-allow-platform: diagnostics report
        arch: process.arch, // guards-allow-platform: diagnostics report
        osRelease: release(),
        node: process.versions.node,
        pid: process.pid,
        uptimeMs: Math.round(process.uptime() * 1000),
      }, // guards-allow-platform: diagnostics report
      profile: {
        hash: deps.profileHash ?? hash('unavailable'),
        ...(deps.compositionHash ? { compositionHash: deps.compositionHash } : {}),
      },
      generations,
      doctor: sections
        .filter((row) =>
          ['daemon', 'worker', 'lock', 'socket', 'leases', 'jobs', 'sandbox', 'storage'].includes(row.name),
        )
        .map((row) => ({
          name: row.name,
          status: (['ok', 'warn', 'fail'].includes(row.status) ? row.status : 'unavailable') as
            | 'ok'
            | 'warn'
            | 'fail'
            | 'unavailable',
        })),
      errors: readDiagnosticJournal(deps.home ?? observabilityHome(), DIAGNOSTIC_JOURNAL_LIMIT, diagnosticId),
      audit: audit.slice(-limit),
      ...(session ? { session } : {}),
      // The retained window; an ID lookup searches all of it.
      limits: { audit: limit, errors: DIAGNOSTIC_JOURNAL_LIMIT },
    }
  })

  endpoint.register('_agnes/v1/diagnostics.collect', async (params, c): Promise<DiagnosticsCollectResult> => {
    localOwner(c)
    const logs: Log[] = []
    for (const name of [
      ...LOGS,
      ...((params as DiagnosticsCollectParams).runtimeLog ? ['runtime.jsonl' as const] : []),
    ])
      logs.push(await (name === 'runtime.jsonl' ? runtimeTail(deps.dataDir) : readTail(deps.dataDir, name)))
    return {
      collectedAt: new Date(c.clock()).toISOString(),
      agh: { version: typeof AGNES_VERSION === 'string' ? AGNES_VERSION : 'dev' },
      runtime: {
        platform: process.platform, // guards-allow-platform: diagnostics report // guards-allow-platform: diagnostics report
        arch: process.arch, // guards-allow-platform: diagnostics report // guards-allow-platform: diagnostics report
        osRelease: release(), // guards-allow-platform: diagnostics report
        node: process.versions.node,
        pid: process.pid,
        uptimeMs: Math.round(process.uptime() * 1000),
      },
      logs,
    }
  })

  endpoint.register('_agnes/v1/diagnostics.events', async (params, c): Promise<DiagnosticsEventsResult> => {
    const { sessionId, afterSeq, limit, maxBytes } = params as DiagnosticsEventsParams
    localOwner(c)
    deps.requireSessionOwner('diagnostics.events', sessionId, c)
    const { session } = deps.registry.require(sessionId)
    await session.requireVerifiedHistory()
    // Snapshot first, as session.attach does: rows appended after this cut belong to a later export.
    const lastSeq = session.lastSeq
    const rows = (await session.scan({ fromSeq: afterSeq + 1, limit })) as readonly EventEnvelope[]
    const memoryPrivate = (await session.scan({ type: 'x/core/memory-private', limit: 1 })).length > 0
    const events: EventEnvelope[] = []
    let cursor = afterSeq
    let bytes = 0
    // More may follow only when this page was full or cut by bytes, and never past the snapshot.
    let more = rows.length === limit
    for (const row of rows) {
      if (row.seq > lastSeq) {
        more = false
        break
      }
      const { _meta: _dropped, ...event } = sanitize(
        memoryPrivate ? memoryPrivateEvent(row) : row,
      ) as EventEnvelope & { _meta?: unknown }
      const size = Buffer.byteLength(JSON.stringify(event))
      if (events.length > 0 && bytes + size > maxBytes) {
        more = true
        break
      }
      bytes += size
      events.push(event)
      cursor = row.seq
    }
    return { events, lastSeq, nextAfterSeq: more && cursor < lastSeq ? cursor : null }
  })
}
