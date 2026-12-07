import {
  type AuthDep,
  formatShortRef,
  type RefreshDescriptor,
  type ResultStamp,
} from '@agnes/core-common/context-pipeline'
import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { EventInput } from '@agnes/core-common/types'
import {
  declaredEvidence,
  evidenceSpans,
  type RetentionAttempt,
  retentionDecision,
  unknownResultPolicy,
} from '@agnes/core-effects/effects/tool-result'
import type { ContentBlock, DispatchPhase } from '@agnes/protocol'
import type { SessionImpl, TurnMemory } from '../../step/session.js'
import { contextWindowFor } from './gate.js'
import type { PlannedCall } from './tools.js'

/** Keep dispatch evidence outside the client-visible result and in its same ledger transaction. */
export function toolResultRecords(
  session: Pick<SessionImpl, 'ev'>,
  input: Record<string, unknown> & { toolUseId: string; dispatchPhase?: DispatchPhase | undefined },
  extra: Partial<EventInput>,
): EventInput[] {
  const { dispatchPhase, ...result } = input
  const rows: EventInput[] = []
  if (dispatchPhase)
    rows.push(
      session.ev(
        'x/core/tool-dispatch',
        { version: 1, toolUseId: result.toolUseId, phase: dispatchPhase },
        { ignorable: true, ...(extra.sourceEventSeqs ? { sourceEventSeqs: extra.sourceEventSeqs } : {}) },
      ),
    )
  // The fact precedes the result, including results arriving after turn/end.
  rows.push(session.ev('tool/result', result, extra))
  return rows
}

type CallRetention = RetentionAttempt & {
  declared: boolean
  refresh: RefreshDescriptor | null
  sourceKey: string
  archiveDigest?: string
  archiveFailed: boolean
}
const turnResults = new WeakMap<TurnMemory, { spent: number; calls: Map<string, CallRetention> }>()

// A reopened writer resumes the aggregate with the already committed visible receipts.
function retainedTurnBytes(s: SessionImpl) {
  const start = s.state.openTurn.get(s.lane)?.startSeq
  if (start === undefined) return 0
  let spent = 0
  for (const node of s.surface()) {
    if (node.seq >= start && node.kind === 'tool_result') {
      const { content } = node.event.data as { content: ContentBlock[] }
      spent += Buffer.byteLength(JSON.stringify(content))
    }
  }
  return spent
}

export function retentionForCall(s: SessionImpl, call: PlannedCall): CallRetention | undefined {
  const identity = s.d.log.contextIdentity
  const turn = s.turn
  if (identity?.metadata.contextPipeline.results !== 'typed' || !turn) return
  const def = turn.snapshot.byName.get(call.name)
  const policy = structuredClone(def?.meta.resultPolicy ?? unknownResultPolicy)
  const state = turnResults.get(turn) ?? {
    spent: retainedTurnBytes(s),
    calls: new Map<string, CallRetention>(),
  }
  turnResults.set(turn, state)
  const limit = s.preset.tools.outputMaxBytes
  const route = s.preset.model.route.primary ?? 'default'
  const window = contextWindowFor(s, route, turn.lastHeader?.model ?? s.preset.model.id.primary ?? '')
  // One UTF-8 byte per remaining token is a conservative route cap. A large route
  // permits up to four full receipts before the aggregate limit constrains siblings.
  const total = Math.min(4 * limit, Math.max(0, window - (s.state.lastLedgerTokens?.total ?? 0)))
  const args = call.args
  const readArgs =
    args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined
  const resource = def?.meta.paths?.find((path) => path.access === 'read')
  const sourceKey = sha256Hex(
    canonicalJson([
      call.name,
      resource && readArgs?.[resource.arg] !== undefined ? readArgs[resource.arg] : args,
    ]),
  )
  const path = resource && readArgs?.[resource.arg]
  const historical = typeof path === 'string' && /^(artifact|session-file|session-image):\/\//i.test(path)
  const safeRead =
    !historical &&
    call.resolvedPolicy.isReadOnly &&
    !call.resolvedPolicy.isDestructive &&
    call.resolvedPolicy.replay !== 'never' &&
    policy.rereadCost !== 'unavailable' &&
    policy.volatility !== 'transient'
  const refresh =
    safeRead && readArgs
      ? {
          toolId: call.name,
          definitionVersion: sha256Hex(canonicalJson([call.definitionFingerprint, policy])),
          policyVersion: call.resolvedPolicy.policyVersion ?? call.policyHash,
          resourceKey: sourceKey,
          selector: sha256Hex(canonicalJson(args)),
          normalizedReadArgs: structuredClone(readArgs),
        }
      : null
  const phase = s.op()?.phase
  const effectId =
    phase?.kind === 'tools' &&
    phase.batch.calls.find((c) => c.toolUseId === call.toolUseId && c.argsSeq === call.argsSeq)?.effectId
  const stage = s.d.contextArtifactApproval?.stage
  const scope = effectId && { session: s.key, incarnation: identity.incarnation, lane: s.lane, effectId }
  const attempt: CallRetention = {
    policy,
    sourceKey,
    refresh,
    ...(refresh ? { currentRead: call.name } : {}),
    declared: !!def?.meta.resultPolicy,
    cut: false,
    isolationFailed: false,
    incompleteEvidence: false,
    ambiguous: false,
    archiveFailed: false,
    singleLimit: limit,
    now: () => new Date(s.d.clock()).toISOString(),
    limit: () => Math.max(0, Math.min(limit, total - state.spent)),
    charge: (bytes) => {
      state.spent += bytes
    },
    ...(stage && scope ? { isolate: (text: string) => stage(scope, text) } : {}),
  }
  state.calls.set(call.toolUseId, attempt)
  return attempt
}

export function receiptAttempt(s: SessionImpl, toolUseId: string) {
  return s.turn && turnResults.get(s.turn)?.calls.get(toolUseId)
}

type RetentionRecord = {
  sourceEventId: string
  decision: ReturnType<typeof retentionDecision>
  stamp: ResultStamp
  archiveState: 'verified' | 'failed' | 'absent'
  captureComplete: boolean
  archiveEvidenceIndex: number | null
  spanComplete: boolean
  viewComplete: boolean
}

export function retentionRecord(
  s: SessionImpl,
  row: EventInput,
  deps: readonly AuthDep[],
  archiveIndex: number,
  hasRefs: boolean,
) {
  const data = row.data as {
    toolUseId: string
    content: ContentBlock[]
    isError?: boolean
    structured?: Record<string, unknown>
  }
  const attempt = receiptAttempt(s, data.toolUseId)
  if (!attempt?.observedAt || !row.id) return
  const { policy, refresh, sourceKey, observedAt } = attempt
  const selections = declaredEvidence(data.content, policy.evidenceFields)
  const incomplete =
    attempt.incompleteEvidence ||
    attempt.ambiguous ||
    selections.ambiguous ||
    new Set(policy.evidenceFields).size > new Set(selections.matches.map((m) => m.key)).size
  const evidence = data.isError ? [] : evidenceSpans(data.content, policy.evidenceFields)
  const version = data.structured?.sourceVersion ?? data.structured?.version
  const verified = archiveIndex >= 0
  const stamp: ResultStamp = {
    policy,
    refresh: data.isError ? null : refresh,
    sourceKey,
    observedAt,
    sourceVersion:
      !data.isError && typeof version === 'string' && version === attempt.sourceVersion ? version : null,
    archive: null,
    deps,
    evidence,
  }
  const record: RetentionRecord = {
    sourceEventId: row.id,
    stamp,
    decision: retentionDecision(
      policy,
      attempt.cut,
      verified && hasRefs,
      incomplete || !!data.isError,
      Math.max(0, s.d.clock() - Date.parse(observedAt)),
    ),
    archiveState: verified
      ? 'verified'
      : attempt.archiveFailed || attempt.isolationFailed
        ? 'failed'
        : 'absent',
    archiveEvidenceIndex: verified ? archiveIndex : null,
    captureComplete: !(data.structured?.truncation as { captureLimitBytes?: number } | undefined)
      ?.captureLimitBytes,
    spanComplete: !incomplete,
    viewComplete: !attempt.cut && !data.structured?.truncation && !verified,
  }
  const event = s.ev('x/core/tool-retention', record, {
    ignorable: true,
    ...(row.sourceEventSeqs ? { sourceEventSeqs: row.sourceEventSeqs } : {}),
  })
  publications.set(event, { record, content: data.content })
  return { event, evidence }
}

const publications = new WeakMap<EventInput, { record: RetentionRecord; content: ContentBlock[] }>()

export function bindRetentionArchive(events: EventInput[], batch: number) {
  const event = events.find((e) => e.type === 'x/core/tool-retention')
  const publication = event && publications.get(event)
  if (!publication) return
  const { record, content } = publication
  const index = record.archiveEvidenceIndex
  if (index === null) return
  const archive = formatShortRef(batch + Math.floor(index / 256), 1 + (index % 256))
  record.stamp = { ...record.stamp, archive }
  // Rebuild from the same final view on a queue retry. The backend-generated read
  // instruction is outside every approved source span.
  const row = events.find((e) => e.id === record.sourceEventId)
  if (row && content.length < 256 && !record.viewComplete && record.decision !== 'unavailable') {
    const data = row.data as { content: ContentBlock[] }
    row.data = {
      ...data,
      content: [...content, { type: 'text', text: '\n[Approved historical excerpt ' + archive + '.]' }],
    }
  }
}
