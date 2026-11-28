import { expect, test } from './fixtures.js'
import { expand, homePage, preferences, section, settings } from './ui.js'

const RESPONSIVE_VIEWPORTS = [
  { width: 1100, height: 820, desktop: true },
  { width: 1080, height: 800, desktop: true },
  { width: 960, height: 760, desktop: true },
  { width: 720, height: 800, desktop: false },
] as const

const PLUGIN_TABS = ['plugins', 'market', 'skills', 'mcp', 'channels', 'review'] as const

test('V3 Apple polish: single sidebar highlight, fluid zero-overflow plugins, flattened model routing, and opaque sticky tabs', async ({
  page,
  runtime,
}) => {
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
  await page.goto(runtime.url)

  // Assertion 1: Sidebar single-highlight discipline while viewing Plugins home page.
  await homePage(page, 'plugins')
  const sidebarStyles = await page.evaluate(() => {
    const newBtn = document.getElementById('new')
    const searchBtn = document.getElementById('session-search')
    const activeEntry = document.querySelector<HTMLElement>('.home-entry[aria-current="page"]')
    const activeSessions = [...document.querySelectorAll<HTMLElement>('.session-row[data-active="true"]')]
    const bg = (el: Element | null) => (el ? getComputedStyle(el).backgroundColor : null)
    const shadow = (el: Element | null) => (el ? getComputedStyle(el).boxShadow : null)
    return {
      newBg: bg(newBtn),
      newShadow: shadow(newBtn),
      searchBg: bg(searchBtn),
      searchShadow: shadow(searchBtn),
      activeEntryId: activeEntry?.dataset.testid ?? null,
      activeEntryBg: bg(activeEntry),
      sessionBgs: activeSessions.map((node) => bg(node)),
    }
  })
  expect(sidebarStyles.newBg).toBe('rgba(0, 0, 0, 0)')
  expect(sidebarStyles.newShadow).toBe('none')
  expect(sidebarStyles.searchBg).toBe('rgba(0, 0, 0, 0)')
  expect(sidebarStyles.searchShadow).toBe('none')
  expect(sidebarStyles.activeEntryId).toBe('home-entry-plugins')
  expect(sidebarStyles.activeEntryBg).not.toBe('rgba(0, 0, 0, 0)')
  for (const bg of sidebarStyles.sessionBgs) expect(bg).toBe('rgba(0, 0, 0, 0)')

  // Assertion 2: Zero horizontal overflow across 1100/1080/960/720 viewports + <=1px edge alignment.
  for (const vp of RESPONSIVE_VIEWPORTS) {
    await page.setViewportSize({ width: vp.width, height: vp.height })
    for (const tab of PLUGIN_TABS) {
      const tabButton = page.getByRole('tab').filter({ has: page.getByTestId(`plugins-tab-${tab}`) })
      await tabButton.click()
      await expect(page.locator(`.plugins-page-panel[data-plugin-tab="${tab}"]`)).toBeVisible()
      const overflow = await page.evaluate(() => {
        const host = document.getElementById('home-page')
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hostOverflow: host ? host.scrollWidth - host.clientWidth : 0,
        }
      })
      expect(overflow.docOverflow, `${vp.width}x${vp.height} tab=${tab} doc overflow`).toBeLessThanOrEqual(0)
      expect(overflow.hostOverflow, `${vp.width}x${vp.height} tab=${tab} host overflow`).toBeLessThanOrEqual(
        0,
      )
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
      // All 3 capability cards stay on one equal 3-column row on desktop/medium desktop widths.
      expect(Math.abs(geometry.cards[0]!.top - geometry.cards[1]!.top)).toBeLessThanOrEqual(1)
      expect(Math.abs(geometry.cards[1]!.top - geometry.cards[2]!.top)).toBeLessThanOrEqual(1)
    }
  }

  // Assertion 3 & 4: Flattened Models & Accounts + opaque sticky header without bleed-through & CLS === 0.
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
  const auxBorderStyle = await aux.evaluate((node) => getComputedStyle(node).borderStyle)
  expect(auxBorderStyle).not.toContain('dashed')

  const sideEmpty = page.getByTestId('side-models-empty')
  await expect(sideEmpty).toBeVisible()
  const sideEmptyText = (await sideEmpty.textContent()) ?? ''
  expect(sideEmptyText).not.toContain('载荷请求')
  expect(sideEmptyText).not.toContain('Jev 循环')
  expect(sideEmptyText).not.toContain('Sys1')

  const addSide = page.getByTestId('side-model-add')
  const addSideBorder = await addSide.evaluate((node) => getComputedStyle(node).borderStyle)
  expect(addSideBorder).not.toContain('dashed')
  await addSide.click()
  // Opens inline inside #config-side-models rather than pushing away the settings pane.
  await expect(page.locator('#config-side-models [data-testid="side-editor"]')).toBeVisible()
  await expect(page.getByTestId('settings-subpage-add-side-model')).toHaveCount(0)
  await page.getByTestId('side-cancel').click()
  await expect(page.locator('#config-side-models [data-testid="side-editor"]')).toHaveCount(0)

  // Scroll the settings workspace and verify sticky header cleanly separates without card bleed-through.
  const scrollMetrics = await page.evaluate(() => {
    const workspace = document.querySelector<HTMLElement>('#model-settings-pane .config-workspace')
    const tabs = document.getElementById('settings-section-tabs')
    if (!workspace || !tabs) return null
    workspace.scrollTop = Math.min(260, workspace.scrollHeight - workspace.clientHeight)
    const tabsRect = tabs.getBoundingClientRect()
    const workspaceRect = workspace.getBoundingClientRect()
    const tabsStyle = getComputedStyle(tabs)
    const workspaceStyle = getComputedStyle(workspace)
    return {
      scrolledTop: workspace.scrollTop,
      tabsBottom: tabsRect.bottom,
      workspaceTop: workspaceRect.top,
      tabsBorderBottom: tabsStyle.borderBottomWidth,
      tabsBg: tabsStyle.backgroundColor,
      workspaceOverflowY: workspaceStyle.overflowY,
      cls: (window as unknown as { __aghCls?: () => number }).__aghCls?.() ?? 0,
    }
  })
  expect(scrollMetrics).not.toBeNull()
  expect(scrollMetrics!.tabsBottom).toBeLessThanOrEqual(scrollMetrics!.workspaceTop + 1)
  expect(scrollMetrics!.tabsBorderBottom).not.toBe('0px')
  expect(scrollMetrics!.tabsBg).not.toBe('rgba(0, 0, 0, 0)')
  expect(scrollMetrics!.workspaceOverflowY).toBe('auto')
  expect(scrollMetrics!.cls).toBe(0)
})
