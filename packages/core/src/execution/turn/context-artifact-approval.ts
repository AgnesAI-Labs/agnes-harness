import { type AuthDep, type Bytes, isBytes } from '@agnes/core-common/context-pipeline'
import { sha256Hex } from '@agnes/core-common/request/hash'
import { CoreError, type EventInput } from '@agnes/core-common/types'
import type { SessionImpl } from '../../step/session.js'

type Attachment = { sha256: string; size: number; mime: string }
type Binding = {
  session: string
  incarnation: string
  lane: string
  effectId: string
  resultId: string
  ref: Attachment
}

/** Host supplies bytes from a live stage bound to this receipt, after verification, hooks and
 * cancellation. A locator alone cannot mint a selection. current is checked at the drain head. */
export type ContextArtifactPort = ((binding: Binding) => Promise<
  | {
      current(): boolean
      object: Uint8Array
      codec: 'utf8' | 'content-json-v1'
      block: number
      bytes: Bytes
      spanSha: string
    }
  | undefined
>) & {
  stage?(scope: Pick<Binding, 'session' | 'incarnation' | 'lane' | 'effectId'>, text: string): Promise<void>
  withSettlement?<T>(
    scope: Pick<Binding, 'session' | 'incarnation' | 'lane' | 'effectId'>,
    receipt: EventInput,
    commit: () => Promise<T>,
    candidates?: readonly number[],
  ): Promise<T>
}

function invalid(): never {
  throw new CoreError('E_ENVELOPE', 'tool artifact approval does not match the final receipt')
}
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export async function approveReceiptArtifacts(
  s: SessionImpl,
  row: EventInput,
  effectId: string,
  deps: readonly AuthDep[],
  sources?: readonly Attachment[],
) {
  const resolve = s.d.contextArtifactApproval
  const data = row.data as {
    artifactRefs?: Attachment[]
    content: { type: string; uri?: string; mimeType?: string }[]
  }
  const checks: (() => boolean)[] = []
  const check = () => {
    if (checks.some((current) => !current())) invalid()
  }
  const selections: { objectSha: string; source: string; text: string; bounds: Bytes; whole: boolean }[] = []
  const evidence = []
  const seen = new Set<string>()
  if (resolve)
    for (const ref of sources ?? data.artifactRefs ?? []) {
      const key = JSON.stringify([ref.sha256, ref.size, ref.mime])
      if (seen.has(key)) continue
      seen.add(key)
      if (
        !sources &&
        !data.content.some(
          (b) =>
            b.type === 'resource_link' && b.uri === 'artifact://' + ref.sha256 && b.mimeType === ref.mime,
        )
      )
        continue
      const staged = await resolve({
        session: s.key,
        incarnation: s.d.log.contextIdentity!.incarnation,
        lane: s.lane,
        effectId,
        resultId: row.id!,
        ref: { ...ref },
      })
      if (!staged) continue
      const object = Uint8Array.from(staged.object)
      const { codec, block } = staged
      if (
        !staged.current() ||
        object.length !== ref.size ||
        sha256Hex(object) !== ref.sha256 ||
        !isBytes(staged.bytes)
      )
        invalid()
      let plain = object
      const mime = ref.mime.split(';')[0]?.trim().toLowerCase()
      if (codec === 'content-json-v1' && mime === 'application/json') {
        const content: unknown = JSON.parse(decoder.decode(object))
        if (
          !Number.isSafeInteger(block) ||
          block < 0 ||
          !Array.isArray(content) ||
          content[block]?.type !== 'text' ||
          typeof content[block].text !== 'string'
        )
          invalid()
        plain = new TextEncoder().encode(content[block].text)
        if (decoder.decode(plain) !== content[block].text) invalid()
      } else if (codec !== 'utf8' || block !== 0 || !mime?.startsWith('text/')) invalid()
      else decoder.decode(plain)
      const [lo, hi] = staged.bytes
      // Even an empty span must start and end on a UTF-8 code point boundary.
      const boundary = (offset: number) => offset === plain.length || ((plain[offset] ?? 0) & 0xc0) !== 0x80
      if (
        hi > plain.length ||
        !boundary(lo) ||
        !boundary(hi) ||
        sha256Hex(plain.subarray(lo, hi)) !== staged.spanSha
      )
        invalid()
      selections.push({
        objectSha: ref.sha256,
        source: decoder.decode(plain),
        text: decoder.decode(plain.subarray(lo, hi)),
        bounds: [lo, hi],
        whole: codec === 'utf8' && lo === 0 && hi === plain.length,
      })
      checks.push(() => staged.current())
      evidence.push({
        block,
        byteBounds: [lo, hi] as const,
        spanSha: staged.spanSha,
        deps,
        artifact: { objectSha: ref.sha256, objectSize: ref.size, codec, mime: ref.mime },
      })
    }
  return { evidence, check, selections }
}

/** Bind the inline bytes, the original digest and the drain-head check to one Host decision. */
export async function reviewedArchive(
  s: SessionImpl,
  effectId: string,
  row: EventInput,
  text: string,
  deps: readonly AuthDep[],
) {
  const data = row.data as { artifactRefs?: Attachment[] }
  const ref = data.artifactRefs?.[0]
  if (
    !ref ||
    data.artifactRefs?.length !== 1 ||
    ref.mime !== 'text/plain' ||
    ref.size !== Buffer.byteLength(text) ||
    ref.sha256 !== sha256Hex(text)
  )
    invalid()
  const staged = await approveReceiptArtifacts(s, row, effectId, deps)
  const item = staged.evidence[0]
  if (!item || staged.evidence.length !== 1 || item.artifact.codec !== 'utf8') invalid()
  const selected = decoder.decode(Buffer.from(text).subarray(...item.byteBounds))
  return { ...staged, text: selected, bounds: item.byteBounds, ref }
}
