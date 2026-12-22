import type { NodeClient } from '@agnes/sdk'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect } from './fixtures.js'
import { settled } from './quality.js'
import { homePage, installPluginFromSource, pluginTab } from './ui.js'

export const posttrainId = '@agh/posttrain-plugin'
export const posttrainClientId = 'posttrain-workbench'
export const posttrainTab = 'Post-training'
export const posttrainProgress = 'Post-training progress'
export const posttrainWorkbench = '后训练工作台'

export function applicationCard(page: Page, packageId: string) {
  return page.getByTestId('home-page-agents').locator(`[data-application="${packageId}"]`)
}

export async function reviewLocalArchive(page: Page, ref: string, mode: 'install' | 'update' = 'install') {
  if (mode === 'install') await installPluginFromSource(page)
  else {
    await page.locator(`.plugin-row[data-plugin-id="${posttrainId}"] .plugin-details-button`).click()
    await pluginTab(page, 'versions').click()
    await page.getByRole('button', { name: 'Update from a new source', exact: true }).click()
  }
  const title = mode === 'install' ? 'Check a plugin source' : `Update ${posttrainId} from a new source`
  const source = page.getByRole('dialog', { name: title, exact: true })
  await source.getByRole('combobox', { name: 'Source type', exact: true }).selectOption('file')
  await source.getByRole('textbox', { name: 'Source reference', exact: true }).fill(ref)
  await source.getByRole('button', { name: 'Check source', exact: true }).click()
  const review = page.getByTestId('install-review')
  await expect(review).toBeVisible({ timeout: 30_000 })
  await expect(review).toContainText('AGH Post-training')
  await expect(review.getByTestId('install-review-blocked')).toHaveCount(0)
  return review
}

async function openRightDock(page: Page) {
  const right = page.locator('#workbench-right')
  if (!(await right.isVisible())) await page.getByTestId('workbench-right-toggle').click()
  await expect(right).toBeVisible()
  await settled(page)
  return right
}

export async function openPosttrainPanel(page: Page) {
  const right = await openRightDock(page)
  const tab = right.getByRole('tab', { name: posttrainTab, exact: true })
  if (await tab.isVisible()) await tab.click()
  else {
    await right.locator('.workbench-dock-heading').getByRole('button', { name: 'More', exact: true }).click()
    await page.getByRole('menuitem', { name: posttrainTab, exact: true }).click()
  }
  const panel = right.getByRole('region', { name: posttrainProgress, exact: true })
  await expect(panel).toBeVisible()
  return panel
}

export async function assertNoPosttrainPanel(page: Page) {
  const right = await openRightDock(page)
  await expect(right.getByRole('tab', { name: posttrainTab, exact: true })).toHaveCount(0)
  const overflow = right.locator('.workbench-dock-heading').getByRole('button', { name: 'More', exact: true })
  if (await overflow.isVisible()) {
    await overflow.click()
    await expect(page.getByRole('menuitem', { name: posttrainTab, exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
}

export async function openPosttrainWorkbenchFromAgents(page: Page) {
  await homePage(page, 'agents')
  await applicationCard(page, posttrainId)
    .getByRole('button', { name: 'Open workbench', exact: true })
    .click()
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.get('page') === posttrainClientId &&
      url.searchParams.get('pagePackage') === posttrainId,
  )
  const workbench = page.getByRole('region', { name: posttrainWorkbench, exact: true })
  await expect(workbench.getByRole('heading', { name: posttrainWorkbench, exact: true })).toBeVisible()
  await expect(workbench.getByRole('navigation', { name: '后训练功能分区', exact: true })).toBeVisible()
  return workbench
}

export function privateAssetUrls(root: string, entryUrl: string, styleUrls: readonly string[] = []) {
  const urls = [new URL(entryUrl, root).href]
  for (const path of styleUrls) {
    const style = new URL(path, root)
    urls.push(style.href)
    style.searchParams.set('agnes_css_layer', 'app')
    urls.push(style.href)
  }
  return urls
}

export async function observePrivateAssets(page: Page, urls: readonly string[], expectedStatus: 200 | 404) {
  const results = []
  for (const url of urls) {
    for (const method of ['GET', 'HEAD']) {
      const response = await page.request.fetch(url, { method, maxRedirects: 0 })
      const body = await response.body()
      expect(response.status(), `${method} ${url}`).toBe(expectedStatus)
      if (expectedStatus === 404) expect(response.headers()['cache-control']).toBe('no-store')
      if (expectedStatus === 404 || method === 'HEAD') expect(body.byteLength).toBe(0)
      else {
        expect(body.byteLength).toBeGreaterThan(0)
        if (new URL(url).searchParams.has('agnes_css_layer')) expect(body.toString()).toContain('layer(app);')
      }
      results.push({ method, url, status: response.status(), bytes: body.byteLength })
    }
  }
  return results
}

export async function capture(info: TestInfo, name: string, page: Page, surface: Locator) {
  await info.attach(`${name}.aria.txt`, { body: await surface.ariaSnapshot(), contentType: 'text/plain' })
  await info.attach(`${name}.png`, {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
}

export async function openSeededSession(page: Page, rootUrl: string, title: string, id: string) {
  const url = new URL(rootUrl)
  url.searchParams.set('session', id)
  await page.goto(url.href)
  await expect(page.getByRole('heading', { name: title, level: 1, exact: true })).toBeVisible()
  await expect(page).toHaveURL((current) => current.searchParams.get('session') === id)
}

export async function observeLegacyNavigation(page: Page) {
  const nav = page.getByTestId('home-entries')
  const buttons = await nav
    .getByRole('button')
    .evaluateAll((buttons) =>
      buttons.map((button) => [button.getAttribute('aria-label'), button.getAttribute('aria-current')]),
    )
  const more = nav.getByTestId('home-entry-more')
  if (!(await more.isVisible())) return { buttons, moreItems: [] }
  await more.click()
  const menu = page.getByRole('menuitem')
  await expect(menu.first()).toBeVisible()
  const moreItems = await menu.allInnerTexts()
  await page.keyboard.press('Escape')
  await expect(menu.first()).toBeHidden()
  return { buttons, moreItems }
}

export async function assertLegacyPluginDetails(page: Page, packageId: string) {
  await homePage(page, 'plugins')
  const details = page.locator(`.plugin-row[data-plugin-id="${packageId}"] .plugin-details-button`)
  await details.click()
  await expect(pluginTab(page, 'details')).toBeVisible()
  await expect(page.getByTestId('additive-ui-opt-in')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Review and add interface', exact: true })).toHaveCount(0)
}

export async function installedPackage(client: NodeClient, id: string) {
  return (await client.packages.list({ profile: 'local-dev' })).packages.find((pkg) => pkg.id === id)
}

export async function adoptInstalledApplicationFromAgents(page: Page, packageId: string) {
  await homePage(page, 'agents')
  await applicationCard(page, packageId).getByRole('button', { name: 'Adopt', exact: true }).click()
  const consent = page.getByRole('region', { name: 'Application consent preview', exact: true })
  const confirm = consent.getByRole('button', { name: 'Adopt', exact: true })
  await expect(confirm).toBeVisible()
  await Promise.all([page.waitForEvent('load'), confirm.click()])
}
