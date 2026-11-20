import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { probeCoverage as verifyProbe } from './methodology.js'
import { prepareProbe } from './probe-build.js'
import { childEnvironment, OwnedProcess } from './processes.js'
import { releaseSmoke } from './release.js'
import { budgets, gaps, metadata, protocol, scenarios, unverifiedMetrics } from './report.js'
import { fileHash, importPublic, releaseArtifacts, resolvePublicExport } from './revision.js'
import { seedWorkload } from './workload.js'

function options(argv: string[]) {
  let smoke = false,
    release = false,
    scenario = 'all',
    checkout = process.cwd(),
    output: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--smoke') {
      smoke = true
      continue
    }
    if (arg === '--release') {
      release = true
      continue
    }
    if (arg !== '--scenario' && arg !== '--checkout' && arg !== '--output')
      throw new Error(`unknown option ${arg}`)
    const value = argv[++i]
    if (!value || value.startsWith('--')) throw new Error(`missing ${arg} value`)
    if (arg === '--scenario') scenario = value
    if (arg === '--checkout') checkout = resolve(value)
    if (arg === '--output') output = resolve(value)
  }
  if (scenario !== 'all' && !Object.hasOwn(scenarios, scenario)) throw new Error('unknown scenario')
  if (release && !smoke) throw new Error('--release requires --smoke')
  return { smoke, release, scenario, checkout, output }
}
export async function main(argv = process.argv.slice(2)): Promise<number> {
  const args = options(argv)
  const output = args.output ?? mkdtempSync(join(tmpdir(), 'agh-observer-bench-'))
  if (args.output) mkdirSync(output, { mode: 0o700 })
  const manifest = metadata(args.checkout)
  const imports = ['@agnes/sdk', '@agnes/plugin-runtime', '@agnes/protocol/gen/model'].map((specifier) => {
    try {
      const path = resolvePublicExport(args.checkout, specifier)
      return { specifier, path, sha256: fileHash(path), status: 'resolved' }
    } catch {
      return { specifier, status: 'unverified' }
    }
  })
  let builds: ReturnType<typeof releaseArtifacts> = []
  try {
    builds = releaseArtifacts(args.checkout)
  } catch {
    /* Absence never upgrades source imports to release proof. */
  }
  const artifacts: { kind: string; path: string; sha256: string }[] = []
  let functionalGate = 'unverified'
  let workload: unknown = null
  let releaseDiagnostic: unknown = null
  let probeCoverage: ReturnType<typeof verifyProbe> | null = null
  let functionalFailure = false
  let diagnosticError: string | null = null
  if (args.smoke) {
    try {
      const probeDirectory = join(output, 'process-probes')
      mkdirSync(probeDirectory, { mode: 0o700 })
      const probe = await prepareProbe(probeDirectory)
      artifacts.push({ kind: 'probe-overlay', ...probe })
      const { defaultProcessIdentity } = await importPublic(
        args.checkout,
        '@agnes/host-infrastructure/adapters/process-identity-default',
        'packages/host/package.json',
      )
      const child = await OwnedProcess.start(
        // `--import` takes a URL; a bare Windows drive path reads as an unsupported scheme.
        [process.execPath, '--import', pathToFileURL(probe.path).href, '-e', 'setTimeout(() => {}, 220)'],
        {
          cwd: output,
          env: childEnvironment(join(output, 'home'), {
            AGH_BENCH_PROBE_DIR: probeDirectory,
            AGH_BENCH_PROBE_TOKEN: 'functional',
          }),
          identity: defaultProcessIdentity,
        },
      )
      const result = await child.exited
      if (result.code !== 0) throw new Error('functional probe child failed')
      const probeFiles = readdirSync(probeDirectory)
      if (probeFiles.some((name) => name.endsWith('.jsonl.pending')))
        throw new Error('functional process probe has unpublished evidence')
      for (const file of probeFiles.filter((name) => name.endsWith('.jsonl'))) {
        const path = join(probeDirectory, file)
        if (statSync(path).size > 1024 * 1024) throw new Error('functional probe file bound exceeded')
        const records = readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
        probeCoverage = verifyProbe(records, child.pid, true)
        if (probeCoverage.status !== 'measured')
          throw new Error('functional probe final/loss coverage unavailable')
        artifacts.push({ kind: 'process-probe', path, sha256: fileHash(path) })
      }
      if (!artifacts.some((artifact) => artifact.kind === 'process-probe'))
        throw new Error('functional process probe output unavailable')
      const { createSqliteStorage } = await importPublic(
        args.checkout,
        '@agnes/host-infrastructure/adapters/storage-sqlite',
        'packages/host/package.json',
      )
      const { prepareIntegrity } = await importPublic(
        args.checkout,
        '@agnes/core-ledger/log/integrity',
        'packages/core/package.json',
      )
      const storage = createSqliteStorage({ file: join(output, 'synthetic-ledger.db') })
      try {
        workload = await seedWorkload(storage, prepareIntegrity, { sessions: 1, pairsPerSession: 1 })
      } finally {
        await storage.close()
      }
      if (args.release) {
        const releaseDirectory = join(output, 'release-diagnostic')
        mkdirSync(releaseDirectory, { mode: 0o700 })
        const release = await releaseSmoke(
          args.checkout,
          releaseDirectory,
          args.scenario === 'channel2' ? 'channel2' : 'default',
        )
        releaseDiagnostic = release
        if (
          release.lifecycle.find((event) => event.stage === 'observed-process-cleanup')?.status !==
          'verified-observed-only'
        )
          throw new Error('observed release process cleanup unverified')
      }
      functionalGate = 'pass'
    } catch (error) {
      functionalGate = 'fail'
      functionalFailure = true
      diagnosticError = error instanceof Error ? error.message.slice(0, 2048) : 'functional failure'
    }
  }
  const report = {
    schemaVersion: 1,
    mode: args.smoke ? 'functional-smoke' : 'performance-unverified',
    scenario: args.scenario,
    scenarios,
    diagnosticError,
    functionalGate,
    performanceAcceptance: 'unverified',
    protocol,
    budgets,
    ...manifest,
    imports,
    builds,
    buildProvenance: 'unverified: artifact hashes alone do not tie a build to a revision',
    artifacts,
    workload,
    releaseDiagnostic,
    probeCoverage,
    metrics: unverifiedMetrics(),
    gaps: [
      ...gaps,
      ...(functionalFailure ? ['functional diagnostic failed; inspect capability prerequisites'] : []),
    ],
  }
  writeFileSync(join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  })
  process.stdout.write(`${JSON.stringify({ output, functionalGate, performanceAcceptance: 'unverified' })}\n`)
  return args.smoke ? (functionalFailure ? 1 : 0) : 2
}
