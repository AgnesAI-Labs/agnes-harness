import { canonicalJson } from '@agnes/core-common/request/hash'
import { CoreError } from '@agnes/core-common/types'
import { inspectJsonData, validateAgainst } from '@agnes/protocol'
import { BeforeRequestReturn, ContextReturn } from '@agnes/protocol/gen/hooks'
import { isLedgerPreparedRequestMedia } from '../orchestrator/request-media-surface.js'
import { type DeriveOutput, remintAfterBeforeRequest, sanitize, sanitizeJson } from './derive.js'
import { isLedgerRequest, type RequestBody } from './mint.js'
import { type ContextEntry, orderContextEntries } from './session-context.js'

export type ContextResult = ContextReturn
export type BeforeRequestPatch = NonNullable<BeforeRequestReturn['patch']>
function invalid(): never {
  throw new CoreError('E_ENVELOPE', 'invalid hook transformation')
}

/** Inspect once and consume the detached data snapshot through schema validation. */
function jsonData<T>(value: T): T {
  const result = inspectJsonData(value, Number.MAX_SAFE_INTEGER)
  if (!result.ok) invalid()
  return result.value as T
}
function source(ext: string): string {
  if (typeof ext !== 'string' || ext.length > 128) invalid()
  return sanitize(ext)
}
/**
 * The session's context entries after the `context` hooks: each hook's entries replace the entries of
 * the same name, in hook order.
 */
export function applyContextResults(
  base: readonly ContextEntry[],
  results: Array<{ ext: string; result: ContextResult }>,
): ContextEntry[] {
  const entries = [...structuredClone(base)]
  for (const item of results) {
    source(item.ext)
    const result = jsonData(item.result)
    if (!validateAgainst(ContextReturn, result).ok) invalid()
    entries.push(...(result.entries ?? []))
  }
  return orderContextEntries(entries)
}

export function applyBeforeRequestPatches(
  out: DeriveOutput,
  patches: Array<{ ext: string; patch: BeforeRequestPatch }>,
): DeriveOutput {
  if (!isLedgerRequest(out.request)) invalid()
  if (!patches.length) return out
  if (
    (out.header.media === undefined) !== (out.media === undefined) ||
    (out.media !== undefined &&
      (!isLedgerPreparedRequestMedia(out.media) ||
        canonicalJson(out.header.media) !== canonicalJson(out.media.header)))
  )
    invalid()
  const body: RequestBody = structuredClone(out.request)
  const transforms = structuredClone(out.header.transforms ?? [])
  for (const item of patches) {
    const ext = source(item.ext)
    const snapshot = jsonData(item.patch)
    if (!validateAgainst(BeforeRequestReturn, { patch: snapshot }).ok) invalid()
    const patch = sanitizeJson(snapshot) as BeforeRequestPatch
    if (patch.samplingParams) body.samplingParams = { ...body.samplingParams, ...patch.samplingParams }
    if (patch.maxTokens !== undefined) body.maxTokens = patch.maxTokens
    if (patch.metadata) body.metadata = { ...body.metadata, ...patch.metadata }
    transforms.push({ event: 'before_request', ext })
  }
  const { request, derivedHash } = remintAfterBeforeRequest(out.request, out.media, body)
  return {
    ...out,
    request,
    header: {
      ...out.header,
      transforms,
      derived_hash: derivedHash,
    },
  }
}
