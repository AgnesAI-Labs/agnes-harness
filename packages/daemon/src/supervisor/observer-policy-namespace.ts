import { randomBytes } from 'node:crypto'
import { jcs } from '@agnes/protocol'
import type { ObserverAdminSetupPrecondition } from '@agnes/protocol/gen/app-server'
import type { ObserverPolicyInventory, ObserverPolicyMetadata } from './observer-policy-contract.js'

export const policyId = () => randomBytes(32).toString('hex')
export const policyFailure = (reason: string) => new Error(reason)
export const safeRevision = (n: number): boolean => Number.isSafeInteger(n) && n >= 0

/** One current owner-lifetime challenge. A token is only a metadata CAS, never authority. */
export function createPolicySetupChallenge() {
  const ownerInstanceId = policyId()
  let current: { fingerprint: string; value: ObserverAdminSetupPrecondition } | undefined
  return {
    observe(metadata: ObserverPolicyMetadata, namespace: string | null, fingerprint: string) {
      if (!current || current.fingerprint !== fingerprint)
        current = {
          fingerprint,
          value: {
            ownerInstanceId,
            bindingId: metadata.bindingId,
            observedPolicyNamespaceId: namespace,
            setupToken: policyId(),
          },
        }
      return structuredClone(current.value)
    },
    consume(input: ObserverAdminSetupPrecondition, fingerprint: string) {
      const previous = current
      current = undefined
      if (!previous || previous.fingerprint !== fingerprint || jcs(input) !== jcs(previous.value))
        throw policyFailure('observerSetupChanged')
    },
    clear() {
      current = undefined
    },
  }
}

/** Scalar fold over every retained identity, with bounded keyset/source pages and a final barrier. */
export async function inventoryPolicyRevision(
  port: ObserverPolicyInventory,
  bindingId: string,
  beforeScan?: () => Promise<void>,
) {
  const start = await port.begin(bindingId)
  if (
    !start ||
    typeof start.inventoryId !== 'string' ||
    !start.inventoryId ||
    start.inventoryId.length > 256 ||
    typeof start.genuinelyFresh !== 'boolean'
  )
    throw policyFailure('observerInventoryIncomplete')
  await beforeScan?.()
  let after: string | undefined
  let maximum = 0
  let count = 0
  for (;;) {
    const page = await port.sessions(start.inventoryId, after, 64)
    if (
      !page ||
      !Array.isArray(page.keys) ||
      page.keys.length > 64 ||
      typeof page.more !== 'boolean' ||
      (page.more && !page.keys.length)
    )
      throw policyFailure('observerInventoryIncomplete')
    for (const key of page.keys) {
      if (typeof key !== 'string' || !key || key.length > 1024 || (after !== undefined && key <= after))
        throw policyFailure('observerInventoryIncomplete')
      after = key
      count++
      let seq = 0
      for (;;) {
        const source = await port.revisions(start.inventoryId, key, seq, 64)
        if (
          !source ||
          !Array.isArray(source.rows) ||
          source.rows.length > 64 ||
          typeof source.more !== 'boolean' ||
          (source.more && !source.rows.length)
        )
          throw policyFailure('observerInventoryIncomplete')
        for (const row of source.rows) {
          if (!row || !safeRevision(row.seq) || row.seq <= seq || !safeRevision(row.policyRevision))
            throw policyFailure('observerInventoryIncomplete')
          seq = row.seq
          maximum = Math.max(maximum, row.policyRevision)
        }
        if (!source.more) break
      }
    }
    if (!page.more) break
  }
  await port.finish(start.inventoryId, bindingId)
  if (maximum === Number.MAX_SAFE_INTEGER || (start.genuinelyFresh && (count !== 0 || maximum !== 0)))
    throw policyFailure('observerInventoryIncomplete')
  return { maximum, genuinelyFresh: start.genuinelyFresh }
}
