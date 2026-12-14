import { type ArtifactRef, type EventEnvelope, SESSION_ARTIFACT_ROOT_EVENT_TYPES } from '@agnes/protocol'
import type { EffectIntent, EffectSettled, ToolCall, ToolResult } from '@agnes/protocol/gen/session-v1'

export const replayTypes = [
  ...SESSION_ARTIFACT_ROOT_EVENT_TYPES,
  'tool/call',
  'x/core/tool-dispatch',
  'tool/result',
  'effect/intent',
  'effect/settled',
]

// Compaction keeps the settlement envelope. Its private, in-process association can only request
// verification. It never turns the historical result into an artifact registration.
export const historicalCaptures = new WeakMap<EventEnvelope, ArtifactRef[]>()

type Capture = {
  ok?: boolean
  action?: string
  image?: { artifact?: ArtifactRef; mime?: string; digest?: string }
}
// Baseline capture and capture_after actions. Inventory and unknown actions cannot produce Host pixels.
const captures = new Set([
  'capture',
  'wait',
  'click',
  'double_click',
  'right_click',
  'middle_click',
  'drag',
  'scroll',
  'type',
  'key',
  'set_value',
  'focus_app',
  'launch_app',
])

function deliveredImages(result: ToolResult, action: string): ArtifactRef[] {
  if (result.isError || !captures.has(action)) return []
  const body = result.structured as (Capture & { capture_after?: Capture }) | undefined
  const capture = action === 'capture' ? body : body?.capture_after
  const image = capture?.image
  const ref = image?.artifact
  const links = new Set(
    result.content.flatMap((b) => (b.type === 'resource_link' ? [JSON.stringify([b.uri, b.mimeType])] : [])),
  )
  const delivered = (result.artifactRefs ?? []).filter(
    (r) =>
      ['image/png', 'image/jpeg'].includes(r.mime) &&
      links.has(JSON.stringify(['artifact://' + r.sha256, r.mime])),
  )
  if (
    !ref ||
    !/^[a-f0-9]{64}$/.test(ref.sha256) ||
    !['image/png', 'image/jpeg'].includes(ref.mime) ||
    !Number.isSafeInteger(ref.size) ||
    ref.size < 0 ||
    body?.action !== action ||
    capture?.ok !== true ||
    capture.action !== 'capture' ||
    image.mime !== ref.mime ||
    image.digest !== ref.sha256
  )
    return delivered
  return delivered.filter((r) => r.sha256 === ref.sha256 && r.mime === ref.mime && r.size === ref.size)
}

export function captureReplay() {
  type Call = {
    id: string
    seq: number
    lane: string
    action: string
    registered?: string
    responded?: boolean
    refs?: ArtifactRef[]
  }
  const calls = new Map<number, Call>()
  const effects = new Map<string, Call>()
  return (row: EventEnvelope) => {
    const lane = row.lane ?? 'main'
    if (row.type === 'tool/call' && row.origin === 'model' && row.trust === 'trusted') {
      const d = row.data as ToolCall
      const action = (d.args as { action?: unknown } | null)?.action
      if (
        d.name === 'computer_use' &&
        d.executionDomain === 'host-computer-use' &&
        d.resolvedPolicy &&
        d.definitionFingerprint &&
        d.policyHash &&
        typeof action === 'string'
      ) {
        if (calls.size >= 4096) throw new Error('artifact history unavailable')
        calls.set(row.seq, { id: d.toolUseId, seq: row.seq, lane, action })
      }
    } else if (row.type === 'effect/intent' && row.origin === 'system' && row.trust === 'trusted') {
      const d = row.data as EffectIntent
      const call = d.argsSeq && calls.get(d.argsSeq)
      if (
        call &&
        call.lane === lane &&
        d.kind === 'tool' &&
        d.tool?.name === 'computer_use' &&
        d.tool.toolUseId === call.id
      )
        effects.set(JSON.stringify([lane, d.effectId]), call)
    } else if (row.type === 'x/core/tool-dispatch' && row.origin === 'system' && row.trust === 'trusted') {
      const seq = row.sourceEventSeqs?.[0]
      const call = seq && calls.get(seq)
      const d = row.data as { version?: number; toolUseId?: string; phase?: string }
      if (call && call.lane === lane && d.toolUseId === call.id)
        call.responded = d.version === 1 && d.phase === 'responded'
    } else if (
      row.type === 'x/core/artifact.registered' &&
      row.origin === 'system' &&
      row.trust === 'trusted'
    ) {
      const seq = row.sourceEventSeqs?.[0]
      const call = seq && calls.get(seq)
      const data = row.data as { source?: string; artifact?: ArtifactRef }
      if (call && call.lane === lane && data.source === 'host-computer-use' && data.artifact)
        call.registered = data.artifact.sha256
    } else if (row.type === 'tool/result') {
      const d = row.data as ToolResult
      const seq = row.sourceEventSeqs?.[0]
      const call = seq && calls.get(seq)
      if (call && call.lane === lane && call.id === d.toolUseId) {
        const refs = deliveredImages(d, call.action)
        if (!refs.length) calls.delete(seq)
        if (call.responded && row.origin === 'tool:computer_use') call.refs = refs
      }
    } else if (row.type === 'effect/settled' && row.origin === 'system' && row.trust === 'trusted') {
      const d = row.data as EffectSettled
      const key = JSON.stringify([lane, d.effectId])
      const call = effects.get(key)
      if (call) {
        calls.delete(call.seq)
        effects.delete(key)
        const refs = call.refs?.filter((ref) => ref.sha256 !== call.registered)
        if (d.outcome === 'ok' && refs?.length) historicalCaptures.set(row, refs)
      }
    }
  }
}
