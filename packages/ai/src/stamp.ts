import type { ContractStamp, RequestBody } from '@agnes/protocol'
import type { WireAdapter } from './adapter.js'
import type { ContractStore } from './contract-store.js'
import { canonicalJson, sha256Hex } from './hash.js'

/**
 * Hashes exactly what the model was told about the tools: their names, descriptions and parameter
 * schemas, in the order they were disclosed. Key order and Unicode spelling are normalised away —
 * neither is something the model can see — so two identical disclosures hash alike, while any
 * change to a name, a description, a schema or the order of the list moves the digest.
 */
export function toolSchemaHash(tools: RequestBody['tools']): string {
  const disclosed = tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }))
  // One normalisation, over the whole canonical form rather than field by field: it covers the
  // parameter schemas too, whose own property names can arrive in either spelling.
  return sha256Hex(canonicalJson(disclosed).normalize('NFC'))
}

export type SentReport = {
  sentHash: string
  transforms: ContractStamp['transforms']
  /** Text the wire format added to the request. */
  wireText?: string[]
}

export function renderPrefixedPrompt(req: RequestBody, contract: ContractStore): Uint8Array {
  const system = new TextEncoder().encode(req.system)
  if (req.contractId === null) return system
  const prefix = contract.prefixBytes(req.contractId)
  const bytes = new Uint8Array(prefix.length + 1 + system.length)
  bytes.set(prefix)
  bytes[prefix.length] = 10
  bytes.set(system, prefix.length + 1)
  return bytes
}

/** The single contract-prefixed representation handed to the adapter for measurement and sending. */
export function renderAdapterRequest(req: RequestBody, contract: ContractStore, contractId: string | null) {
  if (req.contractId !== contractId || (contractId !== null && contract.prefixHash(contractId) === null))
    throw new Error('model contract unavailable')
  const system = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
    renderPrefixedPrompt(req, contract),
  )
  const wire = { ...req, system }
  if (req.sections && contractId !== null)
    wire.sections = [
      {
        id: 'model:contract',
        order: -1000,
        source: 'model-contract:' + contractId,
        text: system.slice(0, system.length - req.system.length - 1),
      },
      ...req.sections,
    ]
  return wire
}

/** Only the selected adapter can bound the framing and tokenizer it will actually use. */
export function localRequestBounds(
  req: RequestBody,
  contract: ContractStore,
  contractId: string | null,
  route: string,
  adapter?: WireAdapter,
) {
  const bounds = adapter?.localBounds?.(route, renderAdapterRequest(req, contract, contractId))
  if (
    bounds &&
    [bounds.inputTokens, bounds.requestBytes].every(
      (n) => n === Infinity || (Number.isSafeInteger(n) && n > 0),
    )
  )
    return bounds
}

/**
 * The stamp that opens every inference: it says which model was asked, under which contract, with
 * which tool disclosure and which parser rules, so a later reader can tell whether two turns were
 * produced under the same conditions without re-reading the request.
 */
export function buildStamp(
  req: RequestBody,
  contract: ContractStore,
  parserVersion: string,
  sent: SentReport | undefined,
): ContractStamp {
  return {
    prompt_prefix_hash: contract.prefixHash(req.contractId),
    tool_schema_hash: toolSchemaHash(req.tools),
    parser_version: parserVersion,
    contract_id: req.contractId,
    model: { route: req.route, id: req.model },
    derived_hash: req.derivedHash,
    sent_hash: sent?.sentHash ?? req.derivedHash,
    transforms: sent?.transforms ?? [{ event: 'sent_hash', ext: 'unreported' }],
    ...(sent?.wireText ? { wireText: sent.wireText } : {}),
  }
}
