import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pluginManifest, pluginSource, profilePatch } from './model.js'
import { prepareProbe } from './probe-build.js'
import { childEnvironment, OwnedProcess, type ReadIdentity, withOwnedProcess } from './processes.js'
import { fileHash, importPublic, releaseArtifacts, resolvePublicExport } from './revision.js'
import { measureTurn } from './turn.js'

type Build = (options: Record<string, unknown>) => Promise<unknown>
/** Controller tooling is separate; every product import is resolved at the selected package owner. */
export async function prepareReleaseFixture(checkout: string, directory: string) {
  const { build } = createRequire(new URL('../../packages/cli/package.json', import.meta.url))('esbuild') as {
    build: Build
  }
  const imports = ['@agnes/sdk', '@agnes/protocol/gen/model'].map((specifier) => {
    const path = resolvePublicExport(checkout, specifier)
    return { specifier, path, sha256: fileHash(path) }
  })
  const sdkPath = join(directory, 'sdk.mjs'),
    pluginDir = join(directory, 'plugin')
  mkdirSync(pluginDir, { mode: 0o700 })
  const source = pluginSource()
  const [sdkImport, schemaImport] = imports
  if (!sdkImport || !schemaImport) throw new Error('public build imports unavailable')
  const sdkEntry = sdkImport.path,
    schemaEntry = schemaImport.path
  const common = { bundle: true, platform: 'node', format: 'esm', target: 'node24', logLevel: 'silent' }
  await build({
    ...common,
    entryPoints: [sdkEntry],
    outfile: sdkPath,
    banner: {
      js: "import { createRequire as __benchRequire } from 'node:module'; const require = __benchRequire(import.meta.url);",
    },
  })
  await build({
    ...common,
    stdin: {
      contents: source,
      sourcefile: 'observer-bench-fixture.mjs',
      resolveDir: join(checkout, 'packages/cli'),
      loader: 'js',
    },
    outfile: join(pluginDir, 'index.mjs'),
    external: ['@agnes/plugin-runtime', '@sinclair/typebox'],
    plugins: [
      {
        name: 'selected-public-schema',
        setup(builder: { onResolve(filter: { filter: RegExp }, resolver: () => { path: string }): void }) {
          builder.onResolve({ filter: /^@agnes\/protocol\/gen\/model$/ }, () => ({ path: schemaEntry }))
        },
      },
    ],
  })
  writeFileSync(join(pluginDir, 'package.json'), `${JSON.stringify(pluginManifest(), null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  })
  const { InferenceEvent } = await importPublic(checkout, '@agnes/protocol/gen/model')
  return {
    imports,
    sourceSha256: createHash('sha256').update(source).digest('hex'),
    schema: {
      sha256: fileHash(schemaEntry),
      observation: Object.hasOwn(InferenceEvent.$defs ?? {}, 'TokenObservation')
        ? 'supported'
        : 'unsupported-legacy',
    },
    plugin: { path: pluginDir, sha256: fileHash(join(pluginDir, 'index.mjs')) },
    sdk: { path: sdkPath, sha256: fileHash(sdkPath) },
  }
}
async function waitFor<T>(read: () => Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const end = performance.now() + timeoutMs
  while (performance.now() < end) {
    const result = await read()
    if (result !== undefined) return result
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('owned release process readiness unavailable')
}
/**
 * Tiny real Host/Worker/Core path on already built artifacts. Always functional, never a perf gate.
 * `default` enables no Observer channel and must leave no Observer files; `channel2` first enables
 * local usage recording through the owner policy methods and waits for the session's local records.
 */
export async function releaseSmoke(
  checkout: string,
  directory: string,
  scenario: 'default' | 'channel2' = 'default',
) {
  const builds = releaseArtifacts(checkout)
  const prepared = await prepareReleaseFixture(checkout, directory)
  const { defaultProcessIdentity } = await importPublic(
    checkout,
    '@agnes/host-infrastructure/adapters/process-identity-default',
    'packages/host/package.json',
  )
  const identity: ReadIdentity = defaultProcessIdentity
  if ((await identity(process.pid)).state !== 'alive')
    throw new Error('owned PID identity unavailable on this platform')
  const home = join(directory, 'home'),
    workspace = join(directory, 'workspace')
  mkdirSync(home, { mode: 0o700 })
  mkdirSync(workspace, { mode: 0o700 })
  const { initializeHome } = await importPublic(checkout, '@agnes/host')
  initializeHome(home, 'local-dev')
  writeFileSync(join(home, 'profiles/local-dev/community-discovery.json'), '{"enabled":false}\n', {
    mode: 0o600,
  })
  const probeDirectory = join(directory, 'process-probes')
  mkdirSync(probeDirectory, { mode: 0o700 })
  const probe = await prepareProbe(probeDirectory)
  const env = childEnvironment(home, {
    NODE_OPTIONS: `--import=${pathToFileURL(probe.path).href}`,
    AGH_BENCH_PROBE_DIR: probeDirectory,
    AGH_BENCH_PROBE_TOKEN: 'release',
    AGH_BENCH_WRITE_ROOT: home,
    AGH_TELEMETRY_DISABLED: '1',
  })
  const daemon = builds.find((item) => item.name === 'daemon.mjs')?.path
  const cli = builds.find((item) => item.name === 'agnes.mjs')?.path
  if (!daemon || !cli) throw new Error('built release entries unavailable')
  const sdk = await import(pathToFileURL(prepared.sdk.path).href)
  const { readDaemonDiscovery, resolveDaemonScope } = await importPublic(checkout, '@agnes/daemon')
  const scope = await resolveDaemonScope({ home, workspace, profile: 'local-dev', env })
  const lifecycle: Record<string, unknown>[] = []
  const lifecycleFile = join(directory, 'lifecycle.json')
  const note = (stage: string, detail: Record<string, unknown> = {}) => {
    if (lifecycle.length >= 32) throw new Error('functional lifecycle record bound exceeded')
    lifecycle.push({ stage, ...detail })
    writeFileSync(lifecycleFile, `${JSON.stringify(lifecycle, null, 2)}\n`, { mode: 0o600 })
  }
  const start = () =>
    OwnedProcess.start(
      [process.execPath, daemon, '--profile', 'local-dev', '--workspace', workspace, '--home', home],
      { cwd: workspace, env, identity },
    )
  let child: OwnedProcess
  // biome-ignore lint/suspicious/noExplicitAny: load either revision SDK dynamically; results are validated below.
  let client: any
  const connect = async () => {
    const owner = await waitFor(async () => {
      const discovery = await readDaemonDiscovery(scope, { processIdentity: identity })
      if (!discovery || discovery.owner.pid !== child.pid) return undefined
      return { ...discovery.owner, socketPath: discovery.socketPath }
    })
    note('daemon-ready-owner-matched', { pid: owner.pid, processStartId: owner.processStartId })
    client = sdk.createClient({
      journal: sdk.memoryJournal(),
      bufferLimit: 128,
      sessionRestoreHistory: 'none',
      transport: releaseTransport(owner),
    })
    await client.initialize()
    note('sdk-initialized', { pid: owner.pid })
  }
  return withOwnedProcess(
    start,
    async (owned) => {
      child = owned
      try {
        note('daemon-started', { pid: child.pid })
        await connect()
        // Normal review/trust/publication path, scoped to the already-owned daemon and fresh home.
        const installed = await withOwnedProcess(
          () =>
            OwnedProcess.start([process.execPath, cli, 'plugins', 'add', prepared.plugin.path, '--yes'], {
              cwd: workspace,
              env,
              identity,
            }),
          async (installer) => {
            note('plugin-install-started', { pid: installer.pid })
            let installationTimer: ReturnType<typeof setTimeout> | undefined
            try {
              const exit = await Promise.race([
                installer.exited,
                new Promise<never>((_, reject) => {
                  installationTimer = setTimeout(
                    () => reject(new Error('owned plugin install deadline')),
                    120_000,
                  )
                }),
              ])
              return { pid: installer.pid, exit }
            } finally {
              clearTimeout(installationTimer)
            }
          },
        )
        note('plugin-install-exited', {
          pid: installed.pid,
          exit: installed.exit,
          identityAfter: await identity(installed.pid),
        })
        if (installed.exit.code !== 0) throw new Error('ordinary benchmark plugin installation failed')
        await client.close()
        client = undefined
        await child.drain()
        note('daemon-stopped-for-profile', {
          pid: child.pid,
          exit: await child.exited,
          identityAfter: await identity(child.pid),
        })
        writeFileSync(join(home, 'profiles/local-dev/profile.yaml'), `${JSON.stringify(profilePatch())}\n`, {
          mode: 0o600,
        })
        child = await start()
        note('daemon-restarted', { pid: child.pid })
        await connect()
        await client.workspace.add(workspace)
        note('workspace-admitted')
        if (scenario === 'channel2') {
          await enableLocalUsage(client)
          note('local-usage-enabled')
        }
        const session = await client.createSession({ cwd: workspace, permission: 'read-only' })
        note('session-created', { sessionId: session.id })
        await selectFixedModel(session)
        note('fixed-model-selected')
        const turns = []
        for (let i = 0; i < 2; i++) {
          const turn = await measureTurn(session)
          if (
            turn.toolCalls !== 1 ||
            turn.toolResults !== 1 ||
            turn.toolErrors !== 0 ||
            turn.textBytes !== 1024 ||
            turn.usageRecords !== 2
          )
            throw new Error('fixed release workload diverged')
          turns.push(turn)
          note('public-sdk-turn-completed', { ...turn })
        }
        const observer = join(home, 'observability')
        if (scenario === 'default' && existsSync(observer))
          throw new Error('default scenario wrote Observer files with no channel enabled')
        if (scenario === 'channel2') {
          await waitFor(async () => {
            const status = await client.request('_agnes/v1/admin.observer.status', { sessionId: session.id })
            return status?.state === 'active' ? status : undefined
          })
          note('local-usage-recorded')
        }
        return {
          status: 'functional' as const,
          scenario:
            scenario === 'default'
              ? 'default/no-channel synthetic turns'
              : 'channel2/local-usage synthetic turns',
          performanceAcceptance: 'unverified' as const,
          prepared,
          lifecycle,
          lifecycleFile,
          probe,
          probeDirectory,
          processTreeCoverage:
            'unverified: complete descendant census and final native/write/histogram coverage unavailable',
          builds,
          turns,
        }
      } catch (error) {
        const code =
          typeof error === 'object' && error !== null && 'data' in error
            ? (error.data as { code?: unknown }).code
            : undefined
        try {
          note('release-refused', {
            code: typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'UNVERIFIED',
          })
        } catch {
          /* Keep the original failure if recording is unavailable. */
        }
        throw error
      }
    },
    async () => {
      try {
        await client?.close()
      } finally {
        await child.drain()
        note('daemon-final-cleanup', {
          pid: child.pid,
          exit: await child.exited,
          identityAfter: await identity(child.pid),
        })
        note('observed-process-cleanup', await releaseProbeCleanup(probeDirectory, identity))
      }
    },
  )
}

/** The owner enables channel 2 (local recording only, no destination) on a fresh home's policy. */
// biome-ignore lint/suspicious/noExplicitAny: the selected revision's SDK client is loaded dynamically.
async function enableLocalUsage(client: any) {
  const initial = await client.request('_agnes/v1/admin.observer.get', {})
  if (!initial?.precondition || !initial.canNewNamespace) throw new Error('observer policy setup unavailable')
  const ready = await client.request('_agnes/v1/admin.observer.enrollPolicy', {
    mode: 'newNamespace',
    precondition: initial.precondition,
    abandonPreviousObserverPermissions: true,
  })
  if (ready?.state !== 'ready') throw new Error('observer policy setup failed')
  const enabled = await client.request('_agnes/v1/admin.observer.configure', {
    expectedPolicyNamespaceId: ready.policyNamespaceId,
    expectedPolicyRevision: ready.revision,
    channel: 'usage',
    enabled: true,
  })
  if (enabled?.channels?.usage?.enabled !== true) throw new Error('local usage recording not enabled')
}

export async function selectFixedModel(session: {
  setModel(selection: { slot: 'primary'; route: string; model: string }): Promise<unknown>
}): Promise<void> {
  await session.setModel({ slot: 'primary', route: 'observer-bench', model: 'fixed' })
}

export function releaseTransport(owner: { socketPath: string; pid: number; processStartId: string }) {
  return {
    kind: 'unix' as const,
    path: owner.socketPath,
    ...(owner.socketPath.startsWith('\\\\.\\pipe\\')
      ? { serverIdentity: { pid: owner.pid, processStartId: owner.processStartId } }
      : {}),
  }
}

/** Provisional filenames are visible gaps, never proof of ownership or successful probe close. */
export async function releaseProbeCleanup(directory: string, identity: ReadIdentity) {
  const artifacts = readdirSync(directory).filter((name) =>
    /^[1-9][0-9]*-release\.jsonl(?:\.pending)?$/.test(name),
  )
  const processes = []
  for (const name of artifacts.slice(0, 16)) {
    const pid = Number(name.split('-')[0]),
      path = join(directory, name)
    processes.push(
      name.endsWith('.pending')
        ? {
            claimedPid: pid,
            path,
            artifactState: 'pending-unverified',
            identityAfter: {
              state: 'unknown',
              reason: 'unpublished probe; owned generation not established',
            },
          }
        : {
            pid,
            path,
            artifactState: 'published-unvalidated',
            identityAfter: await identity(pid),
            sha256: fileHash(path),
          },
    )
  }
  return {
    processes,
    observedArtifactCount: artifacts.length,
    status:
      artifacts.length <= 16 && processes.every((p) => p.identityAfter.state === 'dead')
        ? 'verified-observed-only'
        : 'unverified',
  }
}
