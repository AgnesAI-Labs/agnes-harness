import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { buildSync } from 'esbuild'
import { readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'

test('shares sidebar motion and drawer behavior across browser and desktop window controls', async ({
  page,
}) => {
  const web = resolve(import.meta.dirname, '..')
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.route('https://workbench.test/', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
    <html data-agh-desktop-chrome="mac">
      <body data-agnes-region="app">
        <header id="agh-desktop-chrome">
          <div class="agh-desktop-caption">
            <button class="agh-desktop-history" aria-label="Back"></button>
            <button class="agh-desktop-history" aria-label="Forward" disabled></button>
          </div>
        </header>
        <div id="app-root">
          <button id="sidebar-backdrop" class="sidebar-backdrop" aria-label="Dismiss sidebar"></button>
          <div class="agh-top-progress" data-active role="progressbar"></div>
          <aside class="sidebar">
            <hr id="navigation-resize" class="navigation-resize" aria-label="Resize sidebar" aria-orientation="vertical" tabindex="0">
            <div class="sidebar-head">
              <div class="brand-lockup">
                <span class="brand-mark-image"></span><span class="brand-wordmark-text">Agnes Harness</span>
              </div>
              <span class="agh-tooltip-anchor"><button id="sidebar-close" class="sidebar-close" aria-label="Close sidebar"></button></span>
            </div>
            <div class="sidebar-actions"><button id="new"><svg class="icon"></svg>New session <kbd>⌘T</kbd></button></div>
            <div class="sidebar-search">
              <span class="agh-tooltip-anchor"><button id="session-search" aria-label="Search"></button></span>
            </div>
            <div id="sessions">
              <section class="sidebar-section">
                <div class="workspace-heading-row">
                  <button class="agh-btn agh-btn--ghost workspace-heading">Projects</button>
                  <div class="sidebar-section-tools"><button class="agh-btn--icon">+</button></div>
                </div>
                <div class="sidebar-section-body">
                  <div class="workspace-group is-nested">
                    <div class="workspace-heading-row">
                      <button class="agh-btn agh-btn--ghost workspace-heading">Workspace</button>
                      <div class="workspace-tail" data-has-actions="true">
                        <span class="workspace-count">1</span>
                        <div class="workspace-row-actions"><button class="workspace-menu-trigger agh-btn">…</button></div>
                      </div>
                    </div>
                    <div class="workspace-sessions session-conversations">
                      <div class="session-row">
                        <div class="ant-conversations-label">
                          <button class="agh-btn agh-btn--ghost session">Conversation</button>
                          <div class="session-menu"><button class="agh-btn agh-btn--ghost session-menu-trigger">…</button></div>
                        </div>
                      </div>
                    </div>
                  </div>
                  <div class="workspace-group is-nested">
                    <div class="workspace-heading-row">
                      <button class="agh-btn agh-btn--ghost workspace-heading">Following project</button>
                    </div>
                  </div>
                </div>
              </section>
            </div>
            <div class="sidebar-footer">
              <span class="agh-tooltip-anchor"><button id="settings" aria-label="Settings"><svg class="icon"></svg><span>Settings</span></button></span>
            </div>
          </aside>
          <main id="main-content">
            <div class="topbar-row">
              <div class="topbar">
                <span class="agh-tooltip-anchor">
                  <button id="sidebar-toggle" class="sidebar-toggle" aria-expanded="true" aria-label="Open sidebar"></button>
                </span>
                <div class="task-heading"><h1>Conversation title</h1></div>
              </div>
              <div class="session-tabs-bar"><button>Report a problem</button></div>
            </div>
            <div class="workbench-split"><section id="conversation-shell">Conversation</section></div>
            <button id="workbench-action">Workbench action</button>
            <section id="empty-state"></section>
            <div class="home-page-host" hidden>
              <article class="home-page">
                <header class="home-page-header"><h1>Content page</h1></header>
              </article>
              <div class="dt-page" hidden>
                <div class="dt-column"><header class="dt-head">Superagent</header></div>
              </div>
            </div>
          </main>
        </div>
      </body>
    </html>`,
    }),
  )
  await page.goto('https://workbench.test/')
  await page.addStyleTag({ content: readWebStyleSource(resolve(web, 'public/style.css')) })
  const firstTrack = await page.locator('body').evaluate((body) => {
    const root = body.ownerDocument.documentElement
    const tracks = ['336px', '240px'].map((saved) => {
      root.style.setProperty('--agh-desktop-sidebar-width-saved', saved)
      return getComputedStyle(body).gridTemplateColumns.split(' ')[0]
    })
    root.style.removeProperty('--agh-desktop-sidebar-width-saved')
    return tracks
  })
  expect(firstTrack).toEqual(['336px', '288px'])
  await page.addStyleTag({ content: readWebUiStyleSource(resolve(web, '../web-ui/src/tokens.css')) })
  await page.addStyleTag({
    content: readFileSync(resolve(web, '../superagent-ui/src/superagent.css'), 'utf8'),
  })
  await page.addStyleTag({ content: readFileSync(resolve(web, '../desktop/src/titlebar.css'), 'utf8') })

  const sheet = page.locator('#main-content')
  const progress = page.getByRole('progressbar')
  const caption = page.locator('#agh-desktop-chrome')
  const brand = page.locator('.sidebar-head')
  const action = page.locator('#workbench-action')
  const title = page.getByRole('heading', { name: 'Conversation title' })
  const report = page.getByRole('button', { name: 'Report a problem' })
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
    if (name !== 'Forward') await button.click({ trial: true })
  }

  const setWideCollapsed = (collapsed: boolean) =>
    page.locator('body').evaluate((body, value) => {
      body.classList.toggle('sidebar-collapsed', value)
      body.querySelector('#sidebar-toggle')?.setAttribute('aria-expanded', String(!value))
    }, collapsed)
  await setWideCollapsed(true)
  expect(await sheet.boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
  await expect(page.locator('.sidebar')).toBeHidden()
  await expect(caption.locator('.agh-desktop-history').first()).toBeHidden()
  await expect(caption.locator('.agh-desktop-history').last()).toBeHidden()
  const toggle = page.locator('#sidebar-toggle')
  expect(await toggle.boundingBox()).toEqual({ x: 88, y: 17, width: 28, height: 28 })
  await toggle.click({ trial: true })
  expect((await action.boundingBox())?.y).toBeGreaterThanOrEqual(46)
  await setWideCollapsed(false)
  await expect(toggle).toBeHidden()
  await expect(caption.getByRole('button', { name: 'Back' })).toBeVisible()

  await caption.evaluate((element) => element.setAttribute('hidden', ''))
  expect(await sheet.boundingBox()).toMatchObject({ y: 0, height: 800 })
  expect((await brand.boundingBox())?.y).toBe(20)
  expect(await progress.boundingBox()).toMatchObject({ y: 0 })
  await caption.evaluate((element) => element.removeAttribute('hidden'))

  for (const view of [
    'new conversation',
    'history',
    'plugins',
    'agents',
    'automation',
    'superagent',
    'rsi',
  ]) {
    await test.step(view, async () => {
      const homePage = view !== 'new conversation' && view !== 'history'
      await sheet.evaluate(
        (element, { name, homePage }) => {
          element.querySelector('#empty-state')?.toggleAttribute('hidden', name !== 'new conversation')
          element.querySelector('#workbench-action')?.toggleAttribute('hidden', homePage)
          element.querySelector('.home-page-host')?.toggleAttribute('hidden', !homePage)
          element.querySelector('.home-page')?.toggleAttribute('hidden', name === 'superagent')
          element.querySelector('.dt-page')?.toggleAttribute('hidden', name !== 'superagent')
          element.querySelector('.home-page')?.setAttribute('data-testid', `home-page-${name}`)
          if (homePage) element.setAttribute('data-home-page', name)
          else element.removeAttribute('data-home-page')
        },
        { name: view, homePage },
      )
      expect(await sheet.boundingBox()).toMatchObject({ y: 0, height: 800 })
      expect(await progress.boundingBox()).toMatchObject({ x: 0, y: 0, width: 1280, height: 2 })
      expect((await brand.boundingBox())?.y).toBe(captionBottom + 20)
      const pageHeader = page.locator(view === 'superagent' ? '.dt-page .dt-head' : '.home-page-header')
      if (homePage) await expect.poll(async () => (await pageHeader.boundingBox())?.y).toBe(60)
      else expect((await action.boundingBox())?.y).toBeGreaterThanOrEqual(captionBottom)
      await expect(caption).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')

      const expectAlignedHeader = async () => {
        for (const control of [title, report]) {
          const box = await control.boundingBox()
          expect(box && box.y + box.height / 2).toBe(31)
        }
        await report.click({ trial: true })
      }
      if (view === 'history') await expectAlignedHeader()

      await setWideCollapsed(true)
      expect(await sheet.boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
      expect(await toggle.boundingBox()).toEqual({ x: 88, y: 17, width: 28, height: 28 })
      if (homePage) await expect.poll(async () => (await pageHeader.boundingBox())?.y).toBe(60)
      await toggle.click({ trial: true })
      if (view === 'history') {
        await expectAlignedHeader()
        expect((await title.boundingBox())?.x).toBeGreaterThan(116)
      }
      await setWideCollapsed(false)
    })
  }

  for (const collapsed of [false, true]) {
    await setWideCollapsed(collapsed)
    for (const [width, height] of [
      [901, 600],
      [1680, 1050],
      [901, 880],
      [1280, 800],
    ] as const) {
      await page.setViewportSize({ width, height })
      const x = collapsed ? 0 : 288
      expect(await sheet.boundingBox()).toEqual({ x, y: 0, width: width - x, height })
      await expect.poll(async () => (await page.locator('.home-page-header').boundingBox())?.y).toBe(60)
      await expect(page.locator('.sidebar-backdrop')).toBeHidden()
      if (collapsed) {
        await expect(page.locator('.sidebar')).toBeHidden()
        await expect(caption.locator('.agh-desktop-history').first()).toBeHidden()
        expect(await toggle.boundingBox()).toEqual({ x: 88, y: 17, width: 28, height: 28 })
        await toggle.click({ trial: true })
      } else {
        await expect(caption.getByRole('button', { name: 'Back' })).toBeVisible()
        const collapse = page.getByRole('button', { name: 'Close sidebar' })
        expect(await collapse.boundingBox()).toEqual({ x: 244, y: 17, width: 28, height: 28 })
        await collapse.click({ trial: true })
      }
    }
  }

  await setWideCollapsed(false)
  const [binding] = buildSync({
    entryPoints: [resolve(web, 'src/shell.ts')],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'sidebarShell',
  }).outputFiles
  if (!binding) throw new Error('Missing bundled sidebar binding')
  await page.addScriptTag({
    content: `${binding.text}
    window.bindTestSidebar = () => sidebarShell.bindSidebar(matchMedia('(max-width: 900px)'));
    window.testSidebar = window.bindTestSidebar();
  `,
  })
  const divider = page.getByRole('separator', { name: 'Resize sidebar' })
  const bounds = await divider.boundingBox()
  expect(bounds).toMatchObject({ x: 276, width: 12 })
  await page.mouse.move(282, 300)
  await page.mouse.down()
  await page.mouse.move(600, 300)
  await expect(divider).toHaveAttribute('aria-valuenow', '420')
  expect(await sheet.boundingBox()).toEqual({ x: 420, y: 0, width: 860, height: 800 })
  await page.mouse.move(220, 300)
  await expect(divider).toHaveAttribute('aria-valuenow', '288')
  await page.mouse.move(130, 300)
  await expect(divider).toBeHidden()
  expect(await sheet.boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
  await page.mouse.move(330, 300)
  await expect(divider).toHaveAttribute('aria-valuenow', '336')
  await page.mouse.up()
  expect(await page.evaluate(() => localStorage.getItem('agnes.navigation.width.v1'))).toBe('336')
  await divider.press('End')
  await expect(divider).toHaveAttribute('aria-valuenow', '420')
  const sidebarAppearance = () =>
    page.locator('.sidebar').evaluate((sidebar) => {
      const brand = sidebar.querySelector('.brand-lockup')
      const newSession = sidebar.querySelector('#new')
      const shortcut = newSession?.querySelector('kbd')
      const settings = sidebar.querySelector('#settings')
      const settingsLabel = settings?.querySelector('span')
      if (!brand || !newSession || !shortcut || !settings || !settingsLabel)
        throw new Error('Missing sidebar appearance fixture')
      return {
        brandTile: getComputedStyle(brand, '::before').content,
        rowHeight: newSession.getBoundingClientRect().height,
        shortcut: getComputedStyle(shortcut).display,
        settingsLabel: getComputedStyle(settingsLabel).display,
        settingsX: settings.getBoundingClientRect().x,
      }
    })
  const expandedAppearance = await sidebarAppearance()
  expect(expandedAppearance).toMatchObject({
    brandTile: '""',
    rowHeight: 28,
    shortcut: 'none',
    settingsLabel: 'none',
  })
  const settingsIcon = page.locator('#settings > .icon')
  const navigationIcon = page.locator('#new > .icon')
  const footer = page.locator('.sidebar-footer')
  const checkSettingsAlignment = async () => {
    expect((await settingsIcon.boundingBox())?.x).toBe((await navigationIcon.boundingBox())?.x)
  }
  await checkSettingsAlignment()
  await footer.evaluate((element) => {
    const slot = document.createElement('div')
    slot.dataset.slot = 'sidebar.footer.action'
    slot.dataset.slotState = 'empty'
    element.prepend(slot)
  })
  await checkSettingsAlignment()
  const account = footer.locator('[data-slot="sidebar.footer.action"]')
  await account.evaluate((element) => {
    element.setAttribute('data-slot-state', 'ready')
    element.textContent = 'Account'
  })
  expect((await page.locator('#settings').boundingBox())?.x).toBeGreaterThan(360)
  await account.evaluate((element) => element.remove())
  const resizeGeometry = () =>
    page.locator('body').evaluate((body) =>
      Array.from(
        body.querySelectorAll(
          '.agh-desktop-history, .workspace-heading, .workspace-count, .session-row, .session-menu-trigger, .session',
        ),
      ).map((element) => {
        const { x, y, width, height } = element.getBoundingClientRect()
        const { color, opacity, visibility } = getComputedStyle(element)
        return { x, y, width, height, color, opacity, visibility }
      }),
    )
  const steadyGeometry = await resizeGeometry()
  for (const [width, height] of [
    [902, 800],
    [901, 799],
    [1280, 800],
  ] as const) {
    await page.setViewportSize({ width, height })
    expect(await sidebarAppearance()).toEqual(expandedAppearance)
    expect(await resizeGeometry()).toEqual(steadyGeometry)
    expect(await sheet.boundingBox()).toEqual({ x: 420, y: 0, width: width - 420, height })
  }
  await divider.press('Home')
  await page.getByRole('button', { name: 'Search' }).click({ trial: true })
  await page.getByRole('button', { name: 'Close sidebar' }).click({ trial: true })
  await divider.press('ArrowRight')
  await expect(divider).toHaveAttribute('aria-valuenow', '296')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 900, height: 600 })
  await expect(page.locator('body')).toHaveAttribute('data-sidebar-layout', 'drawer')
  await expect(page.locator('.sidebar')).toBeHidden()
  await expect(page.locator('.sidebar')).toHaveCSS('position', 'fixed')
  const drawerInset = await page
    .locator('body')
    .evaluate((body) => parseFloat(getComputedStyle(body).paddingTop))
  expect(drawerInset).toBe(46)
  expect(await sheet.boundingBox()).toEqual({
    x: 0,
    y: drawerInset,
    width: 900,
    height: 600 - drawerInset,
  })
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(divider).toBeVisible()
  await page.locator('#sidebar-close').click()
  for (const width of [900, 899, 767, 720, 540]) {
    await page.setViewportSize({ width, height: 600 })
    await expect(page.locator('body')).toHaveAttribute('data-sidebar-layout', 'drawer')
    await expect(page.locator('.sidebar')).toBeHidden()
    expect(await sheet.boundingBox()).toMatchObject({ x: 0, width })
    await toggle.click()
    await expect(page.locator('.sidebar')).toBeVisible()
    await expect(sheet).toHaveAttribute('inert', '')
    await page.keyboard.press('Escape')
    await expect(page.locator('.sidebar')).toBeHidden()
    await expect(toggle).toBeFocused()
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(page.locator('body')).toHaveAttribute('data-sidebar-layout', 'docked')
  expect(await sheet.boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
  await toggle.click()
  expect(await sheet.boundingBox()).toEqual({ x: 296, y: 0, width: 984, height: 800 })
  await page.addScriptTag({
    content: `
    window.testSidebar.dispose();
    document.body.style.removeProperty('--agh-desktop-sidebar-width');
    window.testSidebar = window.bindTestSidebar();
  `,
  })
  await expect(divider).toHaveAttribute('aria-valuenow', '296')
  await page.emulateMedia({ reducedMotion: 'no-preference' })

  const pauseToggle = () =>
    page.evaluate(() => {
      const id = document.body.classList.contains('sidebar-collapsed') ? '#sidebar-toggle' : '#sidebar-close'
      document.querySelector<HTMLButtonElement>(id)?.click()
      for (const animation of document.getAnimations()) {
        if (animation.constructor === Animation) animation.pause()
      }
    })
  await pauseToggle()
  const body = page.locator('body')
  const sidebar = page.locator('.sidebar')
  await expect(body).toHaveAttribute('data-sidebar-motion', '')
  await expect(sidebar).toBeVisible()
  expect(await toggle.boundingBox()).toEqual({ x: 88, y: 17, width: 28, height: 28 })
  const halfClose = await page.evaluate(() => {
    const main = document.querySelector('#main-content')
    const rail = document.querySelector('.sidebar')
    if (!main || !rail) throw new Error('Missing workbench or sidebar')
    for (const animation of document.getAnimations()) {
      if (animation.constructor === Animation) animation.currentTime = 90
    }
    return { main: main.getBoundingClientRect().x, sidebar: rail.getBoundingClientRect().right }
  })
  expect(halfClose.main).toBeGreaterThan(0)
  expect(halfClose.main).toBeLessThan(296)
  expect(halfClose.sidebar).toBeCloseTo(halfClose.main)
  expect(await toggle.boundingBox()).toEqual({ x: 88, y: 17, width: 28, height: 28 })
  await toggle.click({ trial: true })

  await pauseToggle()
  expect((await sheet.boundingBox())?.x).toBeCloseTo(halfClose.main, 0)
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) {
      if (animation.constructor === Animation) animation.finish()
    }
  })
  await expect(body).not.toHaveAttribute('data-sidebar-motion', '')
  expect(await sheet.boundingBox()).toMatchObject({ x: 296, width: 984 })

  await page.locator('#sidebar-close').click()
  await expect(sidebar).toBeHidden()
  expect(await toggle.boundingBox()).toEqual({ x: 88, y: 17, width: 28, height: 28 })

  await page.emulateMedia({ reducedMotion: 'reduce' })
  await toggle.click()
  await page.locator('#sidebar-close').click()
  await expect(body).not.toHaveAttribute('data-sidebar-motion', '')
  await expect(sidebar).toBeHidden()
  expect(await sheet.boundingBox()).toMatchObject({ x: 0, width: 1280 })
  await toggle.click()

  await page.locator('html').evaluate((element) => element.setAttribute('data-agh-desktop-chrome', 'overlay'))
  expect(await sheet.boundingBox()).toMatchObject({ y: captionBottom, height: 800 - captionBottom })
  expect(await progress.boundingBox()).toMatchObject({ y: captionBottom })

  await page.locator('#sidebar-close').click()
  await expect(sidebar).toBeHidden()
  expect(await sheet.boundingBox()).toMatchObject({ x: 0, width: 1280 })
  await page.setViewportSize({ width: 900, height: 800 })
  await expect(body).toHaveAttribute('data-sidebar-layout', 'drawer')
  await toggle.click()
  await expect(sidebar).toBeVisible()
  expect((await sidebar.boundingBox())?.y).toBe(captionBottom)
  await page.locator('#sidebar-backdrop').click({ position: { x: 620, y: 180 } })
  await expect(sidebar).toBeHidden()
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(body).toHaveAttribute('data-sidebar-layout', 'docked')
  await toggle.click()

  await page.evaluate(() => {
    delete document.documentElement.dataset.aghDesktopChrome
    document.getElementById('agh-desktop-chrome')?.setAttribute('hidden', '')
  })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await pauseToggle()
  await expect(body).toHaveAttribute('data-sidebar-motion', '')
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) {
      if (animation.constructor === Animation) animation.finish()
    }
  })
  await expect(body).not.toHaveAttribute('data-sidebar-motion', '')
  await expect(sidebar).toBeHidden()
  await expect(sidebar).toHaveAttribute('inert', '')
  expect(await sheet.boundingBox()).toEqual({ x: 0, y: 0, width: 1280, height: 800 })
  await expect(sheet).toHaveCSS('border-radius', '0px')
  await expect(toggle).toBeFocused()
  await pauseToggle()
  await expect(sheet).toHaveCSS('box-shadow', /296px 0px/)
  await page.evaluate(() => {
    for (const animation of document.getAnimations()) {
      if (animation.constructor === Animation) animation.finish()
    }
  })
  await expect(body).not.toHaveAttribute('data-sidebar-motion', '')
  await expect(sheet).toHaveCSS('box-shadow', 'none')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(sidebar).toBeVisible()
  await page.locator('#sidebar-close').click()

  await page.setViewportSize({ width: 800, height: 800 })
  await expect(body).toHaveAttribute('data-sidebar-layout', 'drawer')
  await expect(sidebar).toBeHidden()
  await toggle.click()
  await expect(sidebar).toBeVisible()
  await expect(sheet).toHaveAttribute('inert', '')
  await page.locator('#sidebar-close').click()
  await expect(sidebar).toBeHidden()
  await expect(sheet).not.toHaveAttribute('inert', '')
  expect(await sheet.boundingBox()).toMatchObject({ x: 0, width: 800 })
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(sidebar).toBeHidden()
  await toggle.click()
  await expect(sidebar).toBeVisible()

  await page.evaluate(() => {
    const appRoot = document.getElementById('app-root')
    const stage = document.createElement('section')
    stage.className = 'backend-cloud-stage'
    const button = document.createElement('button')
    button.className = 'backend-cloud-menu'
    button.type = 'button'
    button.setAttribute('aria-label', 'Menu')
    button.textContent = 'Menu'
    button.addEventListener('click', () => document.getElementById('sidebar-toggle')?.click())
    stage.append(button)
    appRoot?.append(stage)
    document.body.dataset.aghActiveBackend = 'cloud'
  })
  const cloudMenu = page.locator('.backend-cloud-menu')
  await expect(sheet).toBeHidden()
  await expect(cloudMenu).toBeHidden()
  await page.locator('#sidebar-close').click()
  await expect(sidebar).toBeHidden()
  await expect(sidebar).toHaveAttribute('inert', '')
  await expect(cloudMenu).toBeVisible()
  await expect(cloudMenu).toBeFocused()

  await page.evaluate(() => {
    document.documentElement.dataset.aghDesktopChrome = 'mac'
    document.getElementById('agh-desktop-chrome')?.removeAttribute('hidden')
  })
  const cloudMenuBox = await cloudMenu.boundingBox()
  expect(cloudMenuBox?.y).toBeGreaterThanOrEqual(46)

  await cloudMenu.click()
  await expect(sidebar).toBeVisible()
  await expect(sidebar).not.toHaveAttribute('inert', '')
  await expect(cloudMenu).toBeHidden()
  await expect(page.locator('#sidebar-close')).toBeFocused()
})
