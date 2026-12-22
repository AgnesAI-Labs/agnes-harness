import { homeNavigation, revokeContributionOwner, updateContributionAvailability } from '@agnes/web-client'
import {
  normalizeRuntimeError,
  type PluginRuntimeError,
  type PluginRuntimePhase,
  type RuntimeErrorStage,
  RuntimeStatusStore,
} from '@agnes/web-foundation/client-modules/runtime-status'
import { backendResourceUrl } from '../remote-frontend.js'
import { rowKey } from './reconcile/catalog.js'
import type {
  ClientModuleLifecycleStep,
  ClientReconciler,
  ClientRoster,
  PackageState,
  ReadyClientModule,
  ReconcilerOptions,
} from './reconcile/contracts.js'
import { createReconcileLifecycle } from './reconcile/lifecycle.js'
import { createRosterNavigation } from './reconcile/navigation.js'
import { activationPlan, isRealBrowser, isSidebarModule, orderedModules } from './reconcile/priority.js'
import { validDocumentAdmission } from './reconcile/roster.js'
import { prepareDocumentStyles } from './reconcile/styles.js'

const DEFAULT_TIMEOUTS = { import: 15_000, styles: 15_000, apply: 15_000, dispose: 5_000 }
const AUTHORITY_RETRY_DELAYS = [1000, 2000, 5000]
type ReloadHint = { packageId: string; revision: string }
type ReloadPlan = {
  hints: ReadonlyMap<string, ReloadHint>
  deferred: Set<ReadyClientModule>
  work: Map<ReadyClientModule, Promise<void>>
}

/** Reuse immutable module URLs across roster rebinding; only explicit code changes bust ESM. */
export function createModuleImportUrls() {
  const versions = new Map<string, number>()
  let generation = 0
  return {
    resolve(url: string): string {
      const version = versions.get(url)
      if (version === undefined) return url
      const separator = url.includes('?') ? '&' : '?'
      return `${url}${separator}agnes_hmr=${version}`
    },
    invalidate(url: string): void {
      versions.set(url, ++generation)
    },
  }
}

export function createReconciler(options: ReconcilerOptions): ClientReconciler {
  const { ctx, source, locale } = options
  const removeRegistrations =
    options.removeOwner ??
    ((packageId: string) => {
      const registry = (ctx as unknown as { slots?: { removeOwner(owner: string): void } }).slots
      registry?.removeOwner(packageId)
    })
  const removeOwner = (owner: string) => {
    revokeContributionOwner(owner)
    removeRegistrations(owner)
  }
  const importUrls = createModuleImportUrls()
  const importer =
    options.importer ??
    ((url: string) => {
      // A repeated session binding may use the same reviewed code. Explicit hot reload and
      // same-URL revisions advance the query token; normal rebinding reuses the ESM namespace.
      return import(/* @vite-ignore */ backendResourceUrl(importUrls.resolve(url)))
    })
  const prepareStyles = options.prepareStyles ?? prepareDocumentStyles
  const moduleCache = options.moduleCache ?? { delete: () => undefined }
  const timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts }
  const packages = new Map<string, PackageState>()
  const statuses = new RuntimeStatusStore()
  const navigation = createRosterNavigation(locale)
  let generation = 0
  let disposed = false
  const startedExceptions = new Map<string, ReadyClientModule>()
  const startedAdditive = new Map<string, ReadyClientModule>()
  const retiredAdditive = new Set<string>()
  let additiveReloadNotice = false
  let reloadRequired = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryIdentity: string | undefined
  let presentationRetryAttempt = 0
  let additiveRetryAttempt = 0
  const pendingReloads = new Map<string, ReloadHint>()
  let blockedPackages = new Set<string>()
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(retryTimer)
    pendingReloads.clear()
    generation++
    latestRead?.replace()
    for (const state of packages.values()) state.attempt?.abort()
    navigation.retain(new Set())
  })

  async function lifecycle(step: ClientModuleLifecycleStep, packageId: string): Promise<void> {
    await options.onLifecycleStep?.(step, packageId)
  }

  function stateOf(packageId: string): PackageState {
    let state = packages.get(packageId)
    if (!state) {
      state = {
        packageId,
        revision: undefined,
        phase: 'idle',
        epoch: 0,
        target: undefined,
        active: undefined,
        ownerRowId: undefined,
        fiber: undefined,
        styles: undefined,
        retainsMountedDuringAttempt: false,
        attempt: undefined,
        draining: undefined,
        rosterPresent: false,
        cleanup: { fiber: undefined, styles: undefined },
        cleanupPending: false,
        cleanupQueued: false,
        failure: undefined,
        chain: Promise.resolve(),
      }
      packages.set(packageId, state)
    }
    return state
  }

  function setPhase(
    rowId: string,
    state: PackageState,
    phase: PluginRuntimePhase,
    failure?: PluginRuntimeError,
  ): void {
    if (phase === 'active') navigation.remove(rowId)
    state.phase = phase
    state.failure = failure
    statuses.set(
      {
        packageId: state.packageId,
        revision: state.revision,
        phase,
        ...(failure === undefined ? {} : { error: failure }),
      },
      rowId,
    )
  }

  function fail(rowId: string, state: PackageState, stage: RuntimeErrorStage): void {
    navigation.remove(rowId)
    revokeContributionOwner(registrationOwner(rowId, state))
    if (startedAdditive.has(rowId) && state.target?.documentAdmission.kind === 'approved-additive') {
      stopVisibleStyles(state)
      retiredAdditive.add(rowId)
      source.reloadRequired?.('mount-failed')
    }
    setPhase(rowId, state, 'failed', {
      ...normalizeRuntimeError(stage, undefined, (key) => locale?.t(key) ?? key),
      ...(state.target?.presentationRoles ? { roles: [...state.target.presentationRoles] } : {}),
    })
  }

  function registrationOwner(rowId: string, state: PackageState): string {
    return state.ownerRowId ?? rowId
  }

  const registry = (
    ctx as unknown as {
      slots?: {
        spec?: (name: string) => unknown
        onEntryError?: (
          listener: (
            name: string,
            entry: { owner?: string },
            error: unknown,
            info: { abdicated: boolean },
          ) => void,
        ) => () => void
      }
    }
  ).slots
  registry?.onEntryError?.((_name, entry) => {
    if (!entry.owner) return
    const state = packages.get(entry.owner)
    if (state?.phase !== 'active') return
    fail(entry.owner, state, 'render')
  })
  const { applyTarget, disposeCleanup } = createReconcileLifecycle({
    identity: () => source.identity?.(),
    beginImport(rowId, target) {
      if (target.documentAdmission.kind === 'approved-presentation') startedExceptions.set(rowId, target)
      if (target.documentAdmission.kind === 'approved-additive') startedAdditive.set(rowId, target)
    },
    ctx,
    registry,
    timeouts,
    importer,
    prepareStyles,
    moduleCache,
    removeOwner,
    registrationOwner,
    lifecycle,
    fail,
    setPhase,
  })

  function migrateRosterAliases(
    rawAliases: Readonly<Record<string, string>> | undefined,
    wanted: Map<string, ReadyClientModule>,
  ): Set<string> {
    const isWebRowId = (value: string): boolean =>
      value.startsWith('web:') && value.length >= 5 && value.length <= 256 && !value.includes('\0')
    const blocked = new Set<string>()
    const raw = new Map(Object.entries(rawAliases ?? {}))
    const resolved = new Map<string, string>()
    const resolving = new Set<string>()
    const resolve = (source: string): string | undefined => {
      const cached = resolved.get(source)
      if (cached !== undefined) return cached
      if (resolving.has(source)) return undefined
      resolving.add(source)
      const target = raw.get(source)
      const value = target === undefined ? source : resolve(target)
      resolving.delete(source)
      if (value !== undefined) resolved.set(source, value)
      return value
    }
    const sourcesByTarget = new Map<string, string[]>()
    for (const [oldRowId, rawTarget] of raw) {
      if (!isWebRowId(oldRowId) || !isWebRowId(rawTarget) || oldRowId === rawTarget) {
        if (wanted.has(rawTarget)) blocked.add(rawTarget)
        continue
      }
      const target = resolve(oldRowId)
      if (target === undefined) {
        blocked.add(oldRowId)
        if (wanted.has(rawTarget)) blocked.add(rawTarget)
        continue
      }
      if (!wanted.has(target)) continue
      const sources = sourcesByTarget.get(target) ?? []
      sources.push(oldRowId)
      sourcesByTarget.set(target, sources)
    }
    for (const [target, sources] of sourcesByTarget) {
      const liveSources = sources.filter(
        (source) =>
          packages.has(source) ||
          wanted.has(source) ||
          (source.startsWith('web:') && packages.has(source.slice('web:'.length))),
      )
      if (liveSources.length > 1) {
        blocked.add(target)
        for (const source of liveSources) blocked.add(source)
      }
    }
    for (const oldRowId of raw.keys()) {
      const target = resolve(oldRowId)
      if (target === undefined || !wanted.has(target) || blocked.has(oldRowId) || blocked.has(target))
        continue
      if (wanted.has(oldRowId)) {
        blocked.add(oldRowId)
        blocked.add(target)
        continue
      }
      const lifecycleSource = packages.has(oldRowId)
        ? oldRowId
        : oldRowId.startsWith('web:') && packages.has(oldRowId.slice('web:'.length))
          ? oldRowId.slice('web:'.length)
          : oldRowId
      const state = packages.get(lifecycleSource)
      if (state === undefined) continue
      if (packages.has(target)) {
        blocked.add(lifecycleSource)
        blocked.add(target)
        continue
      }
      packages.delete(lifecycleSource)
      packages.set(target, state)
      state.ownerRowId ??= lifecycleSource
      const rewrite = (module: ReadyClientModule | undefined): ReadyClientModule | undefined =>
        module === undefined ? undefined : { ...module, rowId: target }
      state.target = rewrite(state.target)
      state.active = rewrite(state.active)
      statuses.delete(lifecycleSource)
    }
    return blocked
  }

  function stopVisibleStyles(state: PackageState): void {
    state.retainsMountedDuringAttempt = false
    state.attempt?.abort()
    try {
      state.styles?.dispose()
      state.styles = undefined
    } catch {
      console.warn('[client-modules] retired stylesheet disposal failed')
    }
  }

  function selectRoster(roster: ClientRoster): ClientRoster {
    const modules = roster.modules.filter((mod) =>
      validDocumentAdmission(mod.documentAdmission, mod.contentDigest),
    )
    if (roster.presentationUnavailable !== 'roster' && !reloadRequired && startedExceptions.size) {
      const byRow = new Map(modules.map((mod) => [rowKey(mod), mod]))
      reloadRequired = [...startedExceptions].some(([rowId, previous]) => {
        const next = byRow.get(rowId)
        return (
          next?.documentAdmission.kind !== 'approved-presentation' ||
          next.documentAdmission.bindingDigest !== previous.documentAdmission.bindingDigest ||
          next.contentDigest !== previous.contentDigest ||
          next.binding?.activationId !== previous.binding?.activationId ||
          next.revision !== previous.revision ||
          next.entryUrl !== previous.entryUrl
        )
      })
      if (reloadRequired) source.reloadRequired?.()
    }
    if (!roster.additiveUnavailable && startedAdditive.size) {
      const byRow = new Map(modules.map((mod) => [rowKey(mod), mod]))
      for (const [rowId, previous] of startedAdditive) {
        if (retiredAdditive.has(rowId)) continue
        const next = byRow.get(rowId)
        if (
          next?.documentAdmission.kind !== 'approved-additive' ||
          previous.documentAdmission.kind !== 'approved-additive' ||
          next.documentAdmission.bindingDigest !== previous.documentAdmission.bindingDigest ||
          next.documentAdmission.approvedAt !== previous.documentAdmission.approvedAt ||
          next.contentDigest !== previous.contentDigest ||
          next.clientId !== previous.clientId ||
          next.binding?.activationId !== previous.binding?.activationId ||
          next.binding?.profileId !== previous.binding?.profileId ||
          next.revision !== previous.revision ||
          next.entryUrl !== previous.entryUrl ||
          JSON.stringify(next.styleUrls) !== JSON.stringify(previous.styleUrls) ||
          JSON.stringify(next.homeEntries) !== JSON.stringify(previous.homeEntries)
        ) {
          retiredAdditive.add(rowId)
          additiveReloadNotice = true
        }
      }
    }
    const selected = modules.filter((mod) => {
      if (retiredAdditive.has(rowKey(mod))) return false
      switch (mod.documentAdmission.kind) {
        case 'release':
          return true
        case 'approved-additive':
          return !roster.additiveUnavailable
        case 'approved-presentation':
          return !reloadRequired && !roster.presentationUnavailable
        default:
          return false
      }
    })
    if (!reloadRequired && !roster.presentationUnavailable) return { ...roster, modules: selected }
    const { application: _application, ...facts } = roster
    return { ...facts, modules: selected }
  }

  function projectBlockedStatuses(roster: ClientRoster): void {
    const blocked = new Set<string>()
    for (const status of roster.statuses) {
      if (status.state !== 'blocked' || status.reason !== 'native-ui-not-admitted') continue
      if (blocked.has(status.packageId)) continue
      blocked.add(status.packageId)
      const key = `admission:${status.packageId}`
      statuses.set(
        {
          packageId: status.packageId,
          revision: status.installedRevision,
          phase: 'idle',
          reason: 'native-ui-not-admitted',
        },
        key,
      )
    }
    for (const packageId of blockedPackages)
      if (!blocked.has(packageId)) statuses.delete(`admission:${packageId}`)
    blockedPackages = blocked
  }

  /**
   * Decide what each package should be doing and hand the work to that package's own queue. This
   * returns as soon as the work is enqueued: planning never awaits an import, a stylesheet fetch,
   * an apply or a teardown, so one slow module cannot delay another module's change.
   */
  function plan(roster: ClientRoster, reloads?: ReloadPlan, additiveOnly = false): Promise<void>[] {
    const wanted = new Map(roster.modules.map((mod) => [rowKey(mod), mod]))
    const aliases = new Map(Object.entries(roster.rowAliases ?? {}))
    const additiveAliases = new Set<string>()
    for (const [oldId, newId] of aliases) {
      if (wanted.get(newId)?.documentAdmission.kind === 'approved-additive') additiveAliases.add(newId)
      if (wanted.get(oldId)?.documentAdmission.kind === 'approved-additive') additiveAliases.add(oldId)
      if (additiveAliases.has(newId) || additiveAliases.has(oldId) || startedAdditive.has(oldId))
        aliases.delete(oldId)
    }
    const blockedRows = migrateRosterAliases(Object.fromEntries(aliases), wanted)
    for (const id of additiveAliases) blockedRows.add(id)
    // A generation rebuild can withdraw executable rows before their replacement is ready.
    // Keep only their host-owned declarations; old module authority is still revoked below.
    const transitioning = new Set(
      roster.statuses
        .filter(
          (status) =>
            status.state === 'pending-activation' ||
            (status.state === 'blocked' && status.reason === 'backend-revision-unavailable'),
        )
        .map((status) => status.packageId),
    )
    const suspended = new Set(
      [...packages]
        .filter(
          ([id, state]) => !wanted.has(id) && !blockedRows.has(id) && transitioning.has(state.packageId),
        )
        .map(([id]) => id),
    )
    if (!additiveOnly)
      navigation.retain(new Set([...wanted.keys(), ...suspended].filter((id) => !blockedRows.has(id))))
    const waits: Promise<void>[] = []
    // Packages removed from the roster: dispose, cascading registration removal; keep the module record resident.
    for (const [rowId, state] of packages) {
      if (additiveOnly && (state.active ?? state.target)?.documentAdmission.kind !== 'approved-additive')
        continue
      if (
        (!wanted.has(rowId) || blockedRows.has(rowId)) &&
        (state.rosterPresent || state.cleanupPending) &&
        !state.cleanupQueued
      ) {
        state.rosterPresent = false
        const removalEpoch = ++state.epoch
        const preserveFailure = retiredAdditive.has(rowId) && state.phase === 'failed'
        const previous = state.active ?? state.target
        const declaration =
          previous?.documentAdmission.kind !== 'approved-additive' && previous
            ? navigation.describe(previous)
            : undefined
        state.target = undefined
        stopVisibleStyles(state)
        state.cleanup = {
          fiber: state.cleanup.fiber ?? state.fiber,
          styles: state.cleanup.styles ?? state.styles,
        }
        state.cleanupPending = Boolean(state.cleanup.fiber || state.cleanup.styles)
        state.fiber = undefined
        state.styles = undefined
        state.active = undefined
        if (!preserveFailure) setPhase(rowId, state, 'stopping')
        // Revoke immediately. The disposer below may be slow or reject, and neither case may
        // leave a stale module registration rendering in the page.
        try {
          const ownerRowId = registrationOwner(rowId, state)
          removeOwner(ownerRowId)
          if (declaration && suspended.has(rowId)) navigation.prepare(rowId, declaration, () => {})
        } catch {
          console.warn('[client-modules] 名册撤回时回收模块注册项失败')
        }
        if (!state.cleanupPending) {
          if (!preserveFailure) setPhase(rowId, state, 'idle')
          continue
        }
        state.cleanupQueued = true
        state.chain = state.chain.then(async () => {
          state.cleanupQueued = false
          const cleaned = await disposeCleanup(rowId, state)
          if (state.epoch !== removalEpoch) return
          if (preserveFailure) return
          if (cleaned)
            blockedRows.has(rowId) ? fail(rowId, state, 'row-alias') : setPhase(rowId, state, 'idle')
          else fail(rowId, state, 'dispose')
        })
        waits.push(state.chain)
      }
    }
    for (const rowId of blockedRows) {
      if (packages.has(rowId)) continue
      const state = stateOf(rowId)
      state.rosterPresent = false
      fail(rowId, state, 'row-alias')
    }
    if (!reloads) return waits
    let previousAdditive: Promise<void> | undefined
    const prioritizeNav = isRealBrowser()
    const entries = orderedModules(wanted, prioritizeNav)
    const homeEntryWaits: Promise<void>[] = []
    const navWaits: Promise<void>[] = []
    for (const [rowId, mod] of entries) {
      const isAdditive = mod.documentAdmission.kind === 'approved-additive'
      if (blockedRows.has(rowId)) continue
      const state = stateOf(rowId)
      state.rosterPresent = true
      const unchanged =
        state.active?.revision === mod.revision &&
        state.active.entryUrl === mod.entryUrl &&
        state.active.contentDigest === mod.contentDigest &&
        state.active.documentAdmission.bindingDigest === mod.documentAdmission.bindingDigest &&
        state.active.documentAdmission.kind === mod.documentAdmission.kind &&
        JSON.stringify(state.active.binding) === JSON.stringify(mod.binding) &&
        JSON.stringify(state.active.presentationRoleBindings) ===
          JSON.stringify(mod.presentationRoleBindings) &&
        state.phase === 'active'
      const reload = reloads.hints.get(mod.packageId)
      const forced =
        mod.documentAdmission.kind === 'release' &&
        reload?.packageId === mod.packageId &&
        reload.revision === mod.revision
      if (!forced && unchanged) continue
      const previous = [state.active, state.target].find((item) => item?.entryUrl === mod.entryUrl)
      if (
        forced ||
        (previous?.entryUrl === mod.entryUrl &&
          (previous.revision !== mod.revision || previous.contentDigest !== mod.contentDigest))
      )
        importUrls.invalidate(mod.entryUrl)
      const declaration = isAdditive ? undefined : navigation.describe(mod)
      if (
        mod.binding &&
        state.active?.binding &&
        JSON.stringify(mod.binding) !== JSON.stringify(state.active.binding)
      ) {
        if (
          mod.binding.owner !== state.active.binding.owner ||
          (mod.binding.activationId !== state.active.binding.activationId &&
            mod.binding.lifetime === 'profile')
        )
          revokeContributionOwner(registrationOwner(rowId, state))
        else updateContributionAvailability(registrationOwner(rowId, state), mod.binding)
      }
      try {
        if (!unchanged) {
          stopVisibleStyles(state)
          if (state.active) removeOwner(registrationOwner(rowId, state))
        }
        if (
          declaration &&
          state.phase !== 'failed' &&
          navigation.prepare(
            rowId,
            declaration,
            () => {
              void runDiff()
            },
            Boolean(state.active),
          )
        ) {
          reloads.deferred.add(mod)
          continue
        }
      } catch {
        fail(rowId, state, 'apply')
        continue
      }
      // Exact same-authority HMR can keep the mounted release until replacement is ready.
      state.retainsMountedDuringAttempt = unchanged
      const { gates, deferOffscreen } = activationPlan(mod, forced, prioritizeNav, homeEntryWaits, navWaits)
      // Start code/style preparation independently, but assign global registration seats in order.
      if (isAdditive) previousAdditive ??= Promise.allSettled(waits).then(() => {})
      const applied = applyTarget(rowId, state, mod, gates, isAdditive ? previousAdditive : undefined)
      if (isAdditive) previousAdditive = Promise.allSettled([previousAdditive, applied]).then(() => {})
      if (forced) reloads.work.set(mod, applied)
      // Additive registration already waits for the release modules. Never feed it back into their gates.
      if (prioritizeNav && !isAdditive) {
        if (mod.homeEntries?.length) homeEntryWaits.push(applied)
        else if (isSidebarModule(mod)) navWaits.push(applied)
      }
      if (!deferOffscreen) waits.push(applied)
      else void applied.catch(() => undefined)
    }
    return waits
  }

  // Queries may overlap; only the newest request in the same selection may commit. Planning
  // is ordered, while each module keeps its independent lifecycle/loading queue.
  let planning: Promise<void> = Promise.resolve()
  let latestRead:
    | {
        identity: string | undefined
        request: number
        pending: boolean
        work: Promise<void>
        replaced: Promise<void>
        replace(): void
      }
    | undefined

  async function awaitLatest(read: NonNullable<typeof latestRead>): Promise<void> {
    for (;;) {
      try {
        await Promise.race([read.work, read.replaced])
      } catch (error) {
        if (!disposed && latestRead === read && read.request === generation) throw error
      }
      if (disposed) return
      if (latestRead === read) {
        // The caller of an abandoned selection uses its own binding guard. It need not start
        // an authority read for the next selection merely to finish cleanup of this one.
        if (read.identity !== source.identity?.() || read.request === generation) return
        // A push may revoke a read before its coalesced replacement starts. Do not report ready.
        await read.replaced
        if (disposed) return
      }
      if (latestRead) read = latestRead
    }
  }
  function commitRoster(
    request: number,
    identity: string | undefined,
    raw: ClientRoster | undefined,
  ): Promise<Promise<void>[]> {
    const commit = planning.then(() => {
      if (request !== generation || identity !== source.identity?.()) return []
      const roster = selectRoster(
        raw ?? {
          revision: '',
          // An unreadable grant is not a withdrawal. Suspend exceptions and pending targets,
          // retaining their imported identities for verification when authority can be read again.
          presentationUnavailable: 'roster',
          additiveUnavailable: 'unavailable',
          modules: [...packages.values()].flatMap(({ active, phase }) =>
            phase === 'active' && active?.documentAdmission.kind === 'release' ? [active] : [],
          ),
          statuses: [],
        },
      )
      const reloads: ReloadPlan = { hints: new Map(pendingReloads), deferred: new Set(), work: new Map() }
      const waits = plan(roster, raw ? reloads : undefined)
      if (additiveReloadNotice) {
        additiveReloadNotice = false
        const page = homeNavigation.getSnapshot()
        if (page) {
          for (const rowId of retiredAdditive) {
            const row = startedAdditive.get(rowId)
            if (
              row &&
              (!page.pageRef || page.pageRef === `${row.packageId}#${page.id}`) &&
              row.homeEntries?.some(({ id }) => id === page.id)
            ) {
              homeNavigation.close()
              break
            }
          }
        }
        source.reloadRequired?.()
      }
      source.commit?.(roster)
      projectBlockedStatuses(roster)
      retryAuthorityRead(request, identity, raw)
      return raw && reloads.hints.size ? [...waits, settleReloads(request, identity, roster, reloads)] : waits
    })
    planning = commit.then(
      () => undefined,
      () => undefined,
    )
    return commit
  }

  async function settleReloads(
    request: number,
    identity: string | undefined,
    roster: ClientRoster,
    reloads: ReloadPlan,
  ): Promise<void> {
    await Promise.all(
      [...reloads.hints].map(async ([packageId, hint]) => {
        const targets = roster.modules.filter(
          (mod) =>
            mod.packageId === packageId &&
            mod.revision === hint.revision &&
            mod.documentAdmission.kind === 'release',
        )
        // A slow unrelated module must not keep an already completed reload pending.
        await Promise.allSettled(targets.flatMap((mod) => reloads.work.get(mod) ?? []))
        if (
          request !== generation ||
          identity !== source.identity?.() ||
          pendingReloads.get(packageId) !== hint
        )
          return
        const transitioning = roster.statuses.some(
          (status) =>
            status.packageId === packageId &&
            (status.state === 'pending-activation' ||
              (status.state === 'blocked' && status.reason === 'backend-revision-unavailable')),
        )
        // Cancellation is not completion. Keep a consumed hint across authority reads until
        // every matching row mounts, or a fresh roster conclusively retires its target.
        // An unopened lazy page already has its import URL invalidated; no mount is due yet.
        const settled = targets.length
          ? targets.every((mod) => {
              const state = packages.get(rowKey(mod))
              return reloads.deferred.has(mod) || (state?.phase === 'active' && state.active === mod)
            })
          : !roster.presentationUnavailable && !transitioning
        if (settled) pendingReloads.delete(packageId)
      }),
    )
  }

  function retryAuthorityRead(
    request: number,
    identity: string | undefined,
    roster: ClientRoster | undefined,
  ): void {
    const presentationUnavailable = !roster || roster.presentationUnavailable !== undefined
    const additiveUnavailable = !roster || roster.additiveUnavailable === 'unavailable'
    if (!presentationUnavailable) presentationRetryAttempt = 0
    if (!additiveUnavailable) additiveRetryAttempt = 0
    if (source.available?.() !== true) return
    const presentationDelay = presentationUnavailable
      ? AUTHORITY_RETRY_DELAYS[presentationRetryAttempt]
      : undefined
    const additiveDelay = additiveUnavailable ? AUTHORITY_RETRY_DELAYS[additiveRetryAttempt] : undefined
    // One read checks both authorities. Keep the legacy cadence when both need a retry.
    const delay = presentationDelay ?? additiveDelay
    if (delay === undefined) return
    if (presentationDelay !== undefined) presentationRetryAttempt++
    if (additiveDelay !== undefined) additiveRetryAttempt++
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (disposed || request !== generation || identity !== source.identity?.() || !source.available?.())
        return
      void runDiff().catch(() => console.warn('[client-modules] authority retry failed'))
    }, delay)
  }

  function retirePending(): number {
    const request = ++generation
    // No queued import, stylesheet preparation or activation may use authority that is being reread.
    for (const [rowId, state] of packages) {
      if (state.phase !== 'loading') continue
      state.epoch++
      state.target = undefined
      state.attempt?.abort()
      try {
        if (!state.active) removeOwner(registrationOwner(rowId, state))
      } catch {
        console.warn('[client-modules] pending module revocation failed')
      }
      const mounted = state.retainsMountedDuringAttempt
      state.retainsMountedDuringAttempt = false
      setPhase(rowId, state, mounted ? 'active' : 'idle')
    }
    return request
  }

  function runDiff(reload?: ReloadHint, join = false): Promise<void> {
    if (disposed) return Promise.resolve()
    const identity = source.identity?.()
    if (identity !== retryIdentity) {
      retryIdentity = identity
      presentationRetryAttempt = 0
      additiveRetryAttempt = 0
      pendingReloads.clear()
    }
    if (reload) pendingReloads.set(reload.packageId, reload)
    // Readiness callers may share the same in-flight authority read. Invalidation and reload
    // always retire pending work and reread; they must not reuse a possibly revoked grant.
    if (
      join &&
      identity !== undefined &&
      latestRead?.pending &&
      latestRead.identity === identity &&
      latestRead.request === generation
    )
      return awaitLatest(latestRead)
    clearTimeout(retryTimer)
    retryTimer = undefined
    const request = retirePending()
    const planned = Promise.resolve()
      .then(() => source.list())
      .then(
        (roster) => commitRoster(request, identity, roster),
        () => commitRoster(request, identity, undefined),
      )
    const work = planned.then(async (waits) => {
      await Promise.allSettled(waits)
    })
    let replace = () => {}
    const replaced = new Promise<void>((resolve) => {
      replace = resolve
    })
    const read = { identity, request, pending: true, work, replaced, replace }
    const previous = latestRead
    latestRead = read
    previous?.replace()
    void work.then(
      () => {
        read.pending = false
      },
      () => {
        read.pending = false
      },
    )
    return awaitLatest(read)
  }

  return {
    retirePending,
    suspendAdditive() {
      retirePending()
      void Promise.allSettled(plan({ revision: '', statuses: [], modules: [] }, undefined, true))
    },
    reconcileNow: () => runDiff(undefined, true),
    invalidate: () => runDiff(),
    reload: (packageId, revision) => runDiff({ packageId, revision }),
    snapshot() {
      return statuses.snapshot()
    },
    subscribe: (listener) => statuses.subscribe(listener),
  }
}

export type { ClientContext } from '@agnes/web-client'
export type {
  ClientModuleCache,
  ClientModuleConfig,
  ClientModuleLifecycleStep,
  ClientModuleStatus,
  ClientReconciler,
  ClientRoster,
  ClientStylePreparer,
  ModuleImporter,
  PreparedClientStyles,
  ReadyClientModule,
  ReconcilerOptions,
  RosterSource,
} from './reconcile/contracts.js'
