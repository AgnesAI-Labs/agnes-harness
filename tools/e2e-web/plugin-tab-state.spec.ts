import { expect, test } from './fixtures.js'
import { preferences } from './ui.js'

test('plugin tabs align while both catalogs keep sticky controls and the light reference colors', async ({
  page,
  runtime,
}) => {
  await page.setViewportSize({ width: 1440, height: 640 })
  await preferences(page, 'zh-CN')
  await page.goto(new URL('/?page=plugins&tab=plugins', runtime.url).href)
  const panel = page.locator('.plugins-page-panel[data-plugin-tab="plugins"]')
  await expect(panel).toBeVisible()
  await expect(page.getByTestId('plugins-tab-market')).toHaveCSS('color', 'rgb(66, 70, 86)')
  await expect(panel.getByTestId('plugin-filter')).toHaveCSS('color', 'rgb(66, 70, 86)')
  const sourceFilter = panel.locator('.plugin-source-filter')
  await expect(sourceFilter.getByRole('combobox')).toHaveCSS('color', 'rgb(66, 70, 86)')
  await expect(sourceFilter.locator('.agh-popup-chevrons')).toHaveCSS('color', 'rgb(177, 177, 177)')
  const toolbar = panel.getByTestId('plugin-toolbar')
  const searchBox = await toolbar.getByRole('searchbox').boundingBox()
  const filterBox = await sourceFilter.boundingBox()
  if (!searchBox || !filterBox) throw new Error('Plugin toolbar controls are missing')
  expect(Math.abs(searchBox.y - filterBox.y)).toBeLessThan(1)
  for (const filter of [sourceFilter, panel.getByTestId('plugin-filter')]) {
    await filter.click()
    const combo = filter.getByRole('combobox')
    await expect(combo).toHaveAttribute('aria-expanded', 'true')
    const listId = await combo.getAttribute('aria-controls')
    const list = page.locator(`[id="${listId}"]`)
    const popup = page.locator('.agnes-ui-text-select.ant-select-dropdown').filter({ has: list })
    const selected = list.getByRole('option', { selected: true })
    await expect(popup).toHaveCSS('padding', '8px')
    await expect(popup).toHaveCSS('min-width', '170px')
    await expect(popup).toHaveCSS('max-width', '320px')
    await expect(popup).toHaveCSS('background-color', 'rgb(255, 255, 255)')
    await expect(selected).toHaveCSS('height', '36px')
    await expect(selected).toHaveCSS('font-size', '13px')
    await expect(selected).toHaveCSS('color', 'rgb(25, 28, 29)')
    await expect(selected).toHaveCSS('background-color', 'rgb(241, 241, 242)')
    await combo.press('Escape')
    await expect(combo).toHaveAttribute('aria-expanded', 'false')
  }
  await expect(panel.getByRole('button', { name: '网页浏览', exact: true })).toHaveCSS(
    'color',
    'rgb(25, 28, 29)',
  )

  const scrollport = page.locator('#home-page')
  const tabs = page.locator('.plugins-page-tabs')
  const tablist = tabs.getByRole('tablist')
  const scrollTo = (top: number) =>
    scrollport.evaluate((element, position) => {
      element.scrollTop = position
    }, top)
  const strip = tabs.locator(':scope > .agh-scroll-tabs-viewport')
  const frame = async () =>
    strip.evaluate((el) => {
      const { x, y, width } = el.getBoundingClientRect()
      return { x, y, width }
    })
  const installedFrame = await frame()
  const installedContentTop = (await panel.getByTestId('plugin-browser').boundingBox())?.y ?? -1
  for (const tab of ['market', 'skills', 'mcp', 'review', 'plugins']) {
    const button = page.getByRole('tab').filter({ has: page.getByTestId(`plugins-tab-${tab}`) })
    await button.click()
    await expect(button).toHaveAttribute('aria-selected', 'true')
    expect(await frame()).toEqual(installedFrame)
    if (tab === 'skills') {
      const selected = page.getByTestId('skills-segment-toolbar').getByRole('tab', { selected: true })
      const { color, backgroundColor } = await selected.evaluate((element) => {
        const style = getComputedStyle(element)
        return { color: style.color, backgroundColor: style.backgroundColor }
      })
      await selected.hover()
      await expect(selected).toHaveCSS('color', color)
      await expect(selected).toHaveCSS('background-color', backgroundColor)
    }
    if (tab === 'skills' || tab === 'mcp' || tab === 'review') {
      const content = page.locator(`.plugins-page-panel[data-plugin-tab="${tab}"]`)
      await expect.poll(async () => (await content.boundingBox())?.y).toBeCloseTo(installedContentTop, 0)
    }
  }
  for (const tab of ['plugins', 'market']) {
    const catalog = page.locator(`.plugins-page-panel[data-plugin-tab="${tab}"]`)
    if (tab === 'market') {
      await page.getByTestId('plugins-tab-market').click()
      const titles = catalog.locator('.plugins-page-card-title')
      await expect(titles.nth(1)).toBeVisible()
      for (const title of await titles.all()) {
        await expect(title).toHaveCSS('color', 'rgb(25, 28, 29)')
      }
    }
    const toolbar = catalog.getByTestId('plugin-toolbar')
    const top = (await scrollport.boundingBox())?.y ?? 0
    for (const offset of [160, 230]) {
      // Catalog hydration can finish asynchronously after the active panel first becomes visible.
      await expect
        .poll(async () => {
          await scrollTo(offset)
          return ((await toolbar.boundingBox())?.y ?? -1) - top
        })
        .toBeCloseTo(0, 0)
      await expect.poll(() => scrollport.evaluate((element) => element.scrollTop)).toBe(offset)
      expect((await tablist.boundingBox())?.y).toBeLessThan(top + 8)
    }
    await expect(catalog.getByTestId('plugin-filter')).toBeInViewport()
    await expect(toolbar).toHaveCSS('position', 'sticky')
    const field = toolbar.getByRole('searchbox')
    await expect(field).toHaveCSS('width', '36px')
    await field.focus()
    await expect(catalog.getByTestId('plugin-filter')).toBeHidden()
    await expect.poll(async () => (await field.boundingBox())?.width ?? 0).toBeGreaterThan(200)
    await field.blur()
    await expect(catalog.getByTestId('plugin-filter')).toBeVisible()
    if (tab === 'market') {
      await expect(toolbar.getByTestId('market-refresh')).toBeInViewport()
    }
    expect(await tabs.evaluate((element) => getComputedStyle(element, '::after').backgroundColor)).toBe(
      'rgb(250, 250, 250)',
    )
  }
})

test('plugin tabs preserve search and the reading position across pointer and history navigation', async ({
  page,
  runtime,
}) => {
  await page.setViewportSize({ width: 1440, height: 640 })
  await preferences(page, 'zh-CN')
  await page.goto(new URL('/?page=plugins&tab=market', runtime.url).href)
  const home = page.locator('#home-page')
  const installed = page.getByTestId('plugins-tab-plugins')
  const market = page.getByTestId('plugins-tab-market')
  const marketSearch = page.locator('#market-plugin-search')
  const installedSearch = page.locator('#plugin-search')
  const top = () => home.evaluate((node) => node.scrollTop)
  const scroll = (position: number) =>
    home.evaluate((node, value) => {
      node.scrollTop = value
    }, position)
  const available = () => home.evaluate((node) => node.scrollHeight - node.clientHeight)
  await expect(marketSearch).toBeVisible()
  await expect.poll(available).toBeGreaterThan(220)
  // The tab strip remains in the viewport at this offset. A coordinate click avoids any test
  // framework scrolling the strip into view before measuring what a pointer click preserves.
  await scroll(60)
  await expect.poll(top).toBe(60)
  const box = await installed.boundingBox()
  if (!box) throw new Error('Installed tab is missing')
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await expect(installedSearch).toBeVisible()
  await market.click()
  await expect(marketSearch).toBeVisible()
  await expect.poll(top).toBe(60)
  await scroll(220)
  await expect.poll(top).toBe(220)
  // Switching across multiple tabs (installed -> skills -> market) must retain the market scroll offset.
  await installed.click()
  await expect(installedSearch).toBeVisible()
  await page.getByTestId('plugins-tab-skills').click()
  await expect(page.locator('.plugins-page-panel[data-plugin-tab="skills"]')).toBeVisible()
  await market.click()
  await expect(marketSearch).toBeVisible()
  await expect.poll(top).toBeGreaterThanOrEqual(216)
  await expect.poll(top).toBeLessThanOrEqual(224)

  await page.goBack()
  await page.goBack()
  await expect(installedSearch).toBeVisible()
  await page.goForward()
  await page.goForward()
  await expect(marketSearch).toBeVisible()
  await expect.poll(top).toBeGreaterThanOrEqual(216)

  await marketSearch.fill('notes')
  const installedTab = page.getByRole('tab').filter({ has: installed })
  await installedTab.focus()
  await installedTab.press('Enter')
  await installedSearch.fill('web')
  await market.click()
  await expect(marketSearch).toHaveValue('notes')
  await installed.click()
  await expect(installedSearch).toHaveValue('web')
})
