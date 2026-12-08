import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { build } from 'esbuild'
import { inCssLayer, readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'
import { tabsAria } from '../../../tools/web-tabs-aria.mjs'

const root = resolve(import.meta.dirname, '../../..')
const css = [
  readWebStyleSource(resolve(root, 'packages/web/public/style.css')),
  inCssLayer(readFileSync(createRequire(import.meta.url).resolve('antd/dist/antd.css'), 'utf8'), 'vendor'),
  readWebUiStyleSource(resolve(root, 'packages/web-ui/src/tokens.css')),
].join('\n')

async function settled(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() => ({
        preparing: [...document.querySelectorAll('[class]')].some((node) =>
          [...node.classList].some((name) => /^ant-.*-(?:appear|enter|leave)-(?:prepare|start)$/.test(name)),
        ),
        running: document
          .getAnimations()
          .filter(
            (animation) =>
              animation.playState === 'running' &&
              Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity),
          ).length,
      })),
    )
    .toEqual({ preparing: false, running: 0 })
}

test('narrow 5-tab hit targeting (320/360/390px), CopyableValue 44x44 touch target, and inline choice pills', async ({
  page,
}) => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: resolve(root, 'packages/web-ui'),
      contents: `
    import React, { useState } from 'react'
    import { createAntdRoot } from './src/antd-root.js'
    import { Button } from './src/ui/button.js'
    import { CopyableValue } from './src/ui/copy-value.js'
    import { SettingsChoice, SettingsGroup } from './src/settings-layout.js'
    import { Tabs } from './src/ui/tabs.js'
    function Probe() {
      const [enTab, setEnTab] = useState('overview')
      const [zhTab, setZhTab] = useState('overview')
      const [mode, setMode] = useState('metadata')
      return <main style={{ padding: '0 16px' }}>
        <div id="en-tabs">
          <p data-testid="en-active">{enTab}</p>
          <Tabs
            aria-label="English plugin tabs"
            activeKey={enTab}
            onChange={setEnTab}
            items={[
              ['overview', 'Overview'],
              ['settings', 'Settings'],
              ['permissions', 'Permissions & trust'],
              ['versions', 'Versions'],
              ['docs', 'Docs'],
            ].map(([key, label]) => ({ key, label, children: <p>{label} pane</p> }))}
          />
        </div>
        <div id="zh-tabs">
          <p data-testid="zh-active">{zhTab}</p>
          <Tabs
            aria-label="Chinese plugin tabs"
            activeKey={zhTab}
            onChange={setZhTab}
            items={[
              ['overview', '概览'],
              ['settings', '设置'],
              ['permissions', '权限与信任'],
              ['versions', '版本'],
              ['docs', '文档'],
            ].map(([key, label]) => ({ key, label, children: <p>{label} pane</p> }))}
          />
        </div>
        <div id="copy-probe" style={{ display: 'grid', gap: 12, marginTop: 12 }}>
          <CopyableValue id="copy-short" label="Short digest" value="sha256-short" />
          <CopyableValue id="copy-long" label="Long digest" value={'sha256-' + 'a'.repeat(64)} />
          <Button id="copy-sibling">Sibling action</Button>
        </div>
        <form id="config-form" style={{ marginTop: 12 }}>
          <SettingsGroup as="fieldset" className="agnes-settings-choices agnes-settings-choices--inline" id="inline-choices">
            <SettingsChoice
              type="radio"
              name="policy"
              label="Metadata only"
              checked={mode === 'metadata'}
              onChange={() => setMode('metadata')}
            />
            <SettingsChoice
              type="radio"
              name="policy"
              label="Include prompts & outputs"
              checked={mode === 'full'}
              onChange={() => setMode('full')}
            />
          </SettingsGroup>
        </form>
      </main>
    }
    createAntdRoot(document.getElementById('fixture')).render(<Probe />)
  `,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    format: 'iife',
    plugins: [tabsAria],
  })
  const probeScript = result.outputFiles[0]?.text ?? ''
  await page.setContent(
    `<!doctype html><html lang="en"><head><title>V5 R2 probes</title><style>${css}
      body { display: block; margin: 0; }
    </style></head><body><div id="fixture"></div></body></html>`,
  )
  await page.addScriptTag({ content: probeScript })

  // Grok P1-1 + P2-3: 320, 360, 390px en & zh-CN 5-tab single-line horizontal scroll + hit targeting, 0 doc overflow.
  for (const width of [320, 360, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await settled(page)
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth),
      `viewport ${width}px has zero horizontal overflow`,
    ).toBeLessThanOrEqual(0)

    for (const [containerId, activeTestId, keys] of [
      ['en-tabs', 'en-active', ['overview', 'settings', 'permissions', 'versions', 'docs']],
      ['zh-tabs', 'zh-active', ['overview', 'settings', 'permissions', 'versions', 'docs']],
    ] as const) {
      // Walk every tab forward and then return to the first tab to catch transform/scroll conflicts.
      for (const tabIndex of [0, 1, 2, 3, 4, 0]) {
        const expectedKey = keys[tabIndex]
        if (!expectedKey) throw new Error(`missing expected key at index ${tabIndex}`)
        const target = await page.evaluate(
          ({ id, index }) => {
            const wrap = document.querySelector<HTMLElement>(`#${id} .ant-tabs-nav-wrap`)
            const tabs = [...document.querySelectorAll<HTMLElement>(`#${id} .ant-tabs-tab`)]
            const tab = tabs[index]
            const btn = tab?.querySelector<HTMLElement>('.ant-tabs-tab-btn')
            if (!wrap || !tab || !btn) return { ok: false as const, reason: 'missing tab' }
            tab.scrollIntoView({ block: 'nearest', inline: 'center' })
            const wrapRect = wrap.getBoundingClientRect()
            const tabRect = tab.getBoundingClientRect()
            const range = document.createRange()
            range.selectNodeContents(btn)
            const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0)
            const lineCount = new Set(rects.map((r) => Math.round(r.top))).size
            const first = rects[0]
            const last = rects[rects.length - 1]
            const textInside = rects.every((r) => r.left >= tabRect.left - 1 && r.right <= tabRect.right + 1)
            const visibleInWrap = tabRect.left >= wrapRect.left - 1 && tabRect.right <= wrapRect.right + 1
            const startPoint = first
              ? { x: Math.min(first.right - 1, first.left + 2), y: first.top + first.height / 2 }
              : null
            const endPoint = last
              ? { x: Math.max(last.left + 1, last.right - 2), y: last.top + last.height / 2 }
              : null
            const startHit = startPoint ? document.elementFromPoint(startPoint.x, startPoint.y) : null
            const endHit = endPoint ? document.elementFromPoint(endPoint.x, endPoint.y) : null
            return {
              ok:
                lineCount === 1 &&
                textInside &&
                visibleInWrap &&
                tabRect.height >= 43.5 &&
                !!startHit?.closest('.ant-tabs-tab') &&
                startHit.closest('.ant-tabs-tab') === tab &&
                !!endHit?.closest('.ant-tabs-tab') &&
                endHit.closest('.ant-tabs-tab') === tab,
              lineCount,
              textInside,
              visibleInWrap,
              tabHeight: tabRect.height,
              startPoint,
              endPoint,
              label: btn.textContent,
              docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            }
          },
          { id: containerId, index: tabIndex },
        )
        expect(target.ok, `${containerId}[${tabIndex}] at ${width}px: ${JSON.stringify(target)}`).toBe(true)
        if (!target.ok || !target.startPoint || !target.endPoint)
          throw new Error(`missing target for ${containerId}[${tabIndex}]`)
        expect(target.docOverflow).toBeLessThanOrEqual(0)
        await page.mouse.click(target.endPoint.x, target.endPoint.y)
        await expect(page.getByTestId(activeTestId)).toHaveText(expectedKey)
        await page.mouse.click(target.startPoint.x, target.startPoint.y)
        await expect(page.getByTestId(activeTestId)).toHaveText(expectedKey)
        await settled(page)
      }
    }
  }

  // P2-4: CopyableValue single-line & multi-line 44x44 actual hit target at 390px without overflow or sibling overlap.
  await page.setViewportSize({ width: 390, height: 844 })
  await settled(page)
  for (const id of ['copy-short', 'copy-long']) {
    const hit = await page.evaluate((targetId) => {
      const box = document.getElementById(targetId)
      const btn = box?.querySelector<HTMLButtonElement>('button')
      const sibling = document.getElementById('copy-sibling')
      if (!box || !btn || !sibling) return null
      const rect = btn.getBoundingClientRect()
      const cx = Math.round(rect.left + rect.width / 2)
      const cy = Math.round(rect.top + rect.height / 2)
      const hitsBtn = (x: number, y: number) => {
        const el = document.elementFromPoint(x, y)
        return el === btn || (el !== null && btn.contains(el))
      }
      let minX = cx,
        maxX = cx,
        minY = cy,
        maxY = cy
      while (hitsBtn(minX - 1, cy)) minX--
      while (hitsBtn(maxX + 1, cy)) maxX++
      while (hitsBtn(cx, minY - 1)) minY--
      while (hitsBtn(cx, maxY + 1)) maxY++
      const sibRect = sibling.getBoundingClientRect()
      const sibHit = document.elementFromPoint(
        sibRect.left + sibRect.width / 2,
        sibRect.top + sibRect.height / 2,
      )
      return {
        hitWidth: maxX - minX + 1,
        hitHeight: maxY - minY + 1,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        siblingOwnHit: sibHit === sibling || (sibHit !== null && sibling.contains(sibHit)),
      }
    }, id)
    if (!hit) throw new Error(`missing hit measurement for ${id}`)
    expect(hit.hitWidth, `${id} horizontal hit`).toBeGreaterThanOrEqual(44)
    expect(hit.hitHeight, `${id} vertical hit`).toBeGreaterThanOrEqual(44)
    expect(hit.docOverflow).toBeLessThanOrEqual(0)
    expect(hit.siblingOwnHit).toBe(true)
  }

  // P2-7: Inline segmented-pill radios style real .appearance-option nodes at 1440px and 390px without overflow.
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await settled(page)
    const pills = await page.evaluate(() => {
      const group = document.getElementById('inline-choices')
      const [first, second] = [
        ...document.querySelectorAll<HTMLElement>('#inline-choices .appearance-option'),
      ]
      if (!group || !first || !second) return null
      const checkedStyle = getComputedStyle(first)
      const uncheckedStyle = getComputedStyle(second)
      return {
        display: getComputedStyle(group).display,
        checkedBg: checkedStyle.backgroundColor,
        uncheckedBg: uncheckedStyle.backgroundColor,
        checkedShadow: checkedStyle.boxShadow,
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }
    })
    if (!pills) throw new Error('missing inline choice pill measurement')
    expect(pills.checkedBg).not.toBe(pills.uncheckedBg)
    expect(pills.checkedShadow).not.toBe('none')
    expect(pills.docOverflow).toBeLessThanOrEqual(0)
  }
})

test('narrow Tabs auto-reveal controlled/resized active tabs, preserve manual scroll, vertical start tabs and editable-card add action', async ({
  page,
}) => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: resolve(root, 'packages/web-ui'),
      contents: `
    import React, { useState } from 'react'
    import { createAntdRoot } from './src/antd-root.js'
    import { Tabs } from './src/ui/tabs.js'
    const fiveItems = [
      ['overview', 'Overview'],
      ['settings', 'Settings'],
      ['permissions', 'Permissions & trust'],
      ['versions', 'Versions'],
      ['docs', 'Docs'],
    ].map(([key, label]) => ({ key, label, children: <p>{label} pane</p> }))
    const twelveItems = Array.from({ length: 12 }, (_, idx) => ({
      key: 'v-' + (idx + 1),
      label: 'Section ' + (idx + 1),
      children: <p>Section {idx + 1} pane</p>,
    }))
    function Probe() {
      const [initialLast, setInitialLast] = useState('docs')
      const [controlled, setControlled] = useState('overview')
      const [rerenderCount, setRerenderCount] = useState(0)
      const [resizeTab, setResizeTab] = useState('overview')
      const [kbResizeTab, setKbResizeTab] = useState('overview')
      const [verticalTab, setVerticalTab] = useState('v-12')
      const [editItems, setEditItems] = useState(fiveItems)
      const [editActive, setEditActive] = useState('overview')
      const [addCount, setAddCount] = useState(0)
      return <main style={{ padding: '0 16px' }}>
        <div id="initial-last-tabs">
          <Tabs aria-label="Initial last" activeKey={initialLast} onChange={setInitialLast} items={fiveItems} />
        </div>
        <div id="controlled-tabs">
          <button id="jump-docs" type="button" onClick={() => setControlled('docs')}>Jump Docs</button>
          <button id="jump-overview" type="button" onClick={() => setControlled('overview')}>Jump Overview</button>
          <button id="rerender-tabs" type="button" onClick={() => setRerenderCount((n) => n + 1)}>Rerender {rerenderCount}</button>
          <p data-testid="controlled-active">{controlled}</p>
          <Tabs aria-label="Controlled" activeKey={controlled} onChange={setControlled} items={fiveItems} />
        </div>
        <div id="resize-tabs">
          <Tabs aria-label="Resize" activeKey={resizeTab} onChange={setResizeTab} items={fiveItems} />
        </div>
        <div id="kb-resize-tabs">
          <button id="kb-reset" type="button" onClick={() => setKbResizeTab('overview')}>Reset KB</button>
          <p data-testid="kb-active">{kbResizeTab}</p>
          <Tabs aria-label="Keyboard resize" activeKey={kbResizeTab} onChange={setKbResizeTab} items={fiveItems} />
        </div>
        <div id="vertical-tabs">
          <p data-testid="vertical-active">{verticalTab}</p>
          <Tabs
            aria-label="Vertical start"
            tabPlacement="start"
            style={{ height: 150 }}
            activeKey={verticalTab}
            onChange={setVerticalTab}
            items={twelveItems}
          />
        </div>
        <div id="editable-tabs">
          <p data-testid="add-count">{addCount}</p>
          <Tabs
            aria-label="Editable"
            type="editable-card"
            activeKey={editActive}
            onChange={setEditActive}
            onEdit={(_targetKey, action) => {
              if (action === 'add') {
                setAddCount((count) => {
                  const next = count + 1
                  setEditItems((prev) => [...prev, { key: 'new-' + next, label: 'New ' + next, children: <p>New</p> }])
                  setEditActive('new-' + next)
                  return next
                })
              }
            }}
            items={editItems}
          />
        </div>
      </main>
    }
    createAntdRoot(document.getElementById('fixture')).render(<Probe />)
  `,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    format: 'iife',
    plugins: [tabsAria],
  })
  const probeScript = result.outputFiles[0]?.text ?? ''

  const measureActiveVisibleX = (containerId: string) =>
    page.evaluate((id) => {
      const wrap = document.querySelector<HTMLElement>(`#${id} .ant-tabs-nav-wrap`)
      const active = document.querySelector<HTMLElement>(`#${id} .ant-tabs-tab-active`)
      if (!wrap || !active) return null
      const wrapRect = wrap.getBoundingClientRect()
      const tabRect = active.getBoundingClientRect()
      return {
        key: active.getAttribute('data-node-key'),
        scrollLeft: wrap.scrollLeft,
        visible: tabRect.left >= wrapRect.left - 1 && tabRect.right <= wrapRect.right + 1,
        tabLeft: tabRect.left,
        tabRight: tabRect.right,
        wrapLeft: wrapRect.left,
        wrapRight: wrapRect.right,
      }
    }, containerId)

  // 1. P2-A path 1: Mounting directly at narrow 390/360/320px with last tab selected auto-reveals Docs.
  for (const width of [390, 360, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await page.setContent(
      `<!doctype html><html lang="en"><head><title>V5 R4 Tabs</title><style>${css}
        body { display: block; margin: 0; }
      </style></head><body><div id="fixture"></div></body></html>`,
    )
    await page.addScriptTag({ content: probeScript })
    await settled(page)
    await expect
      .poll(() => measureActiveVisibleX('initial-last-tabs'), {
        message: `initial last tab visible at ${width}px`,
      })
      .toMatchObject({ key: 'docs', visible: true })
  }

  // 2. P2-A path 2: External controlled activeKey changes auto-reveal Docs and Overview without focus inside nav.
  await page.setViewportSize({ width: 390, height: 844 })
  await settled(page)
  await page.click('#jump-docs')
  await expect(page.getByTestId('controlled-active')).toHaveText('docs')
  await expect
    .poll(() => measureActiveVisibleX('controlled-tabs'), { message: 'controlled jump to Docs' })
    .toMatchObject({ key: 'docs', visible: true })
  await page.click('#jump-overview')
  await expect(page.getByTestId('controlled-active')).toHaveText('overview')
  await expect
    .poll(() => measureActiveVisibleX('controlled-tabs'), { message: 'controlled jump back to Overview' })
    .toMatchObject({ key: 'overview', visible: true })

  // 3. P2-A manual horizontal scroll preservation: manually scrolling + ordinary re-render does not snap back; clicking visible Docs works.
  await page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('#controlled-tabs .ant-tabs-nav-wrap')
    if (wrap) wrap.scrollLeft = wrap.scrollWidth
  })
  await settled(page)
  const scrolledLeftBefore = await page.evaluate(
    () => document.querySelector<HTMLElement>('#controlled-tabs .ant-tabs-nav-wrap')?.scrollLeft ?? 0,
  )
  expect(scrolledLeftBefore).toBeGreaterThan(20)
  await page.click('#rerender-tabs')
  await settled(page)
  const scrolledLeftAfter = await page.evaluate(
    () => document.querySelector<HTMLElement>('#controlled-tabs .ant-tabs-nav-wrap')?.scrollLeft ?? 0,
  )
  expect(scrolledLeftAfter).toBe(scrolledLeftBefore)
  await page.locator('#controlled-tabs .ant-tabs-tab', { hasText: 'Docs' }).click()
  await expect(page.getByTestId('controlled-active')).toHaveText('docs')

  // 4. P2-A path 3a: Cross-breakpoint shrink (1100px -> 390px) while Docs is clicked & focused keeps Docs in view.
  await page.setViewportSize({ width: 1100, height: 844 })
  await settled(page)
  await page.locator('#resize-tabs .ant-tabs-tab', { hasText: 'Docs' }).click()
  await expect(page.locator('#resize-tabs .ant-tabs-tab-active')).toHaveAttribute('data-node-key', 'docs')
  await page.setViewportSize({ width: 390, height: 844 })
  await settled(page)
  await expect
    .poll(() => measureActiveVisibleX('resize-tabs'), {
      message: 'Docs stays visible after 1100 -> 390 shrink',
    })
    .toMatchObject({ key: 'docs', visible: true })

  // 4b. P2-A path 3b: Pure keyboard path — Overview selected at 1100px, Tab + End focuses Docs (aria-selected=false),
  // shrinking to 390/360/320px keeps DOM focus on Docs, Overview selected, Docs bounds inside nav wrap, and Enter selects Docs.
  for (const width of [390, 360, 320]) {
    await page.setViewportSize({ width: 1100, height: 844 })
    await settled(page)
    await page.click('#kb-reset')
    await expect(page.getByTestId('kb-active')).toHaveText('overview')
    await page.keyboard.press('Tab')
    await page.keyboard.press('End')
    await page.setViewportSize({ width, height: 844 })
    await settled(page)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const wrap = document.querySelector<HTMLElement>('#kb-resize-tabs .ant-tabs-nav-wrap')
            const overviewTab = document.querySelector<HTMLElement>(
              '#kb-resize-tabs .ant-tabs-tab[data-node-key="overview"] .ant-tabs-tab-btn',
            )
            const docsTab = document.querySelector<HTMLElement>(
              '#kb-resize-tabs .ant-tabs-tab[data-node-key="docs"]',
            )
            const docsBtn = docsTab?.querySelector<HTMLElement>('.ant-tabs-tab-btn')
            if (!wrap || !overviewTab || !docsTab || !docsBtn) return null
            const wrapRect = wrap.getBoundingClientRect()
            const docsRect = docsTab.getBoundingClientRect()
            return {
              focusedKey: document.activeElement
                ?.closest<HTMLElement>('.ant-tabs-tab')
                ?.getAttribute('data-node-key'),
              focusedIsDocsBtn: document.activeElement === docsBtn,
              overviewSelected: overviewTab.getAttribute('aria-selected'),
              docsSelected: docsBtn.getAttribute('aria-selected'),
              docsVisible: docsRect.left >= wrapRect.left - 1 && docsRect.right <= wrapRect.right + 1,
              scrollLeft: wrap.scrollLeft,
            }
          }),
        { message: `keyboard-focused Docs visible after 1100 -> ${width}px shrink` },
      )
      .toMatchObject({
        focusedKey: 'docs',
        focusedIsDocsBtn: true,
        overviewSelected: 'true',
        docsSelected: 'false',
        docsVisible: true,
      })
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('kb-active')).toHaveText('docs')
    await expect
      .poll(() => measureActiveVisibleX('kb-resize-tabs'), {
        message: `Docs remains visible after Enter at ${width}px`,
      })
      .toMatchObject({ key: 'docs', visible: true })
  }

  // 5. P2-B vertical start tabs at 390px keep last item visible inside 150px nav and preserve keyboard reachability.
  const verticalLast = await page.evaluate(() => {
    const wrap = document.querySelector<HTMLElement>('#vertical-tabs .ant-tabs-nav-wrap')
    const active = document.querySelector<HTMLElement>('#vertical-tabs .ant-tabs-tab-active')
    if (!wrap || !active) return null
    const wrapRect = wrap.getBoundingClientRect()
    const tabRect = active.getBoundingClientRect()
    return {
      key: active.getAttribute('data-node-key'),
      visibleY: tabRect.top >= wrapRect.top - 1 && tabRect.bottom <= wrapRect.bottom + 1,
      wrapHeight: Math.round(wrapRect.height),
      tabTop: Math.round(tabRect.top),
      tabBottom: Math.round(tabRect.bottom),
      wrapTop: Math.round(wrapRect.top),
      wrapBottom: Math.round(wrapRect.bottom),
    }
  })
  expect(verticalLast, `vertical start tab measurement: ${JSON.stringify(verticalLast)}`).toMatchObject({
    key: 'v-12',
    visibleY: true,
  })
  await page.locator('#vertical-tabs .ant-tabs-tab-active .ant-tabs-tab-btn').focus()
  await page.keyboard.press('Home')
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('vertical-active')).toHaveText('v-1')

  // 6. P2-B editable-card at 320px overflowing keeps a visible, focusable, clickable add button that triggers onEdit('add').
  await page.setViewportSize({ width: 320, height: 844 })
  await page.locator('#editable-tabs').scrollIntoViewIfNeeded()
  await settled(page)
  const visibleAddButtons = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLButtonElement>('#editable-tabs .ant-tabs-nav-add')]
      .filter((btn) => {
        const style = getComputedStyle(btn)
        const rect = btn.getBoundingClientRect()
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
      })
      .map((btn) => {
        const rect = btn.getBoundingClientRect()
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + rect.height / 2,
          width: rect.width,
          height: rect.height,
        }
      }),
  )
  expect(visibleAddButtons.length, `visible add buttons at 320px: ${JSON.stringify(visibleAddButtons)}`).toBe(
    1,
  )
  const addTarget = visibleAddButtons[0]
  if (!addTarget) throw new Error('missing add button at 320px')
  await page.mouse.click(addTarget.x, addTarget.y)
  await expect(page.getByTestId('add-count')).toHaveText('1')
})

test('V6 visual craft: FactList right-aligned scalar + stacked rows, pill breadcrumb hover, bullet-free drain notice, and full-width credential inputs', async ({
  page,
}) => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: resolve(root, 'packages/web-ui'),
      contents: `
    import React from 'react'
    import { createAntdRoot } from './src/antd-root.js'
    import { Button } from './src/ui/button.js'
    import { CopyableValue } from './src/ui/copy-value.js'
    import { FactList } from './src/ui/fact-list.js'
    import { Field } from './src/ui/field.js'
    import { SettingsInput } from './src/settings-layout.js'
    function Probe() {
      return <main style={{ maxWidth: 720, margin: '0 auto', padding: 24, display: 'grid', gap: 16 }}>
        <nav className="agh-push-crumbs" aria-label="Breadcrumb">
          <ol>
            <li><button id="crumb-parent" type="button" className="agh-push-crumb">Plugins</button></li>
            <li className="agh-push-crumb-current">Navigation</li>
          </ol>
        </nav>
        <FactList
          id="v6-facts"
          rows={[
            { key: 'version', label: 'Current version', value: '0.1.1', mono: true, testId: 'row-scalar' },
            {
              key: 'source',
              label: 'Source',
              value: 'Built-in plugin · /opt/agnes/bundled-plugins/navigation-ui',
              mono: true,
              layout: 'stacked',
              testId: 'row-stacked',
            },
            {
              key: 'digest',
              label: 'Tree integrity (SHA256)',
              value: <CopyableValue label="Tree integrity (SHA256)" value={'sha256-' + 'b'.repeat(64)} />,
              testId: 'row-copyable',
            },
          ]}
        />
        <section className="plugin-drain-notice" id="v6-drain">
          <ul role="list" className="plugin-drain-list">
            <li className="plugin-drain-plugin">
              <ul role="list" className="plugin-drain-gen-list">
                <li className="plugin-drain-row">Version 0.1.1 · 1 session</li>
              </ul>
            </li>
          </ul>
        </section>
        <form className="credential-editor-form credential-editor-card" id="v6-cred-card">
          <Field label="Name">
            <SettingsInput id="v6-cred-name" defaultValue="API token" />
          </Field>
          <div className="credential-secret-group">
            <Field
              label="Secret value"
              hint="Write-only."
              labelAction={
                <Button size="small" id="v6-cred-toggle" className="credential-secret-toggle">
                  Show secret
                </Button>
              }
            >
              <SettingsInput id="v6-cred-secret" type="password" defaultValue="secret" />
            </Field>
          </div>
        </form>
      </main>
    }
    createAntdRoot(document.getElementById('fixture')).render(<Probe />)
  `,
    },
    bundle: true,
    write: false,
    jsx: 'automatic',
    format: 'iife',
    plugins: [tabsAria],
  })
  const probeScript = result.outputFiles[0]?.text ?? ''
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.setContent(
    `<!doctype html><html lang="en"><head><title>V6 visual craft</title><style>${css}
      body { display: block; margin: 0; }
    </style></head><body><div id="fixture"></div></body></html>`,
  )
  await page.addScriptTag({ content: probeScript })
  await settled(page)

  // 1. FactList scalar right-alignment & stacked/copyable full-width layout at desktop (1280px) and mobile (390px).
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 900 })
    await settled(page)
    const facts = await page.evaluate(() => {
      const scalar = document.querySelector<HTMLElement>('[data-testid="row-scalar"]')
      const stacked = document.querySelector<HTMLElement>('[data-testid="row-stacked"]')
      const copyable = document.querySelector<HTMLElement>('[data-testid="row-copyable"]')
      if (!scalar || !stacked || !copyable) return null
      const measure = (row: HTMLElement) => {
        const label = row.querySelector<HTMLElement>('.agh-fact-label')
        const value = row.querySelector<HTMLElement>('.agh-fact-value')
        if (!label || !value) throw new Error('missing FactList label or value')
        const r = row.getBoundingClientRect()
        const lr = label.getBoundingClientRect()
        const vr = value.getBoundingClientRect()
        return {
          rowRight: r.right,
          rowWidth: r.width,
          labelLeft: lr.left,
          labelRight: lr.right,
          labelBottom: lr.bottom,
          valueLeft: vr.left,
          valueRight: vr.right,
          valueTop: vr.top,
          valueWidth: vr.width,
          textAlign: getComputedStyle(value).textAlign,
        }
      }
      return {
        scalar: measure(scalar),
        stacked: measure(stacked),
        copyable: measure(copyable),
        docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }
    })
    if (!facts) throw new Error('missing FactList measurements')
    expect(facts.docOverflow).toBeLessThanOrEqual(0)
    // Scalar value sits right-aligned near the trailing edge of the row.
    expect(facts.scalar.textAlign).toMatch(/end|right/)
    expect(facts.scalar.valueLeft).toBeGreaterThan(facts.scalar.labelRight)
    expect(facts.scalar.rowRight - facts.scalar.valueRight).toBeLessThanOrEqual(24)
    // Stacked and copyable rows place full-width value cleanly underneath label.
    expect(facts.stacked.valueTop).toBeGreaterThanOrEqual(facts.stacked.labelBottom - 1)
    expect(facts.stacked.valueWidth).toBeGreaterThanOrEqual(facts.stacked.rowWidth - 40)
    expect(facts.copyable.valueTop).toBeGreaterThanOrEqual(facts.copyable.labelBottom - 1)
    expect(facts.copyable.valueWidth).toBeGreaterThanOrEqual(facts.copyable.rowWidth - 40)
  }

  // 2. Zero raw bullets in plugin-drain-notice lists.
  await page.setViewportSize({ width: 1280, height: 900 })
  const drainListStyles = await page.evaluate(() =>
    [...document.querySelectorAll('#v6-drain ul')].map((ul) => getComputedStyle(ul).listStyleType),
  )
  expect(drainListStyles).toEqual(['none', 'none'])

  // 3. Breadcrumb hover has zero underline and shows subtle pill hover background.
  const crumb = page.locator('#crumb-parent')
  const restBg = await crumb.evaluate((el) => getComputedStyle(el).backgroundColor)
  await crumb.hover()
  await settled(page)
  const hoverState = await crumb.evaluate((el) => {
    const s = getComputedStyle(el)
    return { textDecorationLine: s.textDecorationLine, backgroundColor: s.backgroundColor }
  })
  expect(hoverState.textDecorationLine).toBe('none')
  expect(hoverState.backgroundColor).not.toBe(restBg)

  // 4. Credential inputs both span 100% of .credential-editor-card inner width and toggle aligns cleanly right.
  const cred = await page.evaluate(() => {
    const card = document.getElementById('v6-cred-card')
    const name = document.getElementById('v6-cred-name')
    const secret = document.getElementById('v6-cred-secret')
    const toggle = document.getElementById('v6-cred-toggle')
    if (!card || !name || !secret || !toggle) throw new Error('missing credential probe elements')
    const cardStyle = getComputedStyle(card)
    const cardRect = card.getBoundingClientRect()
    const innerWidth =
      cardRect.width -
      Number.parseFloat(cardStyle.paddingLeft) -
      Number.parseFloat(cardStyle.paddingRight) -
      Number.parseFloat(cardStyle.borderLeftWidth) -
      Number.parseFloat(cardStyle.borderRightWidth)
    const nameRect = name.getBoundingClientRect()
    const secretRect = secret.getBoundingClientRect()
    const toggleRect = toggle.getBoundingClientRect()
    return {
      innerWidth,
      nameWidth: nameRect.width,
      secretWidth: secretRect.width,
      rightDelta: Math.abs(toggleRect.right - secretRect.right),
    }
  })
  expect(Math.abs(cred.nameWidth - cred.innerWidth)).toBeLessThanOrEqual(2)
  expect(Math.abs(cred.secretWidth - cred.innerWidth)).toBeLessThanOrEqual(2)
  expect(cred.rightDelta).toBeLessThanOrEqual(2)
})
