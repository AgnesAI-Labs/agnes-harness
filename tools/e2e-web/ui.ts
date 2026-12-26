import { mkdir, realpath } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { NodeClient } from '@agnes/sdk'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect } from './fixtures.js'
import { accessible, settled, translated } from './quality.js'
import type { Runtime } from './runtime.js'
import { prompt } from './sdk.js'

/** Select the interactive tab, whose localized label may span several lines on a phone. */
export function pluginTab(page: Page, name: 'permissions' | 'versions' | 'config' | 'details' | 'docs') {
  return page.getByRole('tab').filter({ has: page.getByTestId(`plugin-${name}-tab`) })
}

/** Use the visible select control, including the shared select's custom popup. */
export async function selectValue(page: Page, id: string, value: string) {
  const native = page.locator(`[id="${id}"]`).or(page.getByTestId(id))
  await expect(native).toBeAttached()
  if (await native.isVisible()) await native.selectOption(value)
  else {
    const label = await native
      .locator('option')
      .evaluateAll(
        (options, selected) =>
          options.find((option) => (option as HTMLOptionElement).value === selected)?.textContent?.trim(),
        value,
      )
    if (!label) throw new Error(`Select ${id} does not offer ${value}`)
    const controlId = await native.getAttribute('id')
    if (!controlId) throw new Error(`Custom select ${id} has no control id`)
    const option = page.getByRole('option', { name: label, exact: true })
    // A panel that reads again, as when its save permission arrives late, disables the control for
    // that long and so closes an open list. Open it again then, as a person would.
    await expect(async () => {
      if (!(await option.isVisible()))
        await page.locator(`[id="${controlId}-trigger"]`).click({ timeout: 5_000 })
      await option.click({ timeout: 2_000 })
    }).toPass({ timeout: 30_000 })
  }
  await expect(native).toHaveValue(value)
}

export async function preferences(page: Page, locale = 'en', theme = 'light') {
  await page.addInitScript(
    ({ locale, theme }) => {
      if (location.protocol !== 'http:' || window !== window.top) return
      localStorage.setItem('agnes-locale', locale)
      localStorage.setItem('agnes-theme', theme)
    },
    { locale, theme },
  )
}

async function settingsVisible(page: Page) {
  return (
    (await page.locator('#config[open]').isVisible()) ||
    (await page.locator('#config-form').isVisible()) ||
    (await page.getByTestId('settings-navigation').isVisible()) ||
    (await page.getByTestId('settings-back').isVisible()) ||
    (await page.locator('[data-testid="settings-subpage-header"]:visible').count()) > 0
  )
}

async function settingsRoot(page: Page) {
  // Nested SettingsDrill content is portaled outside the hidden root form.
  const subpage = page.locator('[data-testid="settings-subpage-header"]:visible')
  // A real open dialog can precede its lazy navigation or deep-linked drill content.
  await expect
    .poll(
      async () =>
        (await page.getByTestId('settings-navigation').isVisible()) ||
        (await page.getByTestId('settings-back').isVisible()) ||
        (await subpage.count()) > 0,
    )
    .toBe(true)
  if (await subpage.count()) {
    await subpage.getByRole('button').first().click()
    await expect(subpage).toHaveCount(0)
  }
  const back = page.getByTestId('settings-back')
  if (await back.isVisible()) await back.click()
  await expect(page.getByTestId('settings-navigation')).toBeVisible()
}

export async function settings(page: Page, locale = 'en') {
  if (!(await settingsVisible(page))) {
    await sidebar(page)
    await page.getByRole('button', { name: locale === 'en' ? 'Settings' : '设置', exact: true }).click()
  }
  await expect.poll(() => settingsVisible(page)).toBe(true)
  await settingsRoot(page)
}

/** Open a disclosure through its rendered control, including the React disclosure used by v3. */
export async function expand(root: import('@playwright/test').Locator) {
  await expect(root).toBeVisible()
  if (await root.evaluate((node) => node.matches('button[data-settings-drill]'))) {
    if ((await root.getAttribute('aria-expanded')) !== 'true') await root.click()
    await expect(root).toHaveAttribute('aria-expanded', 'true')
    return
  }
  const toggle = root
    .locator(
      ':scope > summary, :scope > .agh-disclosure-summary, :scope > button.agnes-settings-drill[aria-expanded]',
    )
    .first()
  const native = (await root.evaluate((node) => node.tagName)) === 'DETAILS'
  if (!native && (await toggle.count()) === 0) return
  const open = native
    ? (await root.getAttribute('open')) !== null
    : (await root.getAttribute('data-open')) === 'true' ||
      (await toggle.getAttribute('aria-expanded')) === 'true'
  if (!open) await toggle.click()
  if (native) await expect(root).toHaveAttribute('open', '')
  else await expect(toggle).toHaveAttribute('aria-expanded', 'true')
}

/** Consecutive activity steps have their own disclosure inside the turn process. */
export async function expandActivityGroups(turn: import('@playwright/test').Locator) {
  await expect(async () => {
    const process = turn.getByTestId('turn-process-toggle')
    if (
      (await process.count()) > 0 &&
      (await process.isVisible()) &&
      (await process.evaluate((node) => node.parentElement?.getAttribute('data-open') !== 'true'))
    )
      await process.click({ timeout: 2_000 })
    for (const group of await turn.getByTestId('turn-activity-toggle').all()) {
      if ((await group.isVisible()) && (await group.getAttribute('aria-expanded')) !== 'true') {
        await group.click({ timeout: 2_000 })
        await expect(group).toHaveAttribute('aria-expanded', 'true', { timeout: 2_000 })
      }
    }
  }).toPass({ timeout: 15_000 })
}

export async function sidebar(page: Page) {
  const toggle = page.locator('#sidebar-toggle')
  const drawer = await page
    .locator('#app-root > .sidebar')
    .evaluate((node) => getComputedStyle(node).position === 'fixed')
  // Wait for the shell to catch up after a resize. Closing navigation can still be visible.
  await expect(page.locator('body')).toHaveAttribute('data-sidebar-layout', drawer ? 'drawer' : 'docked')
  if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  if (drawer) await expect(page.locator('#sidebar-backdrop')).toBeVisible()
  await expect(page.locator('#settings')).toBeVisible()
}

/** The view menu owns both the grouping and the archived filter; its items carry stable test ids. */
export async function chooseView(page: Page, filter: 'active' | 'all' | 'archived') {
  await sidebar(page)
  const view = page.locator('#session-view')
  await page.locator('.workspace-heading-row, .sidebar-section-heading').filter({ has: view }).hover()
  await view.click()
  await page.getByTestId(`session-view-filter-${filter}`).click()
  await expect(page.locator('#session-view')).toHaveAttribute('aria-expanded', 'false')
}

export async function homePage(page: Page, id: string, tab?: string) {
  if (await settingsVisible(page)) await dismissSettings(page)
  const dock = page.getByTestId('workbench-right-toggle')
  if ((await dock.isVisible()) && (await dock.getAttribute('aria-expanded')) === 'true')
    await dismissWorkbench(page)
  await sidebar(page)
  await page.getByTestId(`home-entry-${id}`).click()
  await expect(page.getByTestId(`home-page-${id}`)).toBeVisible()
  // The page reopens where it was left; a pushed page (a candidate review) shows once its read
  // returns. Settle before deciding whether there is a level to go back from.
  await settled(page)
  const back = page.getByTestId('push-back')
  for (let level = 0; level < 8 && (await back.isVisible()); level++) {
    const previous = page.url()
    await back.click()
    // Push navigation traverses history; await its route before choosing the next visible action.
    await expect
      .poll(async () => page.url() !== previous || !(await back.isVisible()) || (await settingsVisible(page)))
      .toBe(true)
    await settled(page)
    if (await settingsVisible(page)) await dismissSettings(page)
  }
  await expect(back).toBeHidden()
  if (tab) {
    if (id === 'plugins') {
      const button = page.getByRole('tab').filter({ has: page.getByTestId(`plugins-tab-${tab}`) })
      await button.click()
      await expect(button).toHaveAttribute('aria-selected', 'true')
      await expect(page.locator(`.plugins-page-panel[data-plugin-tab="${tab}"]`)).toBeVisible()
    } else if (id === 'automation' && tab === 'schedules')
      await expect(page.getByTestId('schedules-page')).toBeVisible()
    else throw new Error(`Unsupported home tab: ${id}/${tab}`)
  }
}

export async function installPluginFromSource(page: Page) {
  // The toolbar confirms the active list has rendered. The menu item reflects install readiness
  // even when cached rows remain visible during an inventory refresh.
  await expect(page.getByTestId('plugin-toolbar').filter({ visible: true })).toBeVisible()
  const install = page.getByTestId('plugin-install-source')
  const dialog = page.locator('#source-dialog[open]')
  // A refresh that starts under the click refuses it and leaves the dialog closed: choose again.
  await expect(async () => {
    if (!(await dialog.isVisible())) {
      if (!(await install.isVisible())) await page.getByTestId('plugin-add-more').click({ timeout: 2_000 })
      await install.click({ timeout: 2_000 })
    }
    await expect(dialog).toBeVisible({ timeout: 2_000 })
  }).toPass({ timeout: 60_000 })
}

export async function addExternalTool(page: Page, type: 'service' | 'preset' = 'service') {
  await page.getByTestId('mcp-actions').click()
  await page.getByTestId(type === 'preset' ? 'mcp-add-preset-action' : 'mcp-add-service-action').click()
}

/** Open a recorded Demo conversation without coupling its browser test to onboarding controls. */
export async function openDemoSession(page: Page, runtime: Runtime, message: string) {
  await preferences(page)
  const client = await runtime.connect()
  const session = await client.session.new({ cwd: runtime.workspace, permission: 'full-access' })
  await session.attach()
  await prompt(session, message)
  await page.goto(`${runtime.url}/?session=${encodeURIComponent(session.id)}`)
  await expect(page.getByTestId('conversation-turn').last()).toContainText(message)
  return { client, id: session.id }
}

export async function scheduledTaskForSession(page: Page) {
  await page.getByTestId('schedules-new').click()
  await expand(page.getByTestId('schedules-advanced'))
  await page.getByTestId('schedules-target-session').click()
}

export async function backgroundJobs(page: Page) {
  await page.getByTestId('settings-nav-diagnostics').click()
  await page.getByTestId('diagnostics-open-jobs').click()
}

export async function advanced(page: Page) {
  if (!(await page.locator('#config-form').isVisible()))
    await settings(page, (await page.locator('html').getAttribute('lang')) ?? 'en')
  const back = page.getByTestId('settings-back')
  if (await back.isVisible()) await back.click()
  await expect(page.getByTestId('settings-nav-diagnostics')).toBeVisible()
}

/** The visible owner after information architecture moves a settings destination. */
export function sectionSurface(page: Page, id: string) {
  const homes: Record<string, string> = {
    plugins: 'plugins',
    discover: 'plugins',
    skills: 'plugins',
    mcp: 'plugins',
    examples: 'agents',
    schedules: 'automation',
    triggers: 'automation',
    search: 'plugins-search',
    engines: 'plugins-subagents',
    'computer-use': 'plugins-computer-use',
  }
  if (homes[id]) return page.getByTestId(`home-page-${homes[id]}`)
  if (id === 'memory') return page.getByTestId('personalization-memory')
  if (id === 'model') return page.locator('#config-accounts')
  if (id === 'general') return page.locator('#appearance-settings-pane')
  if (id === 'history') return page.getByTestId('session-search')
  if (id === 'archived') return page.locator('#sessions')
  if (id === 'jobs') return page.getByTestId('terminal-panel')
  const canonical = ['system-prompt', 'context'].includes(id)
    ? 'models'
    : id === 'providers' || id === 'bundles' || id === 'background-jobs'
      ? 'diagnostics'
      : id === 'credentials'
        ? 'security'
        : id
  return page.getByTestId(`settings-page-${canonical}`)
}

export async function section(page: Page, id: string) {
  if (await page.getByTestId('session-search').isVisible()) await page.keyboard.press('Escape')
  if (id === 'memory') {
    if (!(await page.locator('#config-form').isVisible()))
      await settings(page, (await page.locator('html').getAttribute('lang')) ?? 'en')
    const back = page.getByTestId('settings-back')
    if (await back.isVisible()) await back.click()
    await page.getByTestId('settings-nav-general').click()
    await page.getByTestId('personalization-memory').scrollIntoViewIfNeeded()
    await expect(page.getByTestId('memory-panel')).toBeVisible()
    return
  }
  const dock = page.getByTestId('workbench-right-toggle')
  if (
    id !== 'jobs' &&
    !(await page.locator('#config-form').isVisible()) &&
    (await dock.isVisible()) &&
    (await dock.getAttribute('aria-expanded')) === 'true'
  )
    await dismissWorkbench(page)
  if (id === 'jobs' && new URL(page.url()).pathname !== '/admin/plugins') {
    await closeSettings(page, (await page.locator('html').getAttribute('lang')) ?? 'en')
    await workbenchTab(page, 'terminal')
    return
  }
  const moved: Record<string, [string, string?]> = {
    plugins: ['plugins'],
    discover: ['plugins', 'market'],
    examples: ['agents'],
    skills: ['plugins', 'skills'],
    mcp: ['plugins', 'mcp'],
    feedback: ['plugins', 'review'],
    review: ['plugins', 'review'],
    search: ['plugins', 'plugins.search'],
    engines: ['plugins', 'plugins.subagents'],
    'computer-use': ['plugins', 'plugins.computer-use'],
    schedules: ['automation', 'schedules'],
    triggers: ['automation', 'triggers'],
  }
  const target = moved[id]
  if (target) {
    const [entry, tab] = target
    await homePage(page, entry, tab?.startsWith('plugins.') ? undefined : tab)
    if (tab?.startsWith('plugins.')) {
      const capability = tab.slice(8)
      const labels: Record<string, RegExp> = {
        search: /^(Web browsing|Web search|网页浏览|网页搜索)/,
        subagents: /^(Subagents|子智能体|子代理)/,
        'computer-use': /^(Computer use|电脑操控|电脑操作)/,
      }
      await page
        .locator(`[data-testid="plugin-capability-row"][data-capability="${capability}"]`)
        .getByRole('button', { name: labels[capability]! })
        .click()
      await expect(page.getByTestId(`home-page-plugins-${tab.slice(8)}`)).toBeVisible()
    }
    if (id === 'feedback')
      await page
        .getByTestId('review-view')
        .getByRole('radio', { name: /^(Feedback|反馈记录)$/ })
        .check()
    // The Skills tab opens on the market; local skill management lives under Installed.
    if (id === 'skills') await page.getByTestId('skills-segment-installed').click()
    return
  }
  if (id === 'history' || id === 'archived') {
    if (await settingsVisible(page)) await dismissSettings(page)
    if (id === 'history') await page.keyboard.press('Meta+k')
    else {
      if (!(await page.getByTestId('session-inventory').isVisible())) await chooseView(page, 'archived')
      await expect(page.getByTestId('session-inventory')).toBeVisible()
    }
    return
  }
  if (!(await page.locator('#config-form').isVisible()))
    await settings(page, (await page.locator('html').getAttribute('lang')) ?? 'en')
  const back = page.getByTestId('settings-back')
  if (await back.isVisible()) await back.click()
  const canonical = ['system-prompt', 'context'].includes(id)
    ? 'models'
    : id === 'providers' || id === 'bundles' || id === 'background-jobs'
      ? 'diagnostics'
      : id === 'credentials'
        ? 'security'
        : id
  if (canonical === 'diagnostics') await advanced(page)
  await page.getByTestId(`settings-nav-${canonical}`).click()
  if (id === 'background-jobs') await page.getByTestId('diagnostics-open-jobs').click()
  if (id === 'models') await expect(page.locator('#settings-subsection-models')).toBeVisible()
  else if (id === 'bundles') await expand(page.getByTestId('settings-drill-bundles'))
  else if (id === 'system-prompt') await expand(page.getByTestId('settings-drill-system-prompt'))
  else if (id === 'context') await expect(page.locator('#settings-subsection-context')).toBeVisible()
  if (id === 'providers') {
    await expand(page.getByTestId('plugin-diagnostics'))
    await expand(page.getByTestId('settings-subsection-provider-types'))
  }
}

/** A narrow dock covers the header; close it through its own visible action. */
async function dismissWorkbench(page: Page) {
  const dock = page.locator('#workbench-right')
  if (await dock.isVisible()) {
    await dock.getByRole('button', { name: /^(Close this dock|关闭此停靠面板)$/ }).click()
    await expect(dock).toBeHidden()
  }
}

/** The session composer command opens the Goal popover. */
export async function openGoal(page: Page) {
  // The first Enter completes the slash suggestion; the second submits that command.
  const input = page.locator('#prompt')
  // A dock that has just opened moves the focus to its tab a frame later. That closes the list, which
  // stays closed until the text box is used again.
  await expect(async () => {
    await input.fill('/goal')
    await expect(input).toHaveAttribute('role', 'combobox', { timeout: 2_000 })
  }).toPass()
  await input.press('Enter')
  await expect(input).toHaveValue('/goal ')
  await input.press('Enter')
  await expect(page.getByTestId('goal-objective')).toBeVisible()
}

/**
 * Open a shared menu and wait until antd has placed it under its trigger. A menu opened while the
 * view still moves (a fading view, a finishing turn) follows its trigger, and a scroll that
 * carries the trigger away rightly dismisses it; the popup also mounts off-screen and is aligned
 * a frame later. Open it on the settled view and use its items once they are in place.
 */
export async function openMenu(page: Page, trigger: Locator, item: Locator) {
  await settled(page)
  await trigger.click()
  await expect(item).toBeInViewport()
  await settled(page)
}

async function traceMenu(page: Page) {
  await openMenu(page, page.getByTestId('trace-toolbar-more'), page.getByTestId('trace-timeline-sequence'))
}

/** Choose the record-order timeline through the trace's actual menu. */
export async function chooseTraceSequence(page: Page) {
  await traceMenu(page)
  await page.getByTestId('trace-timeline-sequence').click()
  await expect(page.getByTestId('trace-toolbar-more')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByTestId('trace-timeline-sequence')).toBeHidden()
}

/** Select the stable record-order view through the trace's actual menu and confirm it. */
export async function traceSequence(page: Page) {
  await chooseTraceSequence(page)
  await traceMenu(page)
  await expect(page.getByTestId('trace-timeline-sequence')).toHaveText(/^✓ /)
  // Close it as a person would here: choose the checked view again.
  await page.getByTestId('trace-timeline-sequence').click()
  await expect(page.getByTestId('trace-toolbar-more')).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByTestId('trace-timeline-sequence')).toBeHidden()
}

/** Open a dock panel through its tab or the real overflow menu when the strip folds it. */
export async function workbenchTab(
  page: Page,
  id: 'files' | 'terminal' | 'goal' | 'changed-files' | 'browser',
) {
  const toggle = page.getByTestId('workbench-right-toggle')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  const tab = page.getByTestId(`workbench-tab-${id}`)
  await expect(tab).toBeAttached()
  await expect(page.locator('#workbench-right')).toBeVisible()
  await settled(page)
  // The dock commits on a frame; its ResizeObserver can fold a tab on the next layout.
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  if (await tab.isVisible()) await tab.click()
  else {
    const zh = (await page.locator('html').getAttribute('lang')) === 'zh-CN'
    const titles = {
      files: ['Files', '文件'],
      terminal: ['Terminal', '终端'],
      goal: ['Goal', '目标'],
      'changed-files': ['Changes', '更改'],
      browser: ['Browser', '浏览器'],
    } as const
    await page
      .locator('#workbench-right .workbench-dock-heading')
      .getByRole('button', { name: zh ? '更多' : 'More', exact: true })
      .click()
    await page.getByRole('menuitem', { name: titles[id][zh ? 1 : 0], exact: true }).click()
  }
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

async function dismissSettings(page: Page) {
  await settingsRoot(page)
  await page.locator('#config-close').click()
  await expect.poll(() => settingsVisible(page)).toBe(false)
}

export async function closeSettings(page: Page, _locale = 'en') {
  if (await page.getByTestId('session-search').isVisible()) {
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('session-search')).toBeHidden()
  }
  if (await settingsVisible(page)) await dismissSettings(page)
  if (await page.locator('#home-page').isVisible()) {
    await sidebar(page)
    const id = new URL(page.url()).searchParams.get('session')
    if (id) {
      if (await page.getByTestId('session-inventory').isVisible()) {
        await chooseView(page, 'active')
        await expect(page.getByTestId('session-inventory')).toBeHidden()
      }
      await page.locator(`.session[data-session="${id}"]`).click()
    } else await page.locator('#new').click()
    await expect(page.locator('#home-page')).toBeHidden()
  }
}

// Both dialogs are called 选择工作区 in Chinese. The full dialog owns the path form.
export function workspaceDialog(page: Page, locale = 'en') {
  return page
    .getByRole('dialog', { name: locale === 'en' ? 'Choose a workspace' : '选择工作区', exact: true })
    .filter({ has: page.locator('#new-session-form') })
}

export function workspacePicker(page: Page, locale = 'en') {
  return page
    .getByRole('dialog', { name: locale === 'en' ? 'Select workspace' : '选择工作区', exact: true })
    .filter({
      has: page.getByRole('searchbox', {
        name: locale === 'en' ? 'Search projects' : '搜索项目',
        exact: true,
      }),
    })
}

export function newProject(page: Page, locale = 'en') {
  return workspacePicker(page, locale).getByRole('button', {
    name: locale === 'en' ? 'New project' : '新建项目',
    exact: true,
  })
}

export async function expectWorkspacePath(page: Page, path: string) {
  const chip = page.locator('#composer-workspace')
  await expect(chip).toBeEnabled()
  await chip.hover()
  const hint = page.getByRole('tooltip')
  await expect(hint).toHaveText(path)
  await page.mouse.move(0, 0)
  await expect(hint).toBeHidden()
}

export async function registerSameNameWorkspace(client: NodeClient, workspace: string) {
  const originalPath = await realpath(workspace)
  const alternatePath = join(dirname(workspace), 'alternate-root', basename(workspace))
  await mkdir(alternatePath, { recursive: true })
  const { workspace: alternate } = await client.workspace.add(alternatePath)
  const original = (await client.workspace.list()).items.find((item) => item.path === originalPath)
  if (!original?.workspaceId || !alternate.workspaceId) throw new Error('Expected two registered workspaces')
  expect(alternate.name).toBe(original.name)
  return {
    original: { ...original, workspaceId: original.workspaceId },
    alternate: { ...alternate, workspaceId: alternate.workspaceId },
  }
}

export async function chooseOtherSameNameWorkspace(
  page: Page,
  { original, alternate }: Awaited<ReturnType<typeof registerSameNameWorkspace>>,
) {
  const picker = workspacePicker(page)
  await page.locator('#composer-workspace').click()
  await expect(picker.getByRole('searchbox')).toBeFocused()
  const current = await picker.locator('button[aria-current="true"]').first().getAttribute('title')
  const [selected, sameName] = current === alternate.path ? [original, alternate] : [alternate, original]
  await expect(picker.getByTitle(sameName.path, { exact: true })).toBeVisible()
  await picker.getByTitle(selected.path, { exact: true }).click()
  await expect(picker).toBeHidden()
  await expectWorkspacePath(page, selected.path)
  return selected
}

export async function chooseWorkspace(page: Page, runtime: Pick<Runtime, 'workspace'>, locale = 'en') {
  const workspacePath = await realpath(runtime.workspace)
  const skip = page.getByTestId('first-run-skip')
  const workspace = workspaceDialog(page, locale)
  const picker = workspacePicker(page, locale)
  const chip = page.locator('#composer-workspace')
  const label = chip.locator('[data-workspace-label]')
  let choosingFromPicker = false
  // Diagnostics can finish after the workspace chip is ready and open the first-run overlay.
  await page.addLocatorHandler(
    skip,
    async () => {
      await skip.click()
      await expect(skip).toBeHidden()
      // Closing onboarding also closes popovers; resume an interrupted workspace choice.
      if (choosingFromPicker && !(await workspace.isVisible()) && !(await picker.isVisible()))
        await chip.click()
    },
    { times: 1 },
  )
  try {
    await expect
      .poll(async () => (await skip.isVisible()) || (await workspace.isVisible()) || (await chip.isVisible()))
      .toBe(true)
    // Skipping setup can select the workspace while the chip is becoming enabled.
    if (!(await workspace.isVisible())) await expect(chip).toBeEnabled({ timeout: 30_000 })
    if (!(await workspace.isVisible())) {
      choosingFromPicker = true
      await chip.click()
      await expect(picker).toBeVisible()
      const existing = picker.getByTitle(workspacePath, { exact: true })
      if (await existing.count()) {
        if ((await existing.getAttribute('aria-current')) === 'true') {
          await picker.getByRole('searchbox').press('Escape')
          await expect(chip).toBeFocused()
        } else await existing.click()
      } else {
        await newProject(page, locale).click()
        await expect(workspace).toBeVisible()
      }
      choosingFromPicker = false
      await expect(picker).toBeHidden()
    }
    if (await workspace.isVisible()) {
      await workspace.locator('#new-session-cwd').fill(workspacePath)
      await workspace.getByRole('button', { name: locale === 'en' ? 'Use' : '使用', exact: true }).click()
    }
    await expect(workspace).toBeHidden()
    await expect(label).toHaveText(basename(workspacePath))
    const names = page.locator('.workspace-heading .workspace-name')
    await expect(names.filter({ hasText: /^w$/ })).toHaveCount(1)
    expect((await names.allTextContents()).every((name) => name.trim().length > 0)).toBe(true)
  } finally {
    await page.removeLocatorHandler(skip)
  }
}

export async function fresh(page: Page, locale = 'en') {
  await page
    .getByRole('button', { name: locale === 'en' ? 'New conversation' : '新对话', exact: true })
    .click()
  await fullAccess(page, locale)
}

export async function fullAccess(page: Page, locale = 'en') {
  const permission = page.locator('#composer-permission')
  await expect(permission).toBeEnabled()
  const option = page.getByRole('option', { name: locale === 'en' ? /^Full access\b/ : /^完全访问/ })
  // Session controls can refresh right after opening a new conversation and close a just-opened popover;
  // ensure the option is open, finish finite entry motion, and click cleanly.
  await expect(async () => {
    if (!(await option.isVisible())) await permission.click()
    await expect(option).toBeVisible({ timeout: 2_000 })
    await option.evaluate(async (element) => {
      const motions: Animation[] = []
      for (let node: Element | null = element; node; node = node.parentElement)
        for (const motion of node.getAnimations())
          if (motion.playState === 'running' && motion.effect?.getComputedTiming().endTime !== Infinity)
            motions.push(motion)
      await Promise.all(motions.map((motion) => motion.finished.catch(() => undefined)))
    })
    await option.click({ timeout: 2_000 })
  }).toPass({ timeout: 15_000 })
  await expect(permission).toContainText(locale === 'en' ? 'Full access' : '完全访问')
  await expect(page.locator('#permission-picker-popover')).toBeHidden()
  await page
    .getByRole('textbox', { name: locale === 'en' ? 'Task content' : '任务内容', exact: true })
    .click()
  await expect(
    page.getByRole('option', { name: locale === 'en' ? /^Full access\b/ : /^完全访问/ }),
  ).toBeHidden()
  await expect(permission).toHaveAttribute('aria-expanded', 'false')
}

export async function send(page: Page, input: string) {
  // This helper submits a new turn; busy input intentionally queues guidance instead.
  await expect(page.locator('#composer')).toHaveAttribute('data-busy', 'false')
  const turns = page.getByTestId('conversation-turn')
  const before = await turns.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-turn-id')))
  const locale = await page.locator('html').getAttribute('lang')
  const composer = page.getByRole('textbox', {
    name: locale === 'zh-CN' ? '任务内容' : 'Task content',
    exact: true,
  })
  await expect(composer).toBeEnabled()
  await composer.fill(input)
  await expect(page.locator('#send')).toBeEnabled()
  await composer.press('Enter')
  // Child receipts can add a system turn while the prompt is being submitted. Follow
  // the new user input, rather than treating the next turn count as its identity.
  const submitted = turns.filter({
    has: page.locator('.turn-user [data-node-kind="user"]').filter({ hasText: input.trim() }),
  })
  const ids = () =>
    submitted.evaluateAll(
      (nodes, previous) =>
        nodes.map((node) => node.getAttribute('data-turn-id')).filter((id) => id && !previous.includes(id)),
      before,
    )
  await expect.poll(ids).toHaveLength(1)
  const [id] = await ids()
  if (!id) throw new Error('New conversation turn is missing its identity')
  const submittedTurn = turns.and(page.locator(`[data-turn-id=${JSON.stringify(id)}]`))
  await expect(submittedTurn.locator('[data-node-kind="user"]')).toContainText(input.trim())
  return submittedTurn
}

export async function turn(page: Page, input: string) {
  const current = await send(page, input)
  await expect(current).toHaveAttribute('data-status', 'completed', { timeout: 25_000 })
  const locale = await page.locator('html').getAttribute('lang')
  await expect(
    page.getByRole('button', { name: locale === 'zh-CN' ? '取消当前轮' : 'Cancel turn', exact: true }),
  ).toHaveCount(0)
  return current
}
/** Open the runtime in a new conversation of its workspace, past the guide of a home without accounts. */
export async function openWorkspace(page: Page, runtime: Runtime) {
  const config = await (await runtime.connect()).config.get()
  await preferences(page)
  await page.goto(runtime.url)
  // Fresh homes initialize diagnostics before showing setup; the underlying composer is already visible.
  if (config.accounts?.length === 0 || (config.accounts === undefined && !config.configured)) {
    const guide = page.getByTestId('first-run-guide')
    await expect(guide).toBeVisible()
    await page.getByTestId('first-run-skip').click()
    await expect(guide).toBeHidden()
  }
  await chooseWorkspace(page, runtime)
  await fresh(page)
}

/** Start in the runtime's workspace, defaulting the preferences only for a new browser context. */
export async function openWorkbench(page: Page, runtime: Runtime) {
  await page.addInitScript(() => {
    if (location.protocol !== 'http:') return
    if (!localStorage.getItem('agnes-locale')) localStorage.setItem('agnes-locale', 'en')
    if (!localStorage.getItem('agnes-theme')) localStorage.setItem('agnes-theme', 'light')
  })
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime)
  await fresh(page)
}

export async function checkHomeLayouts(page: Page, info: TestInfo, locale: string) {
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 })
    for (const id of ['agents', 'plugins', 'automation']) {
      await homePage(page, id)
      await translated(page)
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        `${id}/${width}`,
      ).toBe(true)
      await accessible(page, info, `${id}-${width}`)
    }
    for (const tab of ['skills', 'mcp', 'review', 'market']) {
      await homePage(page, 'plugins', tab)
      await translated(page)
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        `${tab}/${width}`,
      ).toBe(true)
      await accessible(page, info, `${tab}-${width}`)
    }
    for (const capability of ['search', 'computer-use', 'subagents']) {
      await homePage(page, 'plugins')
      const label = {
        search: /^(Web browsing|Web search|网页浏览)/,
        'computer-use': /^(Computer use|电脑操控)/,
        subagents: /^(Subagents|子智能体)/,
      }[capability]!
      await page
        .locator(`[data-testid="plugin-capability-row"][data-capability="${capability}"]`)
        .getByRole('button', { name: label })
        .click()
      await expect(page.getByTestId(`home-page-plugins-${capability}`)).toBeVisible()
      await translated(page)
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        `${capability}/${width}`,
      ).toBe(true)
      await accessible(page, info, `${capability}-${width}`)
    }
    await sidebar(page)
    await settings(page, locale)
    for (const id of ['general', 'model', 'security', 'application']) {
      await section(page, id)
      await translated(page)
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        `${id}/${width}`,
      ).toBe(true)
      await accessible(page, info, `${id}-${width}`)
    }
    await closeSettings(page, locale)
  }
}
