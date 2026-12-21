import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { settled } from './quality.js'
import { command, complete, install, prompt } from './sdk.js'
import { closeSettings, homePage, openWorkspace, pluginTab, preferences, section, settings } from './ui.js'

const profile = 'local-dev'
const galleryId = '@community/deliverables-gallery'
const narrow = { width: 390, height: 812 }
const desktop = { width: 1280, height: 900 }
const checklist = 'Field guide pre-departure checklist for overnight workspace handoffs'
const baselineEntry = process.env.AGH_WEB_TEST_BASELINE_ENTRY

if (baselineEntry) test.use({ runtimeSetup: { startEntry: baselineEntry } })

async function openChoice(page: Page, trigger: Locator, title: string) {
  await trigger.click()
  await page.getByRole('menuitem', { name: title, exact: true }).click()
}

async function legacyMenu(page: Page, trigger: Locator) {
  if (!(await trigger.isVisible())) return null
  await trigger.click()
  const items = page.getByRole('menuitem')
  await expect(items.first()).toBeVisible()
  const titles = (await items.allInnerTexts())
    .map((title) => title.trim())
    .filter((title) => !/^(Field guide|Dispatch) /.test(title))
  await page.keyboard.press('Escape')
  await expect(items.first()).toBeHidden()
  return titles
}

async function bounds(locator: Locator) {
  const box = await locator.boundingBox()
  if (!box) throw new Error(`Expected a visible layout box for ${locator}`)
  return [box.x, box.y, box.width, box.height].map(Math.round)
}

async function nativeLayout(page: Page) {
  await settled(page)
  const nav = page.getByTestId('home-entries')
  const right = page.locator('#workbench-right')
  return {
    sidebar: await nav
      .locator('[data-testid^="home-entry-"]')
      .evaluateAll((buttons) =>
        buttons.map((button) => [button.getAttribute('data-testid'), button.getAttribute('aria-current')]),
      ),
    sidebarMore: await legacyMenu(page, nav.getByTestId('home-entry-more')),
    settingsButton: await bounds(page.locator('#settings')),
    composer: await bounds(page.getByRole('textbox', { name: 'Task content', exact: true })),
    rightDock: await bounds(right),
    rightTabs: await right.getByRole('tab').allInnerTexts(),
    rightMore: await legacyMenu(
      page,
      right.locator('.workbench-dock-heading').getByRole('button', { name: 'More', exact: true }),
    ),
  }
}

async function fitCompactDock(page: Page) {
  const resize = page.locator('#workbench-right .workbench-resize')
  const edge = await resize.boundingBox()
  if (!edge) throw new Error('Right dock must have a visible resize handle')
  const minimum = await resize.getAttribute('aria-valuemin')
  if (!minimum) throw new Error('Right dock must expose its minimum size')
  const x = edge.x + edge.width / 2
  const y = edge.y + edge.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + Number(await resize.getAttribute('aria-valuenow')) - Number(minimum) + 24, y)
  await page.mouse.up()
  await expect(resize).toHaveAttribute('aria-valuenow', minimum)
}

async function noHorizontalPageOverflow(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(1)
}

test('declarative plugin entries coexist with reviewed legacy UI and preserve native selections', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(baselineEntry ? 180_000 : 120_000)
  await page.setViewportSize(desktop)
  let client = await runtime.connect()
  const old = await install(client, 'tools/e2e-web/fixtures/plugin-config')
  await install(client, 'examples/community/deliverables-gallery')
  const session = await client.session.new({
    cwd: runtime.workspace,
    preset: 'standard',
    permission: 'full-access',
  })
  await session.attach()
  await prompt(session, 'call present {"files":[{"path":"report.md","name":"Legacy handoff evidence"}]}')
  const pinnedGeneration = (await client.session.runtime(session.id)).generation.id
  expect(pinnedGeneration).toBeTruthy()

  const requests: string[] = []
  page.on('request', (request) => requests.push(request.url()))
  const sessionUrl = `${runtime.url}/?session=${encodeURIComponent(session.id)}`
  await preferences(page)
  await page.goto(sessionUrl)
  const gallery = page
    .getByTestId('deliverables-gallery')
    .filter({ hasText: 'Legacy handoff evidence' })
    .first()
  await expect(page.getByTestId('turn-deliverables')).toContainText('Legacy handoff evidence')
  await expect(gallery).toHaveCount(0)

  await settings(page)
  await section(page, 'application')
  await page.getByRole('button', { name: /^Advanced interface (bindings|choices)$/ }).click()
  const role = page.getByRole('region', { name: 'Deliverables', exact: true })
  await role
    .locator('p')
    .filter({ hasText: `${galleryId}#gallery` })
    .getByRole('button', { name: 'Preview', exact: true })
    .click()
  const consent = page.getByTestId('interface-preview-page')
  await expect(consent).toContainText('Presentation only. No execution change.')
  await consent.getByRole('button', { name: 'Use this implementation', exact: true }).click()
  await expect(consent).toBeHidden()
  await expect(role.getByText(`Your choice · ${galleryId}#gallery`, { exact: true })).toBeVisible()
  await closeSettings(page)
  await expect(gallery).toBeVisible()
  await expect(page.getByTestId('turn-deliverables')).toHaveCount(0)

  const roster = () => client.clientModules.list(profile)
  const galleryRow = async () => (await roster()).rows.find((row) => row.packageId === galleryId)
  const approved = await galleryRow()
  if (!approved?.entryUrl) throw new Error('The reviewed legacy frontend must publish its entry')
  expect(approved.documentAdmission).toMatchObject({ kind: 'approved-presentation' })
  expect(requests.map((url) => new URL(url).pathname)).toContain(approved.entryUrl)

  const config = () => client.packages.config.get({ profile, id: old.id })
  const configPanel = page.getByTestId('plugin-config-panel')
  const configName = configPanel.getByTestId('plugin-config-field/name')
  await homePage(page, 'plugins')
  const openLegacyDetails = page.locator(`.plugin-row[data-plugin-id="${old.id}"] .plugin-details-button`)
  await openLegacyDetails.click()
  await pluginTab(page, 'config').click()
  await expect(configName).toHaveValue('Support')
  await configName.fill('Legacy operations')
  await configPanel.getByTestId('plugin-config-save').click()
  await expect
    .poll(async () => (await config()).entries[0]?.value)
    .toMatchObject({ name: 'Legacy operations' })
  const savedLegacy = await config()
  const legacyGrants = async () =>
    (await client.packages.list({ profile })).packages
      .filter((pkg) => pkg.id === old.id || pkg.id === galleryId)
      .map(({ id, integrity, capabilityHash, trusted, desired }) => ({
        id,
        integrity,
        capabilityHash,
        trusted,
        desired,
      }))
  const beforeGrants = await legacyGrants()
  expect(beforeGrants).toHaveLength(2)
  expect(beforeGrants.every((grant) => grant.trusted && grant.desired === 'enabled')).toBe(true)
  await page.goto(sessionUrl)
  await expect(gallery).toBeVisible()

  const settingsItems = page.getByTestId('settings-navigation').locator('[data-testid^="settings-nav-"]')
  await settings(page)
  const oldSettings = await settingsItems.evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-testid')),
  )
  expect(oldSettings).toContain('settings-nav-general')
  await expect(page.getByRole('button', { name: 'Field guide settings', exact: true })).toHaveCount(0)
  await settled(page)
  await info.attach('settings-before.png', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await closeSettings(page)

  const right = page.locator('#workbench-right')
  const bottom = page.locator('#workbench-bottom')
  const rightToggle = page.getByTestId('workbench-right-toggle')
  const rightMore = right
    .locator('.workbench-dock-heading')
    .getByRole('button', { name: 'More', exact: true })
  const rightExtensions = right.getByRole('button', { name: 'Extensions', exact: true })
  const bottomExtensions = right.getByRole('button', { name: 'Bottom extensions', exact: true })
  const selectedLegacyTab = right.getByRole('tab', { name: 'Changes', exact: true })
  const oldSelection = () => expect(selectedLegacyTab).toHaveAttribute('aria-selected', 'true')
  const reloadLegacy = page
    .getByTestId('presentation-reload-required')
    .getByRole('button', { name: 'Reload', exact: true })
  const verifyLegacyPresentation = async (verify: () => Promise<void>) => {
    let reloaded = false
    await expect(async () => {
      // The existing native UI gate can require a clean document while a package generation changes.
      if (!reloaded && (await reloadLegacy.isVisible())) {
        await expect(gallery).toHaveCount(0)
        await expect(page.getByTestId('turn-deliverables')).toContainText('Legacy handoff evidence')
        await Promise.all([page.waitForEvent('domcontentloaded'), reloadLegacy.click()])
        reloaded = true
        info.annotations.push({
          type: 'legacy-presentation-reload',
          description: 'Used the existing workbench recovery without changing the saved approval.',
        })
      }
      expect(await reloadLegacy.isVisible()).toBe(false)
      expect(await gallery.isVisible()).toBe(true)
      expect(await selectedLegacyTab.getAttribute('aria-selected', { timeout: 500 })).toBe('true')
      await verify()
    }).toPass({ timeout: 12_000 })
  }
  const compareNativeLayout = async (expected: Awaited<ReturnType<typeof nativeLayout>>) => {
    let measured = expected
    await verifyLegacyPresentation(async () => {
      measured = await nativeLayout(page)
      expect(measured).toEqual(expected)
    })
    return measured
  }
  await rightToggle.click()
  await expect(page.getByTestId('workbench-tab-files')).toHaveAttribute('aria-selected', 'true')
  await selectedLegacyTab.click()
  await oldSelection()
  await expect(page.getByTestId('workbench-bottom-toggle')).toHaveCount(0)
  await expect(bottom).toBeHidden()
  await expect(bottomExtensions).toHaveCount(0)
  const beforeWide = await nativeLayout(page)
  await fitCompactDock(page)
  await expect(rightMore).toBeVisible()
  const beforeCompact = await nativeLayout(page)
  expect(beforeCompact.rightMore?.length).toBeGreaterThan(0)
  await page.setViewportSize(narrow)
  await expect(right).toBeVisible()
  await expect(bottom).toBeHidden()
  await oldSelection()
  await noHorizontalPageOverflow(page)
  await page.setViewportSize(desktop)
  await expect(rightMore).toBeVisible()

  if (baselineEntry) {
    await page.goto('about:blank')
    await runtime.restart(process.env.AGH_WEB_TEST_ENTRY ?? 'packages/cli/dist/local/agnes.mjs')
    client = await runtime.connect('local', false)
    await page.goto(sessionUrl)
    await expect(gallery).toBeVisible()
    expect((await galleryRow())?.documentAdmission).toEqual(approved.documentAdmission)
    expect(await legacyGrants()).toEqual(beforeGrants)
    expect((await config()).entries).toEqual(savedLegacy.entries)
    expect((await client.session.runtime(session.id)).generation.id).toBe(pinnedGeneration)
    if (!(await right.isVisible())) await rightToggle.click()
    await oldSelection()
    expect(await nativeLayout(page)).toEqual(beforeCompact)
  }

  const guide = await install(client, 'tools/e2e-web/fixtures/declarative-field-guide')
  const { capabilityHash: guideCapabilityHash } = guide
  if (!guideCapabilityHash) throw new Error('The reviewed guide capability hash is required to revoke trust')
  const dispatch = await install(client, 'tools/e2e-web/fixtures/declarative-dispatch')
  await expect(bottomExtensions).toBeVisible()
  await expect(bottom).toBeHidden()
  await expect(page.getByTestId('workbench-bottom-toggle')).toHaveCount(0)
  await oldSelection()
  const mixedCompact = await compareNativeLayout(beforeCompact)
  await right.locator('.workbench-resize').dblclick()
  await expect(right.locator('.workbench-resize')).not.toHaveAttribute('aria-valuenow', '240')
  const mixedWide = await compareNativeLayout(beforeWide)
  await info.attach('native-layout-before-and-mixed.json', {
    body: JSON.stringify({ beforeWide, mixedWide, beforeCompact, mixedCompact }, null, 2),
    contentType: 'application/json',
  })

  expect(await legacyGrants()).toEqual(beforeGrants)
  await expect
    .poll(async () => (await roster()).statuses)
    .toContainEqual(
      expect.objectContaining({ packageId: dispatch.id, state: 'blocked', reason: 'native-ui-not-admitted' }),
    )
  expect((await roster()).rows.find((row) => row.packageId === dispatch.id)?.entryUrl).toBeUndefined()
  expect((await galleryRow())?.documentAdmission).toEqual(approved.documentAdmission)
  await expect(gallery).toBeVisible()
  await openChoice(page, beforeWide.rightMore ? rightMore : rightExtensions, 'Field guide reference')
  await expect(right.getByText('Compare the map with the field notes.', { exact: true })).toBeVisible()
  await right.getByRole('button', { name: 'Back', exact: true }).click()
  await oldSelection()

  const sidebarTrigger = page.getByTestId(
    beforeWide.sidebarMore ? 'home-entry-more' : 'declarative-ui-sidebar-menu',
  )
  await openChoice(page, sidebarTrigger, 'Field guide start')
  await expect(page.getByText('Start with the site inventory.', { exact: true })).toBeVisible()
  await openChoice(page, sidebarTrigger, 'Dispatch start')
  await expect(page.getByText('Check which deliveries are ready.', { exact: true })).toBeVisible()
  await page.goto(sessionUrl)
  await expect(gallery).toBeVisible()

  await settings(page)
  const fieldSettings = page.getByRole('button', { name: 'Field guide settings', exact: true })
  const dispatchSettings = page.getByRole('button', { name: 'Dispatch settings', exact: true })
  await expect(fieldSettings).toBeVisible()
  await expect(dispatchSettings).toBeVisible()
  expect(
    await settingsItems.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-testid'))),
  ).toEqual(oldSettings)
  await settled(page)
  await info.attach('settings-mixed.png', {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
  await fieldSettings.click()
  await expect(page.getByRole('heading', { name: 'Handoff checklist', exact: true })).toBeVisible()
  await expect(page.locator('strong').filter({ hasText: /^field notes$/ })).toBeVisible()
  await expect(page.getByText('Printable map', { exact: true })).toBeVisible()
  await expect(page.getByRole('link', { name: /Printable map/ })).toHaveCount(0)
  await expect(page.getByText('Route diagram', { exact: true })).toBeVisible()
  await expect(page.getByRole('img', { name: 'Route diagram' })).toHaveCount(0)
  await dispatchSettings.click()
  await expect(page.getByText('Set the name of the secondary dispatch queue.', { exact: true })).toBeVisible()
  // Make the modal exit overlap a fast configuration read, even on a lightly loaded machine.
  const settingsDialog = page.locator('#config')
  await settingsDialog.evaluate((dialog) => dialog.style.setProperty('--motion-layer-exit', '800ms'))
  await page.getByRole('button', { name: 'Configure', exact: true }).click()
  await expect(configName).toHaveValue('Secondary dispatch')
  expect(await settingsDialog.evaluate((dialog: HTMLDialogElement) => dialog.open)).toBe(false)
  await settingsDialog.evaluate((dialog) => dialog.style.removeProperty('--motion-layer-exit'))
  await expect(configPanel.getByTestId('plugin-config-entry')).toHaveCount(0)
  await expect(configPanel.getByTestId('plugin-config-exact-row')).toHaveText('ext:e2e/dispatch-secondary')
  const save = configPanel.getByTestId('plugin-config-save')
  await expect(save).toBeEnabled()
  const nextRequest = (action: 'validate' | 'save') =>
    page.waitForRequest((request) => {
      if (new URL(request.url()).pathname !== `/admin/plugins/api/config/${action}`) return false
      const body = request.postDataJSON()
      return body.id === dispatch.id && body.rowId === 'ext:e2e/dispatch-secondary'
    })
  const validated = nextRequest('validate')
  await configName.fill('Prepared dispatch')
  await expect(configName).toHaveValue('Prepared dispatch')
  expect((await validated).postDataJSON().value).toEqual({ name: 'Prepared dispatch' })
  const saved = nextRequest('save')
  await save.click()
  expect((await saved).postDataJSON().value).toEqual({ name: 'Prepared dispatch' })
  await expect
    .poll(async () => {
      const { entries } = await client.packages.config.get({ profile, id: dispatch.id })
      return Object.fromEntries(entries.map((entry) => [entry.rowId, entry.value]))
    })
    .toEqual({
      'ext:e2e/dispatch-primary': { name: 'Primary intake' },
      'ext:e2e/dispatch-secondary': { name: 'Prepared dispatch' },
    })

  await page.goto(sessionUrl)
  await expect(gallery).toBeVisible()
  await page.setViewportSize(narrow)
  if (!(await right.isVisible())) await rightToggle.click()
  await oldSelection()
  await expect(bottom).toBeHidden()
  await bottomExtensions.click()
  await expect(page.getByRole('menuitem', { name: 'Dispatch checklist', exact: true })).toBeVisible()
  const longChoice = page.getByRole('menuitem', { name: checklist, exact: true })
  await expect(longChoice).toBeInViewport({ ratio: 1 })
  await noHorizontalPageOverflow(page)
  await longChoice.click()
  await expect(bottom.getByText('Confirm that the next shift has a copy.', { exact: true })).toBeVisible()
  await expect(right).toBeHidden()
  await expect(page.getByTestId('workbench-bottom-toggle')).toHaveCount(0)
  await noHorizontalPageOverflow(page)
  await complete(
    client,
    await client.packages.untrust({
      ...(await command(client)),
      id: guide.id,
      expectedIntegrity: guide.integrity,
      capabilityHash: guideCapabilityHash,
    }),
  )
  await expect(bottom).toBeHidden()
  if (!(await right.isVisible())) await rightToggle.click()
  await oldSelection()
  await bottomExtensions.click()
  await expect(page.getByRole('menuitem', { name: checklist, exact: true })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Dispatch checklist', exact: true }).click()
  await expect(bottom.getByText('Confirm the dispatch has a destination.', { exact: true })).toBeVisible()
  await expect(right).toBeHidden()
  await bottom.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(bottom).toBeHidden()
  await noHorizontalPageOverflow(page)

  await page.setViewportSize(desktop)
  if (!(await right.isVisible())) await rightToggle.click()
  await oldSelection()
  await fitCompactDock(page)
  // Observe the settled legacy presentation before starting the next package mutation.
  await compareNativeLayout(beforeCompact)
  await openChoice(page, rightMore, 'Dispatch reference')
  await expect(right.getByText('Look up the receiving team first.', { exact: true })).toBeVisible()
  await complete(client, await client.packages.disable({ ...(await command(client)), id: dispatch.id }))
  await expect(right.getByText('Look up the receiving team first.', { exact: true })).toHaveCount(0)
  await oldSelection()
  await expect(bottomExtensions).toHaveCount(0)
  await compareNativeLayout(beforeCompact)
  await complete(client, await client.packages.remove({ ...(await command(client)), id: dispatch.id }))
  const { packages } = await client.packages.list({ profile })
  expect(packages).not.toContainEqual(expect.objectContaining({ id: dispatch.id }))

  await verifyLegacyPresentation(async () => {
    expect((await galleryRow())?.documentAdmission).toEqual(approved.documentAdmission)
  })
  expect(await legacyGrants()).toEqual(beforeGrants)
  expect((await config()).entries).toEqual(savedLegacy.entries)
  expect((await client.session.runtime(session.id)).generation.id).toBe(pinnedGeneration)
  expect(
    requests.filter((request) => {
      const url = new URL(request)
      const path = decodeURIComponent(url.pathname)
      return (
        url.hostname === 'declarative-entry.invalid' ||
        path.includes('unapproved-dispatch-client') ||
        (path.startsWith('/plugins/') && path.includes(`${dispatch.id}/`))
      )
    }),
  ).toEqual([])
  await expect(page.getByText('Unapproved dispatch frontend', { exact: true })).toHaveCount(0)
  await homePage(page, 'plugins')
  await openLegacyDetails.click()
  await pluginTab(page, 'config').click()
  await expect(configName).toHaveValue('Legacy operations')
  await settings(page)
  await expect(fieldSettings).toHaveCount(0)
  await expect(dispatchSettings).toHaveCount(0)
})

const packSidebarFixture = promisify(execFile)

async function additiveSidebarFixture(
  workspace: string,
  number: number,
  options: { omitApplication?: boolean } = {},
) {
  const id = `sidebar-fixture-${number}`
  const packageId = `@fixture/${id}`
  const clientId = `${id}-client`
  const rowId = `ext:fixture/${id}`
  const label = `Sidebar fixture ${number}`
  const content = `Local page from ${packageId}`
  const root = join(workspace, id)
  const directory = join(root, 'package')
  const path = join(root, `${id}.tgz`)
  const homeEntries = [{ id, placement: 'primary' }]
  const manifest = {
    name: packageId,
    version: '1.0.0',
    type: 'module',
    license: 'MIT',
    exports: './index.mjs',
    agnes: {
      provides: ['ui'],
      plugins: [
        { id: rowId, export: 'main', apiRange: '^5.0.0', runtime: 'in-process', capabilities: { ui: true } },
      ],
      clientDescriptors: [{ rowId, path: './agnes.client.json' }],
      ...(options.omitApplication
        ? {}
        : { application: { id, presentation: { navigation: { entries: [`${packageId}#${id}`] } } } }),
    },
  }
  const descriptor = {
    client: {
      id: clientId,
      entry: './client.mjs',
      lifetime: 'profile',
      supportsAdditiveUi: true,
      homeEntries,
    },
  }
  const catalog = { en: { title: label }, 'zh-CN': { title: `侧栏测试 ${number}` } }
  const registration = { ...homeEntries[0], titleKey: 'title', icon: 'file', order: 10 - number }
  const module = `import { createElement } from 'react';
export function apply(ctx) {
  ctx.locale.register('sidebar-fixture', ${JSON.stringify(catalog)});
  ctx.homeEntries.register({ ...${JSON.stringify(registration)}, component: () => createElement('main', null, ${JSON.stringify(content)}) });
}\n`
  await mkdir(directory, { recursive: true })
  await Promise.all([
    writeFile(join(directory, 'package.json'), JSON.stringify(manifest)),
    writeFile(join(directory, 'index.mjs'), 'export const main = { apply() {} }\n'),
    writeFile(join(directory, 'agnes.client.json'), JSON.stringify(descriptor)),
    writeFile(join(directory, 'client.mjs'), module),
  ])
  await packSidebarFixture('tar', ['-czf', path, '-C', root, 'package'])
  return { packageId, clientId, id, label, content, path }
}

function sidebarRows(nav: Locator) {
  return nav.evaluate((element) => {
    const viewport = element.getBoundingClientRect()
    const top = viewport.top + element.clientTop
    const bottom = top + element.clientHeight
    const rows = [...element.querySelectorAll('button')].flatMap((button) => {
      const box = button.getBoundingClientRect()
      if (!box.height || !box.width) return []
      // Some official entries only mount when there is work to review and do not have a test ID.
      const id = button.dataset.testid ?? button.getAttribute('aria-controls') ?? button.textContent
      return [{ id, box, full: box.top >= top - 0.5 && box.bottom <= bottom + 0.5 }]
    })
    return {
      ids: rows.map(({ id }) => id),
      gaps: rows.flatMap(({ box }, index) => {
        const previous = rows[index - 1]
        return previous ? [box.top - previous.box.bottom] : []
      }),
      visible: rows.filter(({ full }) => full).map(({ id }) => id),
      offset: element.scrollTop,
      remaining: element.scrollHeight - element.clientHeight - element.scrollTop,
    }
  })
}

test.describe('official additive sidebar', () => {
  // This journey needs the candidate on both sides of the restart, even when testing a legacy upgrade.
  test.use({ hasTouch: true, runtimeSetup: {} })

  test('scrolls ten independently approved pages and withdraws only the selected approval', async ({
    page,
    runtime,
  }) => {
    test.setTimeout(180_000)
    await page.setViewportSize(desktop)
    let client = await runtime.connect()
    const fixtures =
      await test.step('Inspect, install, trust and enable ten distinct local archives', async () => {
        const installed = []
        for (let number = 1; number <= 10; number++) {
          const fixture = await additiveSidebarFixture(runtime.workspace, number)
          const preview = await install(client, fixture.path)
          expect(preview).toMatchObject({ id: fixture.packageId, provenance: { sourceKind: 'tarball' } })
          installed.push({ ...fixture, integrity: preview.integrity })
        }
        return installed
      })
    const [target, ...survivors] = fixtures
    const survivor = survivors.at(-1)
    if (!target || !survivor) throw new Error('Expected separate withdrawal and survival fixtures')
    const fixtureIds = new Set(fixtures.map(({ packageId }) => packageId))
    const installed = async () =>
      (await client.packages.list({ profile })).packages
        .filter(({ id }) => fixtureIds.has(id))
        .map(({ id, integrity, actual, desired, trusted }) => ({ id, integrity, actual, desired, trusted }))
        .sort((a, b) => a.id.localeCompare(b.id))
    const expectedInstalled = fixtures
      .map(({ packageId, integrity }) => ({
        id: packageId,
        integrity,
        actual: 'running',
        desired: 'enabled',
        trusted: true,
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
    const receipts = async () =>
      (await client.request('_agnes/v1/additiveUi.list', { profile })).approvals
        .filter(({ packageId }) => fixtureIds.has(packageId))
        .sort((a, b) => a.packageId.localeCompare(b.packageId))
    const roster = async () =>
      (await client.clientModules.listAdditive(profile)).rows.filter(
        (row) =>
          row.packageId &&
          fixtureIds.has(row.packageId) &&
          row.documentAdmission?.kind === 'approved-additive',
      )
    await expect.poll(installed).toEqual(expectedInstalled)
    expect(await receipts()).toEqual([])
    expect(await roster()).toEqual([])

    await openWorkspace(page, runtime)
    await homePage(page, 'plugins')
    await settled(page)
    const nav = page.getByTestId('home-entries')
    const layout = () => sidebarRows(nav)
    const { ids: official, gaps: officialGaps } = await layout()
    const visibleLimit = 8
    const entryId = (id: string) => `home-entry-${id}`
    const entry = (id: string) => nav.getByTestId(entryId(id))
    const noOrderingControls = async () => {
      await expect(nav.getByRole('button', { name: /^(More$|Sort\b|Reorder\b)/i })).toHaveCount(0)
      await expect(nav.locator('[draggable="true"]')).toHaveCount(0)
    }
    const detail = page.getByTestId('additive-ui-detail')
    const confirm = page.locator('#plugin-confirm')
    const openDetail = async (packageId: string) => {
      await page.locator(`.plugin-row[data-plugin-id="${packageId}"] .plugin-details-button`).click()
      await expect(detail).toBeVisible()
    }
    const closeDetail = async () => {
      await page.getByTestId('push-back').click()
      await expect(detail).toBeHidden()
    }
    const expectedRows = (pages: typeof fixtures) => [...official, ...pages.map(({ id }) => entryId(id))]
    await noOrderingControls()
    await test.step('Approve each exact installed package and cross the eight-row boundary', async () => {
      const approvedPages: typeof fixtures = []
      for (const fixture of fixtures) {
        await expect(entry(fixture.id)).toHaveCount(0)
        await openDetail(fixture.packageId)
        await detail.getByRole('button', { name: 'Review and add interface', exact: true }).click()
        await expect(confirm).toContainText(`${fixture.packageId} · 1.0.0`)
        await expect(confirm).toContainText(fixture.clientId)
        await expect(confirm.getByText(fixture.id, { exact: true })).toBeVisible()
        await confirm.getByRole('button', { name: 'Allow this plugin UI to run', exact: true }).click()
        await expect(detail.getByTestId('additive-ui-revoke')).toBeVisible()
        await closeDetail()

        approvedPages.push(fixture)
        const ids = expectedRows(approvedPages)
        await expect.poll(layout, { message: `Sidebar after approving ${fixture.packageId}` }).toMatchObject({
          ids,
          visible: ids.slice(0, visibleLimit),
          offset: 0,
        })
        await expect(entry(fixture.id)).toHaveAccessibleName(fixture.label)
        const { gaps, remaining } = await layout()
        expect(gaps.slice(0, officialGaps.length)).toEqual(officialGaps)
        expect(Math.min(...gaps)).toBeGreaterThan(0)
        expect(remaining > 1).toBe(ids.length > visibleLimit)
      }
    })
    const approved = await receipts()
    expect(approved).toHaveLength(10)
    expect(new Set(approved.map(({ approvalId }) => approvalId)).size).toBe(10)
    expect(new Set(approved.map(({ rowId }) => rowId)).size).toBe(10)
    const expectRoster = async (pages: typeof fixtures, approvals: typeof approved) => {
      const rows = await roster()
      expect(rows).toHaveLength(pages.length)
      for (const fixture of pages) {
        const receipt = approvals.find(({ packageId }) => packageId === fixture.packageId)
        expect(receipt).toMatchObject({ moduleClientId: fixture.clientId })
        expect(rows.find(({ packageId }) => packageId === fixture.packageId)).toMatchObject({
          rowId: receipt?.rowId,
          clientId: fixture.clientId,
          phase: 'ready',
          entryUrl: expect.stringMatching(/^\/plugins\//),
          documentAdmission: { kind: 'approved-additive', approvedAt: receipt?.approvedAt },
          binding: { profileId: profile, integrity: fixture.integrity, availability: 'active' },
          homeEntries: [{ id: fixture.id, placement: 'primary' }],
        })
      }
    }
    await expectRoster(fixtures, approved)
    await noOrderingControls()

    const expectPage = async (fixture: (typeof fixtures)[number]) => {
      await expect(page.getByText(fixture.content, { exact: true })).toBeVisible()
      await expect(entry(fixture.id)).toHaveAttribute('aria-current', 'page')
      await expect(page).toHaveURL(
        (url) =>
          url.searchParams.get('page') === fixture.id &&
          url.searchParams.get('pagePackage') === fixture.packageId,
      )
    }
    const wheel = async (delta: number) => {
      await nav.hover()
      await page.mouse.wheel(0, delta)
    }
    const atTop = async () => {
      await wheel(-2_000)
      await expect.poll(async () => (await layout()).offset).toBe(0)
    }
    const traverse = async (advance: () => Promise<void>, activate: (button: Locator) => Promise<void>) => {
      for (const fixture of fixtures) {
        const id = entryId(fixture.id)
        if (!(await layout()).visible.includes(id)) await advance()
        // Do not let Playwright's click or tap auto-scroll a clipped entry into view.
        await expect.poll(async () => (await layout()).visible).toContain(id)
        const before = (await layout()).offset
        await activate(entry(fixture.id))
        await expectPage(fixture)
        await expect.poll(async () => Math.abs((await layout()).offset - before)).toBeLessThanOrEqual(1)
      }
    }
    await test.step('Wheel through all entries and retain the scroll offset on navigation', async () => {
      await traverse(
        () => wheel(144),
        (button) => button.click(),
      )
      await expect.poll(layout).toMatchObject({
        remaining: 0,
        visible: expectedRows(fixtures).slice(-visibleLimit),
      })
    })
    await test.step('Tab to all ten entries and open each with Enter', async () => {
      await atTop()
      await nav
        .getByRole('button')
        .nth(official.length - 1)
        .focus()
      for (const fixture of fixtures) {
        await page.keyboard.press('Tab')
        await expect(entry(fixture.id)).toBeFocused()
        await expect.poll(async () => (await layout()).visible).toContain(entryId(fixture.id))
        await page.keyboard.press('Enter')
        await expectPage(fixture)
      }
    })
    await test.step('Swipe the same sidebar and tap all ten entries in Chromium', async () => {
      await atTop()
      const cdp = await page.context().newCDPSession(page)
      try {
        await traverse(
          async () => {
            const box = await nav.boundingBox()
            if (!box) throw new Error('Expected a visible sidebar to swipe')
            await cdp.send('Input.synthesizeScrollGesture', {
              x: box.x + box.width / 2,
              y: box.y + box.height - 16,
              yDistance: -144,
              gestureSourceType: 'touch',
              preventFling: true,
            })
          },
          (button) => button.tap(),
        )
      } finally {
        await cdp.detach()
      }
    })

    await test.step('Revoke one receipt and prove the other exact receipts and pages survive restart', async () => {
      const survivorUrl = page.url()
      await homePage(page, 'plugins')
      await openDetail(target.packageId)
      await detail.getByTestId('additive-ui-revoke').click()
      await expect(confirm).toContainText(`${target.packageId} · ${target.clientId} · ${profile}`)
      await confirm.getByRole('button', { name: 'Revoke interface approval', exact: true }).click()
      await expect(detail).toContainText('Interface approval revoked.')
      await closeDetail()

      const keptReceipts = approved.filter(({ packageId }) => packageId !== target.packageId)
      await expect.poll(receipts).toEqual(keptReceipts)
      await expect.poll(async () => (await layout()).ids).toEqual(expectedRows(survivors))
      await expectRoster(survivors, keptReceipts)
      expect(await installed()).toEqual(expectedInstalled)

      await page.goto('about:blank')
      await runtime.restart()
      client = await runtime.connect('local', false)
      await page.goto(survivorUrl)
      await expectPage(survivor)
      await expect.poll(layout).toMatchObject({
        ids: expectedRows(survivors),
        visible: expectedRows(survivors).slice(0, visibleLimit),
      })
      await noOrderingControls()
      await expect.poll(receipts).toEqual(keptReceipts)
      await expectRoster(survivors, keptReceipts)
      await expect.poll(installed).toEqual(expectedInstalled)
    })
  })

  test('approves a sidebar-only plugin omitting application, keeps it out of Application settings, and opens or revokes it from plugin detail', async ({
    page,
    runtime,
  }) => {
    test.setTimeout(120_000)
    await page.setViewportSize(desktop)
    const client = await runtime.connect()
    const sidebarOnly = await additiveSidebarFixture(runtime.workspace, 99, { omitApplication: true })
    const preview = await install(client, sidebarOnly.path)
    expect('application' in preview).toBe(false)
    await install(client, 'examples/acme')

    const apps = await client.request('_agnes/v1/applications.get', { profile })
    expect(apps.candidates.map((candidate) => candidate.packageId)).toContain('@acme/operations')
    expect(apps.candidates.map((candidate) => candidate.packageId)).not.toContain(sidebarOnly.packageId)

    await openWorkspace(page, runtime)
    await homePage(page, 'plugins')
    await settled(page)
    const detail = page.getByTestId('additive-ui-detail')
    const confirm = page.locator('#plugin-confirm')
    await page
      .locator(`.plugin-row[data-plugin-id="${sidebarOnly.packageId}"] .plugin-details-button`)
      .click()
    await expect(detail).toBeVisible()
    await detail.getByRole('button', { name: 'Review and add interface', exact: true }).click()
    await expect(confirm).toContainText(`${sidebarOnly.packageId} · 1.0.0`)
    await confirm.getByRole('button', { name: 'Allow this plugin UI to run', exact: true }).click()
    await expect(detail.getByTestId('additive-ui-revoke')).toBeVisible()

    const openPage = detail.getByRole('button', { name: `Open ${sidebarOnly.id}`, exact: true })
    await expect(openPage).toBeVisible()
    await openPage.click()
    const pluginPage = page.getByText(sidebarOnly.content, { exact: true })
    await expect(pluginPage).toBeVisible()
    // The workbench frame belongs to the shell, even when a plugin renders its own main.
    await expect(pluginPage).toHaveCSS('margin-top', '0px')
    await expect(pluginPage).toHaveCSS('border-top-width', '0px')
    await expect(page.getByTestId(`home-entry-${sidebarOnly.id}`)).toHaveAttribute('aria-current', 'page')

    await settings(page)
    await section(page, 'application')
    const settingsDialog = page.getByRole('dialog')
    await expect(
      settingsDialog.getByRole('heading', { name: 'Available applications', exact: true }),
    ).toBeVisible()
    await expect(
      settingsDialog.getByText('Preview its changes before adopting.', { exact: true }),
    ).toBeVisible()
    await expect(settingsDialog.getByText(sidebarOnly.packageId)).toHaveCount(0)
    await expect(settingsDialog.getByText(sidebarOnly.label)).toHaveCount(0)
    await closeSettings(page)

    await homePage(page, 'plugins')
    await page
      .locator(`.plugin-row[data-plugin-id="${sidebarOnly.packageId}"] .plugin-details-button`)
      .click()
    await expect(detail).toBeVisible()
    await detail.getByTestId('additive-ui-revoke').click()
    await confirm.getByRole('button', { name: 'Revoke interface approval', exact: true }).click()
    await expect(detail).toContainText('Interface approval revoked.')
    await expect(page.getByTestId(`home-entry-${sidebarOnly.id}`)).toHaveCount(0)
  })
})
