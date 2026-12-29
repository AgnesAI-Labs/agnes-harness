#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, chmod, copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSemver } from '@agnes/extension-api'
import { AGH_DIR } from '@agnes/protocol'
import { type BuildOptions, type BuildResult, build, type Plugin } from 'esbuild'
import { buildMermaidPreview } from '../../../tools/mermaid-preview-build.mjs'
import { checkGlibc } from '../../../tools/native/check-glibc.mjs'
import { buildPdfPreview, copyPdfPreviewNotice } from '../../../tools/pdf-preview-build.mjs'
import { collectThirdPartyNotices } from '../../../tools/third-party-notices.mjs'
import { productionWebOptions } from '../../../tools/web-build-options.mjs'
import {
  channelDraftStateEntry,
  channelDraftStateExternal,
  clientPlatformExternals,
} from '../../../tools/web-client-externals.mjs'
import { scrollbarCsp } from '../../../tools/web-scrollbar-csp.mjs'
import {
  inCssLayer,
  readMarkdownThemeCss,
  readUiCss,
  readWebStyleSource,
  readWebUiStyleSource,
} from '../../../tools/web-style-source.mjs'
import { tabsAria } from '../../../tools/web-tabs-aria.mjs'
import { consumeVendorCss } from '../../../tools/web-vendor-css.mjs'
import { xSurface } from '../../../tools/web-x-surface.mjs'
import { beginRuntimeDirectory } from '../../base/tools/runtime-directory.js'
import { buildAnimator } from '../../computer-use/computer-use/scripts/build-animator.mjs'
import { windowsMetadata } from '../../computer-use/cua-windows/scripts/release.mjs'
import { buildInfo } from './build-info.mjs'
import { bundledManifests } from './bundled-manifests.mjs'
import { copyBundledExamples, copyBundledPlugins } from './bundled-payload.js'
import {
  buildMacPayload,
  computerUsePayload,
  releaseMetadata,
  runtimeDigest,
  stageComputerUse,
} from './mac-cua-payload.js'
import { copyPluginPackRuntime } from './plugin-pack-runtime.js'
import { PUBLIC_PACKAGE_VERSION } from './release-version.mjs'
import { copyRipgrep } from './ripgrep.js'
import { buildWindowsPayload } from './windows-cua-payload.js'
import { copySystemRuntime, withBuiltSystemRuntime } from './windows-runtime.js'

export { copyBundledExamples, copyBundledPlugins } from './bundled-payload.js'

const cliRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const repoPackages = join(cliRoot, '..')
const webRoot = join(repoPackages, 'web')
const require = createRequire(import.meta.url)
const jevLoopNoticeSource = join(repoPackages, 'loop-jev', 'NOTICE')
const jevLoopNoticeRelative = join('THIRD-PARTY-NOTICES', 'jevloop.txt')
const isDarwin = (): boolean => process.platform === 'darwin' // guards-allow-platform: target native

export async function copyJevLoopNotice(outputDirectory: string): Promise<void> {
  const destination = join(outputDirectory, jevLoopNoticeRelative)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(jevLoopNoticeSource, destination)
}

const bundleJitiTransform: Plugin = {
  name: 'bundle-jiti-transform',
  setup(esbuild) {
    esbuild.onLoad({ filter: /[\\/]jiti[\\/]lib[\\/]jiti\.mjs$/ }, ({ path }) => {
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

async function bundle(
  entry: string,
  outfile: string,
  define: Record<string, string> = {},
): Promise<BuildResult> {
  return build({
    metafile: true,
    absWorkingDir: cliRoot,
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: ['node24'],
    packages: 'bundle',
    sourcemap: false,
    legalComments: 'eof',
    charset: 'utf8',
    logLevel: 'warning',
    banner: {
      // The bundled ws transport still uses a small number of CommonJS dynamic requires for
      // Node builtins. Keep that trusted loader available in the regular ESM delivery build.
      js: "import { createRequire as __agnesCreateRequire } from 'node:module'; const require = __agnesCreateRequire(import.meta.url);",
    },
    plugins: [bundleJitiTransform],
    define,
  })
}

async function textMap(directory: string, extension: string): Promise<Record<string, string>> {
  const files = (await readdir(directory)).filter((file) => file.endsWith(`.${extension}`)).sort()
  const entries = await Promise.all(
    files.map(
      async (file) =>
        [file.slice(0, -(extension.length + 1)), await readFile(join(directory, file), 'utf8')] as const,
    ),
  )
  return Object.fromEntries(entries)
}

const extensionManifests = async (packageDirectory: string): Promise<readonly unknown[]> =>
  bundledManifests(packageDirectory)

async function runtimeDefines(
  version: string,
  distribution: string,
  info = buildInfo(join(repoPackages, '..'), version, distribution),
): Promise<Record<string, string>> {
  const base = join(repoPackages, 'base')
  const code = join(repoPackages, 'code')
  const ai = join(repoPackages, 'ai')
  const [
    profileTemplates,
    codePresets,
    codePrompts,
    conformanceFixtures,
    hookMap,
    baseExtensions,
    codeExtensions,
    minimalSha,
  ] = await Promise.all([
    textMap(join(repoPackages, 'package-manager', 'templates'), 'yaml'),
    textMap(join(code, 'presets'), 'yaml'),
    textMap(join(code, 'prompts'), 'md'),
    textMap(join(ai, 'fixtures', 'conformance'), 'jsonl'),
    readFile(join(base, 'extensions', 'hooks-runner', 'generated', 'cc-hook-map.json'), 'utf8'),
    extensionManifests(base),
    extensionManifests(code),
    readFile(join(code, 'presets', 'minimal-rl.sha256'), 'utf8'),
  ])
  return {
    AGNES_BUILD_INFO: JSON.stringify(info),
    AGNES_VERSION: JSON.stringify(version),
    AGNES_DISTRIBUTION: JSON.stringify(distribution),
    AGNES_BUNDLED_RIPGREP_PATH: JSON.stringify(`./ripgrep/${process.platform === 'win32' ? 'rg.exe' : 'rg'}`), // guards-allow-platform: target native executable
    AGNES_COMPOSED_WORKER: 'true',
    AGNES_PACKAGED_BUILTINS: 'true',
    AGNES_BASE_PRESET_TEXT: JSON.stringify(await readFile(join(base, 'presets', 'base.yaml'), 'utf8')),
    AGNES_CC_HOOK_MAP_TEXT: JSON.stringify(hookMap),
    AGNES_PROFILE_TEMPLATE_TEXTS: JSON.stringify(profileTemplates),
    AGNES_CODE_PRESET_TEXTS: JSON.stringify(codePresets),
    AGNES_CODE_MINIMAL_SHA256: JSON.stringify(minimalSha.trim()),
    AGNES_CODE_PROMPT_TEXTS: JSON.stringify(codePrompts),
    AGNES_CONFORMANCE_FIXTURE_TEXTS: JSON.stringify(conformanceFixtures),
    AGNES_BASE_EXTENSION_MANIFESTS: JSON.stringify(baseExtensions),
    AGNES_CODE_EXTENSION_MANIFESTS: JSON.stringify(codeExtensions),
  }
}

export async function buildLocalWeb(webOut: string): Promise<readonly BuildResult[]> {
  const metafiles: BuildResult[] = []
  const buildWithMetadata = async (options: BuildOptions): Promise<void> => {
    metafiles.push(
      await build({ ...productionWebOptions, ...options, absWorkingDir: webRoot, metafile: true }),
    )
  }
  // Plugin entrypoints resolve these imports through index.html's import map, so the host bundle
  // must leave them external and serve exactly one shared platform instance.
  await buildWithMetadata({
    define: { ...productionWebOptions.define, __AGNES_WEB_BUNDLE__: 'true' },
    entryPoints: {
      app: join(repoPackages, 'web', 'src', 'bootstrap.ts'),
      admin: '@agnes/web-admin/admin/plugins/admin',
      resources: join(repoPackages, 'resource-control-web', 'src', 'admin.tsx'),
      // 独立页（/admin/plugins、/admin/resources）的宿主入口；设置弹窗里嵌的是上面三个模块。
      'admin-standalone': '@agnes/web-admin/admin/plugins/standalone',
      'resources-standalone': join(repoPackages, 'resource-control-web', 'src', 'standalone.ts'),
    },
    outdir: webOut,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    // 与 packages/web/tools/build.ts 保持一致：动态 import() 的 admin / resources 面板必须变成
    // 按需 chunk，否则会被内联进主包（两份配置都要开，否则 dev 与本地发布行为不一致）。
    loader: { '.webp': 'file' },
    splitting: true,
    target: ['es2023'],
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
    // Bundle the offline diagnostics renderer while preserving the shared React imports.
    alias: { 'react-dom/server': require.resolve('react-dom/server.browser', { paths: [webRoot] }) },
    banner: {
      js: "import __agnesSharedReact from 'react'; var require = (id) => { if (id === 'react') return __agnesSharedReact; throw Error('Unexpected external require: ' + id) };",
    },
    plugins: [clientPlatformExternals, channelDraftStateExternal, scrollbarCsp],
  })
  // Keep the local launcher's import-map targets and platform singleton graph identical to the
  // standalone Web build.
  const vendorOptions = {
    outdir: join(webOut, 'vendor'),
    outbase: join(repoPackages, 'web', 'tools', 'vendor'),
    bundle: true,
    splitting: true,
    format: 'esm' as const,
    platform: 'browser' as const,
    target: ['es2023'],
    sourcemap: false,
    legalComments: 'eof' as const,
    charset: 'utf8' as const,
    logLevel: 'warning' as const,
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    define: { ...productionWebOptions.define, __AGNES_WEB_BUNDLE__: 'true' },
  }
  await buildWithMetadata({
    entryPoints: {
      react: join(repoPackages, 'web', 'tools', 'vendor', 'react-entry.js'),
      'react-jsx-runtime': join(repoPackages, 'web', 'tools', 'vendor', 'react-jsx-runtime-entry.js'),
      'react-dom': join(repoPackages, 'web', 'tools', 'vendor', 'react-dom-entry.js'),
      'react-dom-client': join(repoPackages, 'web', 'tools', 'vendor', 'react-dom-client-entry.js'),
    },
    ...vendorOptions,
  })
  // UI vendors import the same React modules supplied by the first pass and the page import map.
  await buildWithMetadata({
    entryPoints: {
      antd: join(repoPackages, 'web', 'tools', 'vendor', 'antd-entry.js'),
      'antd-en-us': join(repoPackages, 'web-ui', 'tools', 'antd-en-us.ts'),
      'antd-zh-cn': join(repoPackages, 'web-ui', 'tools', 'antd-zh-cn.ts'),
      conversation: join(repoPackages, 'web', 'tools', 'vendor', 'conversation-entry.js'),
      x: join(repoPackages, 'web', 'tools', 'vendor', 'x-entry.js'),
      cordis: join(repoPackages, 'web', 'tools', 'vendor', 'cordis-entry.js'),
      'web-client': join(repoPackages, 'web', 'tools', 'vendor', 'web-client-entry.js'),
      'web-ui': join(repoPackages, 'web', 'tools', 'vendor', 'web-ui-entry.js'),
      protocol: join(repoPackages, 'web', 'tools', 'vendor', 'protocol-entry.js'),
      'workspace-change-summary': join(
        repoPackages,
        'web',
        'tools',
        'vendor',
        'workspace-change-summary-entry.js',
      ),
      'sdk-browser': join(repoPackages, 'web', 'tools', 'vendor', 'sdk-browser-entry.js'),
      'workspace-read-scope': join(repoPackages, 'web', 'tools', 'vendor', 'workspace-read-scope-entry.js'),
      'web-units-shell': join(repoPackages, 'web', 'tools', 'vendor', 'web-units-shell-entry.js'),
      'web-locale-catalog': join(repoPackages, 'web', 'tools', 'vendor', 'web-locale-catalog-entry.js'),
      'goal-renderers': join(repoPackages, 'web', 'tools', 'vendor', 'goal-renderers-entry.js'),
      'interaction-renderer': join(repoPackages, 'web', 'tools', 'vendor', 'interaction-renderer-entry.js'),
      'channel-draft-state': channelDraftStateEntry,
      'presentation-renderers': join(
        repoPackages,
        'web',
        'tools',
        'vendor',
        'presentation-renderers-entry.js',
      ),
    },
    ...vendorOptions,
    plugins: [channelDraftStateExternal, scrollbarCsp, tabsAria, xSurface],
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client'],
    banner: {
      js: "import * as __agnesSharedReact from 'react'; var require = (id) => { if (id === 'react') return __agnesSharedReact; throw Error('Unexpected external require: ' + id) };",
    },
  })
  // Optional chart assets stay self-contained so a cache-busted retry cannot retain a failed child module.
  await buildWithMetadata({
    ...vendorOptions,
    entryPoints: {
      recharts: join(repoPackages, 'web', 'tools', 'vendor', 'recharts-entry.js'),
      'chunk-diagnostics': join(repoPackages, 'web', 'src', 'diagnostics-bundle.ts'),
    },
    splitting: false,
    alias: { 'react-dom/server': require.resolve('react-dom/server.browser', { paths: [webRoot] }) },
    external: [
      'react',
      'react/jsx-runtime',
      'react/jsx-dev-runtime',
      'react-dom',
      'react-dom/client',
      '@agnes/web-ui',
    ],
    banner: {
      js: "import __agnesSharedReact from 'react'; var require = (id) => { if (id === 'react') return __agnesSharedReact; throw Error('Unexpected external require: ' + id) };",
    },
  })
  // 首帧主题必须早于第一次绘制，所以这一份单独打成 IIFE 并以阻塞式 <script> 引入。
  // ESM 一律 defer，会先闪一帧浅色。CSP 是 script-src 'self' 无 unsafe-inline，内联脚本不可用。
  // 注意：本文件与 packages/web/tools/build.ts 是两份独立配置，新增 web 入口两边都要加。
  await buildWithMetadata({
    entryPoints: { theme: join(repoPackages, 'web', 'src', 'theme-boot.ts') },
    outdir: webOut,
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['es2023'],
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
  })
  await Promise.all(
    [
      'index.html',
      'admin.html',
      'resources.html',
      'brand-mark.png',
      'skypilot.png',
      'welcome-brand-mark.svg',
      'schedules-empty.svg',
      'favicon.png',
      'settings-close.svg',
      'settings-chevron.svg',
      'settings-add.svg',
    ].map((file) => copyFile(join(repoPackages, 'web', 'public', file), join(webOut, file))),
  )
  await writeFile(join(webOut, 'style.css'), readWebStyleSource(join(webRoot, 'public', 'style.css')))
  const webUi = join(repoPackages, 'web-ui')
  const antdCss = require.resolve('antd/dist/antd.css', { paths: [webUi] })
  await Promise.all([
    writeFile(join(webOut, 'antd.css'), inCssLayer(await readFile(antdCss, 'utf8'), 'vendor')),
    writeFile(join(webOut, 'tokens.css'), readWebUiStyleSource(join(webUi, 'src', 'tokens.css'))),
  ])
  const conversationCss = readUiCss(join(webUi, 'src', 'conversation', 'messages.css'))
  await appendFile(join(webOut, 'style.css'), `\n${conversationCss}`)
  await appendFile(
    join(webOut, 'style.css'),
    `\n${readUiCss(join(webUi, 'src', 'intelligent-ui', 'styles.css'))}`,
  )
  const core = await consumeVendorCss(join(webOut, 'vendor'))
  const [light, dark, overrides] = await Promise.all([
    Promise.resolve(
      readMarkdownThemeCss(require.resolve('@ant-design/x-markdown/themes/light.css', { paths: [webUi] })),
    ),
    Promise.resolve(
      readMarkdownThemeCss(require.resolve('@ant-design/x-markdown/themes/dark.css', { paths: [webUi] })),
    ),
    Promise.resolve(readUiCss(join(webUi, 'src', 'conversation', 'markdown.css'))),
  ])
  await appendFile(
    join(webOut, 'style.css'),
    `\n${inCssLayer(`${core}\n${light}\n${dark}`, 'vendor')}\n${overrides}`,
  )
  metafiles.push(await buildPdfPreview(webOut))
  metafiles.push(await buildMermaidPreview(webOut))
  await collectThirdPartyNotices(webRoot, webOut, metafiles)
  await copyPdfPreviewNotice(webOut)
  return metafiles
}

async function buildLocal(
  out: string,
  {
    version,
    payloadVersion,
    distribution,
    macCua,
    macRelease,
    windowsCua,
  }: ReturnType<typeof resolveBuildMetadata> & {
    macCua?: boolean
    macRelease?: boolean | 'local'
    windowsCua?: boolean | 'release'
  },
  nativeOutput?: string,
  info = buildInfo(join(repoPackages, '..'), version, distribution),
): Promise<void> {
  const webOut = join(out, 'web')
  await mkdir(join(out, 'native'), { recursive: true })
  const stage = () =>
    macRelease
      ? stageComputerUse(out, macRelease === 'local' ? 'local' : 'release')
      : macCua
        ? buildMacPayload(repoPackages, out)
        : windowsCua
          ? buildWindowsPayload(repoPackages, out, windowsCua === 'release')
          : undefined
  let pair: ReturnType<typeof stage>
  await copyRipgrep(out)
  const digests = await copyBundledPlugins(out, payloadVersion, () => {
    pair = stage()
  })
  if (pair) {
    const { platform, arch } = process // guards-allow-platform: build the animator for the target runtime.
    buildAnimator({ outputDirectory: join(out, 'native', 'bin', `${platform}-${arch}`), platform, arch })
  }
  const integrity = digests[computerUsePayload]
  if (pair && !integrity) throw Error('Missing Computer Use package digest')
  await copyBundledExamples(out, payloadVersion)
  const defines = await runtimeDefines(version, distribution, info)
  await copyPluginPackRuntime(out, { define: defines, plugins: [bundleJitiTransform] })

  // This is the normal package executable. SEA keeps its own build path and embedded-manifest
  // defines; sharing the source entry here keeps command routing and trusted loader behavior equal.
  const cliDefines = {
    ...defines,
    __AGH_LOCAL_MAC_CUA__: macCua ? 'true' : 'false',
    __AGH_RELEASE_MAC_CUA__: macRelease ? 'true' : 'false',
    __AGH_LOCAL_WINDOWS_CUA__: windowsCua ? 'true' : 'false',
    __AGH_NATIVE_ARTIFACTS__: pair ? JSON.stringify({ '@agnes/computer-use': { ...pair, integrity } }) : '{}',
  }
  const backendBuilds = [
    await bundle(join(cliRoot, 'src', 'bin.ts'), join(out, 'agnes-main.mjs'), cliDefines),
  ]
  const historyWorker = await build({
    absWorkingDir: cliRoot,
    entryPoints: [join(repoPackages, 'daemon-admin', 'src', 'history-worker.ts')],
    write: false,
    metafile: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    bundle: true,
    packages: 'bundle',
    legalComments: 'eof',
  })
  const [script] = historyWorker.outputFiles
  if (!script || historyWorker.outputFiles.length !== 1) throw new Error('Expected one history worker bundle')
  const historyWorkerUrl = `data:text/javascript;base64,${Buffer.from(script.contents).toString('base64')}`
  backendBuilds.push(
    historyWorker,
    await bundle(join(cliRoot, 'launch', 'daemon-entry.ts'), join(out, 'daemon-main.mjs'), {
      ...defines,
      'import.meta.AGNES_HISTORY_WORKER_URL': JSON.stringify(historyWorkerUrl),
    }),
  )
  const workerSource = existsSync(join(cliRoot, 'launch', 'worker-entry.ts'))
    ? join(cliRoot, 'launch', 'worker-entry.ts')
    : join(repoPackages, 'daemon', 'src', 'worker', 'main.ts')
  backendBuilds.push(await bundle(workerSource, join(out, 'worker-main.mjs'), cliDefines))
  // The public entry names are tiny bootstraps: a module cannot use a compile cache enabled while
  // it is already loading, so each enables it before importing its large bundle.
  for (const name of ['agnes', 'daemon', 'worker'])
    backendBuilds.push(
      await bundle(join(cliRoot, 'launch', 'bootstrap.ts'), join(out, `${name}.mjs`), {
        AGNES_BOOTSTRAP_MAIN: JSON.stringify(`./${name}-main.mjs`),
        AGNES_BOOTSTRAP_HOME_DIR: JSON.stringify(AGH_DIR),
        ...(name === 'agnes' ? { AGNES_BOOTSTRAP_VERSION: JSON.stringify(version) } : {}),
      }),
    )
  await collectThirdPartyNotices(cliRoot, out, backendBuilds)
  await copyJevLoopNotice(out)
  await copySystemRuntime(repoPackages, out, nativeOutput)
  const linux = process.platform === 'linux' // guards-allow-platform: native PTY build target
  if (isDarwin() || linux) {
    execFileSync(
      process.execPath,
      [join(repoPackages, 'host', 'scripts', 'build-native.mjs'), '--output-dir', join(out, 'native')],
      { stdio: 'inherit' },
    )
    await chmod(join(out, 'native', 'pty-relay'), 0o755)
    if (isDarwin()) {
      await chmod(join(out, 'native', 'macos-process-identity'), 0o755)
    }
  }

  await buildLocalWeb(webOut)
}

const BUILD_DISTRIBUTIONS = ['dev', 'npm', 'sea', 'desktop'] as const
type BuildDistribution = (typeof BUILD_DISTRIBUTIONS)[number]
type BuildArgs = {
  macCua?: boolean
  windowsCua?: boolean
  out?: string
  version?: string
  distribution?: BuildDistribution
}

function isBuildDistribution(value: string | undefined): value is BuildDistribution {
  return BUILD_DISTRIBUTIONS.some((distribution) => distribution === value)
}

export function parseBuildArgs(args: readonly string[]): BuildArgs {
  const parsed: BuildArgs = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--with-mac-cua' && !parsed.macCua) {
      parsed.macCua = true
      continue
    }
    if (arg === '--with-windows-cua' && !parsed.windowsCua) {
      parsed.windowsCua = true
      continue
    }
    if (arg === '--output-dir') {
      const value = args[index + 1]
      if (value === undefined || !isAbsolute(value))
        throw new Error('Expected --output-dir with an absolute directory')
      parsed.out = value
      index += 1
      continue
    }
    if (arg === '--version') {
      const value = args[index + 1]
      if (value === undefined || !parseSemver(value))
        throw new Error('Expected --version with a SemVer version')
      parsed.version = value
      index += 1
      continue
    }
    if (arg === '--distribution') {
      const value = args[index + 1]
      if (!isBuildDistribution(value))
        throw new Error('Expected --distribution with dev, npm, sea or desktop')
      parsed.distribution = value
      index += 1
      continue
    }
    throw new Error(`Unexpected build argument: ${arg}`)
  }
  return parsed
}

export function resolveBuildMetadata({
  declaredVersion,
  versionOverride,
  distributionOverride,
  envDistribution,
}: {
  declaredVersion: string
  versionOverride?: string | undefined
  distributionOverride?: BuildDistribution | undefined
  envDistribution?: string | undefined
}) {
  const workspaceBuild = versionOverride === undefined && declaredVersion === '0.0.0'
  const payloadVersion = versionOverride ?? declaredVersion
  const trimmedEnv = envDistribution?.trim()
  const environmentDistribution =
    isBuildDistribution(trimmedEnv) && (workspaceBuild || trimmedEnv !== 'dev') ? trimmedEnv : undefined
  return {
    version: workspaceBuild ? PUBLIC_PACKAGE_VERSION : payloadVersion,
    payloadVersion,
    distribution: distributionOverride ?? environmentDistribution ?? (workspaceBuild ? 'dev' : 'npm'),
  }
}

export function resolveBuildTarget(
  args: BuildArgs,
  declaredVersion: string,
  envDistribution?: string,
  mode?: string,
) {
  const requested = args.macCua === true || args.windowsCua === true
  const channel = mode ?? (requested ? 'debug' : 'off')
  if (
    !['off', 'debug', 'local', 'release', 'windows-release'].includes(channel) ||
    (requested && channel !== 'debug') ||
    (args.macCua === true && args.windowsCua === true)
  )
    throw new Error('Invalid or conflicting AGH_CU_BUILD')

  const metadata = resolveBuildMetadata({
    declaredVersion,
    versionOverride: args.version,
    distributionOverride: args.distribution,
    envDistribution,
  })
  if ((channel === 'local' || channel === 'windows-release') && metadata.distribution !== 'desktop')
    throw new Error('Local signing requires a Desktop build')
  if (
    channel === 'debug' &&
    (metadata.distribution !== 'dev' || declaredVersion !== '0.0.0' || args.version !== undefined)
  )
    throw new Error('Computer Use is restricted to local development builds')
  return {
    out: args.out ?? join(cliRoot, 'dist', 'local'),
    ...metadata,
    ...(channel === 'debug' ? (args.windowsCua ? { windowsCua: true } : { macCua: true }) : {}),
    ...(channel === 'release' ? { macRelease: true } : {}),
    ...(channel === 'windows-release' ? { windowsCua: 'release' as const } : {}),
    ...(channel === 'local' ? { macRelease: 'local' as const } : {}),
  }
}

export async function writeDesktopRuntimeManifest(
  directory: string,
  version: string,
  commit: string | null = null,
  macCua = false,
  macRelease: boolean | 'local' = false,
  windowsCua: boolean | 'release' = false,
): Promise<void> {
  if (macCua && macRelease) throw new Error('Conflicting Mac Computer Use channels')
  if ((macCua || macRelease) && windowsCua) throw new Error('Conflicting Computer Use build channels')
  const { platform, arch } = process // guards-allow-platform: record native desktop build target.
  const manifest = {
    version,
    commit: typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit) ? commit : null,
    nodeVersion: process.version,
    platform,
    arch,
    runtimeId: runtimeDigest(directory),
    ...(macRelease
      ? { macCua: releaseMetadata(directory, macRelease === 'local' ? 'local' : 'release') }
      : {}),
    ...(windowsCua
      ? { windowsCua: windowsCua === 'release' ? windowsMetadata(directory) : { channel: 'debug' } }
      : {}),
  }
  // The release packager only accepts desktop-runtime.json. Keep debug helpers out.
  const file =
    windowsCua === true
      ? 'windows-development-runtime.json'
      : macCua
        ? 'mac-development-runtime.json'
        : 'desktop-runtime.json'
  await writeFile(join(directory, file), `${JSON.stringify(manifest)}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseBuildArgs(process.argv.slice(2))
  const { version: packageVersion } = JSON.parse(await readFile(join(cliRoot, 'package.json'), 'utf8'))
  const declaredVersion = typeof packageVersion === 'string' ? packageVersion : '0.0.0'
  const target = resolveBuildTarget(
    parsed,
    declaredVersion,
    process.env.AGNES_BUILD_DISTRIBUTION,
    process.env.AGH_CU_BUILD,
  )
  const { out } = target
  const metadata = {
    ...target,
    macCua: 'macCua' in target && target.macCua === true,
    windowsCua: target.windowsCua ?? false,
  }
  const info = buildInfo(join(repoPackages, '..'), metadata.version, metadata.distribution)
  const transaction = await beginRuntimeDirectory(out)
  try {
    await withBuiltSystemRuntime(repoPackages, (native) =>
      buildLocal(transaction.staging, metadata, native, info),
    )
    if (process.platform === 'linux') checkGlibc(transaction.staging) // guards-allow-platform: Linux distribution ABI gate.
    if (metadata.distribution === 'desktop' || metadata.macCua || metadata.macRelease || metadata.windowsCua)
      await writeDesktopRuntimeManifest(
        transaction.staging,
        metadata.version,
        info.commit,
        metadata.macCua,
        metadata.macRelease,
        metadata.windowsCua,
      )
    await transaction.commit()
    process.stdout.write(`built local launch output at ${out}\n`)
  } finally {
    await transaction.dispose()
  }
}
