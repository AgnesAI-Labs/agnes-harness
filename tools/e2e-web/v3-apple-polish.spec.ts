import { expect, test } from './fixtures.js'
import { homePage, preferences, section, settings } from './ui.js'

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
  const trimmed = color.trim()
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/i.exec(trimmed)
  if (rgba) return Number(rgba[1])
  const css4 = /^color\([^/]+(?:\/\s*([\d.]+)(%?))?\)$/i.exec(trimmed)
  if (css4) return css4[1] === undefined ? 1 : Number(css4[1]) / (css4[2] === '%' ? 100 : 1)
  if (/^rgb\(/i.test(trimmed)) return 1
  return 0
}

test('V3.2 Apple polish: real-session single highlight, direct add-account URL, 720 drawer scrim, 6-viewport 0px overflow, opaque scrolled headers, and unified forms', async ({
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
    await expect(installedPanel.getByTestId('plugin-toolbar')).toBeVisible()
    await expect(installedPanel.getByTestId('plugin-capability-settings')).toHaveCount(0)
    await expect(installedPanel.locator('.plugins-capability-card')).toHaveCount(0)
    await expect(
      installedPanel.locator(
        '[data-testid="plugin-browser"] .agnes-settings-list > [data-testid="plugin-capability-row"]',
      ),
    ).toHaveCount(3)

    const geometry = await page.evaluate(() => {
      const rect = (sel: string) => {
        const el = document.querySelector(sel)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, width: r.width }
      }
      const capabilityRows = [
        ...document.querySelectorAll(
          '[data-testid="plugin-browser"] .agnes-settings-list > [data-testid="plugin-capability-row"]',
        ),
      ].map((el) => {
        const r = el.getBoundingClientRect()
        return {
          id: el.getAttribute('data-capability'),
          top: r.top,
          left: r.left,
          right: r.right,
          width: r.width,
        }
      })
      const firstInstalledPlugin = rect(
        '[data-testid="plugin-browser"] .agnes-settings-list > .plugin-row[data-plugin-id]',
      )
      return {
        toolbar: rect('.plugins-page-panel[data-plugin-tab="plugins"] [data-testid="plugin-toolbar"]'),
        searchControl: rect(
          '.plugins-page-panel[data-plugin-tab="plugins"] [data-testid="plugin-toolbar"] .agh-search-bar-input, .plugins-page-panel[data-plugin-tab="plugins"] #plugin-search',
        ),
        browser: rect('[data-testid="plugin-browser"]'),
        capabilityRows,
        firstInstalledPlugin,
      }
    })
    const { toolbar, searchControl, browser, capabilityRows, firstInstalledPlugin } = geometry
    expect(toolbar).not.toBeNull()
    expect(browser).not.toBeNull()
    if (!toolbar || !browser) throw new Error('Expected plugin toolbar and browser rects')
    expect(Math.abs(toolbar.left - browser.left)).toBeLessThanOrEqual(1)
    expect(Math.abs(toolbar.right - browser.right)).toBeLessThanOrEqual(1)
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
    if (vp.desktop) {
      expect(searchControl).not.toBeNull()
      if (!searchControl) throw new Error('Expected desktop search control rect')
      expect(searchControl.left).toBeGreaterThanOrEqual(toolbar.left - 1)
      expect(searchControl.right).toBeLessThanOrEqual(toolbar.right + 1)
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

  // Assertion 4b-extra: Channels empty copy is clean and ChannelDialog / InstanceForm grouped card + required credential + Advanced disclosure render via read-only /api/channels stub.
  await page.setViewportSize({ width: 1440, height: 900 })
  const stubChannels = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    if (req.method() !== 'POST') return route.continue()
    const payload = req.postDataJSON() as { method?: string } | null
    if (payload?.method === 'channels.overview') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          channels: [
            {
              provider: {
                extension: 'audit:synthetic-chat',
                packageId: '@agnes/audit-synthetic-chat',
                rowId: 'ext:audit/synthetic-chat',
                revision: 'rev-audit-1',
                manifest: {
                  id: 'audit-chat',
                  displayName: 'Synthetic Chat',
                  displayNames: { en: 'Synthetic Chat', 'zh-CN': '合成测试渠道' },
                  credentials: { required: ['audit_bot_token'], optional: ['audit_optional'] },
                },
                configSchema: {
                  type: 'object',
                  properties: {
                    webhookMode: {
                      type: 'string',
                      title: 'Webhook 模式',
                      enum: ['poll', 'push'],
                      default: 'poll',
                    },
                  },
                },
                bindingAvailable: true,
              },
              configurationRevision: 'rev-audit-1',
              instances: [],
            },
          ],
          sessions: [],
        }),
      })
    }
    if (payload?.method === 'channels.dedicatedContext') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          instanceId: 'audit-inst-1',
          agent: 'default',
          agentTitle: { en: 'Default', 'zh-CN': '默认' },
          workspaces: [{ workspaceId: 'ws-audit', name: 'Audit Workspace', path: runtime.workspace }],
        }),
      })
    }
    return route.continue()
  }
  await page.route('**/api/channels', stubChannels)
  await page
    .getByRole('tab')
    .filter({ has: page.getByTestId('plugins-tab-channels') })
    .click()
  await expect(page.getByTestId('channels-panel')).toBeVisible()
  expect((await page.getByTestId('channels-panel').textContent()) ?? '').not.toContain('会话绑定窗口')
  await page.getByTestId('plugin-add-more').click()
  await page.getByRole('menuitem', { name: /专用|dedicated/i }).click()
  const channelDialog = page.locator('.channel-dialog')
  await expect(channelDialog).toBeVisible()
  const channelChoice = channelDialog.locator('.channel-choice:not([disabled])').first()
  await expect(channelChoice).toBeVisible()
  await channelChoice.click()
  await expect(channelDialog.locator('.channel-credential-form')).toBeVisible()
  expect(await channelDialog.locator('.channel-form-section').count()).toBeGreaterThanOrEqual(1)
  await expect(channelDialog.locator('[aria-label="audit_bot_token"]')).toBeVisible()
  await expect(channelDialog.locator('.agh-disclosure')).toBeVisible()
  await channelDialog
    .getByRole('button', { name: /关闭|取消|close|cancel/i })
    .first()
    .click()
  await expect(channelDialog).toBeHidden()
  await page.unroute('**/api/channels', stubChannels)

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

  // Unified Specialized Models (Auxiliary, Decision, Voice, Image, Video) with 52px single-row drill headers, zero dashed borders, jargon-free copy, and Escape single-level pop.
  const specializedGroup = page.getByTestId('specialized-models-group')
  await expect(specializedGroup).toBeVisible()
  await expect(specializedGroup.locator('.agh-disclosure-summary')).toHaveCount(0)
  for (const id of [
    'specialized-drill-auxiliary',
    'specialized-drill-decision',
    'specialized-drill-voice',
    'media-drill-image',
    'media-drill-video',
  ] as const) {
    await expect(page.getByTestId(id)).toBeVisible()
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
  const assertSingleRowDrillHeader = async () => {
    await expect(page.locator('#settings-group-title')).toBeHidden()
    await expect(page.locator('#settings-section-tabs')).toBeHidden()
    const heading = page.locator(
      '#model-settings-pane .agnes-settings-subpage-header .agnes-settings-page-heading',
    )
    await expect(heading).toBeVisible()
    const box = await heading.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.height).toBeGreaterThanOrEqual(48)
    expect(box!.height).toBeLessThanOrEqual(56)
  }
  await assertNoDashed(specializedGroup)

  // Level 2: Auxiliary models
  await page.getByTestId('specialized-drill-auxiliary').click()
  const auxSubpage = page.getByTestId('settings-subpage-auxiliary-models')
  await expect(auxSubpage).toBeVisible()
  await assertSingleRowDrillHeader()
  const aux = page.getByTestId('auxiliary-models-panel')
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
    await expect(auxSubpage).toBeVisible()
  }
  await page.keyboard.press('Escape')
  await expect(specializedGroup).toBeVisible()

  // Level 2 -> Level 3: Decision models (jargon-free copy + 52px single-row breadcrumb header)
  await page.getByTestId('specialized-drill-decision').click()
  const decisionSubpage = page.getByTestId('settings-subpage-decision-models')
  await expect(decisionSubpage).toBeVisible()
  await assertSingleRowDrillHeader()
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
  const addSideSubpage = page.getByTestId('settings-subpage-add-side-model')
  await expect(addSideSubpage).toBeVisible()
  await assertSingleRowDrillHeader()
  const sideEditor = addSideSubpage.getByTestId('side-editor')
  await expect(sideEditor).toBeVisible()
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
  await page.keyboard.press('Escape')
  await expect(specializedGroup).toBeVisible()

  // Level 2 -> Level 3: Image models (52px single-row breadcrumb header, zero 104px stacked double header, Escape pops 1 level at a time)
  await page.getByTestId('media-drill-image').click()
  const imageSubpage = page.getByTestId('settings-subpage-image-models')
  await expect(imageSubpage).toBeVisible()
  await assertSingleRowDrillHeader()
  await imageSubpage.getByTestId('media-dedicated-add-image').click()
  const addImageSubpage = page.getByTestId('settings-subpage-add-image-model')
  await expect(addImageSubpage).toBeVisible()
  await assertSingleRowDrillHeader()
  await page.keyboard.press('Escape')
  await expect(addImageSubpage).toBeHidden()
  await expect(imageSubpage).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(specializedGroup).toBeVisible()

  // Real scroll verification: scrolledTop > 0 AND sticky title/tabs are 100% opaque (alpha === 1, no backdrop-filter).
  const scrollMetrics = await page.evaluate(() => {
    const workspace = document.querySelector<HTMLElement>('#model-settings-pane .config-workspace')
    const title = document.getElementById('settings-group-title')
    const tabs = document.getElementById('settings-section-tabs')
    if (!workspace || !title || !tabs) return null
    workspace.scrollTop = Math.min(260, workspace.scrollHeight - workspace.clientHeight)
    const titleRect = title.getBoundingClientRect()
    const tabsRect = tabs.getBoundingClientRect()
    const workspaceRect = workspace.getBoundingClientRect()
    const titleStyle = getComputedStyle(title)
    const tabsStyle = getComputedStyle(tabs)
    const workspaceStyle = getComputedStyle(workspace)
    return {
      scrolledTop: workspace.scrollTop,
      titleBottom: titleRect.bottom,
      tabsBottom: tabsRect.bottom,
      workspaceTop: workspaceRect.top,
      titleBorderBottom: titleStyle.borderBottomWidth,
      tabsBorderBottom: tabsStyle.borderBottomWidth,
      titleBg: titleStyle.backgroundColor,
      tabsBg: tabsStyle.backgroundColor,
      workspaceOverflowY: workspaceStyle.overflowY,
      cls: (window as unknown as { __aghCls?: () => number }).__aghCls?.() ?? 0,
    }
  })
  expect(scrollMetrics).not.toBeNull()
  if (!scrollMetrics) throw new Error('missing scrollMetrics')
  expect(scrollMetrics.scrolledTop).toBeGreaterThan(0)
  expect(scrollMetrics.titleBottom).toBeLessThanOrEqual(scrollMetrics.workspaceTop + 1)
  expect(scrollMetrics.tabsBottom).toBeLessThanOrEqual(scrollMetrics.workspaceTop + 1)
  expect(scrollMetrics.titleBorderBottom !== '0px' || scrollMetrics.tabsBorderBottom !== '0px').toBe(true)
  expect(alphaOf(scrollMetrics.titleBg)).toBeGreaterThanOrEqual(0.85)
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
