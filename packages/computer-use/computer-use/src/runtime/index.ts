import type { RuntimePorts } from '@agnes/cua'
import type { LifecycleView } from '@agnes/cua-contract'
import type { ProfileManagedInit } from '@agnes/extension-api'
import { type NativePublication, pluginGate } from '../service.js'
import { type DesktopCutover, desktopCutoverAllows, desktopCutoverReady } from './cutover.js'
import { createDesktopExecution, type DesktopExecution } from './execution.js'
import { type RowOrigin, validOrigin } from './origin.js'

export type { DesktopCutover } from './cutover.js'

export interface DesktopAssembly extends Omit<DesktopExecution, 'published'> {
  origin: RowOrigin
  publication(): NativePublication
  status(): LifecycleView
  cutover(): DesktopCutover | undefined
}

/** Bound by release composition after checking both package and Helper integrity.
 * No default transport or provider is available in an ordinary source checkout. */
export function assembleDesktop(options: DesktopAssembly) {
  const origin = Object.freeze({ ...options.origin })
  if (!validOrigin(origin)) throw new Error('INVALID_NATIVE_ORIGIN')
  const ready = () => desktopCutoverReady(options.cutover?.(), options.instanceId)
  const allowed = (app: string) => desktopCutoverAllows(options.cutover?.(), options.instanceId, app)
  const ports: RuntimePorts = {
    ...options.ports,
    async resolveTarget(call, request, signal) {
      const facts = await options.ports.resolveTarget(call, request, signal)
      if (!(facts.identity ? allowed(facts.identity) : ready())) throw new Error('STALE_REVIEW')
      return facts
    },
    async readGrant(call, identity, signal) {
      const grant = await options.ports.readGrant(call, identity, signal)
      if (!allowed(identity)) throw new Error('STALE_REVIEW')
      return grant
    },
    async catalog(call, op, signal) {
      const data = await options.ports.catalog(call, op, signal)
      if (!ready()) throw new Error('STALE_REVIEW')
      if (op.method === 'getCapabilities') return data
      if (!Array.isArray(data)) throw new Error('INVALID_RESULT')
      return data.filter((row) => typeof row?.identity === 'string' && allowed(row.identity))
    },
  }
  let opened = false
  let closing: Promise<{ state: 'settled' | 'unknown' }> | undefined
  const { service, review } = createDesktopExecution({
    ...options,
    ports,
    current: (call, entry) => ready() && options.current(call, entry),
    requestAccess: (call, card, signal) =>
      allowed(card.identity) ? options.requestAccess(call, card, signal) : Promise.resolve(false),
    published: (view) =>
      opened && !closing && ready() && pluginGate(options.publication(), view) === 'eligible',
  })
  const lifecycle: NonNullable<ProfileManagedInit['nativeActionLifecycle']> = {
    async open(signal) {
      const state = options.status()
      const p = options.publication()
      if (
        closing ||
        !ready() ||
        !state.enabled ||
        state.installation.state !== 'verified' ||
        state.installation.cleanup !== 'clear' ||
        state.installation.installedBuild !== options.target.helperBuild ||
        !p.pairedDigest ||
        !p.canonicalSource ||
        !p.releaseGrant ||
        !p.currentOwner ||
        !p.published ||
        !p.enabled ||
        p.ambiguousShutdown ||
        p.abi !== 1 ||
        p.incarnation !== options.instanceId
      )
        throw new Error('NATIVE_UNAVAILABLE')
      await service.open(signal)
      if (closing || signal.aborted || !ready()) {
        await lifecycle.close('exit')
        throw new Error('CANCELLED')
      }
      opened = true
    },
    snapshot() {
      const { enabled, runtime, installation, permissions, controlEpoch } = options.status()
      const { state, revision, installedBuild, activeLeases, otherOwners, inFlightWrites, cleanup } =
        installation
      return JSON.parse(
        JSON.stringify({
          enabled,
          runtime,
          controlEpoch,
          installation: {
            state,
            revision,
            installedBuild,
            activeLeases,
            otherOwners,
            inFlightWrites,
            cleanup,
          },
          permissions: permissions.map((p) => ({
            platform: p.platform,
            kind: p.kind,
            state: p.state,
            revision: p.revision,
            ...(p.platform === 'darwin'
              ? { checkedAt: p.checkedAt, helperBuild: p.helperBuild, processEpoch: p.processEpoch }
              : {}),
          })),
        }),
      )
    },
    close() {
      opened = false
      closing ??= service.close().then(
        () => ({ state: 'settled' as const }),
        () => ({ state: 'unknown' as const }),
      )
      return closing
    },
  }
  return {
    control: service.control,
    nativeAction(candidate: RowOrigin) {
      if (
        closing ||
        candidate.packageId !== origin.packageId ||
        candidate.trustTier !== origin.trustTier ||
        candidate.rowId !== origin.rowId ||
        candidate.snapshotId !== origin.snapshotId ||
        candidate.exportName !== origin.exportName ||
        candidate.rowRevision !== origin.rowRevision ||
        candidate.mountIdentity !== origin.mountIdentity
      )
        return undefined
      return { review, lifecycle }
    },
  }
}
export { createDesktopBindings } from './bindings.js'
export { createDesktopEvidence, type EvidenceAuthority } from './evidence.js'
export { createDesktopGrants, type DesktopGrantAuthority } from './grants.js'
export { createDesktopHandoffs } from './handoffs.js'
export { openDesktopHistory } from './history-store.js'
export { type DesktopRecord, projectDesktopRecord } from './record.js'
