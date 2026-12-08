import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat, writeFile } from 'node:fs/promises'
import { isAbsolute, join, sep } from 'node:path'
import type { NodeClient } from '@agnes/sdk'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { settled } from './quality.js'
import { command, complete, install, prompt, toolResult } from './sdk.js'
import { closeSettings, homePage, openWorkspace, pluginTab, section, settings, sidebar, workbenchTab } from './ui.js'

const profile = 'local-dev'
const baselineEntry = process.env.AGH_WEB_TEST_BASELINE_ENTRY
const candidateEntry = process.env.AGH_WEB_TEST_ENTRY
const posttrainArchive = process.env.AGH_WEB_TEST_POSTTRAIN_ARCHIVE
const posttrainUpdateArchive = process.env.AGH_WEB_TEST_POSTTRAIN_UPDATE_ARCHIVE
const runDevboardUpgrade = process.env.AGH_WEB_TEST_DEVBOARD_UPGRADE === '1' || Boolean(baselineEntry)
const devboardId = '@agnes-showcase/devboard'
const devboardRevision = 'e79a2040ee323070e4b4437295efa1ddc3bc33fa'
const devboardSource = {
  type: 'git',
  ref: `git:https://github.com/AgnesAI-Labs/agh-app-devboard#${devboardRevision}`,
} as const
const devboardIntegrity = 'sha256-d76f97a018a264c381705db9baa8457e93a66460e3fbde8be6a9dac2e35b7656'
const posttrainId = '@agh/posttrain-plugin'
const posttrainClientId = 'posttrain-workbench'
const posttrainTab = 'Post-training'
const posttrainProgress = 'Post-training progress'
const posttrainWorkbench = '后训练工作台'
const posttrainEntryLabel = 'Post-training workbench'

async function stagedFile(value: string | undefined, variable: string) {
  if (!value || !isAbsolute(value)) throw new Error(`Set ${variable} to an absolute staged artifact path`)
  const path = await realpath(value)
  if (!(await stat(path)).isFile()) throw new Error(`${variable} must name a staged file`)
  return path
}

async function stagedEntry(value: string | undefined, variable: string) {
  const path = await stagedFile(value, variable)
  if (path.split(sep).join('/').includes('/dist/local/'))
    throw new Error(`${variable} must point to an isolated build output, not dist/local`)
  return path
}

async function verifiedPosttrainArchive(mode: 'install' | 'update' | 'unmarked' = 'install') {
  const prefix = {
    install: 'AGH_WEB_TEST_POSTTRAIN',
    update: 'AGH_WEB_TEST_POSTTRAIN_UPDATE',
    unmarked: 'AGH_WEB_TEST_POSTTRAIN_UNMARKED',
  }[mode]
  const path = await stagedFile(process.env[`${prefix}_ARCHIVE`], `${prefix}_ARCHIVE`)
  const expected = process.env[`${prefix}_SHA256`]
  if (!expected || !/^[a-f0-9]{64}$/.test(expected))
    throw new Error(`Set ${prefix}_SHA256 to the reviewed archive SHA-256 in lowercase hex`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  expect(hash.digest('hex'), `PostTrain ${mode} archive SHA-256`).toBe(expected)
  return { path, ref: `file:${path.split(sep).join('/')}`, sha256: expected }
}

function application(client: NodeClient) {
  return client.request('_agnes/v1/applications.get', { profile })
}

async function installedPackage(client: NodeClient, id: string) {
  return (await client.packages.list({ profile })).packages.find((pkg) => pkg.id === id)
}

async function capture(info: TestInfo, name: string, page: Page, surface: Locator) {
  await info.attach(`${name}.aria.txt`, { body: await surface.ariaSnapshot(), contentType: 'text/plain' })
  await info.attach(`${name}.png`, {
    body: await page.screenshot({ animations: 'disabled' }),
    contentType: 'image/png',
  })
}

async function openSeededSession(page: Page, rootUrl: string, title: string, id: string) {
  const url = new URL(rootUrl)
  url.searchParams.set('session', id)
  await page.goto(url.href)
  await expect(page.getByRole('heading', { name: title, level: 1, exact: true })).toBeVisible()
  await expect(page).toHaveURL((current) => current.searchParams.get('session') === id)
}

async function observeLegacyNavigation(page: Page) {
  const nav = page.getByTestId('home-entries')
  const buttons = await nav.getByRole('button').evaluateAll((buttons) =>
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

function applicationCard(page: Page, packageId: string) {
  return page.getByTestId('home-page-agents').locator(`[data-application="${packageId}"]`)
}

async function adoptInstalledApplicationFromAgents(page: Page, packageId: string) {
  await homePage(page, 'agents')
  await applicationCard(page, packageId).getByRole('button', { name: 'Adopt', exact: true }).click()
  const consent = page.getByRole('region', { name: 'Application consent preview', exact: true })
  const confirm = consent.getByRole('button', { name: 'Adopt', exact: true })
  await expect(confirm).toBeVisible()
  await Promise.all([page.waitForEvent('load'), confirm.click()])
}

async function seedDevboard(client: NodeClient) {
  const { preview } = await complete(
    client,
    await client.packages.inspect({ ...(await command(client)), source: devboardSource }),
    45_000,
  )
  if (!preview?.capabilityHash) throw new Error('The pinned DevBoard inspection did not return capabilities')
  expect(preview).toMatchObject({
    id: devboardId,
    version: '3.8.0',
    source: devboardSource,
    integrity: devboardIntegrity,
    provenance: { treeIntegrity: devboardIntegrity },
    blockers: [],
  })
  await complete(
    client,
    await client.packages.install({
      ...(await command(client)),
      source: devboardSource,
      expectedIntegrity: devboardIntegrity,
    }),
    45_000,
  )
  await complete(
    client,
    await client.packages.trust({
      ...(await command(client)),
      id: devboardId,
      expectedIntegrity: devboardIntegrity,
      capabilityHash: preview.capabilityHash,
    }),
  )
  await complete(client, await client.packages.enable({ ...(await command(client)), id: devboardId }))
  await install(client, 'examples/community/deliverables-gallery')
  await install(client, 'examples/packages/skin-example/v1')

  const app = { packageId: devboardId }
  const role = { packageId: '@community/deliverables-gallery', role: 'deliverables', targetClientId: 'gallery' } as const
  for (const choice of [app, role]) {
    const consent = await client.request('_agnes/v1/applications.preview', { profile, ...choice })
    await client.request('_agnes/v1/applications.adopt', {
      ...(await command(client)),
      ...choice,
      expectedRevision: (await application(client)).revision,
      consentDigest: consent.consentDigest,
    })
  }
  const skins = await client.skins.list(profile)
  const skin = skins.skins.find((entry) => entry.id === 'midnight')
  if (!skin) throw new Error('The reviewed skin was not available to select')
  await client.request('_agnes/v1/skins.select', {
    ...(await command(client)),
    expectedRevision: skins.revision,
    choice: { kind: 'skin', bindingDigest: skin.bindingDigest },
  })
  return preview.capabilityHash
}

test.describe('real DevBoard in-place upgrade', () => {
  test.skip(!runDevboardUpgrade, 'Set AGH_WEB_TEST_DEVBOARD_UPGRADE=1 for the real upgrade journey.')
  test.use({ runtimeSetup: baselineEntry ? { startEntry: baselineEntry } : {} })
  test.beforeAll(async () => {
    const [baseline, candidate] = await Promise.all([
      stagedEntry(baselineEntry, 'AGH_WEB_TEST_BASELINE_ENTRY'),
      stagedEntry(candidateEntry, 'AGH_WEB_TEST_ENTRY'),
    ])
    expect(candidate, 'Upgrade requires separate baseline and candidate builds').not.toBe(baseline)
  })

  test('reopens the adopted workbench and the same records without reapproving', async ({ page, runtime }, info) => {
    test.setTimeout(240_000)
    await openWorkspace(page, runtime)
    let client = await runtime.connect()
    const capabilityHash = await seedDevboard(client)
    const projectName = 'Upgrade acceptance project'
    const sessionTitle = 'DevBoard upgrade handoff'
    const deliverable = 'Saved DevBoard upgrade evidence'
    const session = await client.session.new({ cwd: runtime.workspace, preset: 'standard', permission: 'full-access' })
    await session.attach()
    await prompt(session, `call present ${JSON.stringify({ files: [{ path: 'report.md', name: deliverable }] })}`)
    await client.session.rename(session.id, sessionTitle)

    const currentAuthority = async () => {
      const pkg = await installedPackage(client, devboardId)
      expect(pkg).toMatchObject({
        version: '3.8.0',
        source: devboardSource,
        integrity: devboardIntegrity,
        capabilityHash,
        actualIntegrity: devboardIntegrity,
        actual: 'running',
        desired: 'enabled',
        trusted: true,
      })
      if (!pkg) throw new Error('DevBoard is no longer installed')
      const provenance = await client.request('_agnes/v1/packages.provenance', { profile, id: devboardId })
      expect(provenance).toMatchObject({ source: devboardSource, treeIntegrity: devboardIntegrity })
      expect(provenance.installedAt).toBeTruthy()
      const { revision, selection, roleSelections, status, effective } = await application(client)
      expect(status).toBe('active')
      expect(selection).toMatchObject({ packageId: devboardId, applicationId: 'devboard', integrity: devboardIntegrity })
      expect(selection?.adoptionGeneration).toBeTruthy()
      expect(selection?.consentDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(roleSelections?.deliverables).toMatchObject({
        packageId: '@community/deliverables-gallery',
        clientId: 'gallery',
      })
      const skins = await client.skins.list(profile)
      expect(skins.selected).toMatchObject({ id: 'midnight', kind: 'manual' })
      const { generation, composition } = await client.session.runtime(session.id)
      expect(generation.id).toBeTruthy()
      const { rows } = await client.clientModules.list(profile)
      const devboard = rows.find((row) => row.packageId === devboardId && row.clientId === 'devboard-pages')
      expect(devboard?.documentAdmission).toMatchObject({
        kind: 'approved-presentation',
        presentationRevision: revision,
      })
      return {
        provenance,
        capabilityHash: pkg.capabilityHash,
        revision,
        selection,
        roleSelections,
        effective,
        skin: { choice: skins.choice, revision: skins.revision, binding: skins.selected?.bindingDigest },
        pin: { generation: generation.id, composition },
        documentAdmission: devboard?.documentAdmission,
      }
    }

    const nav = page.getByRole('navigation', { name: 'Home', exact: true })
    const xiaochuan = nav.getByRole('button', { name: 'Xiaochuan', exact: true })
    const portfolio = nav.getByRole('button', { name: 'Portfolio', exact: true })
    const project = page.getByRole('region', { name: projectName, exact: true })
    const showDevboard = async () => {
      await page.goto(runtime.url)
      await sidebar(page)
      await xiaochuan.click({ timeout: 30_000 })
      await expect(page.getByRole('heading', { name: '小川 · 研发助理', level: 1, exact: true })).toBeVisible()
      await expect(page).toHaveTitle(/^(?:小川 · )?DevBoard R&D Lifecycle Workbench$/)
      await expect(page.locator('.brand-wordmark-text')).toHaveText('DevBoard')
      await expect(page.locator('html')).toHaveCSS('--agnes-bg-page', '#fbfbfb')
      await expect(xiaochuan).toHaveAttribute('aria-current', 'page')
      const navigation = await observeLegacyNavigation(page)
      await portfolio.click()
      await expect(portfolio).toHaveAttribute('aria-current', 'page')
      await expect(page.getByRole('heading', { name: /^项目组合/ })).toBeVisible()
      return navigation
    }
    const beforeNav = await showDevboard()
    const portfolioLink = new URL(page.url())
    expect(portfolioLink.searchParams.get('page')).toBe('devboard-overview')
    expect(portfolioLink.searchParams.get('pagePackage')).toBe(devboardId)
    await page.getByRole('button', { name: '新建项目', exact: true }).click()
    await page.getByLabel('项目名称', { exact: true }).fill(projectName)
    await page.getByRole('button', { name: '新建现场项目', exact: true }).click()
    await expect(page.getByText(/已新建 PRJ-/)).toBeVisible()

    const right = page.locator('#workbench-right')
    const changes = right.getByTestId('workbench-tab-changed-files')
    const walk = async (stage: 'baseline' | 'candidate') => {
      await page.goto(portfolioLink.href)
      await expect(project).toContainText(/PRJ-/u, { timeout: 30_000 })
      await capture(info, `${stage}-devboard-portfolio`, page, project)
      await settings(page)
      await expect(page.getByTestId('settings-nav-general')).toBeVisible()
      await closeSettings(page)
      await openSeededSession(page, runtime.url, sessionTitle, session.id)
      await expect(page.getByTestId('deliverables-gallery').filter({ hasText: deliverable }).first()).toBeVisible()
      if (stage === 'baseline') await workbenchTab(page, 'changed-files')
      else if (!(await right.isVisible())) await page.getByTestId('workbench-right-toggle').click()
      await expect(changes).toHaveAttribute('aria-selected', 'true')
      await capture(info, `${stage}-devboard-old-session`, page, right)
      const tabs = await right.getByRole('tab').allInnerTexts()
      await homePage(page, 'plugins')
      const details = page.locator(`.plugin-row[data-plugin-id="${devboardId}"] .plugin-details-button`)
      await details.click()
      await expect(pluginTab(page, 'details')).toBeVisible()
      await expect(page.getByTestId('additive-ui-opt-in')).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Review and add interface', exact: true })).toHaveCount(0)
      return tabs
    }
    const beforeTabs = await walk('baseline')
    const before = await currentAuthority()
    await page.goto('about:blank')
    await runtime.restart(await stagedEntry(candidateEntry, 'AGH_WEB_TEST_ENTRY'))
    client = await runtime.connect('local', false)
    expect(await showDevboard()).toEqual(beforeNav)
    expect(await walk('candidate')).toEqual(beforeTabs)
    const after = await currentAuthority()
    expect(after).toEqual(before)
    expect((await client.request('_agnes/v1/additiveUi.list', { profile })).approvals).toEqual([])
    await info.attach('devboard-authority.json', {
      body: JSON.stringify({ profile, beforeNav, beforeTabs, before, after }, null, 2),
      contentType: 'application/json',
    })

    await homePage(page, 'plugins')
    const restore = page.getByTestId('application-return')
    await Promise.all([page.waitForEvent('load'), restore.click()])
    expect(await application(client)).toMatchObject({ status: 'host', selection: null })
    await adoptInstalledApplicationFromAgents(page, devboardId)
    await expect(restore).toBeVisible()
    expect(await application(client)).toMatchObject({ status: 'active', selection: { packageId: devboardId } })
    expect((await client.request('_agnes/v1/additiveUi.list', { profile })).approvals).toEqual([])
  })
})

async function reviewLocalArchive(page: Page, ref: string, mode: 'install' | 'update' = 'install') {
  if (mode === 'install') await page.getByTestId('plugin-install-source').click()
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

async function openPosttrainPanel(page: Page) {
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

async function assertNoPosttrainPanel(page: Page) {
  const right = await openRightDock(page)
  await expect(right.getByRole('tab', { name: posttrainTab, exact: true })).toHaveCount(0)
  const overflow = right.locator('.workbench-dock-heading').getByRole('button', { name: 'More', exact: true })
  if (await overflow.isVisible()) {
    await overflow.click()
    await expect(page.getByRole('menuitem', { name: posttrainTab, exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
  }
}

async function openPosttrainWorkbenchFromAgents(page: Page) {
  await homePage(page, 'agents')
  await applicationCard(page, posttrainId).getByRole('button', { name: 'Open workbench', exact: true }).click()
  await expect(page).toHaveURL(
    (url) => url.searchParams.get('page') === posttrainClientId && url.searchParams.get('pagePackage') === posttrainId,
  )
  const workbench = page.getByRole('region', { name: posttrainWorkbench, exact: true })
  await expect(workbench.getByRole('heading', { name: posttrainWorkbench, exact: true })).toBeVisible()
  await expect(workbench.getByRole('navigation', { name: '后训练功能分区', exact: true })).toBeVisible()
  return workbench
}

function privateAssetUrls(root: string, entryUrl: string, styleUrls: readonly string[] = []) {
  const urls = [new URL(entryUrl, root).href]
  for (const path of styleUrls) {
    const style = new URL(path, root)
    urls.push(style.href)
    style.searchParams.set('agnes_css_layer', 'app')
    urls.push(style.href)
  }
  return urls
}

async function observePrivateAssets(page: Page, urls: readonly string[], expectedStatus: 200 | 404) {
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

test.describe('unmarked PostTrain archive', () => {
  test.skip(!process.env.AGH_WEB_TEST_POSTTRAIN_UNMARKED_ARCHIVE, 'Set the unmarked PostTrain archive path.')
  test.use({ runtimeSetup: candidateEntry ? { startEntry: candidateEntry } : {} })

  test('keeps the original adoption and return-to-official flow', async ({ page, runtime }) => {
    test.setTimeout(90_000)
    await stagedEntry(candidateEntry, 'AGH_WEB_TEST_ENTRY')
    const artifact = await verifiedPosttrainArchive('unmarked')
    const client = await runtime.connect()
    await openWorkspace(page, runtime)
    await homePage(page, 'plugins')
    const review = await reviewLocalArchive(page, artifact.ref)
    await expect(review.getByTestId('additive-ui-opt-in')).toHaveCount(0)
    await review.getByTestId('install-review-confirm').click()
    await expect.poll(() => installedPackage(client, posttrainId), { timeout: 40_000 }).toMatchObject({
      version: '0.8.3', actual: 'running', trusted: true,
    })
    const entry = page.getByTestId(`home-entry-${posttrainClientId}`)
    const restore = page.getByTestId('application-return')
    await expect(entry).toHaveCount(0)
    await expect(restore).toHaveCount(0)
    await adoptInstalledApplicationFromAgents(page, posttrainId)
    expect(await application(client)).toMatchObject({ status: 'active', selection: { packageId: posttrainId } })
    await expect(restore).toBeVisible()
    await entry.click()
    await expect(page.getByRole('heading', { name: posttrainWorkbench, exact: true })).toBeVisible()
    await expect(page.getByRole('navigation', { name: '后训练功能分区', exact: true })).toBeVisible()
    await homePage(page, 'plugins')
    await restore.click()
    await expect(restore).toHaveCount(0)
    await expect(entry).toHaveCount(0)
    expect(await application(client)).toMatchObject({ status: 'host', selection: null })
    expect(await installedPackage(client, posttrainId)).toMatchObject({ version: '0.8.3', actual: 'running' })
    expect((await client.request('_agnes/v1/additiveUi.list', { profile })).approvals).toEqual([])
  })
})

test.describe('real PostTrain archive review', () => {
  test.skip(!posttrainArchive, 'Set AGH_WEB_TEST_POSTTRAIN_ARCHIVE to the reviewed candidate archive.')
  test.use({ runtimeSetup: candidateEntry ? { startEntry: candidateEntry } : {} })
  test.beforeAll(async () => {
    await stagedEntry(candidateEntry, 'AGH_WEB_TEST_ENTRY')
  })

  for (const mode of ['keep the default approval', 'uncheck and enable without UI'] as const) {
    test(mode, async ({ page, runtime }, info) => {
      test.setTimeout(150_000)
      const approve = mode === 'keep the default approval'
      const artifact = await verifiedPosttrainArchive()
      const { ref } = artifact
      const requests: string[] = []
      page.on('request', (request) => {
        const url = new URL(request.url())
        const path = decodeURIComponent(url.pathname)
        if (path.startsWith('/plugins/') && path.includes(`${posttrainId}/`)) requests.push(url.pathname + url.search)
      })
      const client = await runtime.connect()
      await openWorkspace(page, runtime)
      await expect(page.getByTestId('home-entry-plugins')).toBeVisible()
      const nav = page.getByTestId('home-entries')
      const official = await nav.getByRole('button').allTextContents()
      const beforeApp = await application(client)
      expect(beforeApp).toMatchObject({ status: 'host', selection: null })
      const beforeSkin = await client.skins.list(profile)
      const defaults = () => client.request('_agnes/v1/sessionSelection.defaults.get', {})
      const beforeDefaults = await defaults()
      const roster = async () =>
        (await client.clientModules.listAdditive(profile)).rows.filter((row) => row.packageId === posttrainId)
      const approvals = async () =>
        (await client.request('_agnes/v1/additiveUi.list', { profile })).approvals.filter(
          (approval) => approval.packageId === posttrainId,
        )
      const entry = nav.getByTestId(`home-entry-${posttrainClientId}`)
      const consoleHeading = page.getByRole('heading', { name: posttrainWorkbench, exact: true })
      const restore = page.getByTestId('application-return')
      const expectOfficialApplication = async () => {
        expect(await application(client)).toMatchObject({ revision: beforeApp.revision, selection: null, status: 'host' })
        await expect(restore).toHaveCount(0)
      }
      const assertNotAdmitted = async () => {
        expect(await approvals()).toEqual([])
        expect(await roster()).not.toContainEqual(
          expect.objectContaining({
            documentAdmission: expect.objectContaining({ kind: 'approved-additive' }),
          }),
        )
        await expect(entry).toHaveCount(0)
        expect(requests).toEqual([])
      }
      await homePage(page, 'plugins')
      let review = await reviewLocalArchive(page, ref)
      const checkbox = page.getByTestId('additive-ui-opt-in')
      await expect(checkbox).toBeChecked()
      expect(await installedPackage(client, posttrainId)).toBeUndefined()
      await assertNotAdmitted()
      if (approve) {
        await review.getByTestId('install-review-cancel').click()
        await expect(review).toBeHidden()
        expect(await installedPackage(client, posttrainId)).toBeUndefined()
        await assertNotAdmitted()
        review = await reviewLocalArchive(page, ref)
        await expect(checkbox).toBeChecked()
      } else {
        await checkbox.uncheck()
        await expect(checkbox).not.toBeChecked()
        await assertNotAdmitted()
      }
      const confirm = review.getByTestId('install-review-confirm')
      await expect(confirm).toHaveText(
        approve ? 'Install and enable, and allow this plugin UI to run' : 'Install and enable',
      )
      await capture(info, 'posttrain-review', page, review)
      await confirm.click()
      await expect(review).toBeHidden({ timeout: 30_000 })
      await expect.poll(() => installedPackage(client, posttrainId), { timeout: 40_000 }).toMatchObject({
        source: { type: 'file', ref },
        actual: 'running',
        trusted: true,
        desired: 'enabled',
        provenance: { sourceKind: 'tarball' },
      })
      const pkg = await installedPackage(client, posttrainId)
      if (!pkg) throw new Error('The exact PostTrain archive did not install')
      const provenance = await client.request('_agnes/v1/packages.provenance', { profile, id: posttrainId })
      expect(provenance).toMatchObject({ source: pkg.source, sourceKind: 'tarball', resolvedLocation: artifact.path })
      expect(provenance.treeIntegrity).toMatch(/^sha256-[a-f0-9]{64}$/)
      const { revision, selection, status, roleSelections, effective } = await application(client)
      expect({ revision, selection, status, roleSelections, effective }).toEqual({
        revision: beforeApp.revision,
        selection: beforeApp.selection,
        status: beforeApp.status,
        roleSelections: beforeApp.roleSelections,
        effective: beforeApp.effective,
      })
      expect(await client.skins.list(profile)).toEqual(beforeSkin)
      expect(await defaults()).toEqual(beforeDefaults)

      const session = await client.session.new({
        cwd: runtime.workspace,
        preset: 'standard',
        permission: 'full-access',
        sessionKey: 'posttrain-local-records',
      })
      await session.attach()
      const sessionTitle = 'PostTrain local records'
      await client.session.rename(session.id, sessionTitle)
      if (!approve) {
        await prompt(session, 'call posttrain_framework_status {}')
        const result = await toolResult(session, 'posttrain_framework_status')
        expect(result?.structured).toMatchObject({ version: pkg.version, workbenchMode: 'native-panel' })
        await openSeededSession(page, runtime.url, sessionTitle, session.id)
        await assertNoPosttrainPanel(page)
        await assertNotAdmitted()

        await homePage(page, 'agents')
        await applicationCard(page, posttrainId)
          .getByRole('button', { name: 'Review and add interface', exact: true })
          .click()
        await expect(page).toHaveURL(
          (url) =>
            url.searchParams.get('page') === 'plugins' &&
            url.searchParams.get('tab') === 'plugins' &&
            url.searchParams.get('view') === `plugin:${posttrainId}`,
        )
        const detail = page.getByTestId('additive-ui-detail')
        await expect(detail.getByText('Interface not approved', { exact: true })).toBeVisible()
        const confirmation = page.locator('#plugin-confirm')
        await expect(confirmation).toBeHidden()
        await assertNotAdmitted()
        await expectOfficialApplication()
        await expect(consoleHeading).toHaveCount(0)

        await detail.getByRole('button', { name: 'Review and add interface', exact: true }).click()
        await expect(confirmation).toContainText(`${posttrainId} · ${pkg.version}`)
        await confirmation.getByRole('button', { name: 'Allow this plugin UI to run', exact: true }).click()
        await expect(detail.getByTestId('additive-ui-revoke')).toBeVisible()
        const receipts = await approvals()
        expect(receipts).toMatchObject([{ moduleClientId: posttrainClientId }])
        await openPosttrainWorkbenchFromAgents(page)
        await expectOfficialApplication()

        await section(page, 'application')
        await page
          .getByTestId('application-choice')
          .filter({ hasText: pkg.version })
          .getByRole('button', { name: 'Preview', exact: true })
          .click()
        const adoption = page.getByTestId('application-preview-page')
        await expect(adoption.getByRole('heading', { name: 'Interface changes', exact: true })).toBeVisible()
        await expectOfficialApplication()
        const adopt = adoption.getByRole('button', { name: 'Adopt', exact: true })
        await Promise.all([page.waitForEvent('load'), adopt.click()])
        const adopted = await application(client)
        expect(adopted).toMatchObject({ status: 'active', selection: { packageId: posttrainId } })
        expect(adopted.revision).toBeGreaterThan(beforeApp.revision)
        await expect(page.locator('#config[open]')).toBeVisible()
        await homePage(page, 'agents')
        await expect(restore).toBeVisible()
        await expect(applicationCard(page, posttrainId).getByRole('button', { name: 'Open', exact: true })).toBeVisible()

        await Promise.all([page.waitForEvent('load'), restore.click()])
        const restored = await application(client)
        expect(restored).toMatchObject({ status: 'host', selection: null })
        expect(restored.revision).toBeGreaterThan(adopted.revision)
        await expect(restore).toHaveCount(0)
        expect(await approvals()).toEqual(receipts)
        await homePage(page, 'agents')
        await expect(entry).toBeVisible()
        return
      }

      await expect(entry).toBeVisible({ timeout: 30_000 })
      expect(await nav.getByRole('button').allTextContents()).toEqual([...official, posttrainEntryLabel])
      const approvedRows = (await roster()).filter((row) => row.documentAdmission?.kind === 'approved-additive')
      expect(approvedRows).toHaveLength(1)
      const [approved] = approvedRows
      const admission = approved?.documentAdmission
      if (!approved?.entryUrl || admission?.kind !== 'approved-additive')
        throw new Error('The approved PostTrain client is missing its private module entry URL')
      expect(approved).toMatchObject({
        clientId: posttrainClientId,
        phase: 'ready',
        enabled: true,
        binding: { profileId: profile, packageId: posttrainId, integrity: pkg.integrity, availability: 'active' },
        homeEntries: [{ id: posttrainClientId, placement: 'primary' }],
      })
      const receipts = await approvals()
      expect(receipts).toMatchObject([
        {
          moduleClientId: posttrainClientId,
          rowId: approved.rowId,
          approvedAt: admission.approvedAt,
        },
      ])
      expect((await client.clientModules.list(profile)).rows.find((row) => row.packageId === posttrainId)?.entryUrl)
        .toBeUndefined()
      const entryUrl = new URL(approved.entryUrl, runtime.url)
      expect(requests).toContain(entryUrl.pathname + entryUrl.search)
      const assetUrls = privateAssetUrls(runtime.url, approved.entryUrl, approved.styleUrls)
      const beforeRevoke = await observePrivateAssets(page, assetUrls, 200)
      await expect(consoleHeading).toHaveCount(0)

      // The real plugin prepares one local record, not an evaluation or upload, before either pane is opened.
      const name = 'PostTrain isolated release evidence'
      const path = join(runtime.workspace, 'local-example.jsonl')
      await writeFile(path, `${JSON.stringify({ instruction: 'Synthetic question', output: 'Synthetic answer' })}\n`)
      await prompt(session, `call posttrain_eval_prepare ${JSON.stringify({
        path,
        name,
        inputFormat: 'alpaca-sft-v1',
        benchmarkId: 'additive-ui-local',
        expectedCases: 1,
      })}`)
      const prepared = await toolResult(session, 'posttrain_eval_prepare')
      expect(prepared?.structured).toMatchObject({ name, caseCount: 1, phase: 'prepared', evaluationSubmitted: false })
      const blank = await client.session.new({
        cwd: runtime.workspace,
        preset: 'standard',
        sessionKey: 'posttrain-unrelated-conversation',
      })
      await blank.attach()
      await prompt(blank, 'say Unrelated local conversation')
      const blankTitle = 'PostTrain unrelated conversation'
      await client.session.rename(blank.id, blankTitle)

      await openSeededSession(page, runtime.url, sessionTitle, session.id)
      await expect(entry).toBeVisible()
      await expect(consoleHeading).toHaveCount(0)
      const panel = await openPosttrainPanel(page)
      const progress = panel.getByTestId('posttrain-native-view')
      await expect(progress.getByText(`题集已准备 · ${name} · 1 条`, { exact: true })).toBeVisible()
      await capture(info, 'posttrain-right-before-left', page, panel)
      await openSeededSession(page, runtime.url, blankTitle, blank.id)
      await expect(entry).toBeVisible()
      const other = await openPosttrainPanel(page)
      await expect(other.getByText('Start a post-training task in the conversation to see its progress.', { exact: true })).toBeVisible()
      await expect(other.getByText(name, { exact: false })).toHaveCount(0)
      await expect(consoleHeading).toHaveCount(0)
      const workbench = await openPosttrainWorkbenchFromAgents(page)
      await expectOfficialApplication()
      await capture(info, 'posttrain-left-after-right', page, workbench)
      await page.getByRole('button', { name: 'New conversation', exact: true }).click()
      await expect(page).toHaveURL((url) => !url.searchParams.has('session') && !url.searchParams.has('page'))
      await expect(page.getByRole('textbox', { name: 'Task content', exact: true })).toBeVisible()
      await expect(page.getByRole('tab', { name: posttrainTab, exact: true })).toHaveCount(0)
      await expect(page.getByRole('region', { name: posttrainProgress, exact: true })).toHaveCount(0)

      await homePage(page, 'plugins')
      await page.locator(`.plugin-row[data-plugin-id="${posttrainId}"] .plugin-details-button`).click()
      const reviewState = page.getByTestId('additive-ui-detail')
      await reviewState.getByTestId('additive-ui-revoke').click()
      const revoke = page.locator('#plugin-confirm-action')
      await expect(revoke).toHaveText('Revoke interface approval')
      await revoke.click()
      await expect(reviewState).toContainText('Interface approval revoked.')
      await expect.poll(approvals).toEqual([])
      await expect(entry).toHaveCount(0)
      const afterRevoke = await observePrivateAssets(page, assetUrls, 404)
      expect(await installedPackage(client, posttrainId)).toMatchObject({
        actual: 'running',
        desired: 'enabled',
        integrity: pkg.integrity,
      })
      await info.attach('posttrain-authority.json', {
        body: JSON.stringify(
          {
            profile,
            archiveSha256: artifact.sha256,
            version: pkg.version,
            source: pkg.source,
            integrity: pkg.integrity,
            treeIntegrity: provenance.treeIntegrity,
            capabilityHash: pkg.capabilityHash,
            approved,
            receipts,
            requests,
            beforeRevoke,
            afterRevoke,
          },
          null,
          2,
        ),
        contentType: 'application/json',
      })
    })
  }

  test.describe('update from a new PostTrain archive', () => {
    test.skip(!posttrainUpdateArchive, 'Set AGH_WEB_TEST_POSTTRAIN_UPDATE_ARCHIVE to the reviewed update archive.')

    for (const approve of [false, true]) {
      const title = approve ? 'grants only the explicitly reviewed new UI' : 'retires old UI without granting new UI'
      test(title, async ({ page, runtime }, info) => {
        test.setTimeout(150_000)
        const original = await verifiedPosttrainArchive()
        const update = await verifiedPosttrainArchive('update')
        const nextVersion = '0.8.5-additive-check.1'
        const client = await runtime.connect()
        const approvals = async () =>
          (await client.request('_agnes/v1/additiveUi.list', { profile })).approvals.filter(
            (approval) => approval.packageId === posttrainId,
          )
        const approvedRows = async () => {
          const { rows } = await client.clientModules.listAdditive(profile)
          return rows.filter((row) => row.packageId === posttrainId && row.documentAdmission?.kind === 'approved-additive')
        }
        const activePackage = async (ref: string, version: string) => {
          await expect.poll(() => installedPackage(client, posttrainId), { timeout: 40_000 }).toMatchObject({
            source: { type: 'file', ref },
            version,
            actual: 'running',
            desired: 'enabled',
            trusted: true,
          })
          const pkg = await installedPackage(client, posttrainId)
          if (!pkg) throw new Error(`PostTrain ${version} is no longer installed`)
          expect(pkg.actualIntegrity).toBe(pkg.integrity)
          return pkg
        }
        const entry = page.getByTestId(`home-entry-${posttrainClientId}`)
        await openWorkspace(page, runtime)
        await homePage(page, 'plugins')
        const review = await reviewLocalArchive(page, original.ref)
        const confirm = review.getByTestId('install-review-confirm')
        await expect(review.getByTestId('additive-ui-opt-in')).toBeChecked()
        await expect(confirm).toHaveText('Install and enable, and allow this plugin UI to run')
        await confirm.click()
        await expect(review).toBeHidden({ timeout: 30_000 })
        const oldPackage = await activePackage(original.ref, '0.8.4')
        await expect(entry).toBeVisible()
        const oldApprovals = await approvals()
        expect(oldApprovals).toHaveLength(1)
        const oldRows = await approvedRows()
        expect(oldRows).toHaveLength(1)
        const [oldRow] = oldRows
        if (!oldRow?.entryUrl) throw new Error('The original UI has no private asset URL')
        expect(oldRow.binding).toMatchObject({ integrity: oldPackage.integrity })
        const oldUrls = privateAssetUrls(runtime.url, oldRow.entryUrl, oldRow.styleUrls)
        const originalAssets = await observePrivateAssets(page, oldUrls, 200)

        await homePage(page, 'plugins')
        const updateReview = await reviewLocalArchive(page, update.ref, 'update')
        await expect(updateReview.getByTestId('install-review-meta')).toContainText(nextVersion)
        const optIn = updateReview.getByTestId('additive-ui-opt-in')
        await expect(optIn).toBeVisible()
        await expect(optIn).not.toBeChecked()
        expect(await approvals()).toEqual(oldApprovals)
        await activePackage(original.ref, '0.8.4')
        await capture(info, 'posttrain-update-unchecked', page, updateReview)
        if (approve) await optIn.check()
        await expect(confirm).toHaveText(
          approve ? 'Update and enable, and allow this plugin UI to run' : 'Update and enable',
        )
        await confirm.click()
        await expect(updateReview).toBeHidden({ timeout: 30_000 })
        const newPackage = await activePackage(update.ref, nextVersion)
        expect(newPackage.integrity).not.toBe(oldPackage.integrity)
        await expect.poll(approvals).toHaveLength(approve ? 1 : 0)
        const newApprovals = await approvals()
        expect(newApprovals.map(({ approvalId }) => approvalId)).not.toContain(oldApprovals[0]?.approvalId)
        const refusedAssets = await observePrivateAssets(page, oldUrls, 404)
        const newRows = await approvedRows()
        expect(newRows).toHaveLength(approve ? 1 : 0)
        const [newRow] = newRows
        const newAssets = []
        if (approve) {
          if (!newRow?.entryUrl) throw new Error('The reviewed update has no private asset URL')
          expect(newRow.binding).toMatchObject({ integrity: newPackage.integrity })
          const newUrls = privateAssetUrls(runtime.url, newRow.entryUrl, newRow.styleUrls)
          const entryUrl = new URL(newRow.entryUrl, runtime.url).href
          expect(oldUrls).not.toContain(entryUrl)
          const [loaded] = await Promise.all([page.waitForResponse(entryUrl), page.reload()])
          expect(loaded.status()).toBe(200)
          await expect(entry).toBeVisible()
          newAssets.push(...(await observePrivateAssets(page, newUrls, 200)))
        } else {
          await page.reload()
          await expect(page.getByTestId('home-entry-plugins')).toBeVisible()
          await expect(entry).toHaveCount(0)
        }
        await info.attach('posttrain-update-authority.json', {
          body: JSON.stringify(
            {
              oldArchiveSha256: original.sha256,
              newArchiveSha256: update.sha256,
              oldApprovals,
              newApprovals,
              oldIntegrity: oldPackage.integrity,
              newIntegrity: newPackage.integrity,
              originalAssets,
              refusedAssets,
              newAssets,
            },
            null,
            2,
          ),
          contentType: 'application/json',
        })
      })
    }
  })
})
