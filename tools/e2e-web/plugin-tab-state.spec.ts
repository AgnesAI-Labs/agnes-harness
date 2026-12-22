import { expect, test } from './fixtures.js'
import { chooseWorkspace, homePage, preferences } from './ui.js'

test('plugin tabs preserve search and the reading position across pointer and history navigation', async ({
  page,
  runtime,
}) => {
  await page.setViewportSize({ width: 1440, height: 640 })
  await preferences(page, 'zh-CN')
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime, 'zh-CN')
  await homePage(page, 'plugins', 'market')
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
