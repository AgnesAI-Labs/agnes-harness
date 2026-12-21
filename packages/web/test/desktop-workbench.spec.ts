import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { readUiCss, readWebStyleSource } from '../../../tools/web-style-source.mjs'

test('aligns the macOS workbench sheet across conversation and sidebar views', async ({ page }) => {
  const web = resolve(import.meta.dirname, '..')
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.setContent(`<!doctype html>
    <html data-agh-desktop-chrome="mac">
      <body data-agnes-region="app">
        <header id="agh-desktop-chrome">
          <div class="agh-desktop-caption">
            <button class="agh-desktop-history" aria-label="Back"></button>
            <button class="agh-desktop-history" aria-label="Forward"></button>
          </div>
        </header>
        <div id="app-root">
          <div class="agh-top-progress" data-active role="progressbar"></div>
          <aside class="sidebar">
            <div class="sidebar-head">
              <span>Agnes Harness</span>
              <span class="agh-tooltip-anchor"><button class="sidebar-close" aria-label="Close sidebar"></button></span>
            </div>
            <div class="sidebar-search">
              <span class="agh-tooltip-anchor"><button id="session-search" aria-label="Search"></button></span>
            </div>
          </aside>
          <main id="main-content">
            <button id="workbench-action">Workbench action</button>
            <section id="empty-state"></section>
          </main>
        </div>
      </body>
    </html>`)
  await page.addStyleTag({ content: readWebStyleSource(resolve(web, 'public/style.css')) })
  await page.addStyleTag({ content: readUiCss(resolve(web, '../web-ui/src/components.css')) })
  await page.addStyleTag({ content: readFileSync(resolve(web, '../desktop/src/titlebar.css'), 'utf8') })

  const sheet = page.locator('#main-content')
  const progress = page.getByRole('progressbar')
  const caption = page.locator('#agh-desktop-chrome')
  const brand = page.locator('.sidebar-head')
  const action = page.locator('#workbench-action')
  const captionBottom = await caption.evaluate((element) => element.getBoundingClientRect().bottom)
  expect(captionBottom).toBeGreaterThan(0)

  for (const [name, centerX] of [
    ['Back', 110],
    ['Forward', 142],
    ['Search', 226],
    ['Close sidebar', 258],
  ] as const) {
    const button = page.getByRole('button', { name, exact: true })
    const box = await button.boundingBox()
    expect(box && box.x + box.width / 2).toBe(centerX)
    expect(box && box.y + box.height / 2).toBe(31)
    await button.click({ trial: true })
  }

  await page.locator('body').evaluate((body) => body.classList.add('sidebar-collapsed'))
  expect(await sheet.boundingBox()).toMatchObject({ y: 0, height: 800 })
  expect((await action.boundingBox())?.y).toBeGreaterThanOrEqual(46)
  await page.locator('body').evaluate((body) => body.classList.remove('sidebar-collapsed'))

  await caption.evaluate((element) => element.setAttribute('hidden', ''))
  expect(await sheet.boundingBox()).toMatchObject({ y: 0, height: 800 })
  expect((await brand.boundingBox())?.y).toBe(20)
  expect(await progress.boundingBox()).toMatchObject({ y: 0 })
  await caption.evaluate((element) => element.removeAttribute('hidden'))

  for (const view of ['new conversation', 'history', 'plugins', 'agents', 'schedules']) {
    await test.step(view, async () => {
      await sheet.evaluate((element, name) => {
        const homePage = name !== 'new conversation' && name !== 'history'
        element.querySelector('#empty-state')?.toggleAttribute('hidden', name !== 'new conversation')
        if (homePage) element.setAttribute('data-home-page', name)
        else element.removeAttribute('data-home-page')
      }, view)
      expect(await sheet.boundingBox()).toMatchObject({ y: 0, height: 800 })
      expect(await progress.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1280, height: 2 })
      expect((await brand.boundingBox())?.y).toBe(captionBottom + 20)
      expect((await action.boundingBox())?.y).toBeGreaterThanOrEqual(captionBottom)
      await expect(caption).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    })
  }

  await page.setViewportSize({ width: 900, height: 800 })
  expect(await sheet.boundingBox()).toMatchObject({ y: 46, height: 754 })
  expect(await progress.boundingBox()).toMatchObject({ y: 46 })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.locator('html').evaluate((element) => element.setAttribute('data-agh-desktop-chrome', 'overlay'))
  expect(await sheet.boundingBox()).toMatchObject({ y: captionBottom, height: 800 - captionBottom })
  expect(await progress.boundingBox()).toMatchObject({ y: captionBottom })
})
