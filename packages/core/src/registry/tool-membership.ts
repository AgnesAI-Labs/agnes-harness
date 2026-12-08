import { canonicalJson, sha256Hex } from '@agnes/core-common/request/hash'
import { modelSchemaBytes } from '../request/tool-schema.js'
import type { RegisteredTool } from './tools.js'

const identities = new WeakMap<RegisteredTool, string>()
export function disclosureIdentity(tool?: RegisteredTool) {
  if (!tool?.disclosureIssue) return
  let identity = identities.get(tool)
  if (!identity) {
    const definition = sha256Hex(
      canonicalJson([
        tool.name,
        tool.definitionFingerprint,
        null,
        sha256Hex(modelSchemaBytes(tool)),
        tool.meta.outward ?? false,
        tool.source.trust,
        tool.source.action ?? null,
        ...(tool.delegation ? [tool.delegation] : []),
      ]),
    )
    identity = sha256Hex(canonicalJson({ definition, issue: tool.disclosureIssue }))
    identities.set(tool, identity)
  }
  return identity
}
