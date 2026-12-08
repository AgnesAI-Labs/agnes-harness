import type {
  AssemblyPlan,
  AuthEpoch,
  Digest,
  DynamicSurface,
  Incarnation,
  StaticPrefix,
} from '@agnes/core-common/context-pipeline'
import { createSha256, sha256Hex } from '@agnes/core-common/request/hash'
import type { SessionImpl } from '../step/session.js'

export type LayerInput = Readonly<{
  snapshotHash: Digest
  route: string
  model: string
  systemBytes: Uint8Array
  catalogBytes: Uint8Array
  schemas: Readonly<Record<string, Uint8Array>>
  admittedNames: readonly string[]
  eagerNames: readonly string[]
  loadedNames: readonly string[]
  previous: StaticPrefix | null
  visible: DynamicSurface
  viewIncarnation: Incarnation
  lane: string
  rendererPolicyHash: Digest
  authEpoch: AuthEpoch
  capabilitiesHash: Digest
  replayMode: string
}>

export interface AssemblyPolicy {
  plan(input: LayerInput): AssemblyPlan
}

/** Schema bytes are the canonical, NFC-normalized model schemas used by the Core header. */
export const layeredAssembly: AssemblyPolicy = {
  plan(input) {
    const selected = new Set([...input.eagerNames, ...input.loadedNames])
    const offered = [...new Set(input.admittedNames)]
      .filter((name) => selected.has(name) && Object.hasOwn(input.schemas, name))
      .sort()
    const hash = createSha256()
    hash.update('[')
    for (const [index, name] of offered.entries()) {
      if (index) hash.update(',')
      hash.update(input.schemas[name]!)
    }
    hash.update(']')
    const offeredSchemaHash = hash.digestHex()
    const previous = input.previous
    const changed =
      !previous || previous.authEpoch !== input.authEpoch || previous.offeredSchemaHash !== offeredSchemaHash
    return {
      offered,
      prefix: {
        schemaEpoch: (previous?.schemaEpoch ?? 0) + Number(changed),
        authEpoch: input.authEpoch,
        catalogHash: sha256Hex(input.catalogBytes),
        systemHash: sha256Hex(input.systemBytes),
        offeredSchemaHash,
        adapterCapabilitiesHash: input.capabilitiesHash,
        route: input.route,
        model: input.model,
      },
      surface: input.visible,
    }
  },
}

export function usesLayeredAssembly(s: SessionImpl) {
  return s.d.log.contextIdentity?.metadata.contextPipeline.assembly === 'layered'
}
