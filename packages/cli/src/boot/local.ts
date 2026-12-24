import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  createLocalEndpoint,
  createPrompterBridge,
  createSessionAdmissionPort,
  LOCAL_IDENTITY,
  SessionPrincipalOwnershipIndex,
  SessionWorkspaceIndex,
  WorkspaceBindingIndex,
  WorkspaceCatalog,
  WorkspaceIndex,
} from '@agnes/daemon/local'
import {
  type ConfigurationService,
  cacheDir,
  composeProductionRequestMedia,
  compositionPreset,
  compositionSurfaceAllowed,
  createConfigurationService,
  createHost,
  createJitiPackageLoader,
  createLoader,
  createLocalArtifactReadStore,
  createPlatform,
  createSqliteStorage,
  DEFAULT_COMPUTER_USE,
  dataDir,
  type ExtensionIsolationOptions,
  type Host,
  HostError,
  type HostOptions,
  type LockState,
  type PackageLoader,
  type ProfileInputs,
  type Prompter,
  packageDirs,
  type ResolvedProfile,
  readLock,
  resolveComposition,
  resolveProfile,
  resolveWorkspaceDirectory,
  type SqliteStorage,
  verifyLockIntegrity,
} from '@agnes/host'
import {
  createPackageManager,
  isRuntimePackageEligible,
  localPluginRoots,
  runtimePluginSnapshotsFromInventory,
  snapshotPolicy,
} from '@agnes/package-manager'
import { jcs } from '@agnes/protocol'
import { createSkillCandidateRegistry, createSkillCordisService } from '@agnes/resource-control-runtime'
import { createClient, memoryJournal } from '@agnes/sdk'
import { packagedPackages } from '../../launch/packaged-host.js'
import { resolveLaunchResources } from '../../launch/resources.js'
import { BootError } from '../errors.js'
import { runtimeBuildInfo } from '../runtime-update/build-info.js'
import { resolveLocale } from '../tui/locale.js'
import type { BootDeps, Booted, ParsedArgs } from '../types.js'
import { profileNameFrom, readProfileInputs, resolveHome } from './inputs.js'
import { createLocalSkills } from './local-skills.js'
import { readScreenshotBytes, requestMediaOriginIsValid } from './screenshot-read.js'

/** Defined by the normal packaged local build; absent in source and SEA development runs. */
declare const AGNES_PACKAGED_BUILTINS: boolean | undefined

function packagedRuntime(): boolean {
  return typeof AGNES_PACKAGED_BUILTINS !== 'undefined' && AGNES_PACKAGED_BUILTINS === true
}

/** The installed root of this package, which is what host resolves builtin package entries against. */
export function hostRootFrom(): string {
  if (process.getBuiltinModule('node:sea').isSea()) return dirname(process.execPath)
  if (packagedRuntime()) return dirname(fileURLToPath(import.meta.url))
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..')
}

export type LocalBootDeps = BootDeps & {
  /** One-shot headless state is isolated from shared daemon sessions and generation pins. */
  runtimeDirectory?: string
  packageDataDir?: string
  /** Optional interactive onboarding gate. It runs before profile/Host assembly. */
  onboarding?: (input: { profile: string; home: string; cwd: string; signal?: AbortSignal }) => Promise<void>
  /** Privileged one-shot CLI composition; Host still resolves and validates the resulting inputs. */
  transformProfileInputs?: (inputs: ProfileInputs) => ProfileInputs | Promise<ProfileInputs>
  /**
   * Replaces the default package wiring (host's jiti loader over the directories `packageDirs`
   * resolves from the profile's lockfile). A test seam, like `createHostImpl`: a caller that
   * supplies its own loader owns where packages come from, and the lockfile read and directory
   * resolution are skipped along with the default loader.
   */
  loader?: PackageLoader
  /** Overrides the lock layer readProfileInputs would read off disk; a test seam, like `loader`. */
  lock?: LockState
  createHostImpl?: (profile: ResolvedProfile, prompter: Prompter) => Promise<Host>
  /** Embedder-only runtime switch; absent means every extension stays in-process. */
  extensionIsolation?: ExtensionIsolationOptions
  /** Host-owned shared configuration service, primarily a test/embedder seam. */
  configuration?: ConfigurationService
  /** Internal ledger/ownership-bound media port composed by bootLocal. */
  requestMedia?: NonNullable<HostOptions['requestMedia']>
  /**
   * How a saved skill reaches the process that holds resource control. An embedded host has none of
   * its own, so without this a skill entry is refused `unavailable`; a caller that runs resource
   * control itself (an evaluation harness) passes it here. Absent: unchanged.
   */
  refinementSave?: NonNullable<HostOptions['refinementSave']>
  /**
   * Internal, composed by bootLocal from the command line. `safeMode` offers plugin Skills only.
   * `skillDecisionsDataDir` is the data dir whose saved Skill decisions apply when the run's own is
   * not the installation's (`--ephemeral`).
   */
  safeMode?: boolean
  skillDecisionsDataDir?: string
  /**
   * Where the default loader keeps transpiled plugin source, instead of the profile's cacheDir (an
   * isolated one-shot run otherwise starts cold). Entries are checked against the current source.
   */
  transpileCacheDir?: string
}

/**
 * The default package wiring: host's jiti loader plus the directory map `packageDirs` resolves out
 * of the profile's lockfile (absent file means an empty lock, which is exactly the builtin-only
 * case the default exists for). The lockfile read happens here rather than inside createHost
 * because the boot layer owns the profileDir and hostRoot it is resolved against.
 */
async function defaultPackages(
  deps: LocalBootDeps,
  profile: ResolvedProfile,
  profileDir: string,
  hostRoot: string,
): Promise<{
  loader: PackageLoader
  packageDirs: Map<string, string>
  extensionLoader?: { import(file: string): Promise<Record<string, unknown>> }
  runtimePluginSnapshots?: NonNullable<HostOptions['runtimePluginSnapshots']>
  runtimePluginSources?: NonNullable<HostOptions['runtimePluginSources']>
}> {
  const sourceProfile = { ...profile, dataDir: deps.packageDataDir ?? profile.dataDir }
  const manager = createPackageManager({ dataDir: sourceProfile.dataDir, agnesVersion: deps.agnesVersion })
  const runtimePluginSources = async () =>
    runtimePluginSnapshotsFromInventory(await manager.inventory(profileDir))
  const runtimePluginSnapshots = (await runtimePluginSources()).filter((source) =>
    profile.packages.some(
      (pkg) =>
        pkg.id === source.snapshot.packageId && pkg.enabled && pkg.integrity === source.snapshot.integrity,
    ),
  )
  const lock = readLock(profileDir, { profile: profile.name, agnesVersion: deps.agnesVersion })
  verifyLockIntegrity(lock, { dataDir: sourceProfile.dataDir, profile: profile.name })
  if (process.getBuiltinModule('node:sea').isSea() || packagedRuntime())
    return {
      ...(await packagedPackages(
        sourceProfile,
        deps.home,
        process.getBuiltinModule('node:sea').isSea() ? process.execPath : fileURLToPath(import.meta.url),
      )),
      runtimePluginSources,
      runtimePluginSnapshots,
    }
  const extensionLoader = createLoader({
    cacheDir: deps.transpileCacheDir ?? profile.cacheDir,
    hostRoot,
    agnesVersion: deps.agnesVersion,
  })
  return {
    extensionLoader,
    runtimePluginSources,
    runtimePluginSnapshots,
    loader: createJitiPackageLoader(extensionLoader),
    packageDirs: packageDirs(sourceProfile, { dataDir: sourceProfile.dataDir, profileDir, lock, hostRoot }),
  }
}

/**
 * Builds the Host behind both a normal local boot and read-only diagnostics. Keeping the package
 * loader, lock-derived directories and logger here prevents `doctor` from assembling a subtly
 * different product than the one a prompt would use.
 */
export async function assembleLocalHost(
  profile: ResolvedProfile,
  profileName: string,
  cwd: string,
  deps: LocalBootDeps,
  prompter: Prompter,
): Promise<Host> {
  const profileDir = join(deps.home, 'profiles', profileName)
  const hostRoot = hostRootFrom()
  const windowsNodeExecutable =
    !deps.createHostImpl && process.getBuiltinModule('node:sea').isSea()
      ? resolveLaunchResources().runtimeNode
      : undefined
  if (deps.createHostImpl) return deps.createHostImpl(profile, prompter)
  let host: Host | undefined
  const skills = createSkillCandidateRegistry({
    barrier: {
      quiesce(operationId, publish) {
        if (!host) throw new HostError('E_HOST_CLOSED', 'local Skill publication requires a ready Host')
        return host.activationBarrier.quiesce(operationId, publish)
      },
    },
  })
  // The disk Skills a daemon worker would offer, read from the same folders under the daemon's saved
  // decisions. A headless run keeps those in the data dir it was started from, an ephemeral run in the
  // installation's. Safe mode offers plugin Skills only.
  const local = createLocalSkills({
    registry: skills,
    agnesHome: deps.home,
    osHome: deps.env.HOME ?? deps.env.USERPROFILE ?? homedir(),
    importUserSkills: deps.env.AGNES_SKILLS_IMPORT_USER === '1',
    decisions: {
      dataDir: deps.skillDecisionsDataDir ?? deps.packageDataDir ?? profile.dataDir,
      profile: profileName,
    },
    log: hostLogger(deps.log).warn,
  })
  const { commit } = runtimeBuildInfo()
  host = await createHost(profile, {
    dataDir: profile.dataDir,
    profileDir: deps.runtimeDirectory ?? profileDir,
    workspaceRoot: cwd,
    hostRoot,
    log: hostLogger(deps.log),
    prompter,
    skillContribution: createSkillCordisService(skills),
    skillResources: deps.safeMode ? skills.snapshot() : local.input,
    ...(deps.requestMedia ? { requestMedia: deps.requestMedia } : {}),
    ...(deps.refinementSave ? { refinementSave: deps.refinementSave } : {}),
    agnesVersion: deps.agnesVersion,
    ...(commit ? { buildCommit: commit } : {}),
    ...(windowsNodeExecutable !== undefined ? { windowsNodeExecutable } : {}),
    ...(deps.extensionIsolation ? { extensionIsolation: deps.extensionIsolation } : {}),
    ...(deps.loader ? { loader: deps.loader } : await defaultPackages(deps, profile, profileDir, hostRoot)),
    ...(deps.signal ? { signal: deps.signal } : {}),
  })
  skillRefresh.set(host, local.refresh)
  return host
}

const skillRefresh = new WeakMap<Host, () => void>()

/**
 * The one-shot form: resolve a profile, build a host, wrap it in the in-process daemon endpoint and
 * hand back an sdk client speaking to it. Nothing above this knows which of the three transports it
 * got, which is what lets `--connect` be a boot-time choice rather than a mode-time one.
 *
 * Every failure on the way is a BootError, so a caller has one exit code to map rather than the
 * union of host's, daemon's and sdk's error surfaces.
 */
/** Swallows a failure that is not the caller's to hear about, without pretending it returned one. */
const noop = (): undefined => undefined

/** Adapts Host's owner-scoped SQL handle to daemon's parameterized TableHandle contract. */
function daemonTable(storage: SqliteStorage, name: string) {
  const table = storage.tables('@agnes/daemon').table(name)
  return Object.freeze({
    exec(sql: string, params: unknown[] = []) {
      if (params.length) table.run(sql, params)
      else table.exec(sql)
    },
    get: <T>(sql: string, params: unknown[] = []) => table.get<T>(sql, params),
    all: <T>(sql: string, params: unknown[] = []) => table.all<T>(sql, params),
    transaction: <T>(fn: () => T) => table.transaction(fn),
  })
}

/**
 * host's four log channels, forwarded to the one line sink boot was given. Discarding them -- which
 * is what four noops did -- threw away every warning and every error host emits while assembling,
 * which is exactly the material an operator needs when a real profile will not come up.
 *
 * The message goes through and the structured fields do not. host masks credential-shaped text in
 * the messages it raises (errors.ts) and nothing masks a `detail` object, so serialising one here
 * would route unmasked values to a terminal. A field an operator needs belongs in the message.
 */
function hostLogger(
  sink: (line: string) => void,
): Record<'debug' | 'info' | 'warn' | 'error', (msg: string) => void> {
  const at = (level: string) => (msg: string) => sink(`host ${level}: ${msg}`)
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') }
}

type PackageRef = NonNullable<NonNullable<ProfileInputs['user']>['packages']>[number]

/**
 * `--safe-mode` for a private host: every package that is not built in is switched off. This is the
 * input-level half, applied to every layer that can name a package so the resolved profile (and its
 * hash) already describes the safe run; `enforceSafeMode` is the guarantee. The shared daemon's
 * profile and the saved profile files are never written.
 */
export function safeModeInputs(inputs: ProfileInputs): ProfileInputs {
  const off = <T extends { source: string }>(packages: T[] | undefined): T[] | undefined =>
    packages?.map((pkg) => (pkg.source === 'builtin' ? pkg : { ...pkg, enabled: false }))
  const layer = <L extends { packages?: PackageRef[] | undefined }>(value: L | undefined): L | undefined =>
    value?.packages ? { ...value, packages: off(value.packages) as PackageRef[] } : value
  const next: ProfileInputs = { ...inputs }
  const user = layer(inputs.user)
  const workspaceOverlay = layer(inputs.workspaceOverlay)
  const local = layer(inputs.local)
  const flags = layer(inputs.flags)
  if (user) next.user = user
  if (workspaceOverlay) next.workspaceOverlay = workspaceOverlay
  if (local) next.local = local
  if (flags) next.flags = flags
  return next
}

/**
 * The guarantee behind `--safe-mode`, applied to the fully resolved profile on every resolution:
 * whatever layer, local plugin root, bundle or configuration contributed a package, a package that is
 * not built in comes out disabled. If one is still enabled afterwards the boot is refused rather than
 * run unsafe. `disable` is a seam so a test can force that leak.
 */
export function enforceSafeMode(
  profile: ResolvedProfile,
  disable: (pkg: ResolvedProfile['packages'][number]) => ResolvedProfile['packages'][number] = (pkg) => ({
    ...pkg,
    enabled: false,
  }),
): ResolvedProfile {
  const { hash: _hash, ...body } = profile
  const packages = profile.packages.map((pkg) => (pkg.source === 'builtin' ? pkg : disable(pkg)))
  const leaked = packages.filter((pkg) => pkg.source !== 'builtin' && pkg.enabled)
  if (leaked.length > 0)
    throw new BootError(
      `--safe-mode could not switch off ${leaked.map((pkg) => pkg.id).join(', ')}; refusing to start`,
    )
  const safe = { ...body, packages }
  return { ...safe, hash: `sha256-${createHash('sha256').update(jcs(safe)).digest('hex')}` }
}

function composeSafeMode(
  next: LocalBootDeps['transformProfileInputs'],
): NonNullable<LocalBootDeps['transformProfileInputs']> {
  return async (inputs) => safeModeInputs(next ? await next(inputs) : inputs)
}

export async function bootLocal(p: ParsedArgs, deps: LocalBootDeps): Promise<Booted> {
  const t0 = performance.now()
  const profileName = profileNameFrom(p, deps.env)
  const cwd = p.cwd ?? deps.cwd
  if (deps.onboarding) {
    try {
      await deps.onboarding({
        profile: profileName,
        home: deps.home,
        cwd,
        ...(deps.signal ? { signal: deps.signal } : {}),
      })
    } catch (e) {
      throw asBootError('onboarding', e)
    }
  }
  // Host owns the service and its persistence. The dependency seam is useful to embedders/tests, but
  // the normal CLI always constructs the same service used by the standalone daemon launcher.
  const configuration =
    deps.configuration ?? createConfigurationService({ home: deps.home, profile: profileName })
  let profile: ResolvedProfile
  try {
    const configurationInput = configuration ? await configuration.profileInput() : undefined
    const inputOptions = {
      home: deps.home,
      cwd,
      flags: {
        profile: profileName,
        park: p.park,
        cwd,
        ...(p.preset ? { preset: p.preset } : {}),
        ...(p.model ? { model: p.model } : {}),
      },
      agnesVersion: deps.agnesVersion,
      demoFallback: !deps.createHostImpl && !deps.lock,
      ...(deps.lock ? { lock: deps.lock } : {}),
      ...(configurationInput ? { configuration: configurationInput } : {}),
    }
    let inputs = await readProfileInputs(inputOptions)
    const transform = p.safeMode ? composeSafeMode(deps.transformProfileInputs) : deps.transformProfileInputs
    const resolveInputs = async () => {
      const resolved = await resolveProfile(transform ? await transform(inputs) : inputs, {
        platform: createPlatform().snapshot(),
        agnesVersion: deps.agnesVersion,
        now: new Date().toISOString(),
        // `--ephemeral` owns this home. Letting resolveProfile fall back to os.homedir() made the
        // supposedly disposable run write its data/audit/cache beneath the real ~/.agh.
        homeDir: deps.home,
      })
      return p.safeMode ? enforceSafeMode(resolved) : resolved
    }
    profile = await resolveInputs()
    if (!deps.loader && !deps.createHostImpl) {
      const sourceManager = createPackageManager({
        dataDir: profile.dataDir,
        agnesVersion: deps.agnesVersion,
        localPlugins: localPluginRoots(deps.home, cwd),
      })
      const directory = join(deps.home, 'profiles', profileName)
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      if (
        readLock(directory, { profile: profileName, agnesVersion: deps.agnesVersion }).resolvedProfileHash ===
        null
      )
        await snapshotPolicy(directory, profile, deps.agnesVersion)
      await sourceManager.refreshLocalPlugins(directory)
      const inventory = await sourceManager.inventory(directory)
      for (const pkg of inventory.packages)
        if (pkg.localFailure) deps.log('Local plugin ' + pkg.id + ': ' + pkg.localFailure)
      inputs = await readProfileInputs(inputOptions)
      // The shared daemon delivers installed rows as a target. An embedded Host must include the
      // same enabled, trusted packages in its initial profile; a lock alone is not a package list.
      const declared = new Set(inputs.user?.packages?.map((pkg) => pkg.id))
      inputs = {
        ...inputs,
        user: {
          name: profileName,
          ...inputs.user,
          packages: [
            ...(inputs.user?.packages ?? []),
            ...inventory.packages
              .filter((pkg) => isRuntimePackageEligible(pkg) && !declared.has(pkg.id))
              .map((pkg) => ({ id: pkg.id, source: pkg.entry.source.ref, version: pkg.entry.version })),
          ],
        },
      }
      profile = await resolveInputs()
    }
  } catch (e) {
    throw asBootError('profile', e)
  }

  if (deps.runtimeDirectory) {
    const directory = deps.runtimeDirectory
    deps = { ...deps, packageDataDir: profile.dataDir }
    const { hash: _sourceHash, ...body } = profile
    const isolated = JSON.parse(
      JSON.stringify({
        ...body,
        dataDir: dataDir(directory),
        cacheDir: cacheDir(directory),
      }),
    ) as Omit<ResolvedProfile, 'hash'>
    profile = { ...isolated, hash: 'sha256-' + createHash('sha256').update(jcs(isolated)).digest('hex') }
  }
  const bridge = createPrompterBridge()
  if (
    (p.mode === 'acp' || p.command === 'acp') &&
    !compositionSurfaceAllowed(
      resolveComposition(profile, { preset: compositionPreset(profile, p.preset ?? profile.presets.default) })
        .selection,
      'acp',
    )
  )
    throw new BootError('ACP is disabled by the selected composition')
  let ownershipStorage: SqliteStorage | undefined
  let sessionOwnership: SessionPrincipalOwnershipIndex
  let workspaces: WorkspaceCatalog
  try {
    mkdirSync(profile.dataDir, { recursive: true })
    ownershipStorage = createSqliteStorage({
      file: join(profile.dataDir, 'sessions.db'),
      tablesDir: join(profile.dataDir, 'tables'),
    })
    sessionOwnership = new SessionPrincipalOwnershipIndex(
      daemonTable(ownershipStorage, 'session_principal_ownership'),
    )
    const sessionWorkspaces = new SessionWorkspaceIndex(daemonTable(ownershipStorage, 'session_workspaces'))
    workspaces = new WorkspaceCatalog(
      new WorkspaceIndex(daemonTable(ownershipStorage, 'workspace_registry')),
      sessionWorkspaces,
      resolveWorkspaceDirectory,
      () => Date.now(),
      new WorkspaceBindingIndex(daemonTable(ownershipStorage, 'workspace_bindings')),
      undefined,
      { protectedRoots: [profile.dataDir, join(homedir(), '.ssh')] },
    )
    // Same authority source as the daemon supervisor: the CLI launch cwd is registered once. Ambient
    // session/new still cannot mint a workspace from an unregistered path.
    await workspaces.add(cwd)
  } catch (e) {
    await ownershipStorage?.close().catch(noop)
    throw asBootError('session ownership', e)
  }
  const computerUse = profile.computerUse ?? DEFAULT_COMPUTER_USE
  const dimension = computerUse.capture.maxImageDimension
  const imageBytes = computerUse.capture.maxBytesPerImage
  const artifacts = createLocalArtifactReadStore({
    dataDir: profile.dataDir,
    maxArtifactBytes: Math.max(32 * 1024 * 1024, imageBytes),
  })
  let mediaHost: Host | undefined
  const requestMedia = composeProductionRequestMedia({
    readArtifact: async ({ sessionKey, lane, nodeSeq, sha256, signal }) => {
      try {
        const ownerKey = sessionKey.includes('/') ? sessionKey.slice(0, sessionKey.indexOf('/')) : sessionKey
        const before = sessionOwnership.resolve(ownerKey)
        const session = mediaHost?.kernel.get(sessionKey)
        if (!before?.active || !session || signal.aborted) return undefined
        if (ownerKey !== sessionKey && !session.key.startsWith(`${ownerKey}/`)) return undefined
        const [event] = await session.scan({ fromSeq: nodeSeq, toSeq: nodeSeq, order: 'asc', limit: 1 })
        if (
          !event ||
          event.seq !== nodeSeq ||
          event.type !== 'tool/result' ||
          !requestMediaOriginIsValid(event) ||
          (event.lane ?? 'main') !== lane
        )
          return undefined
        const data = event.data as { content?: unknown; isError?: unknown }
        if (data.isError !== false || !Array.isArray(data.content)) return undefined
        const authorized = data.content.some((value) => {
          if (!value || typeof value !== 'object' || Array.isArray(value)) return false
          const block = value as Record<string, unknown>
          return (
            block.type === 'resource_link' &&
            block.uri === `artifact://${sha256}` &&
            (block.mimeType === 'image/png' || block.mimeType === 'image/jpeg')
          )
        })
        if (!authorized || signal.aborted) return undefined
        return await readScreenshotBytes(artifacts, sha256, signal, () => {
          const after = sessionOwnership.resolve(ownerKey)
          return (
            !!after?.active &&
            after.principalId === before.principalId &&
            mediaHost?.kernel.get(sessionKey) === session &&
            !signal.aborted
          )
        })
      } catch {
        return undefined
      }
    },
    surfaceLimits: {
      maxLedgerEvents: 10_000,
      maxSurfaceNodes: 2_048,
      maxContentBlocks: 4_096,
      maxManifestEntries: computerUse.retention.maxRecentPerSession,
      maxCandidateBytes: computerUse.retention.maxRecentPerSession * imageBytes,
      maxCandidatePixels: computerUse.retention.maxRecentPerSession * dimension * dimension,
    },
    mediaLimits: {
      maxManifestEntries: computerUse.retention.maxRecentPerSession,
      maxSelectedImages: computerUse.capture.maxImagesPerModelRequest,
      maxSelectedBlocks: computerUse.capture.maxImagesPerModelRequest * 2,
      maxBytesPerImage: imageBytes,
      maxDimensionPerImage: dimension,
      maxPixelsPerImage: dimension * dimension,
      maxSelectedBytes: computerUse.capture.maxImagesPerModelRequest * imageBytes,
      maxSelectedPixels: computerUse.capture.maxImagesPerModelRequest * dimension * dimension,
    },
  })
  let host: Host
  try {
    const skillDeps = {
      ...(p.safeMode ? { safeMode: true } : {}),
      ...(p.ephemeral ? { skillDecisionsDataDir: dataDir(resolveHome(deps.env)) } : {}),
    }
    host = await assembleLocalHost(
      profile,
      profileName,
      cwd,
      { ...deps, requestMedia, ...skillDeps },
      bridge.prompter,
    )
    mediaHost = host
  } catch (e) {
    await ownershipStorage.close().catch(noop)
    throw asBootError('host', e)
  }
  const endpoint = createLocalEndpoint(host, {
    agnesVersion: deps.agnesVersion,
    sessionOwnership,
    workspaces,
    ...(configuration ? { configuration } : {}),
    ...(deps.prompter ? { prompter: deps.prompter } : {}),
  })
  const sessionAdmission = createSessionAdmissionPort({
    ownership: sessionOwnership,
    workspaces,
    host,
    principalId: LOCAL_IDENTITY.principalId,
  })
  // Bound after the endpoint exists, not before: until this line an ask is answered 'unavailable',
  // which is the verdict meaning nobody was asked.
  bridge.bind(endpoint.prompter)
  const client = createClient({
    transport: { kind: 'inproc', endpoint },
    journal: memoryJournal(),
    locale: resolveLocale(deps.env),
  })
  try {
    // ACP is itself the client of this endpoint. Initialising the SDK client here would start a
    // second consumer of notifications and race the stdio pump for session/update frames.
    if (p.mode !== 'acp') await client.initialize()
  } catch (e) {
    await client.close().catch(noop)
    await endpoint.close().catch(noop)
    await ownershipStorage.close().catch(noop)
    await host.close().catch(noop)
    throw asBootError('handshake', e)
  }
  return {
    client,
    ...(p.mode === 'acp' ? { endpoint } : {}),
    host,
    sessionAdmission,
    profileName,
    resolvedProfileHash: profile.hash,
    bootMs: performance.now() - t0,
    form: 'local',
    refreshSkills: () => skillRefresh.get(host)?.(),
    // In dependency order, and each one guarded: a close that throws halfway leaves the host running
    // with nothing left holding a reference to it, which on the one-shot path is a process that
    // never exits.
    close: async () => {
      await client.close().catch(noop)
      await endpoint.close().catch(noop)
      await ownershipStorage.close().catch(noop)
      await host.close().catch(noop)
    },
  }
}

// A HostError already reads as a startup refusal and its own constructor has put its code in front of
// the message, so it is carried through verbatim; prefixing the code again printed it twice. Anything
// else is named by the phase it came out of. The cause is kept either way so `--verbose` can grow one.
function asBootError(phase: string, e: unknown): BootError {
  // A BootError raised further down already names what it was about -- readProfileInputs says which
  // file is not valid yaml -- so wrapping it again would prefix a phase in front of a sentence that
  // is already complete.
  if (e instanceof BootError) return e
  if (e instanceof HostError) return new BootError(e.message, e)
  return new BootError(`${phase}: ${e instanceof Error ? e.message : String(e)}`, e)
}
