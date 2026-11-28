import { expect, test } from './fixtures.js'
import { expand, homePage, preferences, section, settings } from './ui.js'

const RESPONSIVE_VIEWPORTS = [
  { width: 1440, height: 900, desktop: true },
  { width: 1100, height: 820, desktop: true },
  { width: 1080, height: 800, desktop: true },
  { width: 960, height: 760, desktop: true },
  { width: 720, height: 800, desktop: false },
  { width: 390, height: 844, desktop: false },
] as const

const PLUGIN_TABS = ['plugins', 'market', 'skills', 'mcp', 'channels', 'review'] as const

function alphaOf(color: string): number {
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/i.exec(color.trim())
  if (rgba) return Number(rgba[1])
  if (/^rgb\(/i.test(color.trim())) return 1
  return 0
}

test('V3.1 Apple polish: real-session single highlight, 720 drawer scrim, 6-viewport 0px overflow, opaque scrolled headers, and unified forms', async ({
  page,
  runtime,
}) => {
  const client = await runtime.connect()
  const createdSession = await client.session.new({ cwd: runtime.workspace })

  await page.addInitScript(() => {
    let cls = 0
    ;(window as unknown as { __aghCls?: () => number; __aghResetCls?: () => void }).__aghCls = () => cls
    ;(window as unknown as { __aghResetCls?: () => void }).__aghResetCls = () => {
      cls = 0
    }
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as Array<{ hadRecentInput?: boolean; value?: number }>) {
          if (!entry.hadRecentInput && typeof entry.value === 'number') cls += entry.value
        }
      })
      observer.observe({ type: 'layout-shift', buffered: true })
    } catch {
      // Layout-shift API unavailable in non-Chromium engines.
    }
  })

  await page.setViewportSize({ width: 1440, height: 900 })
  await preferences(page, 'zh-CN', 'light')
  const skipFirstRun = page.getByTestId('first-run-skip')
  await page.addLocatorHandler(skipFirstRun, async () => {
    await skipFirstRun.click()
    await expect(skipFirstRun).toBeHidden()
  })
  await page.goto(`${runtime.url}/?session=${encodeURIComponent(createdSession.id)}`)

  // Assertion 1a: With a real session active on chat, the session row is highlighted; switching to Plugins clears session highlight so ONLY Plugins is active.
  await expect(page.locator('.session-row[data-active="true"]')).toHaveCount(1)
  await homePage(page, 'plugins')
  const sidebarStyles = await page.evaluate(() => {
    const newBtn = document.getElementById('new')
    const searchBtn = document.getElementById('session-search')
    const activeEntry = document.querySelector<HTMLElement>('.home-entry[aria-current="page"]')
    const activeSessions = [...document.querySelectorAll<HTMLElement>('.session-row[data-active="true"]')]
    const allSessions = [...document.querySelectorAll<HTMLElement>('.session-row')]
    const bg = (el: Element | null) => (el ? getComputedStyle(el).backgroundColor : null)
    const shadow = (el: Element | null) => (el ? getComputedStyle(el).boxShadow : null)
    return {
      newBg: bg(newBtn),
      newShadow: shadow(newBtn),
      searchBg: bg(searchBtn),
      searchShadow: shadow(searchBtn),
      activeEntryId: activeEntry?.dataset.testid ?? null,
      activeEntryBg: bg(activeEntry),
      activeSessionCount: activeSessions.length,
      sessionRowCount: allSessions.length,
      sessionBgs: allSessions.map((node) => bg(node)),
    }
  })
  expect(sidebarStyles.newBg).toBe('rgba(0, 0, 0, 0)')
  expect(sidebarStyles.newShadow).toBe('none')
  expect(sidebarStyles.searchBg).toBe('rgba(0, 0, 0, 0)')
  expect(sidebarStyles.searchShadow).toBe('none')
  expect(sidebarStyles.activeEntryId).toBe('home-entry-plugins')
  expect(sidebarStyles.activeEntryBg).not.toBe('rgba(0, 0, 0, 0)')
  expect(sidebarStyles.activeSessionCount).toBe(0)
  expect(sidebarStyles.sessionRowCount).toBeGreaterThanOrEqual(1)
  for (const bg of sidebarStyles.sessionBgs) expect(bg).toBe('rgba(0, 0, 0, 0)')

  // Assertion 1b: 720px narrow drawer shows dark backdrop scrim when open and hides #sidebar-close when closed.
  await page.setViewportSize({ width: 720, height: 800 })
  await expect(page.locator('#sidebar-close')).toBeHidden()
  await page.locator('#sidebar-toggle').click()
  const drawerBackdrop = await page.evaluate(() => {
    const backdrop = document.querySelector<HTMLElement>('.sidebar-backdrop')
    if (!backdrop) return null
    const style = getComputedStyle(backdrop)
    const rect = backdrop.getBoundingClientRect()
    return { display: style.display, bg: style.backgroundColor, width: rect.width, height: rect.height }
  })
  expect(drawerBackdrop).not.toBeNull()
  expect(drawerBackdrop!.display).not.toBe('none')
  expect(drawerBackdrop!.bg).not.toBe('rgba(0, 0, 0, 0)')
  expect(drawerBackdrop!.width).toBeGreaterThanOrEqual(700)
  await page.locator('#sidebar-close').click()
  await expect(page.locator('#sidebar-close')).toBeHidden()

  // Assertion 2: Zero horizontal overflow (document, #home-page, AND .plugins-page-panel) across all 6 viewports & all 6 plugin tabs.
  for (const vp of RESPONSIVE_VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    for (const tab of PLUGIN_TABS) {
      const tabButton = page.getByRole('tab').filter({ has: page.getByTestId(`plugins-tab-${tab}`) })
      await tabButton.click()
      const panel = page.locator(`.plugins-page-panel[data-plugin-tab="${tab}"]`)
      await expect(panel).toBeVisible()
      const overflow = await page.evaluate((activeTab) => {
        const host = document.getElementById('home-page')
        const activePanel = document.querySelector<HTMLElement>(
          `.plugins-page-panel[data-plugin-tab="${activeTab}"]`,
        )
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hostOverflow: host ? host.scrollWidth - host.clientWidth : 0,
          panelOverflow: activePanel ? activePanel.scrollWidth - activePanel.clientWidth : 0,
        }
      }, tab)
      expect(overflow.docOverflow, `${vp.width}x${vp.height} tab=${tab} doc overflow`).toBeLessThanOrEqual(0)
      expect(overflow.hostOverflow, `${vp.width}x${vp.height} tab=${tab} host overflow`).toBeLessThanOrEqual(
        0,
      )
      expect(
        overflow.panelOverflow,
        `${vp.width}x${vp.height} tab=${tab} panel overflow`,
      ).toBeLessThanOrEqual(0)
    }

    const installedTab = page.getByRole('tab').filter({ has: page.getByTestId('plugins-tab-plugins') })
    await installedTab.click()
    const installedPanel = page.locator('.plugins-page-panel[data-plugin-tab="plugins"]')
    await expect(installedPanel.getByTestId('plugin-toolbar')).toBeVisible()
    await expect(page.getByTestId('plugin-capability-settings')).toBeVisible()

    const geometry = await page.evaluate(() => {
      const rect = (sel: string) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, width: r.width }
      }
      const cards = [...document.querySelectorAll('.plugins-capability-card')].map((el) => {
        const r = el.getBoundingClientRect()
        return { top: r.top, left: r.left, right: r.right, width: r.width }
      })
      return {
        toolbar: rect('.plugins-page-panel[data-plugin-tab="plugins"] [data-testid="plugin-toolbar"]'),
        capabilities: rect('[data-testid="plugin-capability-settings"]'),
        browser: rect('[data-testid="plugin-browser"]'),
        cards,
      }
    })
    expect(geometry.toolbar).not.toBeNull()
    expect(geometry.capabilities).not.toBeNull()
    expect(geometry.browser).not.toBeNull()
    expect(Math.abs(geometry.toolbar!.left - geometry.capabilities!.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.toolbar!.right - geometry.capabilities!.right)).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.capabilities!.left - geometry.browser!.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(geometry.capabilities!.right - geometry.browser!.right)).toBeLessThanOrEqual(1)
    expect(geometry.cards).toHaveLength(3)
    if (vp.desktop) {
      expect(Math.abs(geometry.cards[0]!.top - geometry.cards[1]!.top)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.cards[1]!.top - geometry.cards[2]!.top)).toBeLessThanOrEqual(1)
    }
  }

  // Assertion 2b: Check built-in Agents and Automation (Scheduled Tasks) home pages have 0px horizontal overflow on desktop & narrow.
  for (const pageId of ['agents', 'automation'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await homePage(page, pageId)
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp)
      const pageOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      )
      expect(pageOverflow, `${pageId} ${vp.width}x${vp.height} overflow`).toBeLessThanOrEqual(0)
    }
  }

  // Assertion 4a: Plugin Helper settings tab hides raw {} JSON box, internal ext: pill, and schema jargon.
  await page.setViewportSize({ width: 1440, height: 900 })
  await homePage(page, 'plugins')
  const helperRow = page.locator('.plugin-row[data-plugin-id="@agnes/plugin-helper"] .plugin-details-button')
  if ((await helperRow.count()) > 0) {
    await helperRow.click()
    await page.getByTestId('plugin-config-tab').click()
    await expect(page.getByTestId('plugin-settings-detail')).toBeVisible()
    const configPanel = page.getByTestId('plugin-config-panel')
    await expect(configPanel).toBeAttached()
    await expect(configPanel.locator('[data-testid^="plugin-config-json"]')).toHaveCount(0)
    await expect(configPanel.locator('[data-testid="plugin-config-save"]')).toHaveCount(0)
    await expect(configPanel).not.toContainText('ext:plugin-helper/main')
    await expect(configPanel).not.toContainText('使用 schema 默认值')
    await page
      .locator('#resource-detail button[aria-label], .agh-push-crumb')
      .first()
      .click()
      .catch(() => {})
    await homePage(page, 'plugins')
  }

  // Assertion 4b: MCP direct open works on first click, #mcp-method-agent carries prompt=, and 390px #mcp-cancel is unblocked.
  await page
    .getByRole('tab')
    .filter({ has: page.getByTestId('plugins-tab-mcp') })
    .click()
  const mcpActions = page.getByTestId('mcp-actions')
  await expect(mcpActions).toBeEnabled()
  await mcpActions.click()
  await page.getByTestId('mcp-add-service-action').click()
  await expect(page.locator('#mcp-method-local')).toBeVisible()
  const agentHref = await page.locator('#mcp-method-agent').getAttribute('href')
  expect(agentHref ?? '').toContain('prompt=')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('#mcp-cancel')).toBeVisible()
  await page.locator('#mcp-cancel').click()
  await expect(page.locator('#mcp-method-local')).toBeHidden()

  // Assertion 3 & 4c: Flattened Models & Accounts + 100% opaque sticky header (scrolledTop > 0, alpha === 1) + jargon-free Decision Models & Permissions.
  await page.setViewportSize({ width: 1280, height: 760 })
  await settings(page, 'zh-CN')
  await section(page, 'model')
  await page.evaluate(() => (window as unknown as { __aghResetCls?: () => void }).__aghResetCls?.())

  const groupTitle = (await page.locator('#settings-group-title').textContent())?.trim() ?? ''
  const modelTabLabel = (await page.getByTestId('settings-nav-model-tab').textContent())?.trim() ?? ''
  expect(groupTitle.length).toBeGreaterThan(0)
  expect(modelTabLabel.length).toBeGreaterThan(0)
  expect(modelTabLabel).not.toBe(groupTitle)

  await expand(page.getByTestId('advanced-models'))

  const aux = page.getByTestId('auxiliary-models')
  await expect(aux).toBeVisible()
  await expect(aux.locator('.agh-disclosure-summary')).toHaveCount(0)
  await expect(aux.locator('.agh-advanced-mark')).toHaveCount(0)
  await expect(page.getByTestId('model-slot-fast')).toBeAttached()
  await expect(page.getByTestId('model-slot-verifier')).toBeAttached()
  await expect(page.locator('#model-slot-fast-trigger')).toBeVisible()
  await expect(page.locator('#model-slot-verifier-trigger')).toBeVisible()
  const auxBorderStyle = await aux.evaluate((node) => getComputedStyle(node).borderStyle)
  expect(auxBorderStyle).not.toContain('dashed')

  const sideEmpty = page.getByTestId('side-models-empty')
  await expect(sideEmpty).toBeVisible()
  const sideEmptyText = (await sideEmpty.textContent()) ?? ''
  expect(sideEmptyText).not.toContain('载荷请求')
  expect(sideEmptyText).not.toContain('Jev 循环')
  expect(sideEmptyText).not.toContain('Sys1')

  // Single-row empty state holds the + 添加 action inside the same row.
  const addSide = sideEmpty.getByTestId('side-model-add')
  await expect(addSide).toBeVisible()
  const addSideBorder = await addSide.evaluate((node) => getComputedStyle(node).borderStyle)
  expect(addSideBorder).not.toContain('dashed')
  await addSide.click()
  const sideEditor = page.locator('#config-side-models [data-testid="side-editor"]')
  await expect(sideEditor).toBeVisible()
  await expect(page.getByTestId('settings-subpage-add-side-model')).toHaveCount(0)
  await expect(sideEditor.getByTestId('side-model-name-0')).toHaveValue('Agnes Decision 1.0')
  const editorText = (await sideEditor.textContent()) ?? ''
  expect(editorText).not.toContain('Sys1')
  expect(editorText).not.toContain('路由名')
  await page.getByTestId('side-cancel').click()
  await expect(sideEditor).toHaveCount(0)

  // Real scroll verification: scrolledTop > 0 AND sticky title/tabs are 100% opaque (alpha === 1, no backdrop-filter).
  const scrollMetrics = await page.evaluate(() => {
    const workspace = document.querySelector<HTMLElement>('#model-settings-pane .config-workspace')
    const title = document.getElementById('settings-group-title')
    const tabs = document.getElementById('settings-section-tabs')
    if (!workspace || !title || !tabs) return null
    workspace.scrollTop = Math.min(260, workspace.scrollHeight - workspace.clientHeight)
    const tabsRect = tabs.getBoundingClientRect()
    const workspaceRect = workspace.getBoundingClientRect()
    const titleStyle = getComputedStyle(title)
    const tabsStyle = getComputedStyle(tabs)
    const workspaceStyle = getComputedStyle(workspace)
    return {
      scrolledTop: workspace.scrollTop,
      tabsBottom: tabsRect.bottom,
      workspaceTop: workspaceRect.top,
      tabsBorderBottom: tabsStyle.borderBottomWidth,
      titleBg: titleStyle.backgroundColor,
      tabsBg: tabsStyle.backgroundColor,
      tabsBackdrop: tabsStyle.backdropFilter,
      workspaceOverflowY: workspaceStyle.overflowY,
      cls: (window as unknown as { __aghCls?: () => number }).__aghCls?.() ?? 0,
    }
  })
  expect(scrollMetrics).not.toBeNull()
  expect(scrollMetrics!.scrolledTop).toBeGreaterThan(0)
  expect(scrollMetrics!.tabsBottom).toBeLessThanOrEqual(scrollMetrics!.workspaceTop + 1)
  expect(scrollMetrics!.tabsBorderBottom).not.toBe('0px')
  expect(alphaOf(scrollMetrics!.titleBg)).toBe(1)
  expect(alphaOf(scrollMetrics!.tabsBg)).toBe(1)
  expect(scrollMetrics!.tabsBackdrop).toBe('none')
  expect(scrollMetrics!.workspaceOverflowY).toBe('auto')
  expect(scrollMetrics!.cls).toBe(0)

  // Verify Permissions & Schedules forms use clean copy (no "权限配方（预设）").
  await section(page, 'security')
  const securityBody = (await page.locator('#settings-sections-pane').textContent()) ?? ''
  expect(securityBody).not.toContain('权限配方')
})
