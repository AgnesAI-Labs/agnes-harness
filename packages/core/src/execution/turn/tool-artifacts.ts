import { sha256Hex } from '@agnes/core-common/request/hash'
import type { ToolContextDeps } from '@agnes/core-effects/effects/tool-context'
import type { ToolResult } from '@agnes/extension-api'
import type { ArtifactRef } from '@agnes/protocol'
import type { SessionImpl } from '../../step/session.js'
import { receiptAttempt } from './tool-result-records.js'
import type { PlannedCall } from './tools.js'

type Stage = Map<string, { ref: ArtifactRef; bytes: Uint8Array }>
const staged = new WeakMap<object, Map<string, Stage>>()
export function clearResultImages(s: SessionImpl, id: string) {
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
        b.type === 'image' &&
        b.mime === image.ref.mime &&
        b.ref.mime === image.ref.mime &&
        b.ref.size === image.ref.size)
    )
  })
}
export async function publishResultImages(s: SessionImpl, call: PlannedCall, result: ToolResult) {
  const images = staged.get(s.turn ?? s)?.get(call.toolUseId)
  const rows = []
  const seen = new Set<string>()
  for (const block of result.content) {
    if (block.type !== 'image' || seen.has(block.ref.sha256)) continue
    const image = images?.get(block.ref.sha256)
    if (!image) continue
    seen.add(block.ref.sha256)
    const ref = await s.d.runtime.artifactPut(image.bytes, { mime: image.ref.mime })
    if (ref.sha256 !== image.ref.sha256 || ref.size !== image.ref.size || ref.mime !== image.ref.mime)
      throw new Error('invalid published image identity')
    rows.push(
      s.ev(
        'x/core/artifact.registered',
        { artifact: ref },
        { ignorable: true, sourceEventSeqs: [call.argsSeq] },
      ),
    )
  }
  return rows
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
