import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from '@playwright/test'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { readWebStyleSource } from '../../../tools/web-style-source.mjs'
import { createWebServer } from '../src/serve.js'

const repository = resolve(import.meta.dirname, '../../..')

async function listenHttp(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createHttpServer(handler)
  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing mock server port')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolvePromise, reject) =>
        server.close((err) => (err ? reject(err) : resolvePromise())),
      ),
  }
}

async function reserveLoopbackPort(): Promise<number> {
  const reservation = createNetServer()
  await new Promise<void>((resolvePromise) => reservation.listen(0, '127.0.0.1', resolvePromise))
  const address = reservation.address()
  if (!address || typeof address === 'string') throw new Error('missing test port')
  const selected = address.port
  await new Promise<void>((resolvePromise) => reservation.close(() => resolvePromise()))
  return selected
}

it('completes bilingual MHS site -> Hub click-through in a real browser and enforces exact frame-src origins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agh-mhs-embed-'))
  const previousSiteUrl = process.env.AGNES_MHS_SITE_URL
  const previousHubUrl = process.env.AGNES_MHS_HUB_URL

  let hubTargetHref = 'https://mhs.agnes-ai.cn/'
  const hubServer = await listenHttp((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(
      `<!doctype html><html><body><main><h1 data-testid="hub-ready">MHS Hub Ready (${req.url ?? '/'})</h1></main></body></html>`,
    )
  })
  const siteServer = await listenHttp((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    if (pathname.startsWith('/en')) {
      res.end(
        `<!doctype html><html lang="en"><body><main><h1 data-testid="site-ready">MHS Official Site</h1><a id="enter-hub" href="${hubTargetHref}">Open Hub</a></main></body></html>`,
      )
      return
    }
    res.end(
      `<!doctype html><html lang="zh-CN"><body><main><h1 data-testid="site-ready">MHS 官方网站</h1><a id="enter-hub" href="${hubTargetHref}">进入使用</a></main></body></html>`,
    )
  })

  try {
    const style = await readWebStyleSource(resolve(repository, 'packages/web/public/style.css'))
    await writeFile(join(root, 'style.css'), style)
    await writeFile(
      join(root, 'index.html'),
      [
        '<!doctype html>',
        '<html>',
        '  <head>',
        '    <meta charset="UTF-8" />',
        '    <meta name="agnes-csp-nonce" content="__AGNES_CSP_NONCE__" />',
        '    <meta id="agnes-config" data-ws="__AGNES_WS_URL__" data-mhs-site="__AGNES_MHS_SITE_URL__" />',
        '    <link rel="stylesheet" href="/style.css" />',
        '  </head>',
        '  <body>',
        '    <div id="app-root"></div>',
        '    <script type="module" src="/app.js"></script>',
        '  </body>',
        '</html>',
      ].join('\n'),
    )
    await build({
      stdin: {
        contents: `
          import { homeEntries, homeNavigation } from '@agnes/web-client'
          import { webLocaleCatalog } from '@agnes/web-foundation/locale-catalog'
          import { createAntdRoot } from '@agnes/web-ui'
          import { createElement, useEffect, useState } from 'react'
          import { MhsPage } from './src/pages/mhs-page.tsx'
          import { HomeEntriesNav } from './src/regions/home-entries.tsx'

          homeEntries.register({
            id: 'mhs',
            order: 40,
            placement: 'primary',
            icon: 'route',
            titleKey: 'home.entry.mhs',
            component: MhsPage,
          })
          const params = new URLSearchParams(window.location.search)
          const lang = params.get('lang') === 'zh-CN' ? 'zh-CN' : 'en'
          const table = webLocaleCatalog[lang] ?? webLocaleCatalog.en
          const t = (key) => table[key] ?? key

          const violations = []
          window.addEventListener('securitypolicyviolation', (event) => {
            violations.push({
              directive: event.effectiveDirective || event.violatedDirective,
              blockedURI: event.blockedURI,
            })
          })
          window.__mhsCspViolations = violations

          function HarnessApp() {
            const [activeId, setActiveId] = useState(() => homeNavigation.getSnapshot()?.id)
            useEffect(() => homeNavigation.subscribe(() => setActiveId(homeNavigation.getSnapshot()?.id)), [])
            const ActivePage = activeId ? homeEntries.get(activeId)?.component : undefined
            return createElement(
              'div',
              { className: 'mhs-test-shell' },
              createElement('aside', null, createElement(HomeEntriesNav, { t })),
              createElement(
                'main',
                { 'data-home-page': activeId ?? '' },
                createElement(
                  'div',
                  { className: 'home-page-host' },
                  ActivePage ? createElement(ActivePage, { context: { t, data: {} } }) : null,
                ),
              ),
            )
          }

          createAntdRoot(document.getElementById('app-root')).render(createElement(HarnessApp))
        `,
        resolveDir: resolve(repository, 'packages/web'),
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'browser',
      outfile: join(root, 'app.js'),
    })

    const port = await reserveLoopbackPort()
    const server = await createWebServer({
      root,
      port,
      origin: `http://127.0.0.1:${port}`,
      wsUrl: 'ws://127.0.0.1:1',
    })
    const browser = await chromium.launch({
      headless: true,
      ...(process.env.AGH_CHROMIUM_PATH ? { executablePath: process.env.AGH_CHROMIUM_PATH } : {}),
    })
    try {
      // 1. Default production origins (AGNES_MHS_SITE_URL and AGNES_MHS_HUB_URL unset):
      //    route https://agh.agnes-ai.cn and https://mhs.agnes-ai.cn to the two local mock servers
      //    while keeping Chromium's real frame-src CSP enforcement on the parent page.
      delete process.env.AGNES_MHS_SITE_URL
      delete process.env.AGNES_MHS_HUB_URL
      hubTargetHref = 'https://mhs.agnes-ai.cn/'

      const defaultContext = await browser.newContext()
      try {
        await defaultContext.route('https://agh.agnes-ai.cn/**', async (route) => {
          const target = new URL(route.request().url())
          const upstream = await fetch(`${siteServer.origin}${target.pathname}${target.search}`)
          await route.fulfill({
            status: upstream.status,
            contentType: upstream.headers.get('content-type') ?? 'text/html; charset=utf-8',
            body: await upstream.text(),
          })
        })
        await defaultContext.route('https://mhs.agnes-ai.cn/**', async (route) => {
          const target = new URL(route.request().url())
          const upstream = await fetch(`${hubServer.origin}${target.pathname}${target.search}`)
          await route.fulfill({
            status: upstream.status,
            contentType: upstream.headers.get('content-type') ?? 'text/html; charset=utf-8',
            body: await upstream.text(),
          })
        })

        for (const [lang, buttonLabel, expectedExternalHref, expectedLinkLabel] of [
          ['zh-CN', '进入使用', 'https://agh.agnes-ai.cn/', '在浏览器中打开'],
          ['en', 'Open Hub', 'https://agh.agnes-ai.cn/en/', 'Open in browser'],
        ] as const) {
          const page = await defaultContext.newPage()
          await page.goto(`${server.url}/?lang=${lang}`)
          await page.locator('[data-testid="home-entry-mhs"]').click()
          const frame = page.frameLocator('[data-testid="mhs-embed-frame"]')
          await frame.getByTestId('site-ready').waitFor({ state: 'visible' })
          expect(await page.locator('[data-testid="mhs-embed-bar"]').count()).toBe(0)
          await page.context().setOffline(true)
          const external = page.locator('[data-testid="mhs-open-external"]')
          await external.waitFor({ state: 'visible' })
          expect(await external.getAttribute('href')).toBe(expectedExternalHref)
          expect(await external.textContent()).toContain(expectedLinkLabel)
          await page.context().setOffline(false)
          await page.waitForFunction(() => document.querySelector('[data-testid="mhs-embed-bar"]') === null)
          await frame.getByTestId('site-ready').waitFor({ state: 'visible' })
          await frame.getByRole('link', { name: buttonLabel }).click()
          await frame.getByTestId('hub-ready').waitFor({ state: 'visible' })
          const violations = await page.evaluate(
            () => (window as unknown as { __mhsCspViolations: unknown[] }).__mhsCspViolations,
          )
          expect(violations, `unexpected CSP violations for default ${lang}`).toEqual([])
          await page.close()
        }
      } finally {
        await defaultContext.close()
      }

      // 2. Direct loopback two-site click-through via AGNES_MHS_SITE_URL + AGNES_MHS_HUB_URL,
      //    plus verifying that a wildcard AGNES_MHS_HUB_URL is rejected and blocked by Chromium CSP.
      process.env.AGNES_MHS_SITE_URL = siteServer.origin
      process.env.AGNES_MHS_HUB_URL = hubServer.origin
      hubTargetHref = `${hubServer.origin}/`

      const localContext = await browser.newContext()
      try {
        for (const [lang, buttonLabel, expectedExternalHref] of [
          ['zh-CN', '进入使用', `${siteServer.origin}/`],
          ['en', 'Open Hub', `${siteServer.origin}/en/`],
        ] as const) {
          const page = await localContext.newPage()
          await page.goto(`${server.url}/?lang=${lang}`)
          await page.locator('[data-testid="home-entry-mhs"]').click()
          const frame = page.frameLocator('[data-testid="mhs-embed-frame"]')
          await frame.getByTestId('site-ready').waitFor({ state: 'visible' })
          expect(await page.locator('[data-testid="mhs-embed-bar"]').count()).toBe(0)
          expect(expectedExternalHref).toContain(siteServer.origin)
          await frame.getByRole('link', { name: buttonLabel }).click()
          await frame.getByTestId('hub-ready').waitFor({ state: 'visible' })
          const violations = await page.evaluate(
            () => (window as unknown as { __mhsCspViolations: unknown[] }).__mhsCspViolations,
          )
          expect(violations, `unexpected CSP violations for local ${lang}`).toEqual([])
          await page.close()
        }

        // Negative check: wildcard AGNES_MHS_HUB_URL is rejected, so clicking through to hubServer
        // is blocked by the browser's frame-src policy.
        process.env.AGNES_MHS_HUB_URL = `http://*.127.0.0.1:${new URL(hubServer.origin).port}`
        const blockedPage = await localContext.newPage()
        await blockedPage.goto(`${server.url}/?lang=en`)
        await blockedPage.locator('[data-testid="home-entry-mhs"]').click()
        const blockedFrame = blockedPage.frameLocator('[data-testid="mhs-embed-frame"]')
        await blockedFrame.getByTestId('site-ready').waitFor({ state: 'visible' })
        await blockedFrame.getByRole('link', { name: 'Open Hub' }).click()
        await blockedPage.waitForFunction(
          () =>
            (
              window as unknown as {
                __mhsCspViolations: { directive: string; blockedURI: string }[]
              }
            ).__mhsCspViolations.some((item) => item.directive.startsWith('frame-src')),
          undefined,
          { timeout: 5000 },
        )
        expect(await blockedFrame.getByTestId('hub-ready').count()).toBe(0)
        await blockedPage.close()
      } finally {
        await localContext.close()
      }
    } finally {
      await browser.close()
      await server.close()
    }
  } finally {
    if (previousSiteUrl === undefined) delete process.env.AGNES_MHS_SITE_URL
    else process.env.AGNES_MHS_SITE_URL = previousSiteUrl
    if (previousHubUrl === undefined) delete process.env.AGNES_MHS_HUB_URL
    else process.env.AGNES_MHS_HUB_URL = previousHubUrl
    await siteServer.close()
    await hubServer.close()
    await rm(root, { recursive: true, force: true })
  }
}, 45_000)
