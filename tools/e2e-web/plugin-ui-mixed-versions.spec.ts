import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import {
  PACKAGE_ADDITIVE_UI_HEADER,
  validatePackageAdminCall,
  validatePackageAdminData,
} from '@agnes/protocol'
import type { Page, Response, TestInfo } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { settled } from './quality.js'
import { isolatedRuntime, type Runtime } from './runtime.js'
import { install } from './sdk.js'
import {
  fresh,
  homePage,
  installPluginFromSource,
  openWorkspace,
  pluginTab,
  preferences,
  selectValue,
} from './ui.js'

const profile = 'local-dev'
const additiveFeature = 'packages.additive-ui.v1'
const legacyRoster = '_agnes/v1/clientModules.list'
const additiveRoster = '_agnes/v1/clientModules.listAdditive'
const overviewPath = '/admin/plugins/api/overview'
const baselineEntry = process.env.AGH_WEB_TEST_BASELINE_ENTRY
const candidateEntry = process.env.AGH_WEB_TEST_ENTRY
const posttrainArchive = process.env.AGH_WEB_TEST_POSTTRAIN_ARCHIVE
const posttrainId = '@agh/posttrain-plugin'
const posttrainEntry = 'home-entry-posttrain-workbench'
const legacySource = 'examples/packages/hot-tool-plugin'

async function stagedFile(value: string | undefined, variable: string) {
  if (!value || !isAbsolute(value)) throw new Error(`Set ${variable} to an absolute staged file`)
  const file = await realpath(value)
  if (!(await stat(file)).isFile()) throw new Error(`${variable} must name a staged file`)
  return file
}

async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function stagedBuild(value: string | undefined, variable: string) {
  const entry = await stagedFile(value, variable)
  if (entry.split(sep).join('/').includes('/dist/local/'))
    throw new Error(`${variable} must name an isolated build output, not dist/local`)
  const root = dirname(entry)
  // The entry and daemon.mjs are wrappers; their main modules contain the versioned code.
  const [launcher, daemon, web] = await Promise.all([
    sha256(join(root, 'agnes-main.mjs')),
    sha256(join(root, 'daemon-main.mjs')),
    sha256(join(root, 'web/app.js')),
  ])
  return { entry, launcher, daemon, web }
}

type StagedBuild = Awaited<ReturnType<typeof stagedBuild>>

async function withRuntime(page: Page, build: StagedBuild, use: (runtime: Runtime) => Promise<void>) {
  const runtime = await isolatedRuntime('root', { startEntry: build.entry })
  try {
    await runtime.start()
    await use(runtime)
  } finally {
    try {
      if (!page.isClosed()) await page.goto('about:blank')
    } finally {
      await runtime.dispose()
    }
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function browserTraffic(page: Page, origin: string) {
  const rosterCalls: string[] = []
  const rosterReplies: string[] = []
  const markedAssets: string[] = []
  page.on('websocket', (socket) => {
    const pending = new Map<number | string, string>()
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string') return
      const frame: unknown = JSON.parse(payload)
      if (!object(frame) || (typeof frame.id !== 'string' && typeof frame.id !== 'number')) return
      if (frame.method !== legacyRoster && frame.method !== additiveRoster) return
      rosterCalls.push(frame.method)
      pending.set(frame.id, frame.method)
    })
    socket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string') return
      const frame: unknown = JSON.parse(payload)
      if (!object(frame) || (typeof frame.id !== 'string' && typeof frame.id !== 'number')) return
      const method = pending.get(frame.id)
      pending.delete(frame.id)
      if (method && object(frame.result)) rosterReplies.push(method)
    })
  })
  page.on('request', (request) => {
    const url = new URL(request.url())
    if (url.origin !== origin || !url.pathname.startsWith('/plugins/')) return
    if (decodeURIComponent(url.pathname).includes(`${posttrainId}/`)) markedAssets.push(url.pathname)
  })
  // Never retain a frame, the WebSocket URL, or an asset query string.
  return { rosterCalls, rosterReplies, markedAssets }
}

async function openLegacyPlugins(page: Page, runtime: Runtime, firstVisit: boolean) {
  if (firstVisit) await preferences(page)
  await page.goto(runtime.url)
  if (firstVisit) {
    const guide = page.getByTestId('first-run-guide')
    await expect(guide).toBeVisible()
    await guide.getByTestId('first-run-skip').click()
    await expect(guide).toBeHidden()

    // The SDK already registered this workspace. The old composer exposes its path as a title.
    const workspacePath = await realpath(runtime.workspace)
    const workspace = page.getByRole('dialog', { name: 'Choose a workspace', exact: true })
    const chip = page.locator('#composer-workspace')
    if (await workspace.isVisible()) {
      await workspace.locator('#new-session-cwd').fill(workspacePath)
      await workspace.getByRole('button', { name: 'Use', exact: true }).click()
    } else {
      await expect(chip).toBeEnabled()
      if ((await chip.getAttribute('title')) !== workspacePath) {
        await chip.click()
        const picker = page.getByRole('region', { name: 'Select workspace', exact: true })
        await picker.getByTitle(workspacePath, { exact: true }).click()
        await expect(picker).toBeHidden()
      }
    }
    await expect(workspace).toBeHidden()
    await expect(chip).toHaveAttribute('title', workspacePath)
    const names = page.locator('.workspace-heading .workspace-name')
    await expect(names.filter({ hasText: /^w$/ })).toHaveCount(1)
    expect((await names.allTextContents()).every((name) => name.trim().length > 0)).toBe(true)
  }

  const settings = page.locator('#settings')
  const toggle = page.locator('#sidebar-toggle')
  await expect.poll(async () => (await settings.isVisible()) || (await toggle.isVisible())).toBe(true)
  if (!(await settings.isVisible())) await toggle.click()
  await expect(settings).toBeVisible()
  if (firstVisit) await fresh(page)
  await page.getByTestId('home-entry-plugins').click()
  await expect(page.getByTestId('home-page-plugins')).toBeVisible()
  await settled(page)
  await expect(page.getByTestId('push-back')).toBeHidden()
}

async function pluginsOverview(
  page: Page,
  runtime: Runtime,
  build: StagedBuild,
  firstVisit: boolean,
  navigation: 'current' | 'legacy' = 'current',
) {
  const matchesPath = (response: Response, pathname: string) =>
    response.url() === `${runtime.url}${pathname}` && response.request().method() === 'GET'
  const [app, overview] = await Promise.all([
    page.waitForResponse((response) => matchesPath(response, '/app.js')),
    page.waitForResponse((response) => matchesPath(response, overviewPath)),
    (async () => {
      if (navigation === 'legacy') return openLegacyPlugins(page, runtime, firstVisit)
      if (firstVisit) await openWorkspace(page, runtime)
      else await page.goto(runtime.url)
      await homePage(page, 'plugins')
    })(),
  ])
  expect(app.status()).toBe(200)
  expect(
    createHash('sha256')
      .update(await app.body())
      .digest('hex'),
  ).toBe(build.web)
  return overview
}

async function assertLegacyOverview(
  overview: Response,
  options: { browserOptedIn: boolean; daemonSupportsAdditive: boolean; installedId?: string },
) {
  expect(overview.status()).toBe(200)
  expect(await overview.request().headerValue(PACKAGE_ADDITIVE_UI_HEADER)).toBe(
    options.browserOptedIn ? '1' : null,
  )
  const body: unknown = await overview.json()
  if (!object(body) || !object(body.context) || !object(body.inventory))
    throw new Error('Expected a writable plugin overview with context and inventory')
  expect(Object.keys(body).sort()).toEqual(['context', 'inventory'])
  expect(validatePackageAdminData('PackageAdminContext', body.context).ok).toBe(true)
  expect(validatePackageAdminCall('_agnes/v1/packages.list', 'result', body.inventory).ok).toBe(true)
  expect(body.context).toMatchObject({
    profile,
    readOnly: false,
    permissions: expect.arrayContaining(['packages.read', 'packages.activate']),
  })
  const { features } = body.context
  const { packages } = body.inventory
  if (!Array.isArray(features) || !Array.isArray(packages))
    throw new Error('Expected admin capability and inventory arrays')
  expect(features.includes(additiveFeature)).toBe(options.daemonSupportsAdditive)
  expect(packages).not.toContainEqual(expect.objectContaining({ additiveUiEligible: expect.anything() }))
  if (options.installedId)
    expect(packages).toContainEqual(expect.objectContaining({ id: options.installedId }))
}

async function inspectFromSource(page: Page, file: string) {
  await installPluginFromSource(page)
  const source = page.getByRole('dialog', { name: 'Check a plugin source', exact: true })
  await selectValue(page, 'source-type', 'file')
  await source
    .getByRole('textbox', { name: 'Source reference', exact: true })
    .fill(`file:${file.split(sep).join('/')}`)
  await source.getByRole('button', { name: 'Check source', exact: true }).click()
  const review = page.getByTestId('install-review')
  await expect(review.getByTestId('install-review-confirm')).toBeEnabled({ timeout: 30_000 })
  await expect(review.getByTestId('install-review-blocked')).toHaveCount(0)
  return review
}

async function showLegacyPermissions(page: Page, id: string) {
  await page.locator(`.plugin-row[data-plugin-id="${id}"] .plugin-details-button`).click()
  await pluginTab(page, 'permissions').click()
  await expect(page.getByTestId('plugin-permissions-detail')).toBeVisible()
  await expect(page.getByTestId('additive-ui-detail')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Review and add interface', exact: true })).toHaveCount(0)
}

async function attachPair(
  info: TestInfo,
  launcher: StagedBuild,
  daemon: StagedBuild,
  owner: Awaited<ReturnType<Runtime['replaceWebLauncher']>>,
  traffic: ReturnType<typeof browserTraffic>,
) {
  await info.attach('mixed-pair.json', {
    body: JSON.stringify(
      {
        launcherSha256: launcher.launcher,
        webSha256: launcher.web,
        daemonSha256: daemon.daemon,
        owner,
        ...traffic,
      },
      null,
      2,
    ),
    contentType: 'application/json',
  })
}

// Workbench HTML and WebSocket handshakes contain the isolated daemon credential.
test.use({ trace: 'off' })

test.describe('staged Web launcher and daemon mixed versions', () => {
  test.skip(!baselineEntry, 'Set AGH_WEB_TEST_BASELINE_ENTRY and AGH_WEB_TEST_ENTRY to staged build entries.')
  let baseline: StagedBuild
  let candidate: StagedBuild
  test.beforeAll(async () => {
    const [oldBuild, newBuild] = await Promise.all([
      stagedBuild(baselineEntry, 'AGH_WEB_TEST_BASELINE_ENTRY'),
      stagedBuild(candidateEntry, 'AGH_WEB_TEST_ENTRY'),
    ])
    baseline = oldBuild
    candidate = newBuild
    for (const key of ['entry', 'launcher', 'daemon', 'web'] as const)
      expect(candidate[key], `Mixed test requires distinct staged ${key}`).not.toBe(baseline[key])
  })

  test('new Web and launcher use the old daemon roster and legacy install review', async ({ page }, info) => {
    test.setTimeout(120_000)
    await withRuntime(page, baseline, async (runtime) => {
      const { features } = await (await runtime.connect()).initialize()
      expect(features).toEqual(expect.any(Array))
      expect(features).not.toContain(additiveFeature)
      const owner = await test.step('Replace only the Web launcher with the candidate entry', () =>
        runtime.replaceWebLauncher(candidate.entry))
      const traffic = browserTraffic(page, runtime.url)
      await assertLegacyOverview(await pluginsOverview(page, runtime, candidate, true), {
        browserOptedIn: true,
        daemonSupportsAdditive: false,
      })
      const review = await inspectFromSource(page, resolve(legacySource))
      await expect(review).toContainText('Text statistics tool')
      await expect(review.getByTestId('install-review-confirm')).toHaveText('Install and enable')
      await expect(review.getByTestId('additive-ui-opt-in')).toHaveCount(0)
      await review.getByTestId('install-review-cancel').click()
      await expect(review).toBeHidden()
      await expect.poll(() => traffic.rosterReplies).toContain(legacyRoster)
      await attachPair(info, candidate, baseline, owner, traffic)
      expect(traffic.rosterCalls).not.toContain(additiveRoster)
    })
  })

  for (const marked of [false, true]) {
    test(`old Web and launcher read new daemon management${marked ? ' with approved PostTrain' : ''}`, async ({
      page,
    }, info) => {
      test.skip(
        marked && !posttrainArchive,
        'Set AGH_WEB_TEST_POSTTRAIN_ARCHIVE and AGH_WEB_TEST_POSTTRAIN_SHA256 for the marked package case.',
      )
      test.setTimeout(150_000)
      await withRuntime(page, candidate, async (runtime) => {
        const client = await runtime.connect()
        expect((await client.initialize()).features).toContain(additiveFeature)
        let installedId: string
        let approvedEntry: string | undefined
        if (marked) {
          const archive = await stagedFile(posttrainArchive, 'AGH_WEB_TEST_POSTTRAIN_ARCHIVE')
          const expected = process.env.AGH_WEB_TEST_POSTTRAIN_SHA256
          if (!expected || !/^[a-f0-9]{64}$/.test(expected))
            throw new Error(
              'Set AGH_WEB_TEST_POSTTRAIN_SHA256 to the reviewed archive SHA-256 in lowercase hex',
            )
          expect(await sha256(archive)).toBe(expected)
          const control = browserTraffic(page, runtime.url)
          await pluginsOverview(page, runtime, candidate, true)
          const review = await inspectFromSource(page, archive)
          await expect(review).toContainText('AGH Post-training')
          await expect(review.getByTestId('additive-ui-opt-in')).toBeChecked()
          await review.getByTestId('install-review-confirm').click()
          await expect(page.getByTestId(posttrainEntry)).toBeVisible({ timeout: 40_000 })
          expect(control.markedAssets).not.toEqual([])
          const { rows } = await client.clientModules.listAdditive(profile)
          const approved = rows.find((row) => row.packageId === posttrainId)
          expect(approved?.documentAdmission?.kind).toBe('approved-additive')
          approvedEntry = approved?.entryUrl
          expect(approvedEntry).toMatch(/^\/plugins\//)
          await page.goto('about:blank')
          installedId = posttrainId
        } else installedId = (await install(client, legacySource)).id

        const owner = await test.step('Replace only the Web launcher with the baseline entry', () =>
          runtime.replaceWebLauncher(baseline.entry))
        const traffic = browserTraffic(page, runtime.url)
        await assertLegacyOverview(await pluginsOverview(page, runtime, baseline, !marked, 'legacy'), {
          browserOptedIn: false,
          daemonSupportsAdditive: true,
          installedId,
        })
        await showLegacyPermissions(page, installedId)
        await expect(page.getByTestId(posttrainEntry)).toHaveCount(0)
        await expect.poll(() => traffic.rosterReplies).toContain(legacyRoster)
        await attachPair(info, baseline, candidate, owner, traffic)
        expect(traffic.rosterCalls).not.toContain(additiveRoster)
        expect(traffic.markedAssets).toEqual([])
        if (marked) {
          const { rows } = await client.clientModules.list(profile)
          expect(rows?.find((row) => row.packageId === posttrainId)?.entryUrl).toBeUndefined()
          expect(rows).not.toContainEqual(
            expect.objectContaining({
              documentAdmission: expect.objectContaining({ kind: 'approved-additive' }),
            }),
          )
          const { rows: current } = await client.clientModules.listAdditive(profile)
          expect(current).toContainEqual(
            expect.objectContaining({
              packageId: posttrainId,
              entryUrl: approvedEntry,
              documentAdmission: expect.objectContaining({ kind: 'approved-additive' }),
            }),
          )
        }
      })
    })
  }
})
