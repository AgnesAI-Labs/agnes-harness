import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { compositionModuleAllowed } from '@agnes/host'
import {
  CLIENT_RESOURCE_MAX_FILE_BYTES,
  hashDirectoryAsync,
  type InstalledInventory,
  resolveClientModuleAsset,
  type VerifiedClientTree,
} from '@agnes/package-manager'
import type {
  ClientModuleListAdditiveResult,
  ClientModuleReadParams,
  ClientModuleReadResult,
} from '@agnes/protocol'
import type { AdditiveUiObservation } from './additive-ui.js'
import { admissionDigest, type ClientAdmission, type PresentationObservation } from './client-admission.js'
import {
  digest,
  encodedRevision,
  type ProfileState,
  pruneUntracked,
  readState,
  sameAsset,
  type VerifiedAsset,
  verifySnapshot,
} from './client-module-snapshots.js'
import type { ClientModuleRegistry, ClientModuleRegistryOptions } from './client-modules.js'
import { sameBackendRows } from './client-runtime-truth.js'
import { withRosterRows } from './contribution-roster.js'
import type { PackageActivationObservation } from './handler.js'

type ReadContext = Parameters<ClientModuleRegistry['list']>[0]
export type ReadInput = ReadContext & Pick<ClientModuleReadParams, 'path' | 'purpose'>
export type PendingRead = { input: ReadInput; resolve(result: ClientModuleReadResult): void }
type PublishedDocumentReadState = 'starting' | 'ready'
export type PublishedDocumentRead = {
  state: PublishedDocumentReadState
  packageId: string
  revision: string
  version: string
}
export type ReadAuthority = 'approved-presentation' | 'approved-additive'
type AuthorityStatus = 'current' | 'changed' | 'unavailable'
export type ObservationStatus = 'runtime-changed' | Readonly<Partial<Record<ReadAuthority, AuthorityStatus>>>

export function assetAuthority(admission: ClientAdmission): ReadAuthority | undefined {
  if (admission.kind === 'native' && admission.source !== 'release') return admission.source
}

export function authoritySet(assets: readonly RowAssets[]): Set<ReadAuthority> {
  const authorities = new Set<ReadAuthority>()
  for (const { admission } of assets) {
    const authority = assetAuthority(admission)
    if (authority) authorities.add(authority)
  }
  return authorities
}

export function observationAllows(freshness: ObservationStatus, authority?: ReadAuthority): boolean {
  return freshness !== 'runtime-changed' && (!authority || freshness[authority] === 'current')
}

export async function checkAuthority(
  observation: { current(): Promise<boolean> } | undefined,
): Promise<AuthorityStatus> {
  try {
    if (observation) return (await observation.current()) ? 'current' : 'changed'
  } catch {
    // An unreadable authority is not evidence of a completed revocation.
  }
  return 'unavailable'
}

const noAuthority: ReadonlySet<ReadAuthority> = new Set()
export type AssetPurpose = ClientModuleReadParams['purpose']
export type SourceTreeProof = Pick<VerifiedClientTree, 'packageId' | 'directory' | 'treeIntegrity'>
export type RowAssets = {
  rowId: string
  packageId: string
  revision: string
  additiveBindingDigest?: string | undefined
  purpose: AssetPurpose
  admission: Exclude<ClientAdmission, { kind: 'denied' }>
  files: readonly VerifiedAsset[]
}
export type SelectedAsset = {
  file: VerifiedAsset
  packageId: string
  revision: string
  expiresAt?: number
}
type ReadSelection = {
  root: string
  asset: SelectedAsset
  kind: ReadAuthority | 'current' | 'retained'
}

export type PublishedSnapshotRows = NonNullable<
  Awaited<ReturnType<typeof verifySnapshot>>
>['manifest']['rows']

type CompositionSelection = ReturnType<NonNullable<ClientModuleRegistryOptions['composition']>>

export function clientAssetRowVisible(
  selection: CompositionSelection,
  rowId: string,
  moduleName: string,
  packageId: string,
  slots: readonly string[] = [],
): boolean {
  return (
    !selection || compositionModuleAllowed(selection, { id: rowId, aliases: [moduleName, packageId], slots })
  )
}

export function filterClientRoster(roster: ClientModuleListAdditiveResult, selection: CompositionSelection) {
  if (!selection || (!selection.surfaces && !selection.shell && !selection.uiModules?.length)) return roster
  const rows = roster.rows.filter((row) =>
    clientAssetRowVisible(selection, row.rowId, row.moduleName, row.packageId ?? '', row.slots),
  )
  const statuses = roster.statuses.filter((status) => rows.some((row) => row.packageId === status.packageId))
  return withRosterRows({ ...roster, statuses }, rows)
}

export function publishedDocumentReadState(
  observation: PackageActivationObservation | undefined,
  revision: string,
  version: string,
): PublishedDocumentReadState | undefined {
  if (!observation || observation.cleanupPending) return
  if (observation.actualVersion !== undefined && observation.actualVersion !== version) return
  if (observation.actual === 'starting' && observation.actualIntegrity === undefined) return 'starting'
  if (observation.actual === 'running' && observation.actualIntegrity === revision) return 'ready'
}

export function retryAssetReadBatch(
  reads: PendingRead[],
  pending: ReadonlySet<PendingRead>,
  settle: (read: PendingRead) => void,
  lifetime: AbortSignal,
  retry: {
    actual: ReadContext['actual']
    prepare(
      reads: readonly PendingRead[],
      documentPaths: ReadonlySet<string>,
      startupPaths: ReadonlySet<string>,
      canRetryRuntime: boolean,
    ): Promise<{ documents: ReadonlyMap<string, PublishedDocumentRead>; moved: boolean } | undefined>
    refresh(): Promise<void>
    serialize<T>(task: () => Promise<T>): Promise<T>
  },
): Promise<(() => Promise<void>) | undefined> {
  const startupPaths = new Set<string>()
  let runtimeRetries = 2
  let startupRetries = 2
  const prepare = (batch: readonly PendingRead[]) => {
    const documentPaths = new Set<string>()
    for (const { input } of batch)
      if (!input.archive && input.purpose === 'document' && !isAdditiveAssetPath(input.path))
        documentPaths.add(input.path)
    return retry.prepare(batch, documentPaths, startupPaths, runtimeRetries > 0)
  }
  const run = async (refresh: boolean): Promise<(() => Promise<void>) | undefined> => {
    while (reads.length && !lifetime.aborted) {
      if (refresh) await retry.refresh()
      if (lifetime.aborted) return
      const prepared = await prepare(reads)
      if (!prepared || lifetime.aborted) return
      const { documents, moved } = prepared
      // Use the runtime budget first when freshness moved. Only startup paths can spend the other budget.
      const retryRuntime = moved && runtimeRetries > 0
      const waiting = new Map<string, PublishedDocumentRead>()
      reads = reads.filter((read) => {
        if (!pending.has(read)) return false
        const { path, purpose } = read.input
        const document = purpose === 'document' ? documents.get(path) : undefined
        if (document?.state === 'starting') {
          startupPaths.add(path)
          if (!retryRuntime && startupRetries === 1) waiting.set(document.packageId, document)
        }
        // A delivery race may still interrupt the first ready observation after startup.
        const retryStartup =
          document?.state === 'starting' || (moved && document?.state === 'ready' && startupPaths.has(path))
        if (retryRuntime || (startupRetries > 0 && retryStartup)) return true
        settle(read)
        return false
      })
      if (!reads.length) return
      if (retryRuntime) runtimeRetries--
      else startupRetries--
      if (waiting.size) {
        // Yield the profile queue during polling. The last startup recheck starts from fresh inventory.
        return async () => {
          const ready = await waitForAssetStartup(waiting, retry.actual, lifetime)
          if (lifetime.aborted) return
          reads = reads.filter((read) => {
            if (!pending.has(read)) return false
            const { path, purpose } = read.input
            const document = purpose === 'document' ? documents.get(path) : undefined
            if (
              document?.state !== 'starting' ||
              !waiting.has(document.packageId) ||
              ready.has(document.packageId)
            )
              return true
            settle(read)
            return false
          })
          if (!reads.length) return
          const resume = await retry.serialize(() => run(true))
          await resume?.()
        }
      }
      refresh = true
    }
  }
  return run(false)
}

async function waitForAssetStartup(
  targets: ReadonlyMap<string, PublishedDocumentRead>,
  actual: ReadContext['actual'],
  lifetime: AbortSignal,
): Promise<ReadonlySet<string>> {
  const stop = new AbortController()
  const signal = AbortSignal.any([lifetime, stop.signal])
  const ready = new Set<string>()
  const budget = 1000
  const expiresAt = performance.now() + budget
  const expired = () => signal.aborted || performance.now() >= expiresAt
  const deadline = delay(budget, undefined, { signal }).catch(() => undefined)
  const probes = [...targets.values()].map(async ({ packageId, revision, version }) => {
    try {
      for (const ms of [25, 50, 100, 200, 250, 350]) {
        await delay(ms, undefined, { signal })
        if (expired()) return
        const observation = await actual(packageId)
        if (expired()) return
        const state = publishedDocumentReadState(observation, revision, version)
        if (state === 'ready') ready.add(packageId)
        if (state !== 'starting') return
      }
    } catch {
      // This package has no ready observation for the final recheck.
    }
  })
  try {
    await Promise.race([deadline, Promise.all(probes)])
    return ready
  } finally {
    stop.abort()
  }
}

export function requestedPublishedPaths(
  requested: ReadonlySet<string>,
  published: PublishedSnapshotRows,
  declaration: Pick<PublishedSnapshotRows[number], 'rowId' | 'entry' | 'styles'>,
  tree: Pick<VerifiedClientTree, 'packageId' | 'integrity'>,
  rendererEntries: ReadonlySet<string>,
): string[] {
  const { rowId, entry, styles } = declaration
  const prior = published.find((row) => row.rowId === rowId && row.entry === entry)
  if (!prior) return []
  return [entry, ...styles.filter((style) => prior.styles.includes(style))]
    .filter((path) => !rendererEntries.has(path))
    .map((path) => assetRoute(tree.packageId, tree.integrity, path))
    .filter((url) => requested.has(url))
}

export function selectCurrentAsset(
  input: ReadInput,
  root: string,
  assets: readonly RowAssets[],
  visibleRows: ReadonlySet<string>,
): ReadSelection | undefined {
  let approved: ReadSelection | undefined
  for (const grant of assets) {
    if (grant.purpose !== input.purpose || !visibleRows.has(grant.rowId)) continue
    const { packageId, revision, additiveBindingDigest } = grant
    const file = grant.files.find(
      ({ path }) => assetRoute(packageId, revision, path, additiveBindingDigest) === input.path,
    )
    if (!file) continue
    const asset = { file, packageId, revision }
    const authority = assetAuthority(grant.admission)
    if (!authority) return { root, asset, kind: 'current' }
    approved = { root, asset, kind: authority }
  }
  return approved
}

export const MAX_BATCH_READS = 32
const MAX_BATCH_BYTES = CLIENT_RESOURCE_MAX_FILE_BYTES
const strictSourceFiles: ReadonlyMap<string, Uint8Array> = new Map()

export function assetRoute(
  packageId: string,
  revision: string,
  path: string,
  additiveBindingDigest?: string,
): string {
  const encodedPath = path
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const base = additiveBindingDigest
    ? `/plugins/_additive/${packageId}/${additiveBindingDigest}`
    : `/plugins/${packageId}/${encodedRevision(revision)}`
  return `${base}/${encodedPath}`
}

export function isAdditiveAssetPath(path: string): boolean {
  return path.startsWith('/plugins/_additive/')
}

export function sameReadAdapters(left: ReadContext, right: ReadContext): boolean {
  return (
    Boolean(left.presentation) === Boolean(right.presentation) &&
    Boolean(left.additive) === Boolean(right.additive) &&
    ((left.assetAdapterScope !== undefined && left.assetAdapterScope === right.assetAdapterScope) ||
      (left.actual === right.actual &&
        left.refreshInventory === right.refreshInventory &&
        left.presentation === right.presentation &&
        left.additive === right.additive))
  )
}

export function runtimeObservation(
  artifacts: ReturnType<NonNullable<ClientModuleRegistryOptions['runtimeArtifacts']>>,
) {
  return JSON.stringify([
    artifacts?.desired?.digest,
    artifacts?.previous?.digest,
    artifacts?.lastGood?.digest,
    artifacts?.activeBackendRows === undefined ? null : [...artifacts.activeBackendRows].sort(),
  ])
}

export function sameActivation(
  left: PackageActivationObservation | undefined,
  right: PackageActivationObservation | undefined,
): boolean {
  return (
    left?.actual === right?.actual &&
    left?.actualIntegrity === right?.actualIntegrity &&
    left?.actualVersion === right?.actualVersion &&
    Boolean(left?.cleanupPending) === Boolean(right?.cleanupPending)
  )
}

async function readBytes(root: string, { file, packageId, revision }: SelectedAsset) {
  const snapshot = await verifySnapshot(root, packageId, revision)
  const recorded = snapshot?.manifest.files.find((item) => item.path === file.path)
  if (!sameAsset(recorded, file)) return
  const resolved = resolveClientModuleAsset(root, assetRoute(packageId, revision, file.path))
  if (!resolved) return
  const handle = await open(resolved, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size !== file.bytes) return
    // Read one byte past the expected end without an unbounded allocation if the file grew.
    const buffer = Buffer.allocUnsafe(file.bytes + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size !== file.bytes) return
    const bytes = buffer.subarray(0, size)
    if (digest(bytes) === file.sha256) return bytes
  } finally {
    await handle.close()
  }
}

export async function readAssetBatch(
  reads: readonly PendingRead[],
  select: (input: ReadInput) => ReadSelection | undefined | Promise<ReadSelection | undefined>,
  checkCurrent: (authorities: ReadonlySet<ReadAuthority>) => Promise<ObservationStatus>,
  delivery: {
    closed(): boolean
    settle(read: PendingRead, result?: ClientModuleReadResult): void
    now(): number
  },
): Promise<'runtime-changed' | undefined> {
  const ready: { read: PendingRead; bytes: Buffer; authority?: ReadAuthority | undefined }[] = []
  const authorities = new Set<ReadAuthority>()
  let buffered = 0
  // Reported so the caller can reconcile against the fresh runtime and read the withheld paths again.
  let moved: 'runtime-changed' | undefined
  const complete = async (): Promise<boolean> => {
    if (delivery.closed()) return false
    if (!ready.length) return true
    const freshness = await checkCurrent(authorities)
    if (freshness === 'runtime-changed') moved = 'runtime-changed'
    if (delivery.closed() || freshness === 'runtime-changed') return false
    for (const { read, bytes, authority } of ready) {
      if (observationAllows(freshness, authority))
        delivery.settle(read, { found: true, base64: bytes.toString('base64') })
      else delivery.settle(read)
    }
    ready.length = 0
    authorities.clear()
    buffered = 0
    return true
  }
  for (const read of reads) {
    if (delivery.closed()) return moved
    const { input } = read
    let selected: ReadSelection | undefined
    try {
      selected = await select(input)
    } catch {
      continue
    }
    if (!selected || delivery.closed()) continue
    const { root, asset, kind } = selected
    if ((kind === 'retained' || buffered + asset.file.bytes > MAX_BATCH_BYTES) && !(await complete()))
      return moved
    const bytes = await readBytes(root, asset).catch(() => undefined)
    if (!bytes || delivery.closed()) continue
    if (kind === 'retained') {
      if (
        observationAllows(await checkCurrent(noAuthority)) &&
        !delivery.closed() &&
        (asset.expiresAt === undefined || delivery.now() < asset.expiresAt)
      )
        delivery.settle(read, { found: true, base64: bytes.toString('base64') })
    } else {
      const authority = kind === 'current' ? undefined : kind
      if (authority) authorities.add(authority)
      ready.push({ read, bytes, authority })
      buffered += bytes.length
    }
  }
  await complete()
  return moved
}

function inventoryIdentity(inventory: InstalledInventory): string {
  return admissionDigest([
    inventory.profile,
    inventory.hash,
    inventory.packages.map((row) => [
      row.id,
      row.directory,
      row.verifiedRollbackTarget?.directory ?? null,
      row.localFailure ?? null,
      row.localReloadRequired ?? false,
      row.localFailure ? row.blockers : null,
    ]),
  ])
}

const presentationIdentity = ({ revision, grants }: PresentationObservation) =>
  admissionDigest([revision, grants])
const additiveIdentity = ({ profile, approvals }: Extract<AdditiveUiObservation, { kind: 'available' }>) =>
  admissionDigest([profile, approvals])

function compositionIdentity(selection: ReturnType<NonNullable<ClientModuleRegistryOptions['composition']>>) {
  return admissionDigest([
    selection?.packages ?? null,
    selection?.uiModules ?? null,
    selection?.shell ?? null,
    selection?.surfaces ?? null,
  ])
}

async function checkState(root: string, profile: string, stateDigest: string) {
  const state = await readState(root, profile)
  if (state && admissionDigest(state) === stateDigest) return state
}

async function verifyPublishedSources(sources: readonly SourceTreeProof[]): Promise<boolean> {
  let next = 0
  let valid = true
  const verify = async () => {
    try {
      while (valid) {
        const source = sources[next++]
        if (!source) return
        const { directory, treeIntegrity } = source
        const observed = await hashDirectoryAsync(directory, { exclude: [], verifyFiles: strictSourceFiles })
        if (observed !== treeIntegrity) valid = false
      }
    } catch {
      valid = false
    }
  }
  if (sources.length > 1) await Promise.all([verify(), verify()])
  else await verify()
  return valid
}

type PublishedSelection = Omit<ReadSelection, 'kind'> & { kind: ReadAuthority; approvals: readonly string[] }
type PublishedReadFailure =
  | { kind: 'terminal' }
  | { kind: 'reselect'; inventory: InstalledInventory; paths: ReadonlySet<string> }

type AdditiveBackendProof = Readonly<{ digest: string; rows: ReadonlySet<string> }>

type PublishedAssetHint = {
  root: string
  profileDirectory: string
  inventory: string
  composition: string
  runtime: string
  epoch: number | undefined
  authorities: Readonly<Partial<Record<ReadAuthority, string>>>
  additiveBackend?: AdditiveBackendProof
  actual: ReadonlyMap<string, PackageActivationObservation | undefined>
  stateDigest: string
  expiresAt: number
  snapshots: ReadonlyMap<string, ReadonlyMap<string, VerifiedAsset>>
  sources: readonly SourceTreeProof[]
  paths: ReadonlyMap<string, PublishedSelection>
}

/** Exact paths into existing snapshots. The observation data is only a comparison baseline. */
export function createPublishedAssetReads(options: ClientModuleRegistryOptions, now: () => number) {
  const hints = new Map<string, PublishedAssetHint>()
  const composition = (profile: string) => compositionIdentity(options.composition?.(profile))
  const sameRuntime = (hint: PublishedAssetHint, profile: string) =>
    options.activationEpoch?.() === hint.epoch &&
    runtimeObservation(options.runtimeArtifacts?.(profile)) === hint.runtime

  return {
    invalidate: (profile: string) => hints.delete(profile),
    clear: () => hints.clear(),
    remember(
      input: ReadContext,
      root: string,
      state: ProfileState,
      grants: readonly RowAssets[],
      selection: ReturnType<NonNullable<ClientModuleRegistryOptions['composition']>>,
      visibleRows: ReadonlySet<string>,
      observed: {
        runtime: string
        epoch: number | undefined
        presentation?: PresentationObservation | undefined
        additive?: Extract<AdditiveUiObservation, { kind: 'available' }> | undefined
        additiveBackend?: AdditiveBackendProof
        actual: ReadonlyMap<string, PackageActivationObservation | undefined>
        sources: readonly SourceTreeProof[]
      },
    ) {
      if (input.archive || input.sessionId !== undefined) return
      const paths = new Map<string, PublishedSelection>()
      const otherPaths = new Set<string>()
      const snapshots = new Map<string, Map<string, VerifiedAsset>>()
      for (const { packageId, revision, additiveBindingDigest, files, rowId, admission, purpose } of grants) {
        if (state.packages[packageId]?.current !== revision) continue
        let expected = snapshots.get(packageId)
        if (!expected) {
          expected = new Map()
          snapshots.set(packageId, expected)
        }
        const authority = assetAuthority(admission)
        const approvals =
          admission.kind === 'native' && admission.source === 'approved-presentation'
            ? admission.grants.map(admissionDigest)
            : admission.kind === 'native' && admission.source === 'approved-additive'
              ? [admissionDigest(admission.grant)]
              : undefined
        for (const file of files) {
          expected.set(file.path, file)
          if (purpose !== 'document' || !visibleRows.has(rowId)) continue
          const path = assetRoute(packageId, revision, file.path, additiveBindingDigest)
          if (authority && approvals) {
            const prior = paths.get(path)
            paths.set(path, {
              root,
              asset: { file, packageId, revision },
              kind: authority,
              approvals: prior ? [...prior.approvals, ...approvals] : approvals,
            })
          } else otherPaths.add(path)
        }
      }
      for (const path of otherPaths) paths.delete(path)
      if (!paths.size) return
      let expiresAt = Infinity
      for (const { retained } of Object.values(state.packages))
        for (const entry of retained)
          if (entry.expiresAt !== undefined) expiresAt = Math.min(expiresAt, Date.parse(entry.expiresAt))
      hints.set(input.profile, {
        root,
        profileDirectory: input.profileDirectory,
        inventory: inventoryIdentity(input.inventory),
        composition: compositionIdentity(selection),
        runtime: observed.runtime,
        epoch: observed.epoch,
        ...(observed.additiveBackend ? { additiveBackend: observed.additiveBackend } : {}),
        authorities: {
          ...(observed.presentation
            ? { 'approved-presentation': presentationIdentity(observed.presentation) }
            : {}),
          ...(observed.additive ? { 'approved-additive': additiveIdentity(observed.additive) } : {}),
        },
        actual: observed.actual,
        stateDigest: admissionDigest(state),
        expiresAt,
        snapshots,
        sources: observed.sources,
        paths,
      })
    },
    async batch(input: ReadInput, reads: readonly PendingRead[]) {
      const { profile, presentation, additive } = input
      const hint = hints.get(profile)
      const first = reads[0]
      const authority = first && hint?.paths.get(first.input.path)?.kind
      if (
        !hint ||
        !authority ||
        (authority === 'approved-presentation' ? !presentation : !additive) ||
        input.archive ||
        input.sessionId !== undefined ||
        input.profileDirectory !== hint.profileDirectory ||
        reads.some(
          ({ input }) => input.purpose !== 'document' || hint.paths.get(input.path)?.kind !== authority,
        )
      )
        return
      const requested = new Set<string>()
      try {
        if (
          now() >= hint.expiresAt ||
          composition(profile) !== hint.composition ||
          !sameRuntime(hint, profile) ||
          options.snapshotDirectory(profile, input.profileDirectory) !== hint.root ||
          inventoryIdentity(input.inventory) !== hint.inventory
        )
          return
        const state = await checkState(hint.root, profile, hint.stateDigest)
        if (!state || (await pruneUntracked(hint.root, state, 'detect'))) return
        // Verify what this batch serves: the snapshots and published sources of the packages its paths
        // name. Other packages are verified when they are read or reconciled, so a lone read costs the
        // packages it touches rather than every installed one.
        for (const { input: read } of reads) {
          const selected = hint.paths.get(read.path)
          if (selected) requested.add(selected.asset.packageId)
        }
        for (const packageId of requested) {
          const tracked = state.packages[packageId]
          if (!tracked?.current) return
          const { current, retained } = tracked
          const snapshot = await verifySnapshot(hint.root, packageId, current)
          if (!snapshot) return
          const expected = hint.snapshots.get(packageId)
          if (expected) {
            const records = new Map(snapshot.manifest.files.map((file) => [file.path, file]))
            for (const [path, file] of expected) if (!sameAsset(records.get(path), file)) return
          }
          for (const { revision } of retained)
            if (!(await verifySnapshot(hint.root, packageId, revision))) return
        }
        // An ordinary inventory refresh can reuse tree digests. This pass must reopen each source file.
        if (!(await verifyPublishedSources(hint.sources.filter(({ packageId }) => requested.has(packageId)))))
          return
      } catch {
        return
      }
      let failure: PublishedReadFailure | undefined
      return {
        select: (read: ReadInput) => hint.paths.get(read.path),
        failure: () => failure,
        checkCurrent: async (): Promise<ObservationStatus> => {
          try {
            const fresh = await input.refreshInventory('asset-delivery')
            if (inventoryIdentity(fresh) !== hint.inventory) return refuse()
            const current = await observe(fresh)
            if (!current) return refuse()
            let sameActual = true
            for (const [id, prior] of hint.actual) {
              if (authority === 'approved-additive' && !requested.has(id)) continue
              if (!sameActivation(await input.actual(id), prior)) sameActual = false
            }
            const state = await readState(hint.root, profile)
            if (authority === 'approved-additive' && options.activeProfileBackendRows) {
              const proof = hint.additiveBackend
              if (
                !proof ||
                !sameBackendRows(proof.rows, await options.activeProfileBackendRows(profile, proof.digest))
              )
                return refuse()
            }
            if (!state || !(await current.current()) || !sameRuntime(hint, profile)) return refuse()
            if (
              sameActual &&
              current.identity === hint.authorities[authority] &&
              admissionDigest(state) === hint.stateDigest &&
              composition(profile) === hint.composition
            )
              return { [authority]: 'current' }
            const grants = new Set(current.grants.map(admissionDigest))
            const paths = new Set<string>()
            for (const {
              input: { path },
            } of reads)
              if (hint.paths.get(path)?.approvals.some((approval) => grants.has(approval))) paths.add(path)
            if (paths.size) failure = { kind: 'reselect', inventory: fresh, paths }
          } catch {
            return refuse()
          }
          return refuse()
        },
      }
      async function observe(fresh: InstalledInventory) {
        if (authority === 'approved-presentation' && presentation) {
          const current = await presentation(fresh)
          return {
            identity: presentationIdentity(current),
            grants: current.grants,
            current: () => current.current(),
          }
        }
        if (authority === 'approved-additive' && additive) {
          const current = await additive(fresh)
          if (current.kind === 'available' && current.profile === profile)
            return {
              identity: additiveIdentity(current),
              grants: current.approvals,
              current: () => current.current(),
            }
        }
      }
      function refuse(): ObservationStatus {
        failure ??= { kind: 'terminal' }
        hints.delete(profile)
        return 'runtime-changed'
      }
    },
  }
}
