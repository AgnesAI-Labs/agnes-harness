/**
 * The panel in a real browser, served the way the AGH page serves it: its own stylesheet must load under the page's
 * CSP and lay the views out, and the controls must be the AGH ones. The happy-dom tests check behaviour only and never
 * saw that the panel rendered as unstyled HTML when its stylesheet was an inline <style> the CSP refused.
 */
import { expect, type Page, test } from '@playwright/test'
import { openPanel, panelBundle, type Scenario } from './helpers/browser.js'

const feishuSettings: Scenario = {
  route: { page: 'settings', query: { group: 'source', source: 'feishu' } },
  language: 'zh-CN',
}
const box = (page: Page, selector: string) =>
  page
    .locator(selector)
    .first()
    .evaluate((node) => {
      const style = getComputedStyle(node)
      const rect = node.getBoundingClientRect()
      return {
        tag: node.tagName,
        display: style.display,
        maxWidth: style.maxWidth,
        borderWidth: style.borderTopWidth,
        borderRadius: Number.parseFloat(style.borderTopLeftRadius),
        background: style.backgroundColor,
        width: rect.width,
        height: rect.height,
        left: rect.left,
        top: rect.top,
      }
    })

test.beforeAll(async () => {
  test.setTimeout(120_000)
  await panelBundle()
})

for (const theme of ['light', 'dark'] as const)
  test(`the panel stylesheet loads under the page CSP and lays out the settings (${theme})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const opened = await openPanel(page, feishuSettings, { theme })
    await expect(page.locator('#dt-source-feishu')).toBeVisible()
    expect(opened.violations).toEqual([])
    // The page column, the outlined source card and the settings side list come from the panel's stylesheet.
    expect((await box(page, '.dt-page')).maxWidth).toBe('960px')
    const card = await box(page, '#dt-source-feishu')
    expect(card.borderWidth).toBe('1px')
    expect(card.borderRadius).toBeGreaterThanOrEqual(12)
    expect(card.background).not.toBe('rgba(0, 0, 0, 0)')
    expect((await box(page, '.dt-settings')).display).toBe('grid')
    // One row of page tabs: the settings groups are a side list, not a second row of tabs.
    const first = await box(page, '.dt-settings-link >> nth=0')
    const second = await box(page, '.dt-settings-link >> nth=1')
    expect(second.left).toBe(first.left)
    expect(second.top).toBeGreaterThan(first.top)
    expect(await page.locator('.dt-settings-picker').isVisible()).toBe(false)
    // The switch is the AGH switch: a small pill track with its handle, not an empty square box.
    const toggle = await box(page, '#dt-source-feishu [role="switch"]')
    expect(toggle.height).toBeLessThanOrEqual(24)
    expect(toggle.width).toBeGreaterThan(toggle.height)
    expect(toggle.borderRadius).toBeGreaterThanOrEqual(toggle.height / 2 - 1)
    const handle = await box(page, '#dt-source-feishu [role="switch"] .ant-switch-handle')
    expect(handle.width).toBeGreaterThan(0)
    // The help affordance is a quiet icon, not a bordered button.
    const help = await box(page, '#dt-source-feishu .dt-info')
    expect(help.tag).not.toBe('BUTTON')
    expect(help.borderWidth).toBe('0px')
    expect(help.width).toBeLessThanOrEqual(20)
    const feishu = page.locator('#dt-source-feishu')
    const receive = feishu.getByRole('combobox', { name: '接收', exact: true }).first()
    if (!(await receive.isVisible())) await feishu.getByRole('button', { name: '添加', exact: true }).click()
    await receive.click()
    const list = page.locator(`[id="${await receive.getAttribute('aria-controls')}"]`)
    const selected = list.getByRole('option', { name: '仅 @', selected: true })
    await expect(list).toHaveCSS('padding', '8px')
    await expect(list).toHaveCSS('min-width', '170px')
    await expect(list).toHaveCSS('max-width', '320px')
    await expect(selected).toHaveCSS('height', '36px')
    if (theme === 'light') {
      await expect(list).toHaveCSS('background-color', 'rgb(255, 255, 255)')
      await expect(selected).toHaveCSS('background-color', 'rgb(241, 241, 242)')
    }
    await list.getByRole('option', { name: '全部消息', exact: true }).click()
    await expect(receive).toHaveText('全部消息')
    expect(opened.violations).toEqual([])
  })

/** The size AGH's own settings switch takes from its tokens: track width and height, and the knob. */
const switchTokens = (page: Page) =>
  page.evaluate(() => {
    const px = (token: string) => {
      const probe = document.createElement('div')
      probe.style.width = `var(${token})`
      document.body.append(probe)
      const width = probe.getBoundingClientRect().width
      probe.remove()
      return width
    }
    return { width: px('--switch-width'), height: px('--switch-height'), knob: px('--switch-knob') }
  })
const switchGeometry = (page: Page) =>
  page.locator('.dt-switch[role="switch"]').evaluateAll((nodes) =>
    nodes.map((node) => {
      const track = node.getBoundingClientRect()
      const knob = (node.querySelector('.ant-switch-handle') ?? node).getBoundingClientRect()
      const checked = node.getAttribute('aria-checked') === 'true'
      return {
        label: node.getAttribute('aria-label'),
        checked,
        width: track.width,
        height: track.height,
        knob: { width: knob.width, height: knob.height },
        // From the knob's centre to the track's, and from the knob to the end it rests against.
        offCentre: knob.top + knob.height / 2 - (track.top + track.height / 2),
        inset: checked ? track.right - knob.right : knob.left - track.left,
      }
    }),
  )

for (const theme of ['light', 'dark'] as const)
  test(`every panel switch is AGH's 34×20 switch with its 16px knob centred, and the antd tooltip is styled (${theme})`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 900 })
    const opened = await openPanel(page, feishuSettings, { theme })
    await expect(page.locator('#dt-source-feishu [role="switch"]').first()).toBeVisible()
    const size = await switchTokens(page)
    expect(size).toEqual({ width: 34, height: 20, knob: 16 })
    const switches = await switchGeometry(page)
    expect(switches.length).toBeGreaterThanOrEqual(2)
    expect(switches.some((item) => item.checked)).toBe(true)
    for (const item of switches) {
      expect(item.width, `${item.label} track width`).toBeCloseTo(size.width, 0)
      expect(item.height, `${item.label} track height`).toBeCloseTo(size.height, 0)
      expect(item.knob, `${item.label} knob`).toEqual({ width: size.knob, height: size.knob })
      expect(Math.abs(item.offCentre), `${item.label} knob is vertically centred`).toBeLessThanOrEqual(0.5)
      expect(item.inset, `${item.label} knob rests at its end`).toBeCloseTo((size.height - size.knob) / 2, 0)
    }
    // Another antd control in the panel gets antd's styles too: the help tooltip is a positioned, filled bubble.
    await page.locator('#dt-source-feishu .dt-info').first().hover()
    const tooltip = page.locator('.ant-tooltip:not(.ant-tooltip-hidden)')
    await expect(tooltip).toBeVisible()
    const bubble = await tooltip.evaluate((node) => {
      const container = node.querySelector('.ant-tooltip-container') ?? node
      return {
        position: getComputedStyle(node).position,
        background: getComputedStyle(container).backgroundColor,
        radius: Number.parseFloat(getComputedStyle(container).borderTopLeftRadius),
      }
    })
    expect(bubble.position).toBe('absolute')
    expect(bubble.background).not.toBe('rgba(0, 0, 0, 0)')
    expect(bubble.radius).toBeGreaterThan(0)
    expect(opened.violations).toEqual([])
  })

test('a narrow panel replaces the settings side list with one picker', async ({ page }) => {
  await page.setViewportSize({ width: 400, height: 900 })
  const opened = await openPanel(page, feishuSettings)
  await expect(page.locator('#dt-source-feishu')).toBeVisible()
  expect(opened.violations).toEqual([])
  await expect(page.locator('.dt-settings-nav')).toBeHidden()
  await expect(page.locator('.dt-settings-picker')).toBeVisible()
  // Nothing spills past the right edge of the page.
  const overflow = await page.evaluate(() => {
    const host = document.getElementById('home-page-host')
    return host ? host.scrollWidth - host.clientWidth : Number.NaN
  })
  expect(overflow).toBeLessThanOrEqual(0)
})

for (const [group, label] of [
  ['source', '来源'],
  ['eval', '评估'],
] as const)
  test(`the wheel reaches the bottom of Settings ${label}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 640 })
    await openPanel(page, { route: { page: 'settings', query: { group } }, language: 'zh-CN' })
    const history = page.getByRole('button', { name: '配置历史', exact: true })
    await expect(history).toBeAttached()
    await expect(history).not.toBeInViewport()
    await page.getByRole('heading', { name: label, exact: true, level: 2 }).hover()
    await page.mouse.wheel(0, 3000)
    await expect(history).toBeInViewport({ ratio: 1 })
  })

test('the offline state is the AGH empty state', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  const opened = await openPanel(page, { route: { page: 'overview' }, language: 'zh-CN', offline: true })
  const empty = page.locator('.dt-empty.agh-empty-state')
  await expect(empty).toBeVisible()
  expect(opened.violations).toEqual([])
  expect((await box(page, '.dt-empty .agh-empty-state-icon')).width).toBeGreaterThan(0)
  expect((await box(page, '.dt-page')).maxWidth).toBe('960px')
})
