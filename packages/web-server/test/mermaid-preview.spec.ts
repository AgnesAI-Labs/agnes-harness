import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { buildMermaidPreview } from '../../../tools/mermaid-preview-build.mjs'
import { readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'
import { createWebServer } from '../src/server.js'

const repository = resolve(import.meta.dirname, '../../..')
let directory: string
let web: Awaited<ReturnType<typeof createWebServer>>
const trend =
  'xychart-beta\n title "Observed Loss"\n x-axis "Step" [1, 2, 3]\n y-axis "Loss" 0 --> 2\n line [1.5, 0.9, 0.7]'
const fence = (source: string) => `\`\`\`mermaid\n${source}\n\`\`\``

test.beforeAll(async () => {
  test.setTimeout(60_000)
  directory = await mkdtemp(join(tmpdir(), 'agh-mermaid-preview-'))
  await writeFile(
    join(directory, 'index.html'),
    '<!doctype html><meta id="agnes-config"><meta content="__AGNES_CSP_NONCE__"><meta name="ws" content="__AGNES_WS_URL__"><link rel="stylesheet" href="/style.css"><script type="module" src="/app.js"></script>',
  )
  await build({
    stdin: {
      resolveDir: join(repository, 'packages/web'),
      contents: `
import React from './node_modules/react/index.js';
import {createRoot} from './node_modules/react-dom/client.js';
import {ConversationMarkdown} from '@agnes/web-ui/conversation';
import {webUiLocaleCatalog} from '../web-ui/src/locales/index.ts';
import '@agnes/web-ui/tokens.css';
import '../web-ui/src/conversation/markdown.css';
addEventListener('DOMContentLoaded',()=>{
 document.body.style.display='block';document.body.style.overflow='auto';document.body.dataset.agnesRegion='app';
 const params=new URLSearchParams(location.search);
 if(params.has('cloud')&&!params.has('child')){
  const f=document.createElement('iframe');f.id='cloud';f.style.border='0';f.style.boxSizing='border-box';f.width='100%';f.height='900';f.sandbox='allow-scripts allow-same-origin allow-forms';f.src=document.querySelector('#agnes-config').dataset.cloudOrigin+'/?remote=https%3A%2F%2Ffixture.example&cloud=1&child=1&theme='+params.get('theme');document.body.append(f);return;
 }
 const theme=params.get('theme')==='dark'?'dark':'light';document.documentElement.classList.toggle('dark',theme==='dark');document.documentElement.lang='zh-CN';
 const host=document.createElement('article');host.style.cssText='width:calc(100% - 32px);max-width:900px;margin:16px auto;min-width:0';document.body.append(host);const root=createRoot(host);
 const t=k=>webUiLocaleCatalog['zh-CN'][k]??k;window.copiedSource='';
 window.renderDiagram=(source,streaming=false)=>root.render(React.createElement(ConversationMarkdown,{source,streaming,theme,part:'body',t,onCopy:async text=>{window.copiedSource=text}}));
 window.renderDiagram(${JSON.stringify(fence(trend))});
});`,
    },
    absWorkingDir: repository,
    outfile: join(directory, 'app.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2023',
    external: ['/brand-mark.png'],
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  await writeFile(
    join(directory, 'style.css'),
    [
      readWebStyleSource(join(repository, 'packages/web/public/style.css')),
      readWebUiStyleSource(join(repository, 'packages/web-ui/src/tokens.css')),
      await readFile(join(directory, 'app.css'), 'utf8'),
    ].join('\n'),
  )
  await buildMermaidPreview(directory)
  const reservation = createServer()
  await new Promise<void>((resolve) => reservation.listen(0, '127.0.0.1', resolve))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw Error('port')
  await new Promise<void>((resolve) => reservation.close(() => resolve()))
  web = await createWebServer({ root: directory, port: address.port, wsUrl: 'ws://127.0.0.1:4312' })
})
test.afterAll(async () => {
  await web?.close()
  if (directory) await rm(directory, { recursive: true, force: true })
})

for (const cloud of [false, true])
  for (const theme of ['light', 'dark']) {
    test(`conversation Mermaid is offline and readable (${cloud ? 'cloud' : 'local'}, ${theme})`, async ({
      page,
    }, info) => {
      const errors: string[] = [],
        external: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('request', (request) => {
        if (!request.url().startsWith('http://127.0.0.1:')) external.push(request.url())
      })
      await page.setViewportSize({ width: theme === 'dark' ? 390 : 1280, height: 900 })
      await page.goto(`${web.url}/?theme=${theme}${cloud ? '&cloud=1' : ''}`)
      const host = cloud ? page.frameLocator('#cloud') : page
      const chart = host.frameLocator('.mermaid-preview iframe')
      await expect(chart.locator('svg')).toBeVisible()
      await expect(chart.locator('svg')).toContainText('Observed Loss')
      await expect(host.getByText('正在绘制图表…')).toHaveCount(0)
      expect((await host.locator('.mermaid-preview iframe').boundingBox())?.width).toBeGreaterThan(
        theme === 'dark' ? 280 : 800,
      )
      // Embedded desktop browsers can lay out the child document at twice
      // the visible frame width. Compare against the actual parent viewport.
      await chart.locator('html').evaluate((root) => {
        root.style.width = '200%'
      })
      const fits = async () => {
        const frame = await host.locator('.mermaid-preview iframe').boundingBox()
        if (!frame) return false
        return chart.locator('svg').evaluate((svg, bounds) => {
          const rect = svg.getBoundingClientRect()
          return (
            rect.width > 0 &&
            rect.left >= 0 &&
            rect.right <= bounds.width + 1 &&
            rect.bottom <= bounds.height + 1
          )
        }, frame)
      }
      await expect.poll(fits).toBe(true)
      await page.setViewportSize({ width: 720, height: 800 })
      await expect.poll(fits).toBe(true)
      await page.setViewportSize({ width: 1512, height: 784 })
      await expect.poll(fits).toBe(true)
      await page.screenshot({ path: info.outputPath('diagram.png'), fullPage: true })
      expect(
        await chart.locator('svg').evaluate(() => {
          try {
            return parent.document.title
          } catch {
            return 'isolated'
          }
        }),
      ).toBe('isolated')
      await host.getByRole('button', { name: '复制代码', exact: true }).click()
      const context = cloud
        ? page.frames().find((frame) => frame.url().includes('child=1'))
        : page.mainFrame()
      if (!context) throw Error('conversation frame missing')
      await expect
        .poll(() => context.evaluate(() => (window as unknown as { copiedSource: string }).copiedSource))
        .toBe(trend)
      await context.evaluate((source) => {
        // Copy focus intentionally holds the current Markdown snapshot. Finish reading before updating it.
        ;(document.activeElement as HTMLElement | null)?.blur()
        ;(window as unknown as { renderDiagram(s: string, streaming?: boolean): void }).renderDiagram(
          source,
          true,
        )
      }, '```mermaid\nflowchart LR\n A --> B')
      await expect(host.locator('.mermaid-preview iframe')).toHaveCount(0)
      await context.evaluate(
        (source) => (window as unknown as { renderDiagram(s: string): void }).renderDiagram(source),
        fence('flowchart LR\n A[Train] --> B[Evaluate]\n click A "https://example.test/untrusted"'),
      )
      await expect(chart.locator('svg')).toBeVisible()
      await expect(chart.locator('a[href]')).toHaveCount(0)
      await context.evaluate(
        (source) => (window as unknown as { renderDiagram(s: string): void }).renderDiagram(source),
        fence('not a diagram'),
      )
      await expect(host.getByText('图表未能绘制，可在下方查看源码。')).toBeVisible()
      await expect(host.locator('.mermaid-source')).toHaveAttribute('data-open', 'true')
      await expect(host.locator('pre')).toContainText('not a diagram')
      await context.evaluate(
        (source) => (window as unknown as { renderDiagram(s: string): void }).renderDiagram(source),
        fence('%%{init: {"securityLevel":"loose"}}%%\nflowchart LR\n A-->B'),
      )
      await expect(host.getByText('图表未能绘制，可在下方查看源码。')).toBeVisible()
      expect(external).toEqual([])
      expect(errors).toEqual([])
    })
  }
