import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { pluginManifest, pluginSource, profilePatch } from './model.js'
import { prepareProbe } from './probe-build.js'
import { childEnvironment, OwnedProcess, type ReadIdentity } from './processes.js'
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
/** Tiny real Host/Worker/Core path on already built artifacts. Always functional, never a perf gate. */
export async function releaseSmoke(checkout: string, directory: string) {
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
  const start = () =>
    OwnedProcess.start(
      [process.execPath, daemon, '--profile', 'local-dev', '--workspace', workspace, '--home', home],
      { cwd: workspace, env, identity },
    )
  let child = await start()
  // biome-ignore lint/suspicious/noExplicitAny: load either revision SDK dynamically; results are validated below.
  let client: any
  const connect = async () => {
    const owner = await waitFor(async () => {
      try {
        const bytes = readFileSync(join(home, 'daemon/owner.json'))
        if (bytes.length > 64 * 1024) throw new Error('owner record exceeds bound')
        const value = JSON.parse(bytes.toString()) as {
          pid: number
          processStartId: string
          socketPath: string
        }
        if (
          value.pid !== child.pid ||
          typeof value.processStartId !== 'string' ||
          typeof value.socketPath !== 'string'
        )
          return undefined
        const actual = await identity(value.pid)
        return actual.state === 'alive' && actual.startId === value.processStartId ? value : undefined
      } catch {
        return undefined
      }
    })
    client = sdk.createClient({
      journal: sdk.memoryJournal(),
      bufferLimit: 128,
      sessionRestoreHistory: 'none',
      transport: {
        kind: 'unix',
        path: owner.socketPath,
        serverIdentity: { pid: owner.pid, processStartId: owner.processStartId },
      },
    })
    await client.initialize()
  }
  try {
    await connect()
    // Normal review/trust/publication path, scoped to the already-owned daemon and fresh home.
    const installer = await OwnedProcess.start(
      [process.execPath, cli, 'plugins', 'add', prepared.plugin.path, '--yes'],
      { cwd: workspace, env, identity },
    )
    let installationTimer: ReturnType<typeof setTimeout> | undefined
    let installed: Awaited<typeof installer.exited>
    try {
      installed = await Promise.race([
        installer.exited,
        new Promise<never>((_, reject) => {
          installationTimer = setTimeout(() => reject(new Error('owned plugin install deadline')), 120_000)
        }),
      ])
    } finally {
      clearTimeout(installationTimer)
      await installer.drain()
    }
    if (installed.code !== 0) throw new Error('ordinary benchmark plugin installation failed')
    await client.close()
    client = undefined
    await child.drain()
    writeFileSync(join(home, 'profiles/local-dev/profile.yaml'), `${JSON.stringify(profilePatch())}\n`, {
      mode: 0o600,
    })
    child = await start()
    await connect()
    await client.workspace.add(workspace)
    const session = await client.createSession({ cwd: workspace, permission: 'read-only' })
    await selectFixedModel(session)
    const turns = []
    for (let i = 0; i < 2; i++) {
      const turn = await measureTurn(session)
      if (
        turn.toolCalls !== 1 ||
        turn.toolResults !== 1 ||
        turn.textBytes !== 1024 ||
        turn.usageRecords !== 2
      )
        throw new Error('fixed release workload diverged')
      turns.push(turn)
    }
    return {
      status: 'functional' as const,
      scenario: 'default/local-only synthetic turns',
      performanceAcceptance: 'unverified' as const,
      prepared,
      probe,
      probeDirectory,
      processTreeCoverage:
        'unverified: complete descendant census and final native/write/histogram coverage unavailable',
      builds,
      turns,
    }
  } finally {
    try {
      await client?.close()
    } finally {
      await child.drain()
    }
  }
}

export async function selectFixedModel(session: {
  setModel(selection: { slot: 'primary'; route: string; model: string }): Promise<unknown>
}): Promise<void> {
  await session.setModel({ slot: 'primary', route: 'observer-bench', model: 'fixed' })
}
