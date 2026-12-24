import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { test as base, expect } from '@playwright/test'
import { scanAccessibility } from './axe.js'
import { localeKeys, unresolvedLabels } from './i18n.js'
import { settled } from './quality.js'
import { isolatedRuntime, type Runtime } from './runtime.js'
import {
  advanced,
  chooseWorkspace,
  closeSettings,
  expandActivityGroups,
  section,
  sectionSurface,
} from './ui.js'

const root = process.env.AGH_UI_REPORT
const test = base.extend<{ uiServer: Runtime | undefined }>({
  uiServer: async ({ browserName }, use, info) => {
    if (browserName !== 'chromium') throw new Error('UI acceptance requires Chromium')
    if (process.env.AGH_UI_ISOLATED !== '1') {
      await use(undefined)
      return
    }
    const server = await isolatedRuntime()
    try {
      await server.start()
      await use(server)
    } finally {
      await info.attach('serve.log', { body: server.logs(), contentType: 'text/plain' })
      await server.dispose()
    }
  },
})
// This test always renders the main screens in both locales. Optional artifacts cover the
// full visual matrix; use a real daemon with an isolated home and the built-in demo model.
for (const locale of ['zh-CN', 'en'])
  for (const theme of ['light', 'dark'])
    for (const [width, height] of [
      [1440, 900],
      [1280, 800],
    ] as const) {
      // The daemon is set up before the page and torn down after it, so a failure's page snapshot
      // shows the page as it failed rather than one that lost its backend during teardown.
      test(`UI quality ${locale}/${theme}/${width}x${height}`, async ({ uiServer, page }) => {
        test.setTimeout(process.env.AGH_UI_AXE === '1' ? 240_000 : 120_000)
        const workspace = uiServer?.workspace ?? process.env.AGH_UI_WORKSPACE
        const deliverable = uiServer ? join(uiServer.workspace, 'report.md') : process.env.AGH_UI_DELIVERABLE
        const visit = (path: string) =>
          page.goto(new URL(path, uiServer?.url ?? process.env.AGH_WEB_URL).toString())
        const knownKeys = await localeKeys()
        const errors: string[] = []
        page.on('pageerror', (error: Error) => errors.push(error.message))
        await page.setViewportSize({ width, height })
        await page.addInitScript(
          ({ locale, theme }: { locale: string; theme: string }) => {
            localStorage.setItem('agnes-locale', locale)
            localStorage.setItem('agnes-theme', theme)
          },
          { locale, theme },
        )
        const folder = root && join(root, `${locale}-${theme}-${width}x${height}`)
        if (folder) await mkdir(folder, { recursive: true })
        async function screen(name: string) {
          await settled(page)
          const unresolved = await page.evaluate(unresolvedLabels, knownKeys)
          expect(unresolved, `${name}: unresolved locale keys`).toEqual([])
          expect(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
            `${name}: viewport overflow`,
          ).toBe(true)
          expect(errors, `${name}: uncaught browser errors`).toEqual([])
          if (folder) await page.screenshot({ path: join(folder, `${name}.png`) })
          if (process.env.AGH_UI_AXE === '1' && width === 1440) {
            const scan = await scanAccessibility(page)
            expect(
              scan.violations.map(({ id, nodes }) => ({
                id,
                targets: nodes.map(({ target, failureSummary }) => ({ target, failureSummary })),
              })),
              `${name}: accessibility`,
            ).toEqual([])
          }
        }
        await visit('/?new=1')
        if (uiServer) {
          await chooseWorkspace(page, uiServer, locale)
          await expect(page.locator('#settings')).toBeVisible()
        } else {
          await expect(page.locator('#settings')).toBeVisible()
          await page.waitForTimeout(1000)
          if (
            await page
              .getByRole('dialog', {
                name: locale === 'en' ? 'Choose a workspace' : '选择工作区',
                exact: true,
              })
              .isVisible()
          ) {
            if (!workspace) throw new Error('Set AGH_UI_WORKSPACE to an isolated workspace for a fresh home')
            await page.locator('#new-session-cwd').fill(workspace)
            await page.locator('#new-session-create').click()
          } else {
            await page.locator('#new').click()
            await page.waitForTimeout(350)
            if (
              await page
                .getByRole('dialog', {
                  name: locale === 'en' ? 'Choose a workspace' : '选择工作区',
                  exact: true,
                })
                .isVisible()
            ) {
              if (!workspace) throw new Error('Set AGH_UI_WORKSPACE for workspace selection')
              await page.locator('#new-session-cwd').fill(workspace)
              await page.locator('#new-session-create').click()
            }
          }
        }
        await screen('home-empty')
        await expect(page.locator('#composer-permission')).toHaveCSS('font-size', '12px')
        await expect(page.locator('#composer-permission')).toHaveCSS('font-weight', '400')
        await expect(page.locator('#composer-workspace')).toHaveCSS('font-size', '12px')
        await expect(page.locator('#new')).toHaveCSS('border-radius', '8px')
        await expect(page.locator('#composer')).toHaveCSS('border-radius', '24px')
        await expect(page.locator('.composer-meta')).toHaveCSS('border-bottom-right-radius', '24px')
        const checkSendButton = async () => {
          const send = page.locator('#send')
          await expect(send).toHaveCSS('width', '40px')
          await expect(send).toHaveCSS('height', '40px')
          await expect(send).toHaveCSS('border-radius', '12px')
        }
        await checkSendButton()
        if (await page.locator('.backend-session-tabs').isVisible()) {
          await expect(page.locator('.backend-session-tabs .ant-tabs-nav-list')).toHaveCSS(
            'border-radius',
            '12px',
          )
          await expect(page.locator('.backend-session-tabs .ant-tabs-tab-active')).toHaveCSS(
            'border-radius',
            '12px',
          )
        }
        await expect(page.getByTestId('goal-bar')).toBeHidden()
        await advanced(page)
        await closeSettings(page, locale)
        await expect(page.getByTestId('composer-agent')).toBeEnabled()
        await expect(page.getByTestId('composer-agent')).toHaveAttribute(
          'aria-label',
          locale === 'en' ? 'More' : '更多',
        )
        await page.locator('#composer-permission').click()
        await screen('agent-options')
        await page.keyboard.press('Escape')
        await page.locator('#settings').click()
        await section(page, 'model')
        await expect(page.locator('#config')).toHaveCSS('border-radius', '24px')
        const railItems = page.locator('#config .settings-rail .settings-nav-item')
        await expect(railItems.first()).toBeVisible()
        for (const item of await railItems.all()) await expect(item).toHaveCSS('border-radius', '8px')
        const defaultModel = page.locator('#settings-primary-default-model')
        const specialized = page.getByTestId('specialized-models-group')
        await expect(defaultModel.locator('.agnes-settings-group')).toHaveCSS('border-radius', '12px')
        await expect(defaultModel.getByRole('combobox')).toHaveCSS('border-radius', '12px')
        await expect(specialized).toHaveCSS('border-radius', '12px')
        const specializedRows = specialized.locator('.agnes-settings-drill')
        await expect(specializedRows.first()).toBeVisible()
        for (const row of await specializedRows.all()) {
          await expect(row).toHaveCSS('border-radius', '8px')
          await expect(row.locator('.agh-icon-tile')).toHaveCSS('border-radius', '12px')
        }
        // Provider choices mount only after opening Add account.
        const welcome = page.locator('.config-accounts-welcome')
        await expect(welcome).toBeVisible()
        await expect(welcome).toHaveCSS('border-radius', '12px')
        await expect(welcome.locator('.config-accounts-demo button')).toHaveCSS('border-radius', '12px')
        await expect(welcome.getByTestId('accounts-add-primary')).toHaveCSS('border-radius', '12px')
        await screen('settings-model')
        await expect(page.locator('#config')).toHaveCSS('width', '700px')
        await expect(page.locator('#config-provider-choices [data-provider]')).toHaveCount(0)
        await welcome.locator('#config-add-account').click()
        const provider = page.locator('#config-provider-choices [data-provider="openai"]')
        await expect(provider).toHaveCSS('border-radius', '8px')
        await expect(provider.locator('.account-provider-badge')).toHaveCSS('border-radius', '12px')
        await provider.click()
        await page.locator('#config-provider-change').click()
        await expect(page.locator('.account-dialog-body[data-page="add"]')).toHaveAttribute(
          'data-account-step',
          'provider',
        )
        await screen('add-account')
        // Adding an account is a settings subpage; its header returns to Models & accounts.
        const back = page.getByTestId('settings-subpage-back')
        await expect(back).toHaveCSS('border-radius', '12px')
        await expect(back).toHaveAccessibleName(
          locale === 'en' ? 'Back to Models & accounts' : '返回到 模型与账号',
        )
        await back.click()
        await expect(back).toBeHidden()
        await expect(welcome).toBeVisible()
        for (const [id, name] of [
          ['skills-tab', 'skills'],
          ['mcp-tab', 'mcp'],
          ['computer-use-management', 'computer-use'],
          ['appearance-settings', 'general'],
        ]) {
          await section(
            page,
            id === 'skills-tab'
              ? 'skills'
              : id === 'mcp-tab'
                ? 'mcp'
                : id === 'computer-use-management'
                  ? 'computer-use'
                  : 'general',
          )
          if (id === 'skills-tab' || id === 'mcp-tab') {
            const tab = page
              .getByRole('tab')
              .filter({ has: page.getByTestId(`plugins-tab-${id === 'skills-tab' ? 'skills' : 'mcp'}`) })
            await expect(tab).toHaveAttribute('aria-selected', 'true')
            await expect(tab).toHaveAttribute('tabindex', '0')
          }
          await screen(`settings-${name}`)
        }
        for (const id of [
          'plugins',
          'providers',
          'search',
          'engines',
          'models',
          'bundles',
          'security',
          'context',
          'examples',
          'history',
          'jobs',
          'schedules',
        ]) {
          if (id === 'jobs') {
            await closeSettings(page, locale)
            await submitTurn('UI quality terminal context')
          }
          await section(page, id)
          await expect(sectionSurface(page, id)).toBeVisible()
          if (id === 'plugins') await expect(page.locator('#install-source')).toBeEnabled({ timeout: 30_000 })
          await screen(`runtime-${id}`)
          if (id === 'bundles' && (await page.getByTestId('session-tool-groups').count())) {
            await page
              .getByTestId('session-tool-groups')
              .first()
              .locator('summary, .agh-disclosure-summary')
              .first()
              .click()
            await screen('session-tool-info')
          }
          if (id === 'examples') {
            // A fresh home offers the general assistant; teaching agents require deliberate installation.
            const cards = page.getByTestId('agents-gallery').locator('[data-application], [data-agent-ref]')
            await expect(page.getByTestId('general-agent')).toBeVisible()
            await expect(cards).toHaveCount(0)
            await section(page, 'discover')
            const installOrCreate = page.getByTestId('plugin-add-more')
            await expect(installOrCreate).toHaveCSS('font-size', '13px')
            await expect(installOrCreate).toHaveCSS('font-weight', '400')
            // Before installation the marketplace does not advertise the teaching examples.
            await expect(
              page.locator('[data-testid="market-card"][data-plugin-id^="@agnes-fde/"]'),
            ).toHaveCount(0)
          }
        }
        await section(page, 'archived')
        await screen('settings-archives')
        await section(page, 'schedules')
        const createSchedule = page.getByTestId('schedules-new')
        await createSchedule.focus()
        await expect(createSchedule).toBeFocused()
        await page.keyboard.press('Enter')
        await expect(page.getByTestId('schedules-title')).toBeVisible()
        await page.getByRole('button', { name: locale === 'en' ? 'Cancel' : '取消', exact: true }).click()
        await expect(page.getByTestId('schedules-title')).toBeHidden()
        await expect(page.getByTestId('home-page-automation')).toBeVisible()
        await expect(
          page.getByRole('tab').filter({ hasText: locale === 'en' ? 'Triggers' : '触发器' }),
        ).toHaveCount(0)
        await section(page, 'plugins')
        await page.getByTestId('plugin-add-more').click()
        await page.getByTestId('plugin-install-source').click()
        await screen('plugin-install')
        await page.locator('#source-cancel').click()
        await closeSettings(page, locale)
        async function submitTurn(input: string) {
          await expect(page.locator('#cancel')).toBeHidden({ timeout: 30_000 })
          const turns = page.locator('.conversation-turn')
          const before = await turns.count()
          await page.locator('#prompt').fill(input)
          await page.locator('#send').click()
          await expect(turns).toHaveCount(before + 1, { timeout: 30_000 })
          await expect(turns.last()).toHaveAttribute('data-status', 'completed', { timeout: 30_000 })
          await expect(page.locator('#prompt')).toBeEnabled()
        }
        await submitTurn('UI quality demo')
        await submitTurn('call ls {"path":"."}')
        await screen('active-session')
        await checkSendButton()
        const calls = [
          // job_list is a deferred tool: the model describes it before it may call it.
          'call tool_describe {"name":"job_list"}',
          'call job_list {}',
          ...(deliverable ? ['call present ' + JSON.stringify({ files: [{ path: deliverable }] })] : []),
          'call ask_user_question ' +
            JSON.stringify({
              questions: [
                {
                  id: 'channel',
                  question: locale === 'en' ? 'Which delivery channel?' : '选择交付渠道',
                  options: locale === 'en' ? ['Web', 'Email'] : ['网页', '邮件'],
                  allowFreeText: true,
                },
              ],
            }),
        ]
        for (const call of calls) {
          await submitTurn(call)
        }
        for (const process of await page.getByTestId('turn-process-toggle').all()) {
          if ((await process.isVisible()) && (await process.getAttribute('aria-expanded')) !== 'true')
            await process.click()
          await expandActivityGroups(
            process.locator('xpath=ancestor::*[@data-testid="conversation-turn"][1]'),
          )
        }
        // A pending question docks above the composer instead of rendering inside the turn.
        const question = page.getByTestId('question-card')
        await expect(question).toBeVisible()
        await expect(question).toContainText(locale === 'en' ? 'Which delivery channel?' : '选择交付渠道')
        await screen('active-session-cards')
        if (deliverable) {
          const files = page.getByTestId('turn-deliverables').filter({ hasText: 'report.md' }).last()
          await expect(files).toBeVisible()
          await expect(files).toHaveAttribute('aria-label', locale === 'en' ? 'Deliverables' : '交付物')
          await files.scrollIntoViewIfNeeded()
          await screen('deliverable-surface')
        }
        await expect(page.getByTestId('background-job-card')).toBeVisible()
        await section(page, 'jobs')
        await expect(page.getByTestId('terminal-panel')).toBeVisible()
        await page.getByTestId('workbench-right-toggle').click()

        await page.locator('#view-trace').click()
        await screen('trace')
        await page.locator('#view-chat').click()
        await visit('/?settings=bundles')
        const diagnostics = page.getByTestId('settings-page-diagnostics')
        const bundles = diagnostics.getByTestId('settings-subpage-bundles')
        await expect(bundles).toBeVisible()
        await expect(page.getByTestId('bundles-panel')).toBeVisible()
        await expect(page.getByTestId('settings-subpage-back')).toBeVisible()
        await expect(page).toHaveURL(/[?&]settings=diagnostics\/bundles(?:[&#]|$)/)
        await expect(page.locator('#new-session')).toBeHidden()
        await screen('deep-link-bundles')
        await page.getByTestId('settings-subpage-back').click()
        await expect(bundles).toBeHidden()
        await expect(diagnostics.getByTestId('settings-drill-bundles')).toBeFocused()
        await expect(page).toHaveURL(/[?&]settings=diagnostics(?:[&#]|$)/)
        await section(page, 'schedules')
        await page.getByTestId('schedules-new').click()
        await page.getByTestId('schedules-title').fill('Synthetic reminder')
        await page.getByTestId('schedules-prompt').fill('Synthetic UI verification')
        await page.getByTestId('schedules-create').click()
        const scheduleActions = page.getByTestId('schedules-actions').first()
        await scheduleActions.click()
        await page.getByTestId('schedules-archive').click()
        const confirm = page.getByTestId('schedules-archive-confirm')
        await confirm.click({ trial: true })
        await screen('schedule-confirm')
        await page.keyboard.press('Escape')
        await expect(confirm).toBeHidden()
        await expect(page.getByTestId('home-page-automation')).toBeVisible()
        await expect(scheduleActions).toBeFocused()
        await scheduleActions.click()
        await page.getByTestId('schedules-archive').click()
        await expect(confirm).toBeVisible()
        // Navigating away destroys the moved page's detail lifetime without reopening a modal.
        await visit('/?page=agents')
        await expect(confirm).toBeHidden()
        await expect(page.getByTestId('home-page-agents')).toBeVisible()
        await expect(page.locator('#config')).toBeHidden()
      })
    }
