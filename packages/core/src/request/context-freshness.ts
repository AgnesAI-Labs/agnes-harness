import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { ContentBlock } from '@agnes/protocol'
import {
  hasAuthenticToolPolicyHash,
  hasTrustedToolCallProvenance,
  type PersistedToolPolicyFields,
} from '../registry/tool-policy.js'
import type { SessionImpl } from '../step/session.js'
import type { ContextHistory, PhysicalRow } from './context-history.js'
import { callHeader } from './header-evidence.js'
import type { RequestMessage } from './mint.js'

const prefix = '[live context result freshness]\n'

type FileRead = {
  callSeq: number
  source: string
  version: string
  text: string
  observedAt: string
  archivedDigest?: string
}

export function receiptFreshness(s: SessionImpl, rows: ReadonlyMap<number, PhysicalRow>) {
  const now = s.d.clock()
  const freshReceipts = new Set<number>()
  const fileReads = new Map<number, FileRead>()
  const failedChecks = new Map<number, string>()
  const latest = new Map<string, number>()
  const hints = new Map<number, { text: string; refreshTool?: string }>()
  const calls = new Map<
    number,
    {
      id: string
      seq: number
      name: string
      safe: boolean
      check?: string
      repeatable: boolean
      fingerprint?: string
      lastMutation: number
      policyHash?: string
    }
  >()
  const activeTurn = s.op()?.meta.turn
  let turnStart: number | undefined
  let lastMutation = 0
  for (const { event } of rows.values()) {
    if (
      event.type === 'turn/start' &&
      event.trust === 'trusted' &&
      event.origin === 'system' &&
      activeTurn !== undefined &&
      (event.data as { turn: number }).turn === activeTurn
    )
      turnStart = event.seq
    if (!hasTrustedToolCallProvenance(event)) continue
    const d = event.data as PersistedToolPolicyFields & { toolUseId: string; name: string; args: unknown }
    const safe =
      hasAuthenticToolPolicyHash(d) && !!d.resolvedPolicy?.isReadOnly && !d.resolvedPolicy.isDestructive
    calls.set(event.seq, {
      id: d.toolUseId,
      seq: event.seq,
      name: d.name,
      safe,
      repeatable: safe && d.resolvedPolicy?.replay !== 'never',
      ...(safe && turnStart !== undefined
        ? { check: sha256Hex(canonicalJson([d.name, d.definitionFingerprint, d.policyHash, d.args])) }
        : {}),
      lastMutation,
      ...(d.policyHash ? { policyHash: d.policyHash } : {}),
      ...(d.definitionFingerprint ? { fingerprint: d.definitionFingerprint } : {}),
    })
    if (!safe) lastMutation = event.seq
  }
  for (const { event, origin } of rows.values()) {
    if (event.type !== 'tool/result') continue
    const data = event.data as {
      toolUseId: string
      isError?: boolean
      partial?: boolean
      content: ContentBlock[]
    }
    const bound = calls.get(event.sourceEventSeqs?.[0] ?? -1)
    const call = bound?.id === data.toolUseId && bound.seq < event.seq ? bound : undefined
    const thisTurn = call && turnStart !== undefined && call.seq >= turnStart
    // A later attempt to observe the same source can supersede a successful
    // observation even when it fails and therefore has no retention stamp.
    const key = thisTurn && call.check && event.origin === `tool:${call.name}` ? call.check : undefined
    if (key && call) {
      const prior = latest.get(key)
      if (prior !== undefined) {
        freshReceipts.delete(prior)
        failedChecks.delete(prior)
      }
      latest.set(key, event.seq)
      if (data.isError) failedChecks.set(event.seq, call.name)
    }
    const record = s.d.log.contextToolRetention(origin.lane, event.id, event.seq)
    if (!record || canonicalJson(origin) !== canonicalJson(record.origin)) continue
    const { policy, observedAt, refresh, sourceVersion, sourceKey } = record.stamp
    const body = data.content[0]
    // Legacy persisted-ledger replay compatibility: earlier records could clip a complete
    // approved read for window room and mark it with `retainedViewComplete`. Never infer
    // completeness from an ordinary archive, partial selection or matching version alone.
    const ref =
      'retainedViewComplete' in record &&
      record.retainedViewComplete === true &&
      record.archiveState === 'verified' &&
      record.stamp.archive
    const entry = ref && s.d.log.contextRef(origin.lane, ref)
    const archivedDigest =
      entry &&
      entry.objectKind === 'artifact' &&
      entry.codec === 'utf8' &&
      canonicalJson(entry.origin) === canonicalJson(origin) &&
      entry.byteBounds[0] === 0 &&
      entry.byteBounds[1] === entry.objectSize &&
      entry.objectDigest === entry.spanSha
        ? entry.objectDigest
        : undefined
    // Core mints this descriptor only for admitted built-in reads. It binds the
    // arguments, range and definition. Post-hook edits and partial views lose completeness.
    if (
      call?.safe &&
      call.name === 'read' &&
      event.origin === 'tool:read' &&
      event.trust === 'trusted' &&
      !data.isError &&
      body?.type === 'text' &&
      refresh?.toolId === 'read' &&
      policy.rereadCost === 'cheap' &&
      sourceKey &&
      refresh.resourceKey === sourceKey &&
      sourceVersion &&
      rows.has(event.seq - record.sourceOffset) &&
      record.captureComplete &&
      (record.viewComplete || archivedDigest) &&
      record.spanComplete
    )
      fileReads.set(event.seq, {
        callSeq: call.seq,
        source: sourceKey,
        version: canonicalJson([refresh, sourceVersion, call.policyHash, call.lastMutation]),
        text: body.text,
        observedAt,
        ...(archivedDigest ? { archivedDigest } : {}),
      })
    const age = now - Date.parse(observedAt)
    const expired =
      !Number.isFinite(age) ||
      age < 0 ||
      (policy.maxAgeMs !== undefined && policy.maxAgeMs > 0 && age >= policy.maxAgeMs)
    if (
      key &&
      call &&
      policy.volatility === 'volatile' &&
      ((data.partial && !(archivedDigest && fileReads.has(event.seq))) ||
        !record.spanComplete ||
        record.decision === 'unavailable' ||
        !body)
    ) {
      failedChecks.set(event.seq, call.name)
      hints.set(event.seq, { text: 'Incomplete check. The current value is unknown for missing fields.' })
      continue
    }
    if (thisTurn && call.seq >= lastMutation && !data.isError && !expired) {
      freshReceipts.add(event.seq)
      continue
    }
    if (
      policy.volatility !== 'volatile' &&
      (policy.maxAgeMs === undefined || (age >= 0 && age < policy.maxAgeMs))
    )
      continue
    const def = call && s.turn?.snapshot.byName.get(call.name)
    const named =
      call?.repeatable &&
      def &&
      def.definitionFingerprint === call.fingerprint &&
      policy.rereadCost === 'cheap'
    let advice = ''
    if (named)
      advice =
        ' Before answering with its current value, re-invoke ' + call.name + ' through normal tool admission.'
    hints.set(event.seq, {
      text: 'Earlier snapshot. The current value is unverified.' + advice,
      ...(named ? { refreshTool: call.name } : {}),
    })
  }
  return { receiptHints: hints, freshReceipts, fileReads, failedChecks }
}

/** Only shorten the newly rendered body. Keep every observation time, locator and
 * reminder. If compaction removed its original, the first surviving read renders in full. */
export function confirmRepeatedReads(history: ContextHistory, messages: RequestMessage[]) {
  const originals = new Map<string, FileRead & { seq: number }>()
  for (const { seq, content } of messages) {
    const block = content[0]
    if (block?.type !== 'tool_result') continue
    if (block.isError) originals.clear()
    const read = history.fileReads.get(seq)
    if (!read || !block.text.startsWith(read.text)) continue
    const header = callHeader(history, history.rows.get(read.callSeq)?.event)
    if (!header?.some((d) => d.decision === 'auth-epoch' && d.reason === history.authEpoch)) continue
    const prior = originals.get(read.source)
    const matches =
      prior &&
      (read.archivedDigest ? sha256Hex(prior.text) === read.archivedDigest : prior.text === read.text)
    if (!prior || prior.version !== read.version || !matches) {
      // A projected read can confirm a visible original, never replace it.
      if (read.archivedDigest) originals.delete(read.source)
      else originals.set(read.source, { ...read, seq })
      continue
    }
    if (prior.seq >= read.callSeq) continue
    const time = new Date(prior.observedAt).toISOString()
    const notice = `[Read verified. The same file version and complete text are visible in row ${prior.seq} (${time}).]\n`
    if (notice.length < read.text.length)
      block.text = notice + block.text.slice(read.text.length).replace(/^\n/, '')
  }
}

/** Project the approved C3 receipt companion. Source keys and versions remain private.
 * A fresh historical snapshot alone cannot establish the current state of a volatile resource. */
export function observationFreshness(
  log: SessionImpl['d']['log'],
  history: ContextHistory,
  visible: readonly number[],
  now: number,
  admitted: readonly string[] = [],
) {
  const selected = new Set(visible)
  const summarizedTools = new Set<number>()
  const dependencies = new Map<string, number>()
  const unknown = new Set<number>()
  history.check()
  // A legacy summary can itself be a source of a later replacement. Visit only its
  // committed, earlier source rows within the replaced interval and authorized view.
  for (const seq of selected) {
    const summary = history.summaries.get(seq)?.summary
    if (!summary) {
      const row = history.rows.get(seq)
      const op = row?.event.surfaceOp
      if (!row || row.event.type !== 'assistant/message' || typeof op !== 'object' || op.op !== 'replace')
        continue
      const sources = row.event.sourceEventSeqs
      if (
        !sources?.length ||
        row.event.trust !== 'trusted' ||
        !['system', 'model'].includes(row.event.origin)
      ) {
        unknown.add(seq)
        continue
      }
      for (const source of sources) {
        const dep = history.rows.get(source)?.origin
        if (
          !dep ||
          source >= seq ||
          source < op.start ||
          source > op.end ||
          !history.deps.some(
            (d) =>
              d.origin.incarnation === dep.incarnation &&
              d.origin.session === dep.session &&
              d.origin.lane === dep.lane &&
              d.requiredSeq >= source,
          )
        )
          unknown.add(seq)
        else selected.add(source)
      }
      continue
    }
    for (const block of summary.sourceBlocks) {
      if (canonicalJson(history.rows.get(block.origin.seq)?.origin) !== canonicalJson(block.origin)) continue
      selected.add(block.origin.seq)
      if (block.role === 'tool') summarizedTools.add(block.origin.seq)
    }
    for (const dep of [...summary.modelBlock.deps, ...summary.sourceBlocks.flatMap((b) => b.deps)]) {
      const key = canonicalJson(dep.origin)
      dependencies.set(key, Math.max(dependencies.get(key) ?? 0, dep.requiredSeq))
    }
  }
  const stale = new Map<number, string>()
  const failures = new Map([...history.failedChecks].filter(([seq]) => selected.has(seq)))
  const refreshTools = new Set<string>()
  let historicalOnly = false
  let sourceSeq = 0
  for (const { origin, event } of history.rows.values()) {
    if (event.type !== 'tool/result') continue
    const { session, incarnation, lane, seq: receipt } = origin
    if (
      !selected.has(receipt) &&
      (dependencies.get(canonicalJson({ session, incarnation, lane })) ?? 0) < receipt
    )
      continue
    const record = log.contextToolRetention(lane, event.id, receipt)
    if (
      !record ||
      canonicalJson(record.origin) !== canonicalJson(origin) ||
      receipt - record.sourceOffset > history.cut
    )
      continue
    const { stamp } = record
    const observed = Date.parse(stamp.observedAt)
    const age = stamp.policy.maxAgeMs
    // A protected, transient receipt survives as evidence of what happened.
    // It supplies neither a current value nor permission to replay its call.
    const past = stamp.policy.volatility === 'transient' && summarizedTools.has(receipt)
    if (
      !past &&
      stamp.policy.volatility !== 'volatile' &&
      (age === undefined || (Number.isFinite(observed) && now >= observed && now - observed < age))
    )
      continue
    if (
      history.freshReceipts?.has(receipt) &&
      (age === undefined || age === 0 || (now >= observed && now - observed < age))
    )
      continue
    historicalOnly ||= past
    const refreshTool = history.receiptHints?.get(receipt)?.refreshTool
    if (
      refreshTool &&
      stamp.refresh?.toolId === refreshTool &&
      stamp.policy.rereadCost === 'cheap' &&
      admitted.includes(refreshTool)
    )
      refreshTools.add(refreshTool)
    stale.set(
      receipt,
      sha256Hex(canonicalJson([event.id, stamp.sourceKey, stamp.sourceVersion, stamp.observedAt])),
    )
    sourceSeq = Math.max(sourceSeq, event.seq)
  }
  for (const name of failures.values()) refreshTools.delete(name)
  const revision = sha256Hex(
    canonicalJson([[...stale], [...unknown], [...refreshTools], [...failures], historicalOnly]),
  )
  const sample = [...stale.keys()].slice(-16).join(', ')
  const advice = refreshTools.size ? ` (re-invoke ${[...refreshTools].slice(-8).join(', ')} if relevant)` : ''
  const observations = stale.size
    ? `${stale.size} historical tool observation${stale.size === 1 ? '' : 's'} (recent rows ${sample}). ` +
      (historicalOnly
        ? 'For a current value, check the corresponding authorized live source. If the check is missing or incomplete, the current value is unknown. Report prior values separately as history. Never repeat one-time queries or side effects.'
        : 'Use already visible text for document facts and past observations. Use the latest check for current values. Missing fields are unknown. ' +
          `Verify current state or explicit rechecks with authorized read-only tools${advice}. Never repeat side effects.`)
    : ''
  const text = [
    observations,
    failures.size
      ? 'After a failed or incomplete check, the current value is unknown for missing fields. Report prior values separately as history. Retry only with new information.'
      : '',
    unknown.size ? 'Summary freshness is unknown because exact sources could not be established.' : '',
  ]
    .filter(Boolean)
    .join(' ')
  for (const seq of unknown) sourceSeq = Math.max(sourceSeq, seq)
  for (const seq of failures.keys()) sourceSeq = Math.max(sourceSeq, seq)
  return {
    note: { prefix, text, dedup: { kind: 'latest' as const } },
    surface: { id: 'core:result-freshness', sourceSeq, revision },
  }
}
