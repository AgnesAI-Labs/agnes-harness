import type { Call } from '@agnes/cua-contract'
import type { NativePublication } from '../service.js'
import type { RowOrigin } from './origin.js'

// Pin the view to this connection, but sample grant and connection state
// afresh on every admission check.
export function macPublication(origin: RowOrigin, activation: string, incarnation: string, call: Call) {
  const { definitionFingerprint: fingerprint, generation, profile, session, lane, actor } = call
  const view = { activation, incarnation, epoch: 1, fingerprint, generation, profile, session, lane, actor }
  function snapshot(valid: boolean, live: boolean): NativePublication {
    return {
      ...view,
      packageId: origin.packageId,
      rowId: origin.rowId,
      exportName: origin.exportName,
      runtime: 'in-process',
      toolName: 'computer_use',
      definitionCount: 1,
      abi: 1,
      canonicalSource: true,
      pairedDigest: true,
      releaseGrant: valid,
      enabled: valid,
      currentOwner: valid,
      published: valid,
      ready: valid,
      desktopEligible: live,
      ambiguousShutdown: false,
    }
  }
  return { view, snapshot }
}
