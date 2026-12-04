import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import {
  type BeforeCompactPayload,
  type CompactionPlan,
  type Enforcement,
  type Operation,
  type SandboxExecBackend,
  type SandboxSeam,
  type SandboxWorkspaceBackend,
  SEAM_NAMES,
  type SeamName,
  type WorkspaceHookSandbox,
} from '@agnes/core'
import {
  type CompactionEngine,
  definePersistenceProvider,
  type ExtensionManifest,
  type HookInvocationSnapshot,
  type Logger,
  type PersistenceProvider,
  ProviderError,
  type SandboxProvider,
} from '@agnes/extension-api'
import type { ExtensionAPI, ExtensionFactory } from '@agnes/extension-api/host'
import type { PrivacyTrajectoryCapability } from '@agnes/host-artifacts/trajectory-contract'
import { HostError, type HostErrorCode } from '@agnes/host-common/errors'
import type { Lockfile } from '@agnes/host-common/packages/lockfile'
import { packageDir } from '@agnes/host-common/packages/sources'
import type { PresetDoc } from '@agnes/host-common/presets/types'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import type { ComputerUseBackendProvider } from '@agnes/host-computer-use/computer-use/windows-driver-backend'
import {
  type AgnesPluginManifestEntry,
  loadPackagePlugins,
  parseAgnesPluginEntries,
  preflightPackagePlugins,
  preflightPackagePluginsAsync,
  type RuntimePluginSnapshot,
} from '@agnes/package-manager'
import type { PackageSnapshotCandidateRef } from '@agnes/plugin-runtime/host'
import { normalizePluginExport, type VerifiedRowEntry } from '@agnes/plugin-runtime/host'
import { checkProvidedExternals, PluginModuleError } from '@agnes/plugin-runtime/provided-externals'
import type { JsonValue } from '@agnes/protocol'
import type { SeamAdapters } from '../contracts/adapters.js'
import type {
  BuildCompactionPlan,
  IsolatedEcosystemFactory,
  IsolatedEcosystemPreparation,
  LoadedRuntimePackage,
  OperationDeps,
  OperationTable,
  PackageLoader,
  PackageModule,
  RuntimeFactory,
  RuntimeLanguage,
  SandboxWorkspaceProbeFactory,
  SeamFactory,
  SeamInitContext,
  SeamProfileView,
  SkillRuntimeDiscovery,
} from '../contracts/package.js'
import { RUNTIME_LANGUAGES } from '../contracts/package.js'
import { PluginImportError } from '../ext-host/loader.js'
import { resolveEntry } from '../ext-host/manifest.js'
import type { SkillRuntimeInput } from '../resources/skills.js'

export type { WorkflowRunDefinition, WorkflowRunReader, WorkflowRunSource } from '@agnes/extension-api'
export type {
  BuildCompactionPlan,
  IsolatedEcosystemFactory,
  IsolatedEcosystemPreparation,
  LoadedRuntimePackage,
  OperationDeps,
  OperationTable,
  PackageLoader,
  PackageModule,
  RuntimeFactory,
  RuntimeLanguage,
  SandboxWorkspaceProbeFactory,
  SeamFactory,
  SeamInitContext,
  SeamProfileView,
  SessionTasks,
  SkillRuntimeDiscovery,
} from '../contracts/package.js'
export { RUNTIME_LANGUAGES } from '../contracts/package.js'
/** Resolve the executable entry and static admission before any selected source is imported. */
export function preflightRuntimePackage(source: Readonly<RuntimePluginSnapshot>) {
  return checkRuntimeMetadata(source, preflightPackagePlugins({ ...source, importDataExports: true }))
}
export async function preflightRuntimePackageAsync(source: Readonly<RuntimePluginSnapshot>) {
  return checkRuntimeMetadata(
    source,
    await preflightPackagePluginsAsync({ ...source, importDataExports: true }),
  )
}
function checkRuntimeMetadata(
  source: Readonly<RuntimePluginSnapshot>,
  metadata: ReturnType<typeof preflightPackagePlugins>,
) {
  if (metadata.importsModule) {
    packageEntry(source.snapshot.packageId, source.snapshot.directory)
    const pkg = JSON.parse(readFileSync(join(source.snapshot.directory, 'package.json'), 'utf8'))
    try {
      checkProvidedExternals(pkg.agnes?.hostProvidedExternals)
    } catch (error) {
      if (error instanceof PluginModuleError) throw new PluginImportError(error)
      throw error
    }
  }
  return metadata
}
/**
 * Load plugin rows and named data exports from a PackageManager-owned immutable snapshot.
 * `agnes.plugins` is still the only way to install an executable row. A non-bundle package that
 * only exports `presets` is imported when its manifest names a module entry, and only `presets` is read.
 */
export async function loadRuntimePackage(
  source: Readonly<RuntimePluginSnapshot>,
  loader: { import(file: string): Promise<Record<string, unknown>> },
): Promise<LoadedRuntimePackage | undefined> {
  let namespace: Readonly<Record<string, unknown>> | undefined
  let entry = ''
  let moduleFailure: HostError | undefined
  const loaded = await loadPackagePlugins({
    snapshot: source.snapshot,
    generation: source.generation,
    importDataExports: true,
    async importModule(snapshot) {
      try {
        entry = packageEntry(snapshot.packageId, snapshot.directory)
        namespace = await loader.import(entry)
      } catch (error) {
        if (
          error instanceof HostError &&
          [
            'bad-package-entry',
            'module-missing',
            'external-manifest',
            'external-unavailable',
            'external-version',
          ].includes(String(error.detail?.reason))
        )
          moduleFailure = error
        throw error
      }
      return namespace
    },
  }).catch((error) => {
    if (moduleFailure && error?.detail?.reason === 'module-import') throw moduleFailure
    throw error
  })
  if (!namespace || !entry) {
    if (!loaded.length) return undefined
    throw new Error('runtime plugin loader did not return a module namespace')
  }
  if (!loaded.length) {
    const presets = readPresetsExport(source.snapshot.packageId, namespace as Record<string, unknown>)
    const module: PackageModule = {
      id: source.snapshot.packageId,
      extensionEntry: entry,
      ...(presets ? { presets } : {}),
    }
    return Object.freeze({ source, module })
  }
  const module = readNamedExports(source.snapshot.packageId, entry, namespace as Record<string, unknown>, [])
  module.plugins = Object.freeze(
    loaded.map((plugin) =>
      Object.freeze({
        declaration: plugin.declaration,
        entry: plugin.entry,
        candidate: plugin.candidate,
        snapshotDigest: source.snapshot.integrity,
      }),
    ),
  )
  return Object.freeze({ source, module })
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * What each factory-valued named export has to look like. One row per export, so the three checks
 * cannot drift into three different ideas of what "a table of factories" means - which is how the
 * previous version ended up with a predicate ("every value is a function") that was true for `[]`,
 * true for `{}`, and never looked at a key at all.
 *
 * `keys` is the closed set a key must belong to, or null when any key is allowed. `field` is what
 * the offending key is called in the refusal's detail, so the message points at the package that got
 * it wrong rather than at the seam that later came up empty three steps away.
 */
const FACTORY_EXPORTS = [
  { name: 'operations', code: 'E_EXT_LOAD', field: 'operation', keys: null, nonEmpty: false },
  { name: 'runtimes', code: 'E_EXT_LOAD', field: 'language', keys: RUNTIME_LANGUAGES, nonEmpty: false },
  { name: 'ecosystem', code: 'E_EXT_LOAD', field: 'extension', keys: null, nonEmpty: false },
  {
    name: 'isolatedEcosystem',
    code: 'E_EXT_LOAD',
    field: 'extension',
    keys: null,
    nonEmpty: false,
  },
] as const satisfies ReadonlyArray<{
  name: 'operations' | 'runtimes' | 'ecosystem' | 'isolatedEcosystem'
  code: HostErrorCode
  field: string
  keys: readonly string[] | null
  nonEmpty: boolean
}>
type FactorySpec = (typeof FACTORY_EXPORTS)[number]

function readFactoryTable(id: string, value: unknown, spec: FactorySpec): Record<string, unknown> {
  const bad = (why: string, detail: Record<string, unknown>): never => {
    throw new HostError(spec.code, `${id}: ${spec.name} export ${why}`, { detail: { id, ...detail } })
  }
  if (!isPlainObject(value)) bad('must be an object of factories, not an array', { reason: 'not-an-object' })
  const table = value as Record<string, unknown>
  if (spec.nonEmpty && Object.keys(table).length === 0) bad('is empty', { reason: 'empty' })
  // Widened deliberately: the tuples are `as const`, so a literal-typed includes() would only accept
  // a key that is already known to be valid - which is the question being asked.
  const keys: readonly string[] | null = spec.keys
  for (const [k, v] of Object.entries(table)) {
    if (keys && !keys.includes(k))
      bad(`has key ${k}, which is not a known ${spec.field}`, { reason: 'unknown-key', key: k })
    if (typeof v !== 'function')
      bad(`.${k} must be a factory function`, { reason: 'not-a-factory', [spec.field]: k })
  }
  return table
}

/** The package named exports, checked before anything is assembled. */
export function readNamedExports(
  id: string,
  entry: string,
  mod: Record<string, unknown>,
  pluginDeclarations: readonly Readonly<AgnesPluginManifestEntry>[] = [],
): PackageModule {
  const out: PackageModule = { id, extensionEntry: entry }
  if (pluginDeclarations.length) {
    out.plugins = Object.freeze(
      pluginDeclarations.map((declaration) => {
        if (!Object.hasOwn(mod, declaration.export))
          throw new HostError('E_EXT_LOAD', `${id}: plugin export ${declaration.export} is missing`, {
            detail: { id, reason: 'plugin-export-missing', export: declaration.export },
          })
        try {
          return Object.freeze({
            declaration,
            entry: normalizePluginExport(mod[declaration.export] as never, declaration),
          })
        } catch {
          throw new HostError('E_EXT_LOAD', `${id}: plugin export ${declaration.export} is invalid`, {
            detail: { id, reason: 'plugin-export-shape', export: declaration.export },
          })
        }
      }),
    )
  }
  for (const spec of FACTORY_EXPORTS) {
    const value = mod[spec.name]
    if (value === undefined) continue
    const table = readFactoryTable(id, value, spec)
    if (spec.name === 'operations') out.operations = table as OperationTable
    else if (spec.name === 'runtimes') out.runtimes = table as NonNullable<PackageModule['runtimes']>
    else if (spec.name === 'ecosystem') out.ecosystem = table as NonNullable<PackageModule['ecosystem']>
    else out.isolatedEcosystem = table as NonNullable<PackageModule['isolatedEcosystem']>
  }
  // presets is data rather than factories, so it is the one export the table above does not cover.
  const presets = readPresetsExport(id, mod)
  if (presets) out.presets = presets
  if (mod.sandboxProvider !== undefined) {
    const provider = mod.sandboxProvider as Partial<SandboxProvider> | null
    if (
      typeof provider !== 'object' ||
      provider === null ||
      typeof provider.id !== 'string' ||
      typeof provider.version !== 'string' ||
      typeof provider.create !== 'function' ||
      (provider.openTransport !== undefined && typeof provider.openTransport !== 'function')
    )
      throw new HostError('E_EXT_LOAD', `${id}: sandboxProvider export is invalid`, {
        detail: { id, reason: 'sandbox-provider' },
      })
    out.sandboxProvider = provider as SandboxProvider
  }
  if (typeof mod.isMemoryPreEffectRefusal === 'function')
    out.isMemoryPreEffectRefusal = mod.isMemoryPreEffectRefusal as NonNullable<
      PackageModule['isMemoryPreEffectRefusal']
    >
  if (mod.sandboxImplementation !== undefined) {
    if (typeof mod.sandboxImplementation !== 'function')
      throw new HostError('E_EXT_LOAD', 'sandboxImplementation must be a function')
    out.sandboxImplementation = mod.sandboxImplementation as NonNullable<
      PackageModule['sandboxImplementation']
    >
  }
  if (mod.sandboxWorkspaceProbe !== undefined) {
    if (typeof mod.sandboxWorkspaceProbe !== 'function')
      throw new HostError('E_EXT_LOAD', `${id}: sandboxWorkspaceProbe export must be a function`, {
        detail: { id, reason: 'not-a-function' },
      })
    out.sandboxWorkspaceProbe = mod.sandboxWorkspaceProbe as SandboxWorkspaceProbeFactory
  }
  if (mod.createDefaultCompactionEngine !== undefined) {
    if (typeof mod.createDefaultCompactionEngine !== 'function')
      throw new HostError('E_EXT_LOAD', 'createDefaultCompactionEngine must be a function')
    out.createDefaultCompactionEngine = mod.createDefaultCompactionEngine as NonNullable<
      PackageModule['createDefaultCompactionEngine']
    >
  }
  if (mod.buildCompactionPlan !== undefined) {
    if (typeof mod.buildCompactionPlan !== 'function')
      throw new HostError('E_EXT_LOAD', `${id}: buildCompactionPlan export must be a function`, {
        detail: { id, reason: 'not-a-function' },
      })
    out.buildCompactionPlan = mod.buildCompactionPlan as BuildCompactionPlan
  }
  if (mod.persistenceProvider !== undefined) {
    let provider: PersistenceProvider
    try {
      provider = definePersistenceProvider(mod.persistenceProvider as PersistenceProvider)
    } catch (error) {
      throw new HostError('E_EXT_LOAD', `${id}: persistenceProvider export is invalid`, {
        detail: {
          id,
          reason: 'persistence-provider',
          message: error instanceof Error ? error.message : String(error),
        },
      })
    }
    if (provider.id === 'sqlite')
      throw new HostError('E_SEAM_INIT', `${id}: the sqlite persistence provider is built in`, {
        detail: { id, provider: provider.id, effect: 'restart-required' },
      })
    out.persistenceProvider = provider
  }
  return out
}

export class MemoryPackageLoader implements PackageLoader {
  constructor(private readonly modules: Record<string, PackageModule>) {}
  async importPackage(id: string): Promise<PackageModule> {
    const m = this.modules[id]
    if (!m) throw new HostError('E_DEP_MISSING', `${id}: not in memory loader`, { detail: { id } })
    return m
  }
}

/**
 * The real loader: resolves a package's entry file from its package.json (`exports['.']`, a
 * string `exports`, or `main`, in that order, defaulting to `./index.js`) and evaluates it
 * through the given module loader (in practice, ext-host's jiti-backed `createLoader`).
 */
export function createJitiPackageLoader(loader: {
  import(file: string): Promise<Record<string, unknown>>
}): PackageLoader {
  return {
    async importPackage(id, dir) {
      const pkgJson = join(dir, 'package.json')
      if (!existsSync(pkgJson))
        throw new HostError('E_DEP_MISSING', `${id}: package.json not found`, { detail: { id } })
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
        name?: unknown
        exports?: Record<string, string> | string
        main?: string
        agnes?: unknown
      }
      if (pkg.name !== undefined && pkg.name !== id)
        throw new HostError('E_EXT_LOAD', `${id}: package manifest name does not match`, {
          detail: { id, reason: 'package-name' },
        })
      let pluginDeclarations: readonly Readonly<AgnesPluginManifestEntry>[]
      try {
        if (
          pkg.agnes !== undefined &&
          (!pkg.agnes || typeof pkg.agnes !== 'object' || Array.isArray(pkg.agnes))
        )
          throw new TypeError('agnes must be an object')
        pluginDeclarations = parseAgnesPluginEntries(
          id,
          (pkg.agnes as Readonly<Record<string, unknown>> | undefined)?.plugins,
        )
      } catch (error) {
        if (error instanceof ProviderError) throw error
        throw new HostError('E_EXT_LOAD', `${id}: plugin manifest is invalid`, {
          detail: { id, reason: 'plugin-manifest' },
        })
      }
      const rel =
        typeof pkg.exports === 'string' ? pkg.exports : (pkg.exports?.['.'] ?? pkg.main ?? './index.js')
      if (typeof rel !== 'string')
        throw new HostError('E_EXT_LOAD', `${id}: package entry must be a string`, {
          detail: { id, reason: 'bad-package-entry' },
        })
      const entry = resolveEntry(dir, rel)
      return readNamedExports(id, entry, await loader.import(entry), pluginDeclarations)
    },
  }
}

function readPresetsExport(id: string, mod: Record<string, unknown>): Record<string, PresetDoc> | undefined {
  if (mod.presets === undefined) return undefined
  const bad = (why: string, detail: Record<string, unknown>): never => {
    throw new HostError('E_EXT_LOAD', `${id}: presets export ${why}`, { detail: { id, ...detail } })
  }
  if (!isPlainObject(mod.presets)) bad('must be an object', { reason: 'not-an-object' })
  for (const [k, v] of Object.entries(mod.presets as Record<string, unknown>))
    if (!isPlainObject(v) || typeof v.name !== 'string')
      bad(`.${k} must be a preset document with a name`, { reason: 'no-name', preset: k })
  return mod.presets as Record<string, PresetDoc>
}

function packageEntry(id: string, dir: string): string {
  const pkgJson = join(dir, 'package.json')
  if (!existsSync(pkgJson))
    throw new HostError('E_DEP_MISSING', `${id}: package.json not found`, { detail: { id } })
  const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
    name?: unknown
    exports?: unknown
    main?: unknown
  }
  if (pkg.name !== id)
    throw new HostError('E_EXT_LOAD', `${id}: package manifest name does not match`, {
      detail: { id, reason: 'package-name' },
    })
  const hasDotExport = isPlainObject(pkg.exports) && Object.hasOwn(pkg.exports, '.')
  const rel =
    pkg.exports !== undefined && !isPlainObject(pkg.exports)
      ? pkg.exports
      : hasDotExport
        ? (pkg.exports as Record<string, unknown>)['.']
        : (pkg.main ?? './index.js')
  if (typeof rel !== 'string' || rel.length === 0)
    throw new HostError('E_EXT_LOAD', `${id}: package entry must be a string`, {
      detail: { id, reason: 'bad-package-entry' },
    })
  return resolveEntry(dir, rel)
}

/**
 * Where a builtin package lives. The plan sketch resolved `${id}/package.json`, but no package in
 * this repository exports that subpath, so the resolve always threw ERR_PACKAGE_PATH_NOT_EXPORTED
 * and every builtin silently fell through to the data-dir fallback -- a wrong directory, not a
 * refusal. Resolve the package entry instead (the `.` export; jiti eats the ts this lands on) and
 * walk up to the nearest package.json whose `name` is the id. A builtin that cannot be located is
 * E_DEP_MISSING: booting against the wrong directory is worse than refusing to boot.
 */
function builtinDir(require: ReturnType<typeof createRequire>, id: string): string {
  let entry: string
  try {
    entry = require.resolve(id)
  } catch {
    throw new HostError('E_DEP_MISSING', `${id}: builtin package is not installed`, { detail: { id } })
  }
  for (let dir = dirname(entry); ; dir = dirname(dir)) {
    const pkgJson = join(dir, 'package.json')
    if (existsSync(pkgJson)) {
      try {
        if ((JSON.parse(readFileSync(pkgJson, 'utf8')) as { name?: string }).name === id) return dir
      } catch {
        // A package.json that does not parse cannot attest a name; keep walking.
      }
    }
    if (dirname(dir) === dir) break
  }
  throw new HostError('E_DEP_MISSING', `${id}: no package.json named ${id} above its resolved entry`, {
    detail: { id },
  })
}

/**
 * The directory every enabled package is imported from: builtins resolve to the
 * copy shipped with this installation, workspace entries resolve under the lock's workspace path,
 * and everything else lands in the per-profile packages cache. Locations only -- which packages may
 * run is decided by profile.packages, not by this map.
 */
export function packageDirs(
  profile: ResolvedProfile,
  opts: { dataDir: string; profileDir: string; lock: Lockfile; hostRoot: string },
): Map<string, string> {
  const require = createRequire(join(opts.hostRoot, 'package.json'))
  const out = new Map<string, string>()
  for (const p of profile.packages) {
    if (!p.enabled) continue
    const entry = opts.lock.packages[p.id]
    if (p.trust === 'builtin') {
      if (p.source !== 'builtin' || p.integrity !== `builtin:${p.version}`)
        throw new HostError('E_LOCK_MISMATCH', `${p.id}: invalid release package identity`)
      out.set(p.id, builtinDir(require, p.id))
      continue
    }
    // Unreachable today: lockState refuses any lock carrying a workspace section (fail-closed), so
    // no boot path can hand packageDirs one.
    if (entry?.source.type === 'workspace' && opts.lock.workspace)
      out.set(
        p.id,
        resolve(opts.profileDir, opts.lock.workspace.path, entry.source.ref.slice('workspace:'.length)),
      )
    else out.set(p.id, packageDir(opts.dataDir, profile.name, p.id))
  }
  return out
}
