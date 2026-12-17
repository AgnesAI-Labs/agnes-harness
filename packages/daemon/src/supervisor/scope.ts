import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import {
  agnesHome,
  type ConfigurationService,
  createConfigurationService,
  createPlatform,
  dataDir as defaultDataDir,
  expandHome,
  fileSecretsDir,
  HostError,
  initializeHomeLocked,
  type ResolvedProfile,
  readConfigurationProfileInputs,
  resolveProfile,
} from '@agnes/host'
import {
  createPackageManager,
  transactionJournalPending,
  withPackageVerification,
} from '@agnes/package-manager'

// Retain byte-keyed static inspection metadata, not verified tree/trust verdicts. Each read still
// hashes current bytes. A configuration service owns one bounded manager for its current data scope.
const profilePackages = new WeakMap<
  ConfigurationService,
  {
    key: string
    manager: ReturnType<typeof createPackageManager>
  }
>()

/** Inputs shared by every local daemon consumer (start, status, stop and clients). */
export type DaemonScopeOptions = {
  env?: Readonly<Record<string, string | undefined>>
  cwd?: string
  home?: string
  profile?: string
  workspace?: string
  dataDir?: string
  adminBundles?: readonly string[]
  configuration?: ConfigurationService
  agnesVersion?: string
  now?: string
  /** Compatibility for maintenance commands addressing a directory before its profile exists. */
  allowMissingProfile?: boolean
  /** Explicitly derive a daemon scope around a corrupt package lock without reading or replacing it. */
  allowPackageRecovery?: boolean
  /** Recovery boot may resolve the Host profile without an unreadable package lock. */
  ignorePackageLock?: boolean
  /** Startup only: prepare private initialization objects before configured credentials are read. */
  initializeHome?: boolean
}

/** The canonical identity and filesystem locations of one local daemon scope. */
export type DaemonScope = Readonly<{
  home: string
  profile: string
  workspace: string
  dataDir: string
  profileDir: string
  daemonDir: string
  profileFile: string
  ownerPath: string
  discoveryPath: string
  webCredentialPath: string
  /** Stable, non-secret identity for the complete resolved local scope. */
  scopeID: string
}>

export class DaemonScopeError extends Error {
  override name = 'DaemonScopeError'
}

function nonempty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== '' ? value : undefined
}

function profileName(value: string): string {
  if (value === '' || value === '.' || value === '..' || /[/\\]/.test(value))
    throw new DaemonScopeError(`profile name ${value} is not a single path segment`)
  return value
}

/**
 * Resolve an absolute path while preserving paths that have not been created yet. Existing
 * symlink ancestors are resolved, so two launchers that spell the same data directory through
 * different aliases still select one owner lock and one discovery record.
 */
export async function canonicalPath(input: string, base = process.cwd()): Promise<string> {
  const absolute = resolve(base, input)
  const missing: string[] = []
  let cursor = absolute
  while (true) {
    try {
      const resolved = await realpath(cursor)
      return join(resolved, ...missing.reverse())
    } catch (error) {
      const code = error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new DaemonScopeError(`cannot resolve path ${input}`)
      const parent = dirname(cursor)
      if (parent === cursor) return absolute
      missing.push(basename(cursor))
      cursor = parent
    }
  }
}

function scopeDigest(value: Pick<DaemonScope, 'home' | 'profile' | 'dataDir'>): string {
  // The fields are written in a fixed order, avoiding a second JSON canonicalizer dependency at
  // this boundary. The digest is an identity label, never an authentication credential.
  return `sha256-${createHash('sha256')
    .update(JSON.stringify([value.home, value.profile, value.dataDir]))
    .digest('hex')}`
}

function makeScope(paths: {
  home: string
  profile: string
  workspace: string
  dataDir: string
}): DaemonScope {
  const profileDir = join(paths.home, 'profiles', paths.profile)
  const daemonDir = join(paths.home, 'daemon')
  const scopeID = scopeDigest(paths)
  return Object.freeze({
    ...paths,
    profileDir,
    daemonDir,
    profileFile: join(daemonDir, 'profile.json'),
    ownerPath: join(daemonDir, 'owner.json'),
    discoveryPath: join(daemonDir, 'discovery.json'),
    webCredentialPath: join(daemonDir, 'web-credential.json'),
    scopeID,
  })
}

async function profileForScope(
  input: Pick<
    DaemonScopeOptions,
    'home' | 'profile' | 'workspace' | 'dataDir' | 'configuration' | 'ignorePackageLock' | 'adminBundles'
  > & {
    env?: Readonly<Record<string, string | undefined>>
    osHome: string
    agnesVersion: string
    now: string
  },
): Promise<{
  profile: ResolvedProfile
  home: string
  workspace: string
  configuration: ConfigurationService
}> {
  const home = await canonicalPath(input.home as string)
  const profile = profileName(input.profile as string)
  const workspace = await canonicalPath(input.workspace as string)
  const configuration = input.configuration ?? createConfigurationService({ home, profile })
  const profileDir = join(home, 'profiles', profile)
  const readerFor = async (configuredDataDir: string) => {
    const dataDir = await canonicalPath(
      expandHome(input.dataDir ?? configuredDataDir, input.osHome),
      workspace,
    )
    const key = JSON.stringify([dataDir, input.agnesVersion])
    let reader = profilePackages.get(configuration)
    if (reader?.key !== key) {
      reader = { key, manager: createPackageManager({ dataDir, agnesVersion: input.agnesVersion }) }
      profilePackages.set(configuration, reader)
    }
    return { dataDir, manager: reader.manager }
  }
  let recovered: Awaited<ReturnType<typeof readerFor>> | undefined
  const baseInputs = await readConfigurationProfileInputs({
    home,
    ...(input.dataDir !== undefined
      ? { dataDir: await canonicalPath(expandHome(input.dataDir, input.osHome), workspace) }
      : {}),
    workspaceRoot: workspace,
    profile,
    agnesVersion: input.agnesVersion,
    demoFallback: true,
    configuration: await configuration.profileInput(),
    beforeReadPackageLock: async (dataDir) => {
      recovered = await readerFor(dataDir)
      // Only an unfinished transaction needs recovery: a full one re-hashes every installed tree.
      if (transactionJournalPending(profileDir)) await recovered.manager.recover(profileDir)
    },
    ...(input.ignorePackageLock ? { lock: { packages: {} } } : {}),
  })

  const inputs = {
    ...baseInputs,
    ...(input.adminBundles !== undefined ? { adminBundles: input.adminBundles } : {}),
  }

  // The daemon scope is the first owner of the data path. Resolve the profile with the selected
  // path inserted into the user layer so the resulting profile hash attests to the same canonical
  // path that owner/discovery/control use. A profile without an explicit dataDir now gets the same
  // home/data default host's paths module computes -- the two used to disagree, silently.
  // AGH_HOME is the configuration root, while `~` in a profile keeps its normal shell meaning:
  // the operating-system home. This matters for legacy profiles that already refer to
  // `~/.agnes/secrets` when a caller selects a custom AGH_HOME.
  const { dataDir, manager } = recovered ?? (await readerFor(inputs.user?.dataDir ?? defaultDataDir(home)))
  const cacheDir = await canonicalPath(
    expandHome(inputs.user?.cacheDir ?? join(home, 'cache'), input.osHome),
    workspace,
  )
  // Admin-enabled code must be present before Host assembly: a selected bundle may own the
  // initial loop. The worker resolves these exact identities from immutable snapshots.
  // Explicit package declarations (including disabled ones) still win over inventory defaults.
  const declared = new Set(inputs.user?.packages?.map((pkg) => pkg.id))
  const snapshots =
    !input.ignorePackageLock && inputs.lock ? await manager.runtimePluginSnapshots(profileDir) : []
  // A daemon stopped after an update published the new lock entry, but before the runtime target
  // pinned its snapshot, leaves the previous version as the package's only active snapshot. Boot
  // with that identity, as the runtime ran before the stop: the resumed update activates the new
  // one. Without it a selected provider from this package is unknown and no worker can start.
  const packages = { ...inputs.lock?.packages }
  const installed: { id: string; source: string; version: string }[] = []
  for (const [id, pkg] of Object.entries(packages)) {
    if (!pkg.enabled || pkg.trust === 'builtin' || declared.has(id)) continue
    const active = snapshots.filter(({ snapshot }) => snapshot.packageId === id)
    const previous = active.length === 1 ? active[0]?.snapshot : undefined
    if (!active.some(({ snapshot }) => snapshot.integrity === pkg.integrity)) {
      if (!previous) continue
      packages[id] = { ...pkg, version: previous.version, integrity: previous.integrity }
    }
    installed.push({ id, source: 'installed', version: packages[id]?.version ?? pkg.version })
  }
  if (inputs.lock) inputs.lock = { ...inputs.lock, packages }
  const user = {
    ...(inputs.user ?? {}),
    packages: [...(inputs.user?.packages ?? []), ...installed],
    name: profile,
    dataDir,
    cacheDir,
  }
  const resolveEnv = {
    platform: createPlatform().snapshot(),
    agnesVersion: input.agnesVersion,
    now: input.now,
    homeDir: input.osHome,
  }
  let resolved = await resolveProfile({ ...inputs, user }, resolveEnv)
  // Pin only after resolution, so a path that lives on the builtin template (enterprise) is kept.
  // A fresh local-dev profile has kind file and no path; that is the credential-store directory.
  if (resolved.adapters.secrets.kind === 'file' && resolved.adapters.secrets.path === undefined) {
    resolved = await resolveProfile(
      {
        ...inputs,
        user: {
          ...user,
          adapters: {
            ...(user.adapters ?? {}),
            secrets: { kind: 'file', path: fileSecretsDir(home) },
          },
        },
      },
      resolveEnv,
    )
  }
  return { profile: resolved, home, workspace, configuration }
}

/**
 * Resolve the same Host profile and scope used by the daemon executable and local clients.
 * Precedence is explicit option, nonempty environment value, then the documented local default.
 */
export async function resolveDaemonScope(options: DaemonScopeOptions = {}): Promise<DaemonScope> {
  const env = options.env ?? process.env
  const osHome = nonempty(env.HOME) ?? homedir()
  const profileValue = options.profile ?? nonempty(env.AGNES_PROFILE) ?? 'local-dev'
  const workspaceValue = options.workspace ?? options.cwd ?? process.cwd()
  // agnesHome refuses a relative AGH_HOME rather than resolving it against process.cwd(); an
  // explicit `options.home` bypasses it entirely, same as it always bypassed the default before.
  const home = await canonicalPath(options.home ?? agnesHome(env))
  const profile = profileName(profileValue)
  const workspace = await canonicalPath(workspaceValue)
  const explicitDataDir =
    options.dataDir === undefined
      ? undefined
      : await canonicalPath(expandHome(options.dataDir, osHome), workspace)
  if (options.initializeHome)
    await initializeHomeLocked(
      home,
      profile,
      explicitDataDir === undefined ? {} : { dataDir: explicitDataDir },
    )
  if (explicitDataDir !== undefined)
    return makeScope({
      home,
      profile,
      workspace,
      dataDir: explicitDataDir,
    })
  try {
    const profileInput = {
      env,
      home,
      profile,
      workspace,
      osHome,
      ...(options.adminBundles !== undefined ? { adminBundles: options.adminBundles } : {}),
      ...(options.configuration ? { configuration: options.configuration } : {}),
      agnesVersion: options.agnesVersion ?? '0.0.0',
      now: options.now ?? new Date().toISOString(),
    }
    let resolved: Awaited<ReturnType<typeof profileForScope>>
    try {
      resolved = await profileForScope(profileInput)
    } catch (error) {
      if (!(options.allowPackageRecovery && error instanceof HostError && error.code === 'E_LOCK_MISMATCH'))
        throw error
      resolved = await profileForScope({ ...profileInput, ignorePackageLock: true })
    }
    return makeScope({
      home: resolved.home,
      profile: resolved.profile.name,
      workspace: resolved.workspace,
      dataDir: await canonicalPath(resolved.profile.dataDir),
    })
  } catch (error) {
    if (!options.allowMissingProfile || !String(error).includes('no builtin template')) throw error
    // `agnesd status/stop` historically accepted an arbitrary profile label while addressing the
    // AGH_HOME directory. Preserve that maintenance compatibility when no profile exists yet.
    return makeScope({ home, profile, workspace, dataDir: home })
  }
}

/** Boot recovery keeps a damaged package lock intact and propagates other resolution errors. */
export function daemonProfileLoader(scope: DaemonScope, resolver: typeof resolveDaemonProfile) {
  return async (
    options: Parameters<typeof resolveDaemonProfile>[1] = {},
  ): Promise<Awaited<ReturnType<typeof resolveDaemonProfile>>> => {
    try {
      return await resolver(scope, options)
    } catch (error) {
      // Preserve a corrupt package lock as recovery evidence. Host can still resolve the configured
      // profile with an empty lock overlay; PackageManager remains the authoritative lock reader and
      // exposes the profile as read-only rather than replacing its bytes during boot.
      if (!(error instanceof HostError) || error.code !== 'E_LOCK_MISMATCH') throw error
      return await resolveDaemonProfile(scope, { ...options, ignorePackageLock: true })
    }
  }
}

/** Resolve the Host profile associated with an already resolved scope. */
export async function resolveDaemonProfile(
  scope: DaemonScope,
  options: Pick<
    DaemonScopeOptions,
    'configuration' | 'agnesVersion' | 'now' | 'env' | 'ignorePackageLock' | 'adminBundles'
  > = {},
): Promise<{ profile: ResolvedProfile; configuration: ConfigurationService }> {
  const resolved = await withPackageVerification(() =>
    profileForScope({
      home: scope.home,
      profile: scope.profile,
      workspace: scope.workspace,
      dataDir: scope.dataDir,
      osHome: nonempty(options.env?.HOME) ?? homedir(),
      ...(options.env ? { env: options.env } : {}),
      ...(options.configuration ? { configuration: options.configuration } : {}),
      ...(options.ignorePackageLock ? { ignorePackageLock: true } : {}),
      ...(options.adminBundles !== undefined ? { adminBundles: options.adminBundles } : {}),
      agnesVersion: options.agnesVersion ?? '0.0.0',
      now: options.now ?? new Date().toISOString(),
    }),
  )
  return { profile: resolved.profile, configuration: resolved.configuration }
}
