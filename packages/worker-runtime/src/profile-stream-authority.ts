import { randomBytes } from 'node:crypto'
import { lstatSync, watch } from 'node:fs'
import { createPackageUiStreamAuthority, type PackageUiStreamAuthority, pluginRowSource } from '@agnes/host'
import { hashDirectoryAsync } from '@agnes/package-manager'
import {
  parseSnapshotPluginLocator,
  type RuntimeConvergenceReport,
  type RuntimeTarget,
} from '@agnes/plugin-runtime/host'
import { type ClientModuleRosterRow, type PluginStreamOpen, validatePackageAdminData } from '@agnes/protocol'

export type AdditiveStreamLease = Readonly<{
  row: ClientModuleRosterRow
  signal: AbortSignal
  assertCurrent(): void
}>
type Lease = AdditiveStreamLease & { stop(): void; offers: Set<string> }
type RelayOffer = { lease: Lease; name: string; deadline: number }

type AuthoritySource = {
  profile: string
  profileDirectory: string
  runtimeTargetSnapshot(): RuntimeTarget | undefined
  ordinaryConvergence(): RuntimeConvergenceReport
}

export type ProfileAdditiveStreamAuthority = {
  get(bindingDigest: string): AdditiveStreamLease | undefined
  generation(): number
  invalidate(packageId?: string): void
  publish(value: unknown, activeBindings: () => ReadonlySet<string>, generation: number): Promise<string>
  hasRelayOffer(proof: string): boolean
  beginRelay(proof: string, request: PluginStreamOpen): AdditiveStreamLease
}

const freshSourceFiles: ReadonlyMap<string, Uint8Array> = new Map()
const MAX_LEASES = 64
const MAX_RELAY_OFFERS = 64
const RELAY_DEADLINE_MS = 5000

/** The only producer is the supervisor, after a fresh read of the shared additive roster. */
export function createProfileAdditiveStreamAuthority(
  source: AuthoritySource,
  lifetime: AbortSignal,
  tick = () => performance.now(),
): ProfileAdditiveStreamAuthority {
  const leases = new Map<string, Lease>()
  const offers = new Map<string, RelayOffer>()
  const releaseOffer = (proof: string, { lease }: RelayOffer) => {
    offers.delete(proof)
    lease.offers.delete(proof)
  }
  const expireOffers = () => {
    const now = tick()
    for (const [proof, offer] of offers) if (offer.deadline <= now) releaseOffer(proof, offer)
  }
  const reserve = (lease: Lease, name: string) => {
    if (offers.size >= MAX_RELAY_OFFERS) expireOffers()
    if (offers.size >= MAX_RELAY_OFFERS) throw new Error('additive-ui-stream-refused')
    const proof = randomBytes(32).toString('hex')
    offers.set(proof, { lease, name, deadline: tick() + RELAY_DEADLINE_MS })
    lease.offers.add(proof)
    return proof
  }
  let epoch = 0
  let pending = 0
  let disk: PackageUiStreamAuthority | undefined
  const invalidate = (packageId?: string) => {
    epoch++
    for (const lease of leases.values())
      if (packageId === undefined || lease.row.packageId === packageId) lease.stop()
  }
  lifetime.addEventListener('abort', () => invalidate(), { once: true })

  return {
    generation: () => epoch,
    hasRelayOffer(proof) {
      const offer = offers.get(proof)
      return !!offer && offer.deadline > tick()
    },
    beginRelay(proof, request) {
      const offer = offers.get(proof)
      if (!offer || offer.deadline <= tick()) throw new Error('additive-ui-stream-refused')
      const { row } = offer.lease
      const client = request.client
      if (
        row.documentAdmission?.kind !== 'approved-additive' ||
        client?.bindingDigest !== row.documentAdmission.bindingDigest ||
        client.rowId !== row.rowId ||
        client.revision !== row.revision ||
        client.contentDigest !== row.contentDigest ||
        request.scope.profileId !== row.binding?.profileId ||
        request.owner !== row.moduleName ||
        request.name !== offer.name
      )
        throw new Error('additive-ui-stream-refused')
      releaseOffer(proof, offer)
      return offer.lease
    },
    invalidate,
    get(bindingDigest: string) {
      return leases.get(bindingDigest)
    },
    async publish(value, activeBindings, generation) {
      lifetime.throwIfAborted()
      if (epoch !== generation) throw new Error('additive-ui-stream-refused')
      if (
        !value ||
        typeof value !== 'object' ||
        !('row' in value) ||
        !('backendRows' in value) ||
        !Array.isArray(value.backendRows) ||
        !value.backendRows.length ||
        !value.backendRows.every((id: unknown): id is string => typeof id === 'string') ||
        !('sourceDirectory' in value) ||
        typeof value.sourceDirectory !== 'string' ||
        !('treeIntegrity' in value) ||
        typeof value.treeIntegrity !== 'string' ||
        !('name' in value) ||
        typeof value.name !== 'string' ||
        !('target' in value) ||
        !value.target ||
        typeof value.target !== 'object'
      )
        throw new Error('additive-ui-stream-refused')
      const checked = validatePackageAdminData('ClientModuleRosterRow', value.row)
      if (!checked.ok) throw new Error('additive-ui-stream-refused')
      const row = checked.value as ClientModuleRosterRow
      const { packageId, revision: integrity, rowId, documentAdmission, binding, moduleName } = row
      const { backendRows, sourceDirectory, treeIntegrity, target, name } = value
      if (
        !packageId ||
        !integrity ||
        !row.enabled ||
        row.phase !== 'ready' ||
        documentAdmission?.kind !== 'approved-additive' ||
        binding?.profileId !== source.profile ||
        binding.availability !== 'active' ||
        binding.lifetime !== 'profile' ||
        !row.extIds?.includes(moduleName) ||
        !row.streams?.includes(name) ||
        !backendRows[0] ||
        pluginRowSource(backendRows[0]) !== moduleName ||
        !('treeHash' in target) ||
        !('resourceRevision' in target) ||
        !('compositeRevision' in target)
      )
        throw new Error('additive-ui-stream-refused')
      const { bindingDigest } = documentAdmission
      const currentTarget = () => {
        const snapshot = source.runtimeTargetSnapshot()
        if (
          !snapshot ||
          snapshot.resource.target.treeHash !== target.treeHash ||
          snapshot.resource.target.resourceRevision !== target.resourceRevision ||
          snapshot.resource.target.compositeRevision !== target.compositeRevision
        )
          throw new Error('additive-ui-stream-refused')
        return snapshot
      }
      const initialTarget = currentTarget()
      const backendOwner = initialTarget.tree.rows.find((item) => item.id === backendRows[0])
      if (
        !backendOwner ||
        backendOwner.disabled ||
        backendOwner.entryRevision !== integrity ||
        parseSnapshotPluginLocator(backendOwner.plugin)?.packageId !== packageId
      )
        throw new Error('additive-ui-stream-refused')
      let previousReport: RuntimeConvergenceReport | undefined
      const assertBackend = () => {
        currentTarget()
        const report = source.ordinaryConvergence()
        if (report === previousReport) return
        if (
          !report.ok ||
          !backendRows.every((id) => report.rows.some((item) => item.id === id && item.state === 'active'))
        )
          throw new Error('additive-ui-stream-refused')
        previousReport = report
      }
      assertBackend()
      const matchingLease = () => {
        const lease = leases.get(bindingDigest)
        if (!lease) return
        lease.assertCurrent()
        if (
          lease.row.packageId === packageId &&
          lease.row.rowId === rowId &&
          lease.row.revision === integrity &&
          lease.row.contentDigest === row.contentDigest &&
          lease.row.binding?.activationId === binding.activationId
        )
          return lease
      }
      const cached = matchingLease()
      if (cached) return reserve(cached, name)
      const existing = leases.get(bindingDigest)
      let unused: typeof existing
      if (!existing && leases.size + pending >= MAX_LEASES) {
        expireOffers()
        const active = activeBindings()
        for (const [digest, lease] of leases) {
          if (active.has(digest) || lease.offers.size > 0) continue
          unused = lease
          break
        }
        if (!unused) throw new Error('additive-ui-stream-refused')
      }
      const sourceStat = lstatSync(sourceDirectory, { bigint: true })
      if (!sourceStat.isDirectory()) throw new Error('additive-ui-stream-refused')
      const controller = new AbortController()
      disk ??= createPackageUiStreamAuthority(source.profileDirectory, source.profile, lifetime)
      const approval = disk({ packageId, rowId, bindingDigest, integrity }, controller.signal)
      const signal = AbortSignal.any([lifetime, approval.signal])
      const stop = () => {
        const current = leases.get(bindingDigest)
        if (current?.signal === signal) {
          leases.delete(bindingDigest)
          for (const proof of current.offers) offers.delete(proof)
        }
        controller.abort()
      }
      existing?.stop()
      unused?.stop()
      const assertCurrent = () => {
        try {
          signal.throwIfAborted()
          approval.assertCurrent()
          assertBackend()
          const currentSource = lstatSync(sourceDirectory, { bigint: true })
          if (
            currentSource.dev !== sourceStat.dev ||
            currentSource.ino !== sourceStat.ino ||
            currentSource.ctimeNs !== sourceStat.ctimeNs
          )
            throw new Error('additive-ui-stream-refused')
        } catch (error) {
          stop()
          throw error
        }
      }
      pending++
      try {
        const watcher = watch(sourceDirectory, { recursive: true, persistent: false, signal }, stop)
        watcher.on('error', stop)
        if (
          (await hashDirectoryAsync(sourceDirectory, {
            exclude: [],
            verifyFiles: freshSourceFiles,
            signal,
          })) !== treeIntegrity ||
          epoch !== generation
        )
          throw new Error('additive-ui-stream-refused')
        assertCurrent()
        const concurrent = matchingLease()
        if (concurrent) {
          stop()
          return reserve(concurrent, name)
        }
        if (leases.has(bindingDigest) || leases.size >= MAX_LEASES)
          throw new Error('additive-ui-stream-refused')
        const lease: Lease = { row, signal, assertCurrent, stop, offers: new Set() }
        const proof = reserve(lease, name)
        leases.set(bindingDigest, lease)
        signal.addEventListener('abort', stop, { once: true })
        return proof
      } catch (error) {
        stop()
        throw error
      } finally {
        pending--
      }
    },
  }
}
