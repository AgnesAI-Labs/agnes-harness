import { createHash } from 'node:crypto'
import { relative, resolve, sep } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { type HostSession, scanPages } from '@agnes/host'
import type { EventEnvelope, ToolCall, ToolResult } from '@agnes/protocol'
import { rpcError } from '@agnes/protocol'
import { projectWorkspaceChangeSummary } from '@agnes/protocol/workspace-change-summary'
import type { SessionCommandFrame } from './frames.js'
import { type ReviewDiffSummary, reviewDiff, reviewDiffSummary } from './review-diff.js'
import { requireWorkspaceChangeSummary } from './workspace-change-summary-access.js'
import {
  assertWorkspacePublicRoot,
  normalizeWorkspacePath,
  readWorkspace,
  type WorkspaceAuthority,
  type WorkspaceRead,
} from './workspace-files.js'

const RECEIPT_TYPE = 'x/agnes/tools-core/file-change'
const MAX_ROWS = 500,
  MAX_EFFECTS = 100,
  MAX_FILES = 50,
  MAX_TEXT_BYTES = 16 * 1024
const MAX_RESULT_BYTES = 750 * 1024
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

type Reader = Pick<HostSession, 'key' | 'scan' | 'lastSeq'>
type Receipt = {
  path: string
  turn: number
  toolUseId: string
  operation: 'write' | 'edit'
  existed: boolean
  beforeHash: string
  afterHash: string
  before?: string
  after?: string
  status: 'available' | 'binary' | 'too-large'
}
export type ReviewEvidence = {
  callSeq: number
  resultSeq: number
  receiptSeq: number
  toolUseId: string
  tool: 'write' | 'edit'
  laneId?: string
  turn: number
  observedAt: string
  decisionId: string
  enforcement: 'full' | 'partial' | 'none'
}
type Effect = { receipt: Receipt; evidence: ReviewEvidence }
type Snapshot = Readonly<{
  effects: readonly Effect[]
  fromSeq: number
  toSeq: number
  turn: number | null
  truncated: boolean
  unrecorded: boolean
}>
export type WorkspaceChange = {
  path: string
  kind: 'added' | 'modified'
  basis: 'session' | 'turn' | 'latest-effect'
  added?: number
  removed?: number
  diffStatus: Receipt['status'] | 'diff-limit'
  freshness: 'current' | 'changed' | 'unavailable'
  afterRevision: string
  currentRevision: string
  effects: ReviewEvidence[]
}
export type WorkspaceChanges = {
  scope: 'session' | 'turn'
  revision: string
  observedAt: string
  fromSeq: number
  toSeq: number
  turn: number | null
  truncated: boolean
  unrecorded: boolean
  files: WorkspaceChange[]
  selected?: WorkspaceChange & { beforeRevision: string; diff?: string; viewerChanged?: boolean }
}
type CachedReview = {
  key: string
  history: Snapshot
  summaries: ReadonlyMap<string, ReviewDiffSummary | undefined>
}
const cached = new WeakMap<Reader, CachedReview>()
type WorkspaceChangesInput = { scope?: 'session' | 'turn'; path?: string; expectedRevision?: string }
function receipt(row: EventEnvelope, sessionId: string): Receipt | undefined {
  const data = record(row.data)
  if (
    !data ||
    row.type !== RECEIPT_TYPE ||
    row.origin !== 'ext:agnes/tools-core' ||
    data.version !== 1 ||
    data.sessionId !== sessionId ||
    !['write', 'edit'].includes(String(data.operation)) ||
    typeof data.path !== 'string' ||
    typeof data.existed !== 'boolean' ||
    typeof data.toolUseId !== 'string' ||
    data.toolUseId.length > 128 ||
    !Number.isSafeInteger(data.turn) ||
    Number(data.turn) < 1 ||
    !['available', 'binary', 'too-large'].includes(String(data.status))
  )
    return undefined
  let path: string
  try {
    path = normalizeWorkspacePath(data.path)
  } catch {
    return undefined
  }
  if (
    !path ||
    path !== data.path ||
    !/^[a-f0-9]{64}$/.test(String(data.beforeHash)) ||
    !/^[a-f0-9]{64}$/.test(String(data.afterHash))
  )
    return undefined
  if (data.status === 'available') {
    if (
      typeof data.before !== 'string' ||
      typeof data.after !== 'string' ||
      Buffer.byteLength(data.before) > MAX_TEXT_BYTES ||
      Buffer.byteLength(data.after) > MAX_TEXT_BYTES ||
      hash(data.before) !== data.beforeHash ||
      hash(data.after) !== data.afterHash ||
      (!data.existed && data.before !== '')
    )
      return undefined
  }
  if (data.status !== 'available' && (data.before !== undefined || data.after !== undefined)) return undefined
  return data as unknown as Receipt
}

function callFields(row: EventEnvelope) {
  const call = row.data as ToolCall,
    path = record(call?.args)?.path
  return {
    seq: row.seq,
    lane: row.lane,
    toolUseId: call?.toolUseId,
    name: call?.name,
    executionDomain: call?.executionDomain,
    path: typeof path === 'string' ? path : undefined,
  }
}

async function snapshot(
  session: Reader,
  scope: 'session' | 'turn',
  root: string,
  upto: number,
  signal?: AbortSignal,
): Promise<Snapshot> {
  const scan = async (query: Parameters<Reader['scan']>[0]) => {
    signal?.throwIfAborted()
    const rows = await session.scan(query)
    if (signal) {
      // A local ledger page can settle without yielding to the worker link.
      await setImmediate()
      signal.throwIfAborted()
    }
    return rows
  }
  const [start] = await scan({ type: 'session/start', order: 'desc', toSeq: upto, limit: 1 })
  const owned = start && record(start.data)?.key === session.key
  const [turnRow] = owned
    ? await scan({ type: 'turn/start', order: 'desc', fromSeq: start.seq, toSeq: upto, limit: 1 })
    : []
  const turn = Number(record(turnRow?.data)?.turn) || null
  const floor = owned ? (scope === 'turn' && turnRow ? turnRow.seq : start.seq) : upto + 1
  const results = new Map<
    string,
    {
      seq: number
      lane: EventEnvelope['lane']
      callSeq: number
      authz: ToolResult['authz']
      enforcement: ToolResult['enforcement']
    }
  >()
  const callsBySeq = new Map<number, ReturnType<typeof callFields>>(),
    calls = new Set<string>(),
    successful = new Set<string>(),
    recorded = new Set<string>()
  const candidates: {
    row: { seq: number; lane: EventEnvelope['lane']; ts: string }
    value: Receipt
    result: NonNullable<ReturnType<typeof results.get>>
  }[] = []
  let count = 0,
    truncated = false,
    fromSeq = floor,
    incomplete = false
  // Small pages bound large tool payloads and divide MAX_ROWS without reading past it.
  const pages =
    floor > upto
      ? []
      : scanPages(
          scan,
          { type: [RECEIPT_TYPE, 'tool/call', 'tool/result'], fromSeq: floor, toSeq: upto, order: 'desc' },
          20,
        )
  scanHistory: for await (const page of pages) {
    for (const row of page) {
      count++
      fromSeq = row.seq
      if (row.type === 'tool/result') {
        const result = row.data as ToolResult,
          callSeq = row.sourceEventSeqs?.[0]
        if (
          typeof result.toolUseId === 'string' &&
          callSeq &&
          result.isError === false &&
          !result.partial &&
          !result.interrupted &&
          !result.cancelledBy &&
          !result.transformedBy
        ) {
          successful.add(result.toolUseId)
          results.set(result.toolUseId, {
            seq: row.seq,
            lane: row.lane,
            callSeq,
            authz: result.authz,
            enforcement: result.enforcement,
          })
        }
      } else if (row.type === 'tool/call') {
        const call = row.data as ToolCall
        callsBySeq.set(row.seq, callFields(row))
        if (call.executionDomain === 'workspace' && call.resolvedPolicy?.isReadOnly !== true)
          calls.add(call.toolUseId)
      } else {
        const value = receipt(row, session.key),
          result = value && results.get(value.toolUseId)
        if (value && !result) incomplete = true
        if (
          value &&
          result &&
          (scope !== 'turn' || value.turn === turn) &&
          result.callSeq < row.seq &&
          result.seq > row.seq
        ) {
          candidates.push({ row: { seq: row.seq, lane: row.lane, ts: row.ts }, value, result })
        }
      }
      if (count >= MAX_ROWS || candidates.length >= MAX_EFFECTS) {
        truncated = fromSeq > floor
        break scanHistory
      }
    }
  }
  const effects: Effect[] = []
  for (const item of candidates.reverse()) {
    signal?.throwIfAborted()
    const { callSeq } = item.result
    if (!owned || callSeq < start.seq) continue
    let call = callsBySeq.get(callSeq)
    if (!call) {
      const [row] = await scan({ fromSeq: callSeq, toSeq: callSeq, limit: 1 })
      if (row?.type !== 'tool/call') continue
      call = callFields(row)
    }
    if (
      call.toolUseId !== item.value.toolUseId ||
      call.name !== item.value.operation ||
      call.executionDomain !== 'workspace' ||
      typeof call.path !== 'string'
    )
      continue
    try {
      if (
        (call.path.includes('\\') &&
          (sep !== '\\' || (!/^[A-Za-z]:[\\/]/.test(call.path) && /^[\\/]|^[A-Za-z]:/.test(call.path)))) ||
        normalizeWorkspacePath(relative(root, resolve(root, call.path))) !== item.value.path
      )
        continue
    } catch {
      continue
    }
    // Absolute spellings are admitted by tools; the receipt supplies a relative identity. The
    // verified current file read below is still required before that identity leaves the worker.
    const { authz, enforcement } = item.result
    if (
      !authz ||
      typeof authz.decisionId !== 'string' ||
      !enforcement ||
      !['full', 'partial', 'none'].includes(enforcement.level)
    )
      continue
    recorded.add(item.value.toolUseId)
    if (item.value.existed && item.value.beforeHash === item.value.afterHash) continue
    effects.push({
      receipt: item.value,
      evidence: {
        callSeq: call.seq,
        resultSeq: item.result.seq,
        receiptSeq: item.row.seq,
        toolUseId: call.toolUseId,
        ...(typeof call.lane === 'string' &&
        call.lane.length > 0 &&
        call.lane.length <= 64 &&
        call.lane === item.row.lane &&
        call.lane === item.result.lane
          ? { laneId: call.lane }
          : {}),
        tool: item.value.operation,
        turn: item.value.turn,
        observedAt: item.row.ts,
        decisionId: authz.decisionId,
        enforcement: enforcement.level,
      },
    })
  }
  return {
    effects,
    fromSeq,
    toSeq: upto,
    turn,
    truncated,
    unrecorded: incomplete || !owned || [...successful].some((id) => calls.has(id) && !recorded.has(id)),
  }
}

async function prepareWorkspaceChanges(
  session: Reader,
  root: string,
  authority: WorkspaceAuthority,
  input: WorkspaceChangesInput,
  signal?: AbortSignal,
): Promise<() => WorkspaceChanges> {
  await assertWorkspacePublicRoot(root, authority, signal)
  signal?.throwIfAborted()
  const scope = input.scope ?? 'session',
    path = input.path === undefined ? undefined : normalizeWorkspacePath(input.path)
  const selectedCurrent = path === undefined ? undefined : await readWorkspace(root, path, authority, signal)
  const upto = session.lastSeq
  const key = `${scope}:${upto}:${root}`
  const previous = cached.get(session)
  const hit = previous?.key === key ? previous : undefined
  const history = hit?.history ?? (await snapshot(session, scope, root, upto, signal)),
    summaries = new Map(hit?.summaries),
    groups = new Map<string, Effect[]>()
  for (const effect of history.effects) {
    const group = groups.get(effect.receipt.path) ?? []
    group.push(effect)
    groups.set(effect.receipt.path, group)
  }
  let truncated = history.truncated,
    unrecorded = history.unrecorded
  const result: WorkspaceChanges = {
    scope,
    revision: '',
    observedAt: new Date().toISOString(),
    fromSeq: history.fromSeq,
    toSeq: history.toSeq,
    turn: history.turn,
    truncated,
    unrecorded,
    files: [],
  }
  const entries = [...groups].sort(
    (a, b) => b[1].at(-1)!.evidence.receiptSeq - a[1].at(-1)!.evidence.receiptSeq,
  )
  if (path !== undefined) entries.sort((a, b) => Number(b[0] === path) - Number(a[0] === path))
  for (const [file, effects] of entries) {
    signal?.throwIfAborted()
    if (result.files.length >= MAX_FILES) {
      truncated = true
      break
    }
    let current: WorkspaceRead
    try {
      current =
        file === path && selectedCurrent
          ? selectedCurrent
          : await readWorkspace(root, file, authority, signal)
    } catch {
      signal?.throwIfAborted()
      unrecorded = true
      continue
    }
    signal?.throwIfAborted()
    const last = effects.at(-1)!,
      discontinuous = effects.some(
        (effect, index) => index > 0 && effects[index - 1]!.receipt.afterHash !== effect.receipt.beforeHash,
      )
    const latestOnly = history.truncated || discontinuous
    const first = latestOnly ? last : effects[0]!
    const before = first.receipt.before,
      after = last.receipt.after
    const detail =
      file === path && before !== undefined && after !== undefined
        ? reviewDiff(file, before, after)
        : undefined
    if (before !== undefined && after !== undefined && !summaries.has(file)) {
      const counts = file === path ? detail : reviewDiffSummary(file, before, after)
      summaries.set(file, counts && { added: counts.added, removed: counts.removed })
    }
    const summary = summaries.get(file)
    const status =
      first.receipt.status !== 'available'
        ? first.receipt.status
        : last.receipt.status !== 'available'
          ? last.receipt.status
          : summary
            ? 'available'
            : 'diff-limit'
    const value: WorkspaceChange = {
      path: file,
      kind: first.receipt.existed ? 'modified' : 'added',
      basis: latestOnly ? 'latest-effect' : scope,
      ...summary,
      diffStatus: status,
      freshness: current.truncated
        ? 'unavailable'
        : current.revision === last.receipt.afterHash
          ? 'current'
          : 'changed',
      afterRevision: last.receipt.afterHash,
      currentRevision: current.revision,
      effects: (latestOnly ? [last] : effects).map((effect) => ({ ...effect.evidence })),
    }
    result.files.push(value)
    if (file === path)
      result.selected = {
        ...value,
        beforeRevision: first.receipt.beforeHash,
        ...(detail ? { diff: detail.diff } : {}),
        ...(input.expectedRevision ? { viewerChanged: input.expectedRevision !== current.revision } : {}),
      }
  }
  result.truncated = truncated
  result.unrecorded = unrecorded
  while (Buffer.byteLength(JSON.stringify(result)) > MAX_RESULT_BYTES - 128 && result.files.length > 1) {
    const index = result.files.findLastIndex((file) => file.path !== path)
    result.files.splice(index, 1)
    result.truncated = true
  }
  result.revision = hash(JSON.stringify([scope, history.toSeq, result.files]))
  return () => {
    signal?.throwIfAborted()
    // Publish the complete review cache only if neither the ledger nor another review superseded it.
    if (
      (!hit || summaries.size !== hit.summaries.size) &&
      session.lastSeq === upto &&
      cached.get(session) === previous
    )
      cached.set(session, { key, history, summaries })
    return result
  }
}

export async function readWorkspaceChanges(
  session: Reader,
  root: string,
  authority: WorkspaceAuthority,
  input: WorkspaceChangesInput,
  signal?: AbortSignal,
): Promise<WorkspaceChanges> {
  const complete = await prepareWorkspaceChanges(session, root, authority, input, signal)
  return complete()
}

/** Historical receipts grant no access. Every response re-enters the current workspace authority. */
export async function sessionWorkspaceChanges(
  session: HostSession,
  input: WorkspaceChangesInput,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted()
  const port = session.d.workspaceInvocation
  if (!port) throw rpcError('CAPABILITY_DENIED')
  const invoke = (view: Parameters<Parameters<typeof port.run>[0]>[0]) => {
    signal?.throwIfAborted()
    return prepareWorkspaceChanges(
      session,
      view.root,
      { stat: view.fs().stat, readScope: view.documentReadScope() },
      input,
      signal,
    )
  }
  const complete = await (session.d.workspacePublication
    ? session.d.workspacePublication.workspace(() => {
        signal?.throwIfAborted()
        return { port, handler: invoke }
      })
    : port.run(invoke))
  return complete()
}

export async function sessionWorkspaceChangeSummary(
  session: HostSession,
  frame: Pick<SessionCommandFrame, 'params'>,
  readSignal: AbortSignal | undefined,
) {
  const { mode, signal } = requireWorkspaceChangeSummary(frame, session.key, readSignal)
  const changes = await sessionWorkspaceChanges(session, { scope: 'session' }, signal)
  signal.throwIfAborted()
  const summary = projectWorkspaceChangeSummary(changes, mode)
  if (!summary.ok) throw rpcError('INTERNAL_ERROR', { code: 'RESULT_INVALID' })
  return summary.result
}
