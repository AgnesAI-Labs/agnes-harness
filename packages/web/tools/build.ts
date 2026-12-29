import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { type BuildResult, build } from 'esbuild'
import { buildMermaidPreview } from '../../../tools/mermaid-preview-build.mjs'
import { buildPdfPreview, copyPdfPreviewNotice } from '../../../tools/pdf-preview-build.mjs'
import { buildPresentations } from '../../../tools/presentation-build.mjs'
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

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const antdCss = require.resolve('antd/dist/antd.css', { paths: [join(root, '..', 'web-ui')] })
const tokensCss = join(root, '..', 'web-ui', 'src', 'tokens.css')
const conversationCss = join(root, '..', 'web-ui', 'src', 'conversation', 'messages.css')
const markdownOverridesCss = join(root, '..', 'web-ui', 'src', 'conversation', 'markdown.css')
const markdownLightCss = require.resolve('@ant-design/x-markdown/themes/light.css', {
  paths: [join(root, '..', 'web-ui')],
})
const markdownDarkCss = require.resolve('@ant-design/x-markdown/themes/dark.css', {
  paths: [join(root, '..', 'web-ui')],
})

export const webOutput = join(root, 'dist', 'web')
export const webRoot = root

// Each key is a complete esbuild invocation, including its entries and shared chunks.
export function webBuildGroups(out: string, development = false) {
  // Shared /vendor/* singletons: build React entries separately from UI vendors that externalize React.
  // React code exists once in shared entries/chunks; antd, conversation and web-client reference the same React
  // specifiers through the import map. web-server allows fixed filenames and hashed chunks under /vendor/.
  const vendorOptions = {
    ...(development ? {} : productionWebOptions),
    outdir: join(out, 'vendor'),
    outbase: join(root, 'tools', 'vendor'),
    bundle: true,
    splitting: true,
    format: 'esm' as const,
    platform: 'browser' as const,
    target: ['es2023'],
    sourcemap: true,
    metafile: true,
    entryNames: '[name]',
    chunkNames: 'chunk-[hash]',
    define: { ...(development ? {} : productionWebOptions.define), __AGNES_WEB_BUNDLE__: 'true' },
  }
  return {
    // Shared platform singleton specifiers: the host app and future plugin modules resolve through
    // the import map to the same /vendor/* instances; keep these imports external in app.js.
    app: () =>
      build({
        ...(development ? {} : productionWebOptions),
        absWorkingDir: root,
        define: { ...(development ? {} : productionWebOptions.define), __AGNES_WEB_BUNDLE__: 'true' },
        entryPoints: {
          app: join(root, 'src', 'bootstrap.ts'),
          admin: '@agnes/web-admin/admin/plugins/admin',
          resources: '@agnes/resource-control-web/admin',
          // 独立页宿主入口：设置弹窗里嵌的是 admin / resources（模块，由 app.ts 动态 import 后手动挂载）；
          // /admin/plugins 与 /admin/resources 两个整页加载这两个入口，由它们自己完成凭据交换与挂载。
          'admin-standalone': '@agnes/web-admin/admin/plugins/standalone',
          'resources-standalone': '@agnes/resource-control-web/standalone',
        },
        outdir: out,
        bundle: true,
        format: 'esm',
        // 设置面板用动态 import() 懒加载 admin / resources；不开 splitting 时 esbuild 会把它们内联进
        // app.js（实测主包从 874KB 涨到 1074KB 且没有 chunk 产物）。开启后动态导入才真正变成按需 chunk。
        loader: { '.webp': 'file' },
        splitting: true,
        platform: 'browser',
        target: ['es2023'],
        sourcemap: true,
        // Bundle the offline diagnostics renderer while preserving the shared React imports.
        alias: { 'react-dom/server': require.resolve('react-dom/server.browser', { paths: [root] }) },
        banner: {
          js: "import __agnesSharedReact from 'react'; var require = (id) => { if (id === 'react') return __agnesSharedReact; throw Error('Unexpected external require: ' + id) };",
        },
        plugins: [clientPlatformExternals, channelDraftStateExternal, scrollbarCsp],
        metafile: true,
      }),
    react: () =>
      build({
        absWorkingDir: root,
        entryPoints: {
          react: join(root, 'tools', 'vendor', 'react-entry.js'),
          'react-jsx-runtime': join(root, 'tools', 'vendor', 'react-jsx-runtime-entry.js'),
          'react-dom': join(root, 'tools', 'vendor', 'react-dom-entry.js'),
          'react-dom-client': join(root, 'tools', 'vendor', 'react-dom-client-entry.js'),
        },
        ...vendorOptions,
      }),
    platform: () =>
      build({
        absWorkingDir: root,
        entryPoints: {
          antd: join(root, 'tools', 'vendor', 'antd-entry.js'),
          'antd-en-us': join(root, '..', 'web-ui', 'tools', 'antd-en-us.ts'),
          'antd-zh-cn': join(root, '..', 'web-ui', 'tools', 'antd-zh-cn.ts'),
          conversation: join(root, 'tools', 'vendor', 'conversation-entry.js'),
          x: join(root, 'tools', 'vendor', 'x-entry.js'),
          cordis: join(root, 'tools', 'vendor', 'cordis-entry.js'),
          'web-client': join(root, 'tools', 'vendor', 'web-client-entry.js'),
          'web-ui': join(root, 'tools', 'vendor', 'web-ui-entry.js'),
          protocol: join(root, 'tools', 'vendor', 'protocol-entry.js'),
          'workspace-change-summary': join(root, 'tools', 'vendor', 'workspace-change-summary-entry.js'),
          'sdk-browser': join(root, 'tools', 'vendor', 'sdk-browser-entry.js'),
          // Keep the Session implementation and its workspace read scope in the same split build.
          'workspace-read-scope': join(root, 'tools', 'vendor', 'workspace-read-scope-entry.js'),
          'web-units-shell': join(root, 'tools', 'vendor', 'web-units-shell-entry.js'),
          'web-locale-catalog': join(root, 'tools', 'vendor', 'web-locale-catalog-entry.js'),
          'goal-renderers': join(root, 'tools', 'vendor', 'goal-renderers-entry.js'),
          'interaction-renderer': join(root, 'tools', 'vendor', 'interaction-renderer-entry.js'),
          'channel-draft-state': channelDraftStateEntry,
          'presentation-renderers': join(root, 'tools', 'vendor', 'presentation-renderers-entry.js'),
        },
        ...vendorOptions,
        plugins: [channelDraftStateExternal, scrollbarCsp, tabsAria, xSurface],
        external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client'],
        // html-react-parser's ESM wrapper enters CJS and calls require('react'). Bind exactly that
        // call to the import-map singleton in every generated vendor chunk; reject other requires.
        banner: {
          js: "import * as __agnesSharedReact from 'react'; var require = (id) => { if (id === 'react') return __agnesSharedReact; throw Error('Unexpected external require: ' + id) };",
        },
      }),
    // Optional chart assets import only the already-loaded React platform vendors.
    charts: () =>
      build({
        absWorkingDir: root,
        ...vendorOptions,
        entryPoints: {
          recharts: join(root, 'tools', 'vendor', 'recharts-entry.js'),
          'chunk-diagnostics': join(root, 'src', 'diagnostics-bundle.ts'),
        },
        splitting: false,
        alias: { 'react-dom/server': require.resolve('react-dom/server.browser', { paths: [root] }) },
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
      }),
    // 首帧主题必须用阻塞式 <script> 在 <head> 里跑完，早于第一次绘制。
    // ESM 一律 defer，会闪一帧浅色，所以这一份单独打成 IIFE。
    // CSP 是 script-src 'self' 无 unsafe-inline，内联脚本这条路走不通。
    theme: () =>
      build({
        ...(development ? {} : productionWebOptions),
        absWorkingDir: root,
        entryPoints: { theme: join(root, 'src', 'theme-boot.ts') },
        outdir: out,
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: ['es2023'],
        sourcemap: true,
        metafile: true,
      }),
    pdf: () => buildPdfPreview(out),
    mermaid: () => buildMermaidPreview(out),
  }
}

// The dev build uses these same paths to track inputs and publish the staged files.
export const publicFiles = [
  'index.html',
  'admin.html',
  'resources.html',
  'brand-mark.png',
  'favicon.png',
  'schedules-empty.svg',
  'settings-add.svg',
  'settings-chevron.svg',
  'settings-close.svg',
  'skypilot.png',
  'welcome-brand-mark.svg',
]
export const styleManifest = join(root, 'public', 'style.css')
const intelligentUiCss = join(root, '..', 'web-ui', 'src', 'intelligent-ui', 'styles.css')
export const webStyleFiles = [
  join(root, '..', 'web-ui', 'src', 'layers.css'),
  conversationCss,
  intelligentUiCss,
  markdownOverridesCss,
  markdownLightCss,
  markdownDarkCss,
]
export const tokenStyleFiles = [
  tokensCss,
  ...['components', 'runtime-version', 'native', 'doctor-groups', 'mcp-tool-catalog', 'refinement'].map(
    (name) => join(dirname(tokensCss), `${name}.css`),
  ),
]

export async function copyWebPublic(out: string) {
  for (const file of publicFiles) await cp(join(root, 'public', file), join(out, file))
  await writeFile(join(out, 'antd.css'), inCssLayer(await readFile(antdCss, 'utf8'), 'vendor'))
}

export async function writeWebTokens(out: string) {
  await writeFile(join(out, 'tokens.css'), readWebUiStyleSource(tokensCss))
}

export async function writeWebStyle(out: string, core: string) {
  const styles = [
    readWebStyleSource(styleManifest),
    readUiCss(conversationCss),
    readUiCss(intelligentUiCss),
    inCssLayer(
      `${core}\n${readMarkdownThemeCss(markdownLightCss)}\n${readMarkdownThemeCss(markdownDarkCss)}`,
      'vendor',
    ),
    readUiCss(markdownOverridesCss),
  ]
  await writeFile(join(out, 'style.css'), styles.join('\n'))
}

export async function writeWebNotices(out: string, results: BuildResult[]) {
  await collectThirdPartyNotices(root, out, results)
  await copyPdfPreviewNotice(out)
}

export async function buildWeb(
  options: { clean?: boolean; development?: boolean } = {},
): Promise<BuildResult[]> {
  await buildPresentations()
  const out = webOutput
  if (options.clean !== false) await rm(out, { recursive: true, force: true })
  await mkdir(out, { recursive: true })
  const builds = webBuildGroups(out, options.development)
  const metafiles = [
    await builds.app(),
    await builds.react(),
    await builds.platform(),
    await builds.charts(),
    await builds.theme(),
  ]
  await copyWebPublic(out)
  await writeWebTokens(out)
  // Keep the CSS companion inside the existing style.css URL on all three pages.
  await writeWebStyle(out, await consumeVendorCss(join(out, 'vendor')))
  metafiles.push(await builds.pdf(), await builds.mermaid())
  await writeWebNotices(out, metafiles)
  return metafiles
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await buildWeb()
