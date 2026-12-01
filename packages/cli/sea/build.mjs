import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NODE_MEMORY_FLAGS } from '@agnes/system-node/node-flags'
import { build } from 'esbuild'
import postject from 'postject'
import { checkGlibc } from '../../../tools/native/check-glibc.mjs'
import { presentationEntries, verifyPresentation } from '../../../tools/presentation-build.mjs'
import { buildInfo } from '../tools/build-info.mjs'
import { bundledManifests } from '../tools/bundled-manifests.mjs'
import { PUBLIC_PACKAGE_VERSION } from '../tools/release-version.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const out = join(root, 'dist', 'sea')
const target = `${process.platform}-${process.arch}`
const executable = join(out, `agnes-${target}${process.platform === 'win32' ? '.exe' : ''}`)
const harness = join(out, `sea-loader-smoke-${target}${process.platform === 'win32' ? '.exe' : ''}`)
const declaredVersion = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const version =
  process.env.AGNES_SEA_VERSION?.trim() ||
  (declaredVersion === '0.0.0' ? PUBLIC_PACKAGE_VERSION : declaredVersion)
const seaNode = process.env.AGNES_SEA_NODE || process.execPath
const workspace = join(root, '..')
const seaRuntime = JSON.parse(
  execFileSync(
    seaNode,
    ['-p', 'JSON.stringify({version:process.versions.node,platform:process.platform,arch:process.arch})'],
    { windowsHide: true },
  ).toString(),
)
if (
  !String(seaRuntime.version).startsWith('24.') ||
  seaRuntime.platform !== process.platform ||
  seaRuntime.arch !== process.arch
)
  throw new Error(
    `AGNES_SEA_NODE must be Node 24 for ${target}; got ${seaRuntime.version} ${seaRuntime.platform}-${seaRuntime.arch}`,
  )

const textMap = (dir, extension) =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((file) => extname(file) === `.${extension}`)
      .sort()
      .map((file) => [basename(file, `.${extension}`), readFileSync(join(dir, file), 'utf8')]),
  )
const profileTemplates = textMap(join(workspace, 'package-manager', 'templates'), 'yaml')
const codePresets = textMap(join(workspace, 'code', 'presets'), 'yaml')
const codePrompts = textMap(join(workspace, 'code', 'prompts'), 'md')
const conformanceFixtures = textMap(join(workspace, 'ai', 'fixtures', 'conformance'), 'jsonl')
const hookMap = readFileSync(
  join(workspace, 'base', 'extensions', 'hooks-runner', 'generated', 'cc-hook-map.json'),
  'utf8',
)
const extensionManifests = bundledManifests
const baseExtensionManifests = extensionManifests(join(workspace, 'base'))
const codeExtensionManifests = extensionManifests(join(workspace, 'code'))

const bundleJitiTransform = {
  name: 'bundle-jiti-transform',
  setup(build) {
    build.onLoad({ filter: /[\\/]jiti[\\/]lib[\\/]jiti\.mjs$/ }, ({ path }) => {
      const dist = join(dirname(path), '..', 'dist')
      return {
        loader: 'js',
        contents: `
          import { createRequire } from 'node:module'
          import create from ${JSON.stringify(join(dist, 'jiti.cjs'))}
          import transform from ${JSON.stringify(join(dist, 'babel.cjs'))}
          const nativeImport = (id) => import(id)
          const onError = (error) => { throw error }
          export function createJiti(id, opts = {}) {
            return create(id, { ...opts, transform: opts.transform || transform },
              { onError, nativeImport, createRequire })
          }
          export default createJiti
        `,
      }
    })
  },
}

rmSync(out, { recursive: true, force: true })
// This directory also contains CLI declaration outputs. Recheck them after resetting it.
rmSync(join(root, 'dist', 'tsconfig.tsbuildinfo'), { force: true })
mkdirSync(out, { recursive: true })

async function buildSea(name, entry, destination) {
  const bundle = join(out, `${name}.cjs`)
  const blob = join(out, `${name}.blob`)
  await build({
    entryPoints: [join(root, 'sea', entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: bundle,
    plugins: [bundleJitiTransform],
    define: {
      AGNES_BUILD_INFO: JSON.stringify(buildInfo(join(root, '../..'), String(version), 'sea')),
      AGNES_VERSION: JSON.stringify(String(version)),
      AGNES_DISTRIBUTION: JSON.stringify('sea'),
      AGNES_BUNDLED_RIPGREP_PATH: JSON.stringify(
        `./ripgrep/${process.platform === 'win32' ? 'rg.exe' : 'rg'}`,
      ),
      AGNES_PACKAGED_BUILTINS: 'true',
      AGNES_COMPOSED_WORKER: 'true',
      AGNES_BASE_PRESET_TEXT: JSON.stringify(
        readFileSync(join(workspace, 'base', 'presets', 'base.yaml'), 'utf8'),
      ),
      AGNES_CC_HOOK_MAP_TEXT: JSON.stringify(hookMap),
      AGNES_PROFILE_TEMPLATE_TEXTS: JSON.stringify(profileTemplates),
      AGNES_CODE_PRESET_TEXTS: JSON.stringify(codePresets),
      AGNES_CODE_MINIMAL_SHA256: JSON.stringify(
        readFileSync(join(workspace, 'code', 'presets', 'minimal-rl.sha256'), 'utf8').trim(),
      ),
      AGNES_CODE_PROMPT_TEXTS: JSON.stringify(codePrompts),
      AGNES_CONFORMANCE_FIXTURE_TEXTS: JSON.stringify(conformanceFixtures),
      AGNES_BASE_EXTENSION_MANIFESTS: JSON.stringify(baseExtensionManifests),
      AGNES_CODE_EXTENSION_MANIFESTS: JSON.stringify(codeExtensionManifests),
      'import.meta.url': '__seaImportMetaUrl',
      'import.meta.resolve': '__seaResolve',
    },
    banner: {
      js: "const __seaImportMetaUrl = require('node:url').pathToFileURL(process.execPath).href; const __seaResolve = require.resolve;",
    },
  })
  const config = join(out, `${name}-config.json`)
  writeFileSync(
    config,
    JSON.stringify(
      {
        main: basename(bundle),
        output: basename(blob),
        disableExperimentalSEAWarning: true,
        useCodeCache: false,
        // The CLI's own Node flags; the daemon and worker get theirs when they are spawned.
        execArgv: NODE_MEMORY_FLAGS,
      },
      null,
      2,
    ),
  )
  execFileSync(seaNode, ['--experimental-sea-config', basename(config)], {
    cwd: out,
    stdio: 'inherit',
    windowsHide: true,
  })
  copyFileSync(seaNode, destination)
  if (process.platform === 'darwin')
    execFileSync('codesign', ['--remove-signature', destination], { stdio: 'ignore' })
  await postject.inject(destination, 'NODE_SEA_BLOB', readFileSync(blob), {
    sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
    ...(process.platform === 'darwin' ? { machoSegmentName: 'NODE_SEA' } : {}),
  })
  if (process.platform !== 'win32') chmodSync(destination, 0o755)
  if (process.platform === 'darwin')
    execFileSync('codesign', ['--sign', '-', destination], { stdio: 'inherit' })
  rmSync(bundle)
  rmSync(blob)
  rmSync(config)
}

// Shared mode launches separate daemon/worker processes. Package the same built entries and a
// verified Node runtime; the SEA CLI must never execute itself as if it were a Node interpreter.
const local = join(out, 'local')
execFileSync(
  process.platform === 'win32' ? seaNode : process.execPath,
  [
    '--import',
    'tsx',
    join(root, 'tools', 'build-local.ts'),
    '--output-dir',
    local,
    '--version',
    String(version),
  ],
  {
    cwd: root,
    env: { ...process.env, AGNES_BUILD_DISTRIBUTION: 'sea' },
    stdio: 'inherit',
    windowsHide: true,
  },
)
for (const name of [
  'daemon.mjs',
  'daemon-main.mjs',
  'worker.mjs',
  'worker-main.mjs',
  'web',
  'THIRD-PARTY-NOTICES',
  'bundled-plugins',
  'bundled-plugin-digests.json',
  'bundled-examples',
  'ripgrep',
])
  cpSync(join(local, name), join(out, name), { recursive: true })
for (const name of Object.keys(presentationEntries))
  await verifyPresentation(join(out, 'bundled-plugins', name))
if (existsSync(join(local, 'native'))) cpSync(join(local, 'native'), join(out, 'native'), { recursive: true })
cpSync(
  join(local, 'node_modules', '@agnes', 'system-node'),
  join(out, 'node_modules', '@agnes', 'system-node'),
  { recursive: true },
)
for (const name of ['esbuild', '@esbuild'])
  cpSync(join(local, 'node_modules', name), join(out, 'node_modules', name), { recursive: true })
for (const name of readdirSync(join(local, 'node_modules')).filter(
  (name) => name !== '@agnes' && name !== 'esbuild' && name !== '@esbuild',
))
  cpSync(join(local, 'node_modules', name), join(out, 'node_modules', name), { recursive: true })
rmSync(local, { recursive: true })
const runtime = join(out, 'runtime')
mkdirSync(runtime, { recursive: true })
const runtimeNode = join(runtime, process.platform === 'win32' ? 'node.exe' : 'node')
copyFileSync(seaNode, runtimeNode)
if (process.platform !== 'win32') chmodSync(runtimeNode, 0o755)

await buildSea('agnes', 'entry.ts', executable)
await buildSea('sea-loader-smoke', 'loader-harness.ts', harness)
if (process.platform === 'linux') checkGlibc(out)
process.stdout.write(`built ${executable}\n`)
