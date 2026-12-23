/**
 * The panel in a real browser, served the way the AGH page serves it: its own stylesheet must load under the page's
 * CSP and lay the views out, and the controls must be the AGH ones. The happy-dom tests check behaviour only and never
 * saw that the panel rendered as unstyled HTML when its stylesheet was an inline <style> the CSP refused.
 */
import { expect, type Page, test } from '@playwright/test'
import { SETTINGS_GROUPS } from '../src/route.js'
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
    expect((await box(page, '.dt-column')).maxWidth).toBe('776px')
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
  await page.setViewportSize({ width: 390, height: 900 })
  const opened = await openPanel(page, feishuSettings)
  await expect(page.locator('#dt-source-feishu')).toBeVisible()
  expect(opened.violations).toEqual([])
  await expect(page.locator('.dt-settings-nav')).toBeHidden()
  const picker = page.locator('.dt-settings-picker[role="combobox"]')
  await expect(picker).toBeVisible()
  await expect(picker).toHaveCSS('min-height', '44px')
  await picker.focus()
  await page.keyboard.press('ArrowDown')
  await expect(picker).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Escape')
  await expect(picker).toBeFocused()
  await expect(picker).toHaveAttribute('aria-expanded', 'false')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  const matrix = page.locator('.dt-table-scroll')
  await expect(matrix).toBeVisible()
  await matrix.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => matrix.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0)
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
  expect((await box(page, '.dt-column')).maxWidth).toBe('776px')
})

for (const [group, tablist, lastTab] of [
  ['prompts', '查看方式', '历史'],
  ['eval', '在各来源上', 'GitHub'],
] as const)
  for (const width of [1280, 390])
    test(`${group} detail tabs match the shared page tabs at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      await openPanel(page, { route: { page: 'settings', query: { group } }, language: 'zh-CN' })
      const details = page.getByRole('group', { name: tablist, exact: true })
      const tabs = details.getByRole('tablist')
      await expect(tabs.getByRole('tab', { selected: true })).toBeVisible()
      await tabs.getByRole('tab', { selected: true }).focus()
      await page.keyboard.press('End')
      const tab = tabs.getByRole('tab').filter({ hasText: lastTab })
      await expect(tab).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(tab).toHaveAttribute('aria-selected', 'true')

      const panelId = await tab.getAttribute('aria-controls')
      await expect(page.locator(`[id="${panelId}"][role="tabpanel"]`)).toBeVisible()
      const primary = await box(page, '#dt .ant-tabs-tab-active')
      const detail = await box(page, '.dt-detail-tabs .ant-tabs-tab-active')
      expect(detail.height).toBe(primary.height)
      await expect(details.locator('.ant-tabs-ink-bar')).toHaveCSS('height', '1px')
    })

for (const width of [1280, 390]) {
  test(`source save and setup retry use AGH action sizes and spacing at ${width}px`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 900 })
    const recoveryHint = 'Set the CLI path and try again.'
    await openPanel(page, {
      ...feishuSettings,
      setupProblem: 'repositoryUnset',
      sourceSaveError: [
        'GitHub CLI probe failed.',
        'Checked the configured executable.',
        'Checked the default install locations.',
        'No executable was found.',
        recoveryHint,
      ].join('\n'),
    })
    const feishu = page.locator('#dt-source-feishu')
    const github = page.locator('#dt-source-github')
    await feishu.getByRole('switch', { name: '运行来源：飞书', exact: true }).click()
    const savebar = feishu.locator('.dt-savebar')
    const save = savebar.getByRole('button', { name: '保存', exact: true })
    const discard = savebar.getByRole('button', { name: '放弃修改', exact: true })
    const notice = github.getByRole('alert')
    const retry = notice.getByRole('button', { name: '重新检查', exact: true })
    await expect(notice).toContainText('GitHub 来源没有设置监听的仓库')
    for (const button of [save, discard, retry]) {
      await expect(button).toBeEnabled()
      await expect(button).toHaveCSS('height', '36px')
      await expect(button).toHaveCSS('border-radius', '12px')
      await expect(button).toHaveCSS('box-shadow', 'none')
      await expect(button).toHaveCSS('font-weight', '400')
    }
    await expect(savebar.locator('.dt-savebar-actions')).toHaveCSS('gap', '12px')
    await expect(savebar).toHaveCSS('padding', '16px')
    await expect(notice).toHaveCSS('gap', '12px')
    const current = await feishu.boundingBox()
    const next = await github.boundingBox()
    expect(current && next && next.y - current.y - current.height).toBeCloseTo(28, 0)
    const row = feishu.locator('.dt-rows-item').first()
    const field = await row.getByRole('combobox').boundingBox()
    const remove = await row.getByRole('button').boundingBox()
    expect(field && remove && field.x + field.width < remove.x).toBe(true)
    expect(
      field && remove && Math.abs(field.y + field.height / 2 - remove.y - remove.height / 2),
    ).toBeLessThan(1)
    if (process.env.AGH_SUPERAGENT_SCREENSHOTS === '1') {
      await notice.scrollIntoViewIfNeeded()
      await page.screenshot({ path: info.outputPath('source-actions.png'), animations: 'disabled' })
    }

    await github.getByRole('textbox', { name: '智能体的 GitHub CLI', exact: true }).fill('gh-broken-long')
    const githubSavebar = github.locator('.dt-savebar')
    const githubSave = githubSavebar.getByRole('button', { name: '保存', exact: true })
    await githubSave.click()
    const diagnostic = githubSavebar.getByRole('alert')
    await expect(diagnostic).toContainText(recoveryHint)
    const clipped = await diagnostic.evaluate((node) => node.scrollHeight > node.clientHeight)
    expect(clipped).toBe(false)
    const errorBox = await diagnostic.boundingBox()
    const saveBox = await githubSave.boundingBox()
    expect(errorBox && saveBox && errorBox.y + errorBox.height < saveBox.y).toBe(true)
    await expect(githubSave).toBeEnabled()
  })
}

const routes: { name: string; route: Scenario['route']; content: string }[] = [
  { name: 'overview', route: { page: 'overview' }, content: '.dt-section' },
  { name: 'source', route: { page: 'source' }, content: '.dt-status-head' },
  { name: 'trigger', route: { page: 'trigger' }, content: '.dt-status-head' },
  { name: 'eval', route: { page: 'eval' }, content: '.dt-status-head' },
  { name: 'execution', route: { page: 'execution' }, content: '.dt-status-head' },
  ...SETTINGS_GROUPS.map((group) => ({
    name: `settings-${group}`,
    route: { page: 'settings' as const, query: { group } },
    content: '.dt-settings-body > :not(h2)',
  })),
  { name: 'thread', route: { page: 'trigger', id: 'feishu:oc_1:om_root' }, content: '.dt-page-head h2' },
  { name: 'ticket', route: { page: 'execution', id: 't1' }, content: '.dt-page-head h2' },
]

for (const { name, route, content } of routes)
  for (const language of ['en', 'zh-CN'] as const)
    for (const theme of ['light', 'dark'] as const)
      for (const width of [1280, 390]) {
        test(`AGH layout / ${name} / ${language} / ${theme} / ${width}`, async ({ page }, info) => {
          await page.setViewportSize({ width, height: 900 })
          const opened = await openPanel(
            page,
            { route, language, ...(route.page === 'overview' && { setupProblem: 'repositoryUnset' }) },
            { theme },
          )
          await expect(page.locator(`.dt-main ${content}`).first()).toBeVisible()
          const title = page.locator('.dt-head h1')
          await expect(title).toHaveCSS('font-size', '20px')
          await expect(title).toHaveCSS('font-weight', '600')
          await expect(page.locator('.dt-column')).toHaveCSS('max-width', '776px')
          await expect(page.locator('.dt-btn.agh-btn--sm:not(.agh-btn--icon)')).toHaveCount(0)
          if (route.page === 'overview') {
            const problem = page.locator('.dt-att').first()
            const list = page.locator('.dt-list').filter({ has: page.locator('.dt-att') })
            await expect(problem.locator('.dt-att-what')).toHaveCSS('font-size', '14px')
            await expect(problem.locator('.dt-att-what')).toHaveCSS('font-weight', '500')
            await expect(problem.locator('.dt-hint').first()).toHaveCSS('font-size', '12px')
            await expect(problem.getByRole('button', { name: /重新检查|check again/i })).toHaveCSS(
              'height',
              '36px',
            )
            await expect(list).toHaveCSS('padding-inline', '16px')
          }
          const overflows = await page
            .locator('#home-page-host, .dt-main')
            .evaluateAll((nodes) => nodes.map((node) => node.scrollWidth - node.clientWidth))
          expect(Math.max(...overflows)).toBeLessThanOrEqual(1)
          expect(opened.violations).toEqual([])
          if (process.env.AGH_SUPERAGENT_SCREENSHOTS === '1') {
            await page.screenshot({ path: info.outputPath('panel.png'), animations: 'disabled' })
          }
        })
      }
