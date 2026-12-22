import type { Prompter, SeamAdapters } from '@agnes/host-extensions/contracts/adapters'

export type { Prompter, SeamAdapters } from '@agnes/host-extensions/contracts/adapters'

import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { isAbsolute, join, posix, resolve } from 'node:path'
import type { ApprovalAnswer, ApprovalRequest, FsPolicy, FsRule, Verdict } from '@agnes/core'
import { validateFsPolicy } from '@agnes/core'
import type { PersistenceMetadataNamespace, PersistenceProvider, SandboxProvider } from '@agnes/extension-api'
import { HostError } from '@agnes/host-common/errors'
import type { ResolvedProfile } from '@agnes/host-common/profile/types'
import { assertSessionTreeStorePath } from '@agnes/host-common/session-tree-schema'
import type { PackageModule } from '@agnes/host-extensions/assemble/packages'
import {
  createExec,
  createPolicyExec,
  createProbeExec,
  type ExecAdapter,
  type ExecGateState,
} from '@agnes/host-infrastructure/adapters/exec'
import { createRemoteExec } from '@agnes/host-infrastructure/adapters/exec-remote'
import { resolveFileSecretsDirectory } from '@agnes/host-infrastructure/adapters/file-secrets-dir'
import { createFs, type FencedFs, type FsBinding, type HostFs } from '@agnes/host-infrastructure/adapters/fs'
import type { FsIo } from '@agnes/host-infrastructure/adapters/fs-io'
import { localFsIo, localRealpathSync } from '@agnes/host-infrastructure/adapters/fs-io-local'
import { createRemoteFsIo } from '@agnes/host-infrastructure/adapters/fs-io-remote'
import {
  createPlatform,
  type PlatformBackend,
  type SandboxBackendReport,
} from '@agnes/host-infrastructure/adapters/platform'
import {
  type PowerShellDescriptor,
  PowerShellUnavailable,
  resolveConfiguredExecutionPowerShell,
  resolveConfiguredPowerShell,
} from '@agnes/host-infrastructure/adapters/powershell'
import {
  powerShellCommand,
  powerShellDescription,
} from '@agnes/host-infrastructure/adapters/powershell-command'
import type { RemoteTransport } from '@agnes/host-infrastructure/adapters/remote-transport'
import {
  composeSecrets,
  createSecretsEnv,
  createSecretsFile,
  type SecretResolver,
} from '@agnes/host-infrastructure/adapters/secrets'
import {
  createSessionWorkspaceAdapterFactory,
  type SessionWorkspaceAdapterFactory,
} from '@agnes/host-infrastructure/adapters/session-workspace'
import {
  type HostPersistence,
  openConfiguredPersistence,
} from '@agnes/host-infrastructure/adapters/storage-provider'
import type { TableStore } from '@agnes/host-infrastructure/adapters/storage-sqlite'
import {
  createSandboxDispatchExec,
  type SandboxProviderSlot,
  sandboxProviderIdFrom,
} from '@agnes/host-providers/adapters/sandbox-providers'
import { WORKSPACE_SECRET_DIRS } from '@agnes/protocol'
import { RemoteWorkspacePool } from '@agnes/sandbox-remote'

export type AdapterBundle = {
  storage: HostPersistence
  fs: FencedFs
  dataFs: FencedFs
  exec: ExecAdapter
  platform: PlatformBackend
  readonly powerShell?: PowerShellDescriptor
  readonly powerShellUnavailable?: PowerShellUnavailable
  readonly windowsNodeExecutable?: string
  secrets: SecretResolver
  /**
   * Atomically replaces the bootstrap fence with the sandbox seam's full policy. Validates the
   * contract, requires the host-integrity floor to be present, pins the digest the exec gate then
   * enforces, and refuses - poisoning the fence to deny-all - on any mismatch, because a half-bound
   * policy is worse than none.
   */
  bindFsPolicy(policy: FsPolicy): void
  /** The digest of the policy the workspace FsOps is enforcing, or null before binding. */
  fsBinding(): { policyDigest: string | null }
  /** The sandbox seam states its process posture here; the policy-bound exec enforces it. */
  declareExecGate(state: ExecGateState): void
  /** Feeds only the sandbox seam's completed runtime probe back into platform capabilities. */
  reportSandboxBackend(report: SandboxBackendReport): void
  execGate(): ExecGateState
  /** A raw spawner for the sandbox factory's init window only; revoke ends it. */
  createProbeExec(): { run: ExecAdapter['run']; revoke(): void }
  /** The policy-bound exec every seam is handed. The raw spawner never leaves this bundle. */
  policyExec: ExecAdapter['run']
  /**
   * Present only when this deployment is in remote mode: `undefined` in every local
   * deployment, unchanged from before this field existed. `sandboxHostServices()` hands the same
   * handle to the sandbox factory; nothing else in this bundle opens or closes it.
   */
  transport?: RemoteTransport
  /** Per-session workspace resources. No assembly-wide workspace directory is created. */
  openWorkspace: SessionWorkspaceAdapterFactory['openWorkspace']
  openFence: SessionWorkspaceAdapterFactory['openFence']
  close(): Promise<void>
}
/**
 * The digest of a policy the host itself compiled (the bootstrap fence, the data-directory fence).
 * A seam-supplied policy arrives with the digest its own compiler computed; the host treats that
 * as opaque and never rewrites it, so the two digest families never have to agree on an algorithm.
 */
function hostDigest(policy: { workspaceRoot: string; rules: readonly FsRule[] }): string {
  const canonical = JSON.stringify([
    'agnes.host-fs-policy',
    1,
    policy.workspaceRoot,
    policy.rules.map((r) => [r.path, r.effect, r.hard, r.source]),
  ])
  return createHash('sha256').update(canonical).digest('hex')
}

const segmentsOf = (path: string): string[] => path.split(/[\\/]+/).filter((s) => s !== '')

export const samePlatformPath = (left: string, right: string, caseSensitive: boolean): boolean => {
  const normalize = (value: string): string => {
    const identity = segmentsOf(value).join('/')
    return caseSensitive ? identity : identity.toLowerCase()
  }
  return normalize(left) === normalize(right)
}

/** Canonical, or the lexical spelling when the path does not exist yet to be realpath'ed. */
const canonicalRoot = (path: string): string => {
  try {
    return localRealpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Host-owned workspace settings; all other package config remains opaque. */
function remoteWorkspaceConfig(config: Record<string, unknown>): {
  rootTemplate: string
  keepOnClose: boolean
  providerTtlMs: number
} {
  const root = config.rootTemplate
  if (
    typeof root !== 'string' ||
    !posix.isAbsolute(root) ||
    root.includes('\0') ||
    root.includes('\\') ||
    root.split('{session}').length !== 2 ||
    root.split('/').some((p) => p === '.' || p === '..')
  )
    throw new HostError('E_SEAM_INIT', 'rootTemplate must be an absolute remote path with one {session}', {
      detail: { seam: 'sandbox', reason: 'malformed-remote-config' },
    })
  if (config.keepOnClose !== undefined && typeof config.keepOnClose !== 'boolean')
    throw new HostError('E_SEAM_INIT', 'keepOnClose must be a boolean')
  const providerTtlMs = config.providerTtlMs ?? 86_400_000
  if (!Number.isSafeInteger(providerTtlMs) || (providerTtlMs as number) < 0)
    throw new HostError('E_SEAM_INIT', 'providerTtlMs must be a non-negative safe integer')
  return {
    rootTemplate: root,
    keepOnClose: config.keepOnClose ?? false,
    providerTtlMs: providerTtlMs as number,
  }
}

/**
 * The package that supplies the selected sandbox provider when that provider runs commands on
 * another machine. Only the selected provider's channel is opened; an unselected package that
 * exports one is left alone.
 */
export function remoteSandboxModule(
  profile: Pick<ResolvedProfile, 'sandbox'>,
  modules: ReadonlyMap<string, PackageModule> | undefined,
):
  | { packageId: string; provider: SandboxProvider & Required<Pick<SandboxProvider, 'openTransport'>> }
  | undefined {
  const id = sandboxProviderIdFrom(profile)
  for (const [packageId, mod] of modules ?? []) {
    const provider = mod.sandboxProvider
    if (provider?.id === id && provider.openTransport)
      return {
        packageId,
        provider: provider as SandboxProvider & Required<Pick<SandboxProvider, 'openTransport'>>,
      }
  }
  return undefined
}

function assertTransport(value: unknown): asserts value is RemoteTransport {
  for (const method of ['exec', 'upload', 'download', 'alive', 'close'])
    if (
      value === null ||
      typeof value !== 'object' ||
      typeof (value as Record<string, unknown>)[method] !== 'function'
    )
      throw new HostError('E_SEAM_INIT', `transport is missing ${method}`, { detail: { method } })
}

export async function openAdapters(
  profile: ResolvedProfile,
  opts: {
    dataDir: string
    workspaceRoot: string
    secretsDir?: string
    platform?: PlatformBackend
    windowsNodeExecutable?: string
    env?: NodeJS.ProcessEnv
    /** The storage the workspace fence runs over; the local disk unless a caller supplies another io. */
    workspaceIo?: FsIo
    modules?: ReadonlyMap<string, PackageModule>
    signal?: AbortSignal
    /**
     * When set, session exec consults the provider selected into this slot.
     * The local id keeps the host spawner. Probes stay on that spawner.
     */
    sandboxDispatch?: SandboxProviderSlot
    /** Skill directories the workspace fence may read; ignored in remote mode. */
    skillReadRoots?: (sessionKey?: string) => readonly string[]
    /** The installation's own state: readable but never writable by the file tools under full access. */
    fullAccessReadOnlyRoots?: () => readonly string[]
    /** The installation homes whose files are agh configuration: never offered a lasting approval. */
    configHomes?: () => readonly string[]
    /** A session's own environment, applied to each of its commands. */
    sessionEnvironment?: (sessionKey: string) => import('@agnes/protocol').SessionEnvironment | undefined
    /** Selects the session store. Omitted means the built-in `sqlite` provider. A change applies on the next start. */
    persistence?: { provider?: string }
    /** Providers already loaded, in addition to package exports named `persistenceProvider`. */
    persistenceProviders?: readonly PersistenceProvider[]
  },
): Promise<AdapterBundle> {
  assertSessionTreeStorePath(opts.dataDir)
  mkdirSync(opts.dataDir, { recursive: true })
  const platform = opts.platform ?? createPlatform()
  await platform.probe({ root: opts.workspaceRoot })
  let transport: RemoteTransport | undefined
  let remotePool: RemoteWorkspacePool | undefined
  let storage: HostPersistence | undefined
  try {
    let secrets: SecretResolver
    switch (profile.adapters.secrets.kind) {
      case 'file':
        secrets = composeSecrets(
          createSecretsFile({
            dir: resolveFileSecretsDirectory({
              path: profile.adapters.secrets.path,
              override: opts.secretsDir,
              dataDir: opts.dataDir,
            }),
          }),
          createSecretsEnv(),
        )
        break
      case 'env':
        secrets = createSecretsEnv()
        break
      default:
        throw new HostError('E_SEAM_INIT', 'secrets kind vault is v0.x', {
          detail: { seam: 'secrets', reason: 'vault v0.x' },
        })
    }
    const signal = opts.signal ?? new AbortController().signal
    signal.throwIfAborted()
    const remote = remoteSandboxModule(profile, opts.modules)
    if (remote !== undefined) {
      const config = profile.packages.find((p) => p.id === remote.packageId && p.enabled)?.config
      if (!config) throw new HostError('E_SEAM_INIT', 'a remote sandbox provider requires package config')
      const workspace = remoteWorkspaceConfig(config)
      const opened: unknown = await remote.provider.openTransport(config, {
        secret: (ref) => secrets.resolve(ref),
        dataDir: opts.dataDir,
        signal,
      })
      try {
        assertTransport(opened)
      } catch (error) {
        if (
          opened !== null &&
          typeof opened === 'object' &&
          'close' in opened &&
          typeof opened.close === 'function'
        )
          try {
            await opened.close()
          } catch {
            /* Preserve the shape failure. */
          }
        throw error
      }
      transport = opened
      signal.throwIfAborted()
      remotePool = new RemoteWorkspacePool({
        transport,
        ...workspace,
        closeTransport: false,
      })
    }
    const sea = process.getBuiltinModule('node:sea').isSea()
    const windowsNodeExecutable = opts.windowsNodeExecutable ?? (sea ? undefined : process.execPath)
    if (
      platform.os === 'win32' &&
      platform.matches() &&
      (!windowsNodeExecutable ||
        !isAbsolute(windowsNodeExecutable) ||
        (sea && samePlatformPath(windowsNodeExecutable, process.execPath, false)))
    )
      throw new HostError(
        'E_DEP_MISSING',
        'Windows execution requires an absolute Node runtime separate from the SEA executable',
      )
    const shellEnv = { ...process.env, ...opts.env }
    const needsRestrictedShell = (profile.permissions?.allowed ?? ['workspace-write']).some(
      (permission) => permission !== 'full-access',
    )
    let powerShellUnavailable: PowerShellUnavailable | undefined
    const powerShell =
      platform.os === 'win32' && platform.matches() && windowsNodeExecutable
        ? await ((shellEnv.AGNES_POWERSHELL ?? 'auto') === 'auto'
            ? resolveConfiguredExecutionPowerShell(
                shellEnv,
                windowsNodeExecutable,
                needsRestrictedShell,
              ).catch((error: unknown) => {
                if (!(error instanceof PowerShellUnavailable)) throw error
                powerShellUnavailable = error
              })
            : resolveConfiguredPowerShell(shellEnv))
        : undefined
    const exec = createExec({
      killTree: (pid) => platform.killTree(pid),
      detached: platform.os !== 'win32',
      ...(platform.os === 'win32' && platform.matches() && windowsNodeExecutable
        ? { windowsNodeExecutable }
        : {}),
      ...(powerShell ? { windowsPowerShell: powerShell } : {}),
    })
    const persistenceProviderId = opts.persistence?.provider ?? profile.persistence?.provider
    const openedStorage = await openConfiguredPersistence({
      dataDir: opts.dataDir,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(persistenceProviderId !== undefined ? { providerId: persistenceProviderId } : {}),
      ...(opts.modules ? { modules: opts.modules } : {}),
      ...(opts.persistenceProviders ? { providers: opts.persistenceProviders } : {}),
    })
    storage = openedStorage
    // Under a remote deployment the workspace is a volume on another machine, so the case semantics
    // below cannot be measured here: `platform.fs().caseSensitive` probes THIS machine's volume at
    // `opts.workspaceRoot`, which is a remote spelling. The value has to be chosen, and `false`
    // ("fold case") is the fail-safe choice, because folding makes `decideFsPath` match MORE
    // spellings on every rule and the two rule kinds want that in opposite ways:
    //   - An `allow` rule (the workspace root) exists to grant coverage. Matching more spellings of
    //     it grants coverage to a name that is the same directory anyway - no new reach.
    //   - A `deny`/hard-deny rule (`.git`, the credential store) exists to withhold. Matching FEWER
    //     spellings of it is the dangerous direction: with `caseSensitive: true`, `<root>/.GIT` does
    //     not match the `.git` deny (exact-string comparison) yet still matches the workspace allow
    //     (ancestry is case-blind), so on a remote volume that really is case-insensitive the fence
    //     and the gated exec both admit the very file the deny names.
    // The residual risk folding does NOT cover: on a genuinely case-sensitive remote host holding
    // two different files whose names differ only by case, the fence treats them as one path and may
    // refuse the one that should have been allowed. That is over-blocking - a functionality cost, not
    // a safety gap - and Stage A accepts it in exchange for keeping the denies effective. Measuring
    // the real remote volume is Stage B's job (see the open boundary list in the execution record).
    const caseSensitive = transport ? false : platform.fs().caseSensitive
    // workspaceRoot is required, not defaulted to the process working directory: a session opened
    // elsewhere would otherwise read and write outside its own workspace, because the fence would be
    // pinned to wherever the host process happened to start.
    //
    // In remote mode it is a remote-absolute path, so `canonicalRoot`'s local realpath is
    // wrong twice over: it is a local syscall about a remote path, and where that spelling happens to
    // exist locally too (`/tmp`, `/home/<same name>`, a symlinked `/var`) it silently rewrites the
    // fence's root to the LOCAL realpath of a remote directory. The remote spelling is normalized
    // lexically instead and otherwise taken as given.
    const canonicalWorkspace = (path: string): string =>
      transport ? posix.normalize(path) : canonicalRoot(path)
    const workspaceRoot = canonicalWorkspace(opts.workspaceRoot)
    // `.git` and the credential store are this installation's own integrity, not the deployment's
    // preference. The bootstrap fence carries exactly them plus the workspace allow, it exists so
    // trusted seam factories can run before the sandbox seam's full policy is compiled, and it is
    // replaced - atomically, floor-checked, digest-pinned - when that policy binds. It never narrows
    // into nothing: a failed bind leaves a fence that refuses everything.
    const floorRules = (root: string): FsRule[] => [
      { effect: 'deny', path: join(root, '.git'), source: 'host-integrity', hard: true },
      ...WORKSPACE_SECRET_DIRS.map(
        (dir): FsRule => ({ effect: 'deny', path: join(root, dir), source: 'host-integrity', hard: true }),
      ),
    ]
    const bootstrapRules: FsRule[] = [
      { effect: 'allow', path: workspaceRoot, source: 'workspace', hard: false },
      ...floorRules(workspaceRoot),
    ]
    const bootstrapPolicy: FsPolicy = {
      workspaceRoot,
      rules: bootstrapRules,
      networkAllow: [],
      digest: hostDigest({ workspaceRoot, rules: bootstrapRules }),
    }

    // The single cell the fence reads on every operation. Binding swaps the whole object; there is
    // no intermediate state in which some rules are old and some are new.
    const holder: { current: FsBinding; bound: string | null } = {
      current: { policy: bootstrapPolicy, caseSensitive },
      bound: null,
    }
    let gate: ExecGateState = { backend: 'none', onUnavailable: 'deny' }
    // The fence itself is not new for remote mode - it is the same createFs from step 0, reading the
    // same holder - only the io underneath it changes: derived from the live transport when this
    // deployment is remote, the caller's io (or the local disk) when it is not.
    const fs = createFs(
      () => holder.current,
      transport ? createRemoteFsIo(transport) : (opts.workspaceIo ?? localFsIo),
      transport ? undefined : opts.skillReadRoots,
    )

    const dataRoot = canonicalRoot(opts.dataDir)
    // The data directory's own fence. A seam living in dataDir has no business reading the secret
    // store, the session database or another package's table files through a file handle - it reaches
    // its own tables through storage.table() - and the audit log is the host's, not a seam's.
    const dataRules: FsRule[] = [
      { effect: 'allow', path: dataRoot, source: 'data', hard: false },
      { effect: 'deny', path: join(dataRoot, 'secrets'), source: 'host-integrity', hard: true },
      { effect: 'deny', path: join(dataRoot, 'tables'), source: 'host-integrity', hard: true },
      { effect: 'deny', path: join(dataRoot, 'audit'), source: 'host-integrity', hard: true },
      { effect: 'deny', path: join(dataRoot, 'sessions.db'), source: 'host-integrity', hard: true },
    ]
    const dataPolicy: FsPolicy = {
      workspaceRoot: dataRoot,
      rules: dataRules,
      networkAllow: [],
      digest: hostDigest({ workspaceRoot: dataRoot, rules: dataRules }),
    }
    // The installation's own store is never anywhere but the local disk, whatever the workspace is on.
    const dataFs = createFs(() => ({ policy: dataPolicy, caseSensitive }), localFsIo)

    // The one exec gate, for every deployment. Spec §4.6: remote mode keeps all four checks and
    // swaps only `inner`, so a seam's exec still has to carry a live binding, still has its cwd
    // authorized against the bound file policy (here over the remote fence, since `fs` above sits on
    // `createRemoteFsIo`), and still meets the backend gate - it simply lands on the remote host
    // instead of this one. Handing the sandbox seam the raw transport to call directly would put
    // every one of those checks out of the path; the seam reaches this function through
    // `toSeamAdapters`, exactly like every other seam.
    // Remote mode still swaps only the runner. A dispatch slot wraps the local
    // spawner so a later startup selection can replace it without moving probes.
    const sessionExec = transport
      ? createRemoteExec(transport)
      : opts.sandboxDispatch
        ? createSandboxDispatchExec(exec, opts.sandboxDispatch)
        : exec
    const policyExec = createPolicyExec(sessionExec, {
      policy: () => holder.current.policy,
      boundDigest: () => holder.bound,
      state: () => gate,
      authorizeCwd: (cwd) => fs.resolveInside(cwd),
    })
    const sessionWorkspaces = createSessionWorkspaceAdapterFactory({
      platform,
      exec: sessionExec,
      ...(transport && remotePool ? { transport, remotePool } : {}),
      ...(transport || !opts.skillReadRoots ? {} : { skillReadRoots: opts.skillReadRoots }),
      ...(transport || !opts.fullAccessReadOnlyRoots
        ? {}
        : { fullAccessReadOnlyRoots: opts.fullAccessReadOnlyRoots }),
      ...(transport || !opts.configHomes ? {} : { configHomes: opts.configHomes }),
      ...(opts.sessionEnvironment ? { sessionEnvironment: opts.sessionEnvironment } : {}),
    })

    return {
      storage: openedStorage,
      ...(powerShell ? { powerShell } : {}),
      ...(powerShellUnavailable ? { powerShellUnavailable } : {}),
      ...(platform.os === 'win32' && platform.matches() && windowsNodeExecutable
        ? { windowsNodeExecutable }
        : {}),
      ...(transport ? { transport } : {}),
      openWorkspace: sessionWorkspaces.openWorkspace,
      openFence: sessionWorkspaces.openFence,
      fs,
      dataFs,
      exec,
      platform,
      secrets,
      fsBinding: () => ({ policyDigest: holder.bound }),
      declareExecGate: (state) => {
        gate = state
      },
      reportSandboxBackend: (report) => platform.recordSandboxBackend(report),
      execGate: () => gate,
      // The factory's init-window spawner runs wherever this deployment runs: probing the local
      // machine to decide a remote deployment's posture would measure the wrong host.
      createProbeExec: () => createProbeExec(transport ? sessionExec : exec),
      policyExec,
      bindFsPolicy(policy) {
        const refuse = (reason: string): never => {
          // Deny everything from here on: the assembly is about to unwind, and nothing that captured
          // the fs handle may keep using the bootstrap fence in the meantime.
          const shut: FsPolicy = {
            workspaceRoot,
            rules: [],
            networkAllow: [],
            digest: hostDigest({ workspaceRoot, rules: [] }),
          }
          holder.current = { policy: shut, caseSensitive }
          throw new HostError('E_SEAM_INIT', `the sandbox file policy cannot be bound: ${reason}`, {
            detail: { seam: 'sandbox', reason },
          })
        }
        try {
          validateFsPolicy(policy)
        } catch (e) {
          refuse(e instanceof Error ? e.message : String(e))
        }
        // The fence serves one workspace; a policy compiled against another root is not this host's
        // to enforce.
        const claimed = canonicalWorkspace(policy.workspaceRoot)
        if (!samePlatformPath(claimed, workspaceRoot, caseSensitive))
          refuse('the policy names a different workspace root than this host serves')
        // The floor is not negotiable: a policy without the host-integrity hard denies would hand
        // out .git and the credential store, whatever else it says.
        const hasFloor = floorRules(workspaceRoot).every((floor) =>
          policy.rules.some(
            (rule) =>
              rule.hard && rule.effect === 'deny' && samePlatformPath(rule.path, floor.path, caseSensitive),
          ),
        )
        if (!hasFloor) refuse('the policy does not carry the host-integrity floor')
        holder.current = { policy, caseSensitive }
        holder.bound = policy.digest
      },
      async close() {
        // Attempt every owned cleanup, retaining the first failure for the caller.
        const errors: unknown[] = []
        for (const close of [
          () => exec.killAll(),
          () => openedStorage.close(),
          async () => {
            await remotePool?.close()
          },
          async () => {
            await transport?.close()
          },
        ]) {
          try {
            await close()
          } catch (error) {
            errors.push(error)
          }
        }
        if (errors.length) throw errors[0]
      },
    }
  } catch (e) {
    // What this function opened, this function closes. Cleanup failures are swallowed rather than
    // replacing `e`: the caller needs the failure that actually stopped the assembly, and a
    // transport that cannot be closed is not something the caller can act on differently.
    await storage?.close().catch(() => {})
    await remotePool?.close().catch(() => {})
    await transport?.close().catch(() => {})
    throw e
  }
}

export {
  openConfiguredPersistence,
  sqlitePersistenceProvider,
} from '@agnes/host-infrastructure/adapters/storage-provider'

function lazyPackageTables(storage: HostPersistence, owner: string): TableStore {
  let opened: TableStore | undefined
  return {
    table(name) {
      opened ??= storage.tables(owner)
      return opened.table(name)
    },
  }
}

export function toSeamAdapters(b: AdapterBundle, opts: { owner: string; prompter?: Prompter }): SeamAdapters {
  return {
    ...(b.powerShell ? { shell: { description: powerShellDescription(b.powerShell) } } : {}),
    fs: b.fs,
    dataFs: b.dataFs,
    // Every seam - not only sandbox - gets the policy-bound exec. The raw spawner is the host's
    // own and, for the sandbox factory's init window alone, the revocable probe.
    exec: b.policyExec,
    platform: b.platform,
    storage: {
      ...lazyPackageTables(b.storage, opts.owner),
      namespace: (name) => b.storage.metadata.namespace(opts.owner, name),
    },
    ...(opts.prompter ? { prompter: opts.prompter } : {}),
  }
}

export * from '@agnes/host-infrastructure/adapters/exec'
export * from '@agnes/host-infrastructure/adapters/fs'
export * from '@agnes/host-infrastructure/adapters/net'
export * from '@agnes/host-infrastructure/adapters/platform'
export * from '@agnes/host-infrastructure/adapters/secrets'
export * from '@agnes/host-infrastructure/adapters/session-workspace'
export * from '@agnes/host-infrastructure/adapters/sql-guard'
export * from '@agnes/host-infrastructure/adapters/storage-sqlite'
