import { expect, test } from './fixtures.js'
import { homePage, preferences, section, settings } from './ui.js'

const RESPONSIVE_VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1100, height: 820 },
  { width: 1080, height: 800 },
  { width: 960, height: 760 },
  { width: 720, height: 800 },
  { width: 390, height: 844 },
] as const

const PLUGIN_TABS = ['plugins', 'market', 'skills', 'mcp', 'channels', 'review'] as const

function alphaOf(color: string): number {
  const trimmed = color.trim()
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/i.exec(trimmed)
  if (rgba) return Number(rgba[1])
  const css4 = /^color\([^/]+(?:\/\s*([\d.]+)(%?))?\)$/i.exec(trimmed)
  if (css4) return css4[1] === undefined ? 1 : Number(css4[1]) / (css4[2] === '%' ? 100 : 1)
  if (/^rgb\(/i.test(trimmed)) return 1
  return 0
}

test('V3.2 Apple polish: real-session single highlight, direct add-account URL, 720 drawer scrim, 6-viewport 0px overflow, sticky scrolled headers, and unified forms', async ({
  page,
  runtime,
}) => {
  test.setTimeout(120_000)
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

  const countVisibleSidebarHighlights = () =>
    page.evaluate(() => {
      const owners = new Set<Element>()
      for (const el of document.querySelectorAll(
        '.sidebar [aria-current="page"], .sidebar .session-row[data-active="true"]',
      )) {
        const rect = el.getBoundingClientRect()
        if (rect.width > 0 && rect.height > 0 && getComputedStyle(el).display !== 'none')
          owners.add(el.closest('.session-row') ?? el)
      }
      return owners.size
    })

  // Assertion 1a: With a real session active on chat, total sidebar highlights === 1; switching to Plugins clears session highlight so ONLY Plugins is active (total === 1).
  await expect(page.locator('.session-row[data-active="true"]')).toHaveCount(1)
  expect(await countVisibleSidebarHighlights()).toBe(1)
  await homePage(page, 'plugins')
  expect(await countVisibleSidebarHighlights()).toBe(1)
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

  // With no packages the channel tab is hidden. Install a synthetic provider for the six-tab matrix.
  await expect(page.getByTestId('plugins-tab-channels')).toHaveCount(0)
  const provider = {
    extension: 'plugin/wechat',
    bindingAvailable: true,
    manifest: { id: 'wechat', displayName: 'WeChat', auth: { modes: ['qr'], sessionBinding: true } },
  }
  const stubChannels = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const { method } = route.request().postDataJSON()
    if (method === 'channels.availability')
      return route.fulfill({ json: { providers: [provider], installedChannels: [] } })
    if (method === 'channels.overview')
      return route.fulfill({ json: { channels: [{ provider, instances: [] }], sessions: [] } })
    if (method === 'channels.auth.start' || method === 'channels.auth.poll')
      return route.fulfill({
        json: {
          state: 'qr',
          attemptId: 'd'.repeat(32),
          qrPayload: 'synthetic-wechat-code',
          expiresAt: '2100-01-01T00:00:00Z',
        },
      })
    if (method === 'channels.auth.cancel') return route.fulfill({ json: { state: 'cancelled' } })
    return route.continue()
  }
  await page.route('**/api/channels', stubChannels)
  await page.evaluate(() => window.dispatchEvent(new Event('agnes-channels-changed')))
  await expect(page.getByTestId('plugins-tab-channels')).toBeAttached()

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
    if (vp.width === 390) {
      const strip = await page.evaluate(() => {
        const tablist = document.querySelector<HTMLElement>('.plugins-page-tabs [role="tablist"]')
        const host = document.getElementById('home-page')
        if (!tablist) return null
        const style = getComputedStyle(tablist)
        const tabs = [...tablist.querySelectorAll<HTMLElement>('[role="tab"]')].map((el) => ({
          text: el.textContent?.trim() ?? '',
          truncated: el.scrollWidth > el.clientWidth + 1,
        }))
        return {
          overflowX: style.overflowX,
          scrollWidth: tablist.scrollWidth,
          clientWidth: tablist.clientWidth,
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hostOverflow: host ? host.scrollWidth - host.clientWidth : 0,
          tabs,
        }
      })
      expect(strip).not.toBeNull()
      expect(['auto', 'scroll']).toContain(strip!.overflowX)
      expect(strip!.scrollWidth).toBeGreaterThan(strip!.clientWidth)
      expect(strip!.docOverflow).toBeLessThanOrEqual(0)
      expect(strip!.hostOverflow).toBeLessThanOrEqual(0)
      expect(strip!.tabs).toHaveLength(6)
      for (const tabItem of strip!.tabs) {
        expect(tabItem.text.length).toBeGreaterThan(0)
        expect(tabItem.truncated, `tab ${tabItem.text} truncated at 390px`).toBe(false)
      }
      expect(strip!.tabs.map((item) => item.text)).toEqual(
        expect.arrayContaining(['已安装', '插件市场', '技能', '外部工具', '消息渠道']),
      )
    }
    const installedPanel = page.locator('.plugins-page-panel[data-plugin-tab="plugins"]')
    const pluginToolbar = installedPanel.getByTestId('plugin-toolbar')
    await expect(pluginToolbar).toBeVisible()
    await expect(pluginToolbar.getByRole('searchbox')).toBeVisible()
    await expect(pluginToolbar.getByTestId('plugin-filter')).toBeVisible()
    await expect(pluginToolbar.locator('.plugin-source-filter')).toBeVisible()
    await expect(installedPanel.getByTestId('plugin-capability-settings')).toHaveCount(0)
    await expect(installedPanel.locator('.plugins-capability-card')).toHaveCount(0)
    await expect(
      installedPanel.locator(
        '[data-testid="plugin-browser"] .agnes-settings-list > [data-testid="plugin-capability-row"]',
      ),
    ).toHaveCount(3)

    const geometry = await installedPanel.evaluate((panel, inlineToolbar) => {
      const rect = (el: Element | null | undefined) => {
        if (!el) return null
        const { left, right, top } = el.getBoundingClientRect()
        return { left, right, top }
      }
      const toolbar = panel.querySelector('[data-testid="plugin-toolbar"]')
      const browser = panel.querySelector('[data-testid="plugin-browser"]')
      const list = browser?.querySelector('.agnes-settings-list')
      // On wide screens the tab strip and toolbar occupy opposite ends of one row.
      const leadingControls = inlineToolbar
        ? panel.closest('.plugins-page-tabs')?.querySelector(':scope > .agh-scroll-tabs-viewport')
        : toolbar
      const capabilityRows = [
        ...(list?.querySelectorAll(':scope > [data-testid="plugin-capability-row"]') ?? []),
      ].map((el) => {
        const { left, right, top } = el.getBoundingClientRect()
        return { id: el.getAttribute('data-capability'), left, right, top }
      })
      return {
        leadingControls: rect(leadingControls),
        toolbar: rect(toolbar),
        controls: {
          search: rect(toolbar?.querySelector('input[type="search"]')),
          capabilityFilter: rect(toolbar?.querySelector('[data-testid="plugin-filter"]')),
          sourceFilter: rect(toolbar?.querySelector('.plugin-source-filter')),
        },
        browser: rect(browser),
        capabilityRows,
        firstInstalledPlugin: rect(list?.querySelector(':scope > .plugin-row[data-plugin-id]')),
      }
    }, vp.width >= 1200)
    const { leadingControls, toolbar, controls, browser, capabilityRows, firstInstalledPlugin } = geometry
    expect(leadingControls).not.toBeNull()
    expect(toolbar).not.toBeNull()
    expect(browser).not.toBeNull()
    if (!leadingControls || !toolbar || !browser) throw new Error('Expected plugin controls and list rects')
    const viewport = `${vp.width}x${vp.height}`
    expect(Math.abs(leadingControls.left - browser.left), `${viewport} list left edge`).toBeLessThanOrEqual(1)
    expect(Math.abs(toolbar.right - browser.right), `${viewport} list right edge`).toBeLessThanOrEqual(1)
    expect(capabilityRows.map((row) => row.id)).toEqual(['search', 'computer-use', 'subagents'])
    const [capSearch, capComputerUse, capSubagents] = capabilityRows
    if (!capSearch || !capComputerUse || !capSubagents) throw new Error('Expected 3 capability rows')
    expect(capSearch.top).toBeLessThan(capComputerUse.top)
    expect(capComputerUse.top).toBeLessThan(capSubagents.top)
    if (firstInstalledPlugin) {
      expect(capSubagents.top).toBeLessThan(firstInstalledPlugin.top)
      for (const row of capabilityRows) {
        expect(Math.abs(row.left - firstInstalledPlugin.left)).toBeLessThanOrEqual(1)
        expect(Math.abs(row.right - firstInstalledPlugin.right)).toBeLessThanOrEqual(1)
      }
    }
    for (const [name, control] of Object.entries(controls)) {
      expect(control, `${viewport} ${name} rect`).not.toBeNull()
      if (!control) throw new Error(`Expected plugin ${name} rect`)
      expect(control.left, `${viewport} ${name} left edge`).toBeGreaterThanOrEqual(toolbar.left - 1)
      expect(control.right, `${viewport} ${name} right edge`).toBeLessThanOrEqual(toolbar.right + 1)
    }
  }

  // Assertion 2b: Check Agents, Automation, MHS, and RSI home pages have 0px horizontal overflow (document AND #home-page) across all 6 viewports without skipping any entry.
  // Stub offline MHS CDN media and embedded MHS site frames so the offline E2E gate checks MHS layout without external network traffic.
  const stubMhsMedia = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    await route.fulfill({ status: 204, body: '' })
  }
  const stubMhsSite = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    await route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: '<!doctype html><html><body><main><h1>MHS</h1></main></body></html>',
    })
  }
  await page.route('https://cos-agent-default.agnes-ai.*/**', stubMhsMedia)
  await page.route('https://agh.agnes-ai.*/**', stubMhsSite)
  await page.route('https://mhs.agnes-ai.*/**', stubMhsSite)
  for (const pageId of ['agents', 'automation', 'mhs', 'rsi'] as const) {
    await page.setViewportSize({ width: 1440, height: 900 })
    await expect(page.getByTestId(`home-entry-${pageId}`)).toBeVisible()
    await homePage(page, pageId)
    for (const vp of RESPONSIVE_VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height })
      await expect(page.getByTestId(`home-page-${pageId}`)).toBeVisible()
      const pageOverflow = await page.evaluate(() => {
        const host = document.getElementById('home-page')
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hostOverflow: host ? host.scrollWidth - host.clientWidth : 0,
        }
      })
      expect(pageOverflow.docOverflow, `${pageId} ${vp.width}x${vp.height} doc overflow`).toBeLessThanOrEqual(
        0,
      )
      expect(
        pageOverflow.hostOverflow,
        `${pageId} ${vp.width}x${vp.height} host overflow`,
      ).toBeLessThanOrEqual(0)
    }
  }
  await page.unroute('https://cos-agent-default.agnes-ai.*/**', stubMhsMedia)
  await page.unroute('https://agh.agnes-ai.*/**', stubMhsSite)
  await page.unroute('https://mhs.agnes-ai.*/**', stubMhsSite)

  // Assertion 4a-extra: Unconditionally verify grouped card structure on ScheduleEditor (Automation -> New scheduled task).
  await page.setViewportSize({ width: 1440, height: 900 })
  await homePage(page, 'automation')
  const newSchedule = page.getByTestId('schedules-new').first()
  await expect(newSchedule).toBeVisible()
  await newSchedule.click()
  await expect(page.locator('#schedules-editor')).toBeVisible()
  await expect(page.getByTestId('schedules-title')).toBeVisible()
  const scheduleCards = page.locator('[data-testid="home-page-automation"] .schedule-form-card')
  expect(await scheduleCards.count()).toBeGreaterThanOrEqual(2)
  expect(await scheduleCards.first().evaluate((el) => getComputedStyle(el).borderRadius)).not.toBe('0px')
  await page.getByTestId('push-back').click()
  await expect(page.locator('#schedules-editor')).toBeHidden()

  // Assertion 4a: Unconditionally verify zero-schema (@agnes/plugin-helper) AND editable schema (@agnes/superagent) PluginConfigPanel.
  await page.setViewportSize({ width: 1440, height: 900 })
  await homePage(page, 'plugins')
  const helperRow = page.locator('.plugin-row[data-plugin-id="@agnes/plugin-helper"] .plugin-details-button')
  await expect(helperRow).toBeVisible()
  await helperRow.click()
  await page.getByTestId('plugin-config-tab').click()
  await expect(page.getByTestId('plugin-settings-detail')).toBeVisible()
  const configPanel = page.getByTestId('plugin-config-panel')
  await expect(configPanel).toBeAttached()
  await expect(configPanel.locator('[data-testid^="plugin-config-json"]')).toHaveCount(0)
  await expect(configPanel.locator('[data-testid="plugin-config-save"]')).toHaveCount(0)
  await expect(configPanel).not.toContainText('ext:plugin-helper/main')
  await expect(configPanel).not.toContainText('使用 schema 默认值')
  await page.getByTestId('push-back').click()
  await expect(page.getByTestId('plugin-browser')).toBeVisible()

  const superRow = page.locator('.plugin-row[data-plugin-id="@agnes/superagent"] .plugin-details-button')
  await expect(superRow).toBeVisible()
  await superRow.click()
  await page.getByTestId('plugin-config-tab').click()
  await expect(configPanel).toBeVisible()
  await expect(configPanel.locator('.plugin-config-header')).toBeVisible()
  await expect(configPanel.locator('.plugin-config-fields')).toBeVisible()
  await expect(configPanel.getByTestId('plugin-config-save')).toBeVisible()
  expect(
    await configPanel.locator('.plugin-config-fields .plugin-schema-fieldset').count(),
  ).toBeGreaterThanOrEqual(1)
  const superText = (await configPanel.locator('.plugin-config-fields').textContent()) ?? ''
  expect(superText).toContain('状态存储目录')
  expect(superText).toContain('提示词最大字符数')
  expect(superText).toContain('研判上下文最大页数')
  expect(superText).toContain('研判上下文读取超时（毫秒）')
  expect(superText).not.toContain('State Dir')
  await expect(configPanel.getByTestId('plugin-config-history')).toHaveAttribute('data-open', 'false')
  await page.getByTestId('push-back').click()
  await expect(page.getByTestId('plugin-browser')).toBeVisible()

  // Assertion 4b: MCP direct open works on first click, #mcp-method-agent carries prompt=, and Step 2 Remote grouped card + #mcp-cancel close #mcp-dialog cleanly on both 720px and 390px.
  await page
    .getByRole('tab')
    .filter({ has: page.getByTestId('plugins-tab-mcp') })
    .click()
  const mcpActions = page.getByTestId('mcp-actions')
  await expect(mcpActions).toBeEnabled()
  for (const vp of [
    { width: 720, height: 800 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(vp)
    await mcpActions.click()
    await page.getByTestId('mcp-add-service-action').click()
    await expect(page.locator('#mcp-method-local')).toBeVisible()
    const agentHref = await page.locator('#mcp-method-agent').getAttribute('href')
    expect(agentHref ?? '').toContain('prompt=')
    expect((await page.locator('#mcp-method-agent').textContent()) ?? '').not.toContain('让 Agent 帮我接入')
    await page.locator('#mcp-method-remote').click()
    const mcpFields = page.locator('#mcp-connection-fields')
    await expect(mcpFields).toBeVisible()
    expect(await mcpFields.evaluate((el) => getComputedStyle(el).borderRadius)).not.toBe('0px')
    await expect(page.locator('#mcp-url')).toBeVisible()
    if (vp.width === 390) {
      const urlBox = await page.locator('#mcp-url').boundingBox()
      expect(urlBox).not.toBeNull()
      expect(urlBox!.width).toBeGreaterThanOrEqual(300)
    }
    await expect(page.locator('#mcp-cancel')).toBeVisible()
    await page.locator('#mcp-cancel').click()
    await expect(page.locator('#mcp-dialog')).toBeHidden()
    await expect(page.locator('#mcp-url')).toBeHidden()
  }

  // Exercise the bot conversation flow with a synthetic QR response, without contacting a provider.
  await page.setViewportSize({ width: 1440, height: 900 })
  await page
    .getByRole('tab')
    .filter({ has: page.getByTestId('plugins-tab-channels') })
    .click()
  const group = page.getByTestId('channel-provider-wechat')
  await expect(group).toBeVisible()
  await group.getByRole('button', { name: /绑定/ }).click()
  const channelDialog = page.locator('.channel-dialog')
  await expect(channelDialog.getByTestId('channel-auth-qr').locator('svg')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(channelDialog).toBeHidden()
  await page.unroute('**/api/channels', stubChannels)

  // Separate settings destinations, a sticky header over the scrolling model pane, and clear permission labels.
  // The compact account list fits at 760px. Use a short desktop so the real pane scrolls.
  await page.setViewportSize({ width: 1280, height: 540 })
  await settings(page, 'zh-CN')
  const settingsDialog = page.locator('#config')
  const settingsRoute = () => new URL(page.url()).searchParams.get('settings')
  const settingsNav = settingsDialog.getByTestId('settings-navigation')
  const accountsNav = settingsNav.getByTestId('settings-nav-model')
  const runConfigNav = settingsNav.getByTestId('settings-nav-models')
  const modelPane = settingsDialog.locator('#model-settings-pane')
  const runConfigPane = settingsDialog.getByTestId('settings-page-models')
  const closeSettings = settingsDialog.getByRole('button', { name: '关闭设置', exact: true })
  await expect(accountsNav).toBeVisible()
  await expect(accountsNav).toHaveAccessibleName('模型与账号')
  await expect(runConfigNav).toBeVisible()
  await expect(runConfigNav).toHaveAccessibleName('运行配置')

  const assertStandaloneTitle = async (pane: typeof modelPane, title: string) => {
    await expect(settingsDialog.locator('#settings-group-title')).toBeHidden()
    await expect(settingsDialog.locator('#settings-section-tabs')).toBeHidden()
    const pageTitle = pane.getByTestId('settings-page-header').locator('.agh-push-heading')
    await expect(pageTitle.getByRole('heading', { name: title, exact: true })).toHaveCount(1)
    // The rail names this page visually. Its content heading stays available to assistive technology.
    await expect(pageTitle).toHaveCSS('clip-path', 'inset(50%)')
    await expect(settingsDialog.getByRole('heading', { name: title, exact: true })).toHaveCount(1)
  }

  await section(page, 'models')
  await expect.poll(settingsRoute).toBe('models')
  await expect(runConfigNav).toHaveAttribute('aria-current', 'page')
  await expect(accountsNav).not.toHaveAttribute('aria-current', 'page')
  await expect(runConfigPane.locator('#settings-subsection-models')).toBeVisible()
  await expect(modelPane).toBeHidden()
  await assertStandaloneTitle(runConfigPane, '运行配置')

  await section(page, 'model')
  await expect.poll(settingsRoute).toBe('model')
  await expect(accountsNav).toHaveAttribute('aria-current', 'page')
  await expect(runConfigNav).not.toHaveAttribute('aria-current', 'page')
  await expect(modelPane.getByRole('heading', { name: '模型账号', exact: true })).toBeVisible()
  await expect(runConfigPane).toBeHidden()
  await assertStandaloneTitle(modelPane, '模型与账号')
  await page.evaluate(() => (window as unknown as { __aghResetCls?: () => void }).__aghResetCls?.())

  // Unified Specialized Models (Auxiliary, Decision, Voice, Image, Video) with 52px single-row drill headers, zero dashed borders, jargon-free copy, and Escape single-level pop.
  const specializedGroup = modelPane.getByTestId('specialized-models-group')
  await expect(specializedGroup).toBeVisible()
  await expect(specializedGroup.locator('.agh-disclosure-summary')).toHaveCount(0)
  for (const id of [
    'specialized-drill-auxiliary',
    'specialized-drill-decision',
    'specialized-drill-voice',
    'media-drill-image',
    'media-drill-video',
  ] as const) {
    await expect(specializedGroup.getByTestId(id)).toBeVisible()
  }

  const assertNoDashed = async (locator: ReturnType<typeof page.getByTestId>) => {
    const dashedDescendants = await locator.evaluate((root) => {
      const dashed: string[] = []
      for (const el of [root, ...root.querySelectorAll('*')]) {
        const style = getComputedStyle(el)
        if (
          style.borderTopStyle === 'dashed' ||
          style.borderRightStyle === 'dashed' ||
          style.borderBottomStyle === 'dashed' ||
          style.borderLeftStyle === 'dashed'
        )
          dashed.push(`${el.tagName}.${el.className}`)
      }
      return dashed
    })
    expect(dashedDescendants).toEqual([])
  }
  const assertSingleRowDrillHeader = async (title: string) => {
    await expect(settingsDialog.locator('#settings-group-title')).toBeHidden()
    await expect(settingsDialog.locator('#settings-section-tabs')).toBeHidden()
    await expect(modelPane.getByTestId('settings-page-header')).toBeHidden()
    const header = modelPane.getByTestId('settings-subpage-header')
    await expect(header).toBeVisible()
    await expect(header.getByTestId('settings-subpage-back')).toBeVisible()
    const heading = header.getByRole('heading', { level: 2, name: title, exact: true })
    await expect(heading).toBeVisible()
    const box = await header.boundingBox()
    if (!box) throw new Error('Expected settings drill header box')
    expect(box.height).toBeGreaterThanOrEqual(48)
    expect(box.height).toBeLessThanOrEqual(56)
    return heading
  }
  await assertNoDashed(specializedGroup)

  // Level 2: Auxiliary models
  const auxiliaryDrill = specializedGroup.getByTestId('specialized-drill-auxiliary')
  await auxiliaryDrill.click()
  const auxSubpage = modelPane.getByTestId('settings-subpage-auxiliary-models')
  await expect(auxSubpage).toBeVisible()
  await expect(await assertSingleRowDrillHeader('辅助模型')).toBeFocused()
  const aux = auxSubpage.getByTestId('auxiliary-models-panel')
  await expect(aux).toBeVisible()
  await expect(aux.locator('.agh-disclosure-summary')).toHaveCount(0)
  await expect(aux.locator('.agh-advanced-mark')).toHaveCount(0)
  await assertNoDashed(aux)
  await expect(page.getByTestId('model-slot-fast')).toBeAttached()
  await expect(page.getByTestId('model-slot-verifier')).toBeAttached()
  await expect(page.locator('#model-slot-fast-trigger')).toBeVisible()
  await expect(page.locator('#model-slot-verifier-trigger')).toBeVisible()
  for (const triggerId of ['model-slot-fast-trigger', 'model-slot-verifier-trigger'] as const) {
    const trigger = page.locator(`#${triggerId}`)
    await trigger.click()
    await expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await page.keyboard.press('Escape')
    await expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await expect(trigger).toBeFocused()
    await expect(auxSubpage).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(auxSubpage).toBeHidden()
  await expect(specializedGroup).toBeVisible()
  await expect(auxiliaryDrill).toBeFocused()

  // Level 2 -> Level 3: Decision models (jargon-free copy + 52px single-row breadcrumb header)
  const decisionDrill = specializedGroup.getByTestId('specialized-drill-decision')
  await decisionDrill.click()
  const decisionSubpage = modelPane.getByTestId('settings-subpage-decision-models')
  await expect(decisionSubpage).toBeVisible()
  await expect(await assertSingleRowDrillHeader('决策模型')).toBeFocused()
  const sideEmpty = decisionSubpage.getByTestId('side-models-empty')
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
  const addSideSubpage = modelPane.getByTestId('settings-subpage-add-side-model')
  await expect(addSideSubpage).toBeVisible()
  const addSideHeading = await assertSingleRowDrillHeader('添加决策模型')
  const sideEditor = addSideSubpage.getByTestId('side-editor')
  await expect(sideEditor).toBeVisible()
  const focused = page.locator(':focus')
  await expect(addSideHeading.and(focused).or(sideEditor.locator(':focus'))).toHaveCount(1)
  await expect(sideEditor.getByTestId('side-model-name-0')).toHaveValue('Agnes Decision 1.0')
  const editorText = (await sideEditor.textContent()) ?? ''
  expect(editorText).not.toContain('Sys1')
  expect(editorText).not.toContain('路由名')
  expect(editorText).not.toContain('适配器')
  expect(editorText).not.toContain('account-agnes')
  await expect(sideEditor.getByTestId('side-route-preview')).toHaveCount(0)
  await addSideSubpage.getByTestId('side-cancel').click()
  await expect(addSideSubpage).toBeHidden()
  await expect(decisionSubpage).toBeVisible()
  await expect(addSide).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(decisionSubpage).toBeHidden()
  await expect(specializedGroup).toBeVisible()
  await expect(decisionDrill).toBeFocused()

  // Level 2 -> Level 3: Image models (52px single-row breadcrumb header, Escape pops one level at a time).
  const imageDrill = specializedGroup.getByTestId('media-drill-image')
  await imageDrill.click()
  const imageSubpage = modelPane.getByTestId('settings-subpage-image-models')
  await expect(imageSubpage).toBeVisible()
  await expect(await assertSingleRowDrillHeader('图像模型')).toBeFocused()
  const addImage = imageSubpage.getByTestId('media-dedicated-add-image')
  await addImage.click()
  const addImageSubpage = modelPane.getByTestId('settings-subpage-add-image-model')
  await expect(addImageSubpage).toBeVisible()
  await expect(await assertSingleRowDrillHeader('添加图像模型')).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(addImageSubpage).toBeHidden()
  await expect(imageSubpage).toBeVisible()
  await expect(await assertSingleRowDrillHeader('图像模型')).toBeFocused()
  await expect(addImage).toBeVisible()
  await expect(addImage).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(imageSubpage).toBeHidden()
  await expect(specializedGroup).toBeVisible()
  await expect(imageDrill).toBeFocused()

  // The body scrolls below a stationary translucent header and close button.
  await expect(closeSettings).toBeVisible()
  const scrollMetrics = await modelPane.evaluate((pane) => {
    const workspace = pane.querySelector<HTMLElement>('.config-workspace')
    const header = pane.querySelector<HTMLElement>('[data-testid="settings-page-header"]')
    const close = document.getElementById('config-close')
    if (!workspace || !header || !close) return null
    const headerTop = header.getBoundingClientRect().top
    const closeTop = close.getBoundingClientRect().top
    workspace.scrollTop = Math.min(260, workspace.scrollHeight - workspace.clientHeight)
    const headerRect = header.getBoundingClientRect()
    const closeRect = close.getBoundingClientRect()
    const headerStyle = getComputedStyle(header)
    return {
      scrolledTop: workspace.scrollTop,
      headerBottom: headerRect.bottom,
      closeBottom: closeRect.bottom,
      headerShift: Math.abs(headerRect.top - headerTop),
      closeShift: Math.abs(closeRect.top - closeTop),
      workspaceTop: workspace.getBoundingClientRect().top,
      headerBorderBottom: headerStyle.borderBottomWidth,
      headerBg: headerStyle.backgroundColor,
      workspaceOverflowY: getComputedStyle(workspace).overflowY,
      cls: (window as unknown as { __aghCls?: () => number }).__aghCls?.() ?? 0,
    }
  })
  expect(scrollMetrics).not.toBeNull()
  if (!scrollMetrics) throw new Error('Expected the model header, close action and scroll body')
  expect(scrollMetrics.scrolledTop).toBeGreaterThan(0)
  expect(scrollMetrics.headerBottom).toBeLessThanOrEqual(scrollMetrics.workspaceTop + 1)
  expect(scrollMetrics.closeBottom).toBeLessThanOrEqual(scrollMetrics.workspaceTop + 1)
  expect(scrollMetrics.headerShift).toBeLessThanOrEqual(1)
  expect(scrollMetrics.closeShift).toBeLessThanOrEqual(1)
  expect(scrollMetrics.headerBorderBottom).toBe('0px')
  expect(alphaOf(scrollMetrics.headerBg)).toBeGreaterThanOrEqual(0.85)
  expect(scrollMetrics.workspaceOverflowY).toBe('auto')
  expect(scrollMetrics.cls).toBe(0)

  // Verify Permissions grouped cards & clean copy (no "权限配方" / "配方选择").
  await section(page, 'security')
  await expect(page.getByTestId('security-default-permissions')).toBeVisible()
  const securityBody = (await page.locator('#settings-sections-pane').textContent()) ?? ''
  expect(securityBody).not.toContain('权限配方')
  expect(securityBody).not.toContain('配方选择')
  await expect(page.locator('#settings-sections-pane .agnes-settings-modes')).toBeVisible()
  for (const level of ['read-only', 'workspace-write', 'full-access'] as const)
    await expect(page.getByTestId(`security-${level}`)).toBeVisible()
  await expect(page.locator('#settings-sections-pane .agnes-settings-modes input[type="radio"]')).toHaveCount(
    3,
  )

  const settingsOpener = page.locator('#settings')
  await closeSettings.click()
  await expect(settingsDialog).toBeHidden()
  await expect.poll(settingsRoute).toBeNull()
  await expect(settingsOpener).toBeFocused()
  await settings(page, 'zh-CN')
  await page.keyboard.press('Escape')
  await expect(settingsDialog).toBeHidden()
  await expect.poll(settingsRoute).toBeNull()
  await expect(settingsOpener).toBeFocused()

  // Direct URL /?settings=model/add-account renders full 3-tier provider card wall (height > 200px) on narrow 720 dark AND desktop 1440 light.
  for (const check of [
    { width: 720, height: 800, theme: 'dark' as const },
    { width: 1440, height: 900, theme: 'light' as const },
  ]) {
    await page.setViewportSize({ width: check.width, height: check.height })
    await preferences(page, 'zh-CN', check.theme)
    await page.goto(`${runtime.url}/?settings=model/add-account`)
    const providerWall = page.locator('#config-provider-choices .account-provider-groups')
    await expect(providerWall).toBeVisible()
    await expect(providerWall.getByTestId('account-gateways')).toBeVisible()
    await expect(providerWall.getByTestId('account-direct-providers')).toBeVisible()
    await expect(providerWall.getByTestId('account-relays')).toBeVisible()
    const wallBox = await providerWall.boundingBox()
    expect(wallBox, `direct add-account wall box at ${check.width}x${check.height}`).not.toBeNull()
    expect(wallBox!.height).toBeGreaterThan(200)
  }
})
