import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolContextDeps } from '@agnes/core-effects/effects/tool-context'
import { scanAll } from '@agnes/core-ledger/log/scan-pages'
import type { ToolResult } from '@agnes/extension-api'
import type { ArtifactRef } from '@agnes/protocol'
import { sessionIdentity } from '../../loop/scope.js'
import type { SessionImpl } from '../../step/session.js'
import { receiptAttempt } from './tool-result-records.js'
import type { PlannedCall } from './tools.js'

type Stage = Map<string, { ref: ArtifactRef; bytes: Uint8Array }>
const staged = new WeakMap<object, Map<string, Stage>>()
const captures = new WeakMap<object, Map<string, ArtifactRef[]>>()

export async function observeHostCapture(s: SessionImpl, call: PlannedCall, run: () => Promise<ToolResult>) {
  const result = await run()
  if (call.executionDomain === 'host-computer-use' && call.name === 'computer_use' && !result.isError) {
    const owner = s.turn ?? s
    const calls = captures.get(owner) ?? new Map<string, ArtifactRef[]>()
    calls.set(
      call.toolUseId,
      result.content.flatMap((b) => (b.type === 'image' ? [{ ...b.ref }] : [])),
    )
    captures.set(owner, calls)
  }
  return result
}
export function captureRegistrations(s: SessionImpl, call: PlannedCall, result: ToolResult) {
  return (captures.get(s.turn ?? s)?.get(call.toolUseId) ?? []).flatMap((ref) =>
    result.content.some(
      (b) =>
        b.type !== 'text' &&
        b.ref.sha256 === ref.sha256 &&
        b.ref.size === ref.size &&
        (b.mime ?? b.ref.mime) === ref.mime &&
        b.ref.mime === ref.mime,
    )
      ? [
          s.ev(
            'x/core/artifact.registered',
            { artifact: ref, source: 'host-computer-use' },
            { ignorable: true, sourceEventSeqs: [call.argsSeq] },
          ),
        ]
      : [],
  )
}

export const refIdentity = (r: ArtifactRef) => JSON.stringify([r.sha256, r.size, r.mime])
export function deliveredMediaKey(block: Exclude<ToolResult['content'][number], { type: 'text' }>) {
  return JSON.stringify([block.mime ?? block.ref.mime, refIdentity(block.ref)])
}
export function localDeliveryKeys(s: SessionImpl, call: PlannedCall) {
  const owner = s.turn ?? s
  return new Set([
    ...[...(staged.get(owner)?.get(call.toolUseId)?.values() ?? [])].map((i) => refIdentity(i.ref)),
    ...(captures.get(owner)?.get(call.toolUseId) ?? []).map(refIdentity),
  ])
}

export function clearResultImages(s: SessionImpl, id: string) {
  captures.get(s.turn ?? s)?.delete(id)
  staged.get(s.turn ?? s)?.delete(id)
}
export function selectResultImages(s: SessionImpl, id: string, result: ToolResult, approved: boolean) {
  const images = staged.get(s.turn ?? s)?.get(id)
  if (!images) return
  result.content = result.content.filter((b) => {
    if (b.type === 'text') return true
    const image = images.get(b.ref.sha256)
    return (
      !image ||
      (approved &&
        (b.mime ?? b.ref.mime) === image.ref.mime &&
        b.ref.mime === image.ref.mime &&
        b.ref.size === image.ref.size)
    )
  })
}
// The hold is recoverable before the decision can commit. Only that exact ledger event may
// consume it. Each successful promotion has its own registration, including in a partial batch.
export async function prepareResultImages(s: SessionImpl, call: PlannedCall, result: ToolResult) {
  const images = staged.get(s.turn ?? s)?.get(call.toolUseId)
  if (!images?.size) return
  const selected = new Map(
    result.content.flatMap((b) =>
      b.type !== 'text' && images.has(b.ref.sha256)
        ? [[b.ref.sha256, images.get(b.ref.sha256)!] as const]
        : [],
    ),
  )
  if (!selected.size) return
  const store = await s.d.runtime.resultImageStaging(s.key, s.lane)
  if (!store) throw new Error('private result image storage unavailable')
  const refs = [...selected.values()].map((i) => i.ref)
  const batch = { id: s.d.ids.ulid(), after: call.argsSeq, refs }
  const row = s.ev(
    'x/core/result-image-delivery',
    { refs },
    {
      id: batch.id,
      ignorable: true,
      sourceEventSeqs: [call.argsSeq],
    },
  )
  store.hold(
    batch,
    [...selected.values()].map((i) => i.bytes),
  )
  return { row, batch, store }
}

export async function recoverResultImages(
  s: SessionImpl,
  prepared?: Awaited<ReturnType<typeof prepareResultImages>>,
) {
  s = sessionIdentity(s) as SessionImpl
  const store = prepared?.store ?? (await s.d.runtime.resultImageStaging(s.key, s.lane))
  if (!store) return
  for (const batch of prepared ? [prepared.batch] : store.pending()) {
    const rows = await scanAll((q) => s.d.log.scan(q), {
      lane: s.lane,
      fromSeq: batch.after,
      toSeq: s.lastSeq,
      type: ['x/core/result-image-delivery', 'x/core/artifact.registered', 'x/core/result-image-failed'],
    })
    const decision = rows.find(
      (e) =>
        e.id === batch.id &&
        e.type === 'x/core/result-image-delivery' &&
        e.trust === 'trusted' &&
        e.origin === 'system' &&
        e.sourceEventSeqs?.[0] === batch.after,
    )
    if (
      decision &&
      canonicalJson((decision.data as { refs: ArtifactRef[] }).refs) === canonicalJson(batch.refs)
    ) {
      for (const [i, ref] of batch.refs.entries()) {
        if (
          rows.some(
            (e) =>
              e.origin === 'system' &&
              e.trust === 'trusted' &&
              e.sourceEventSeqs?.includes(decision.seq) &&
              (e.data as { artifact?: ArtifactRef }).artifact?.sha256 === ref.sha256,
          )
        )
          continue
        let type = 'x/core/artifact.registered'
        try {
          const bytes = store.read(batch.id, i)
          if (bytes.length !== ref.size || sha256Hex(bytes) !== ref.sha256) throw new Error('changed hold')
          try {
            const saved = await s.d.runtime.artifactPut(bytes, { mime: ref.mime })
            if (saved.sha256 !== ref.sha256 || saved.size !== ref.size || saved.mime !== ref.mime)
              throw new Error('invalid promoted image')
          } catch {
            // A store may finish writing CAS bytes before reporting a metadata failure.
            // Only a verified hold and a matching stored copy can complete that delivery.
            const saved = await s.d.runtime.artifactGet(ref)
            if (saved.length !== ref.size || sha256Hex(saved) !== ref.sha256)
              throw new Error('image promotion failed')
          }
        } catch {
          type = 'x/core/result-image-failed'
        }
        await s.d.log.append([
          s.ev(
            type,
            { artifact: ref },
            {
              ignorable: true,
              sourceEventSeqs: [batch.after, decision.seq],
            },
          ),
        ])
      }
    }
    store.release(batch)
  }
}

export function toolArtifacts(
  s: SessionImpl,
  call: PlannedCall,
): Pick<ToolContextDeps, 'registerArtifact' | 'artifactJobEvent' | 'retention' | 'stageResultImage'> {
  const retention = receiptAttempt(s, call.toolUseId)
  return {
    ...(retention ? { retention } : {}),
    stageResultImage(bytes, mime) {
      const owner = s.turn ?? s
      const calls = staged.get(owner) ?? new Map<string, Stage>()
      const images: Stage = calls.get(call.toolUseId) ?? new Map()
      if (
        !(bytes instanceof Uint8Array) ||
        !['image/png', 'image/jpeg'].includes(mime) ||
        bytes.byteLength > 8 * 1024 * 1024 ||
        images.size >= 64
      )
        throw new Error('invalid result image')
      const ref = { sha256: sha256Hex(bytes), size: bytes.byteLength, mime }
      if (!images.has(ref.sha256)) {
        const held = [...images.values()].reduce((n, image) => n + image.bytes.length, 0)
        if (held + bytes.length > 8 * 1024 * 1024) throw new Error('result images exceed stage quota')
        images.set(ref.sha256, { ref, bytes: Uint8Array.from(bytes) })
      }
      calls.set(call.toolUseId, images)
      staged.set(owner, calls)
      return { ...ref }
    },
    registerArtifact: async (artifact) => {
      await s.d.log.append([
        s.ev(
          'x/core/artifact.registered',
          { artifact },
          {
            ignorable: true,
            sourceEventSeqs: [call.argsSeq],
          },
        ),
      ])
    },
    artifactJobEvent: (job) =>
      s.d.log
        .append([s.ev('artifact/job', job, { register: 'artifact/job', sourceEventSeqs: [call.argsSeq] })])
        .then(() => undefined),
  }
}
