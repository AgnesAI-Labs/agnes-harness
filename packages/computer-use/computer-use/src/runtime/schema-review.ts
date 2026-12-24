import { randomUUID } from 'node:crypto'
import { createRuntimeFor } from '@agnes/cua'
import type { ActionReviewPort } from '@agnes/extension-api/action-review'
import { createDesktopAdmission } from './admission.js'
import { desktopBackend } from './execution.js'
import type { DesktopPlatform } from './platform.js'

// A schema row lives only for this review. The verified mount is its authority.
// There is no application, launch spec, desktop session or native transport.
export function schemaReview(
  identity: Pick<ActionReviewPort, 'generation' | 'instanceId' | 'integrity'>,
  platform: DesktopPlatform,
  profile: string,
  current: () => boolean,
  touch: () => void,
) {
  const { generation, instanceId, integrity } = identity
  const rootId = randomUUID()
  let permit: string | undefined
  let ruleVersion: string | undefined
  const runtime = createRuntimeFor({
    platform: platform.platform,
    backends: [desktopBackend(platform.platform)],
  })
  const service = runtime({
    actionCatalog() {
      if (!current()) throw Error('STALE_REVIEW')
      const catalog = platform.actionCatalog?.(integrity)
      if (catalog && catalog.providerBuild !== integrity) throw Error('UNVERIFIED')
      ruleVersion ??= catalog?.ruleVersion
      return catalog
    },
    async verifyCommit(_call, proof) {
      if (!current() || !permit || permit !== proof.permit) throw Error('STALE_REVIEW')
      permit = undefined
    },
  })
  const review = createDesktopAdmission({
    ...identity,
    target: platform,
    service,
    published: current,
    current() {
      const catalog = platform.actionCatalog?.(integrity)
      return (
        current() &&
        catalog?.platform === platform.platform &&
        catalog.providerBuild === integrity &&
        catalog.ruleVersion === ruleVersion
      )
    },
    bind(id) {
      touch()
      const { actor, session, lane, toolUseId, definitionFingerprint } = id
      const principal = { actor, profile, session, lane, generation }
      return {
        call: {
          ...principal,
          toolUseId,
          definitionFingerprint,
          rootId,
          permissionMode: 'step',
          device: platform.platform,
          desktop: instanceId,
          cancelEpoch: 0,
        },
        view: {
          ...principal,
          fingerprint: definitionFingerprint,
          incarnation: instanceId,
          activation: integrity,
          epoch: 0,
        },
      }
    },
    async issue(_call, proof) {
      if (permit || !current() || proof.kind !== 'read') throw Error('STALE_REVIEW')
      permit = randomUUID()
      return permit
    },
    async requestAccess() {
      return false
    },
    summary() {
      throw Error('UNSUPPORTED')
    },
  })
  return { ...review, close: () => service.close() }
}
