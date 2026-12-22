import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { inCssLayer, readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'

test('keeps model search and the selected row reachable below desktop chrome and after resizing', async ({
  page,
}) => {
  const web = resolve(import.meta.dirname, '..')
  const ui = resolve(web, '../web-ui')
  const vendor = createRequire(resolve(ui, 'package.json')).resolve('antd/dist/antd.css')
  const fixture = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: web,
      contents: `
      import {createRegionRenderer, ModelFieldSelect} from '@agnes/web-ui'
      import {ModelPickerControl} from './src/model-picker'
      import {zhT} from './test/helpers/locale'
      const options = Array.from({length: 40}, (_, i) => ({
        id: 'Demo/vendor/very-long-model-name-with-a-common-prefix-variant-' + i,
        label: 'Demo', route: 'demo', contextWindow: 128000
      }))
      const secondAccount = Array.from({length: 16}, (_, i) => ({
        id: 'other-model-' + i, label: 'Other', route: 'other', contextWindow: 128000
      }))
      const root = createRegionRenderer(document.querySelector('#mount'))
      root.render(<ModelPickerControl t={zhT}
        state={{accessibleName: 'Model', disabled: false, pending: false, label: options[39].id,
          options: [...options, ...secondAccount], selected: options[39], settings: {capacity: 128000}}}
        onSettingsChange={async () => true} onSelect={async () => true} onError={console.error}/>)
      root.flush()

      const form = createRegionRenderer(document.querySelector('dialog form'))
      form.render(<>
        <ModelFieldSelect id="short" label="Default model" defaultValue="a"
          options={[{value: 'a', label: 'Example Flash'}, {value: 'b', label: 'Example Pro'}]}/>
        <ModelFieldSelect id="field" label="Model" defaultValue="first"
        options={[
          {value: 'first', label: 'Alpha', modelId: 'shared'},
          {value: 'missing', label: 'Unavailable', modelId: 'shared', disabled: true},
          {value: 'second', label: 'Beta', modelId: 'shared'},
          ...options.map(({id}) => ({value: id, label: id}))
        ]}/>
      </>)
      form.flush()
        `,
    },
    bundle: true,
    format: 'esm',
    write: false,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  await page.setViewportSize({ width: 1074, height: 746 })
  await page.setContent(
    '<!doctype html><html lang="zh-CN" data-agh-desktop-chrome="mac"><body><div id="agh-desktop-chrome"></div><div id="mount" style="position:fixed;right:8px;bottom:116px"></div><dialog><form></form></dialog></body></html>',
  )
  await page.addStyleTag({
    content: [
      readWebStyleSource(resolve(web, 'public/style.css')),
      inCssLayer(readFileSync(vendor, 'utf8'), 'vendor'),
      readWebUiStyleSource(resolve(ui, 'src/tokens.css')),
      readFileSync(resolve(web, '../desktop/src/titlebar.css'), 'utf8'),
    ].join('\n'),
  })
  const [script] = fixture.outputFiles
  if (!script) throw new Error('Missing bundled fixture')
  await page.addScriptTag({ type: 'module', content: script.text })
  await page.locator('#model').click()
  const menu = page.locator('.model-picker-surface')
  const search = menu.getByRole('combobox')
  const list = menu.getByRole('listbox')
  const counts = list.locator('.model-picker-group-count')
  const expectPinned = async (account: string) => {
    const heading = list.getByRole('group', { name: account }).locator('.model-picker-group-header')
    await expect(heading).toHaveCSS('height', '32px')
    const label = await heading.locator('.model-picker-group-title').boundingBox()
    const count = await heading.locator('.model-picker-group-count').boundingBox()
    if (!label || !count) throw new Error('Missing account name or model count')
    const gap = count.x - (label.x + label.width)
    expect(gap).toBeGreaterThan(0)
    expect(gap).toBeLessThanOrEqual(8)
    await expect
      .poll(async () => {
        const box = await list.boundingBox()
        const title = await heading.boundingBox()
        const active = await list.locator('[data-active="true"]').boundingBox()
        return (
          !!box &&
          !!title &&
          !!active &&
          Math.abs(title.y - box.y) < 1 &&
          active.y >= title.y + title.height - 1 &&
          active.y + active.height <= box.y + box.height + 1
        )
      })
      .toBe(true)
  }
  await expect(search).toBeFocused()
  await expect(counts).toHaveText(['40', '16'])
  for (const viewport of [
    { width: 1074, height: 746 },
    { width: 375, height: 520 },
    { width: 320, height: 350 },
    { width: 800, height: 390 },
  ]) {
    await page.setViewportSize(viewport)
    await expect
      .poll(async () =>
        menu.evaluate((el) => {
          const { top, bottom, left, right } = el.getBoundingClientRect()
          const caption = document.querySelector('#agh-desktop-chrome')?.getBoundingClientRect()
          if (!caption) return false
          return (
            top >= caption.bottom + 12 && left >= 12 && right <= innerWidth - 12 && bottom <= innerHeight - 12
          )
        }),
      )
      .toBe(true)
    if (viewport.height < 400) {
      const toggle = menu.getByRole('button', { name: '本会话' })
      await expect(toggle).toBeInViewport({ ratio: 1 })
      await toggle.press('Enter')
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await expect(search).toBeHidden()
      await expect(list).toBeHidden()
      await expect(menu.locator('#model-picker-context')).toBeVisible()
      await toggle.press('Space')
      await expect(toggle).toHaveAttribute('aria-expanded', 'false')
      await expect(search).toBeVisible()
      await expect(list).toBeVisible()
    }
    const selected = menu.getByRole('option', { selected: true })
    await expect(selected).toBeInViewport({ ratio: 0.99 })
    const icon = await menu.locator('.model-picker-search svg').boundingBox()
    const field = await search.boundingBox()
    const row = await selected.boundingBox()
    if (!icon || !field || !row) throw new Error('Search field, icon or selected model is missing')
    expect(field.x).toBeCloseTo(row.x)
    expect(field.width).toBeCloseTo(row.width)
    expect(icon.x).toBeGreaterThan(field.x)
    expect(icon.y + icon.height / 2).toBeCloseTo(field.y + field.height / 2)
    const inset = await search.evaluate((el) => parseFloat(getComputedStyle(el).paddingInlineStart))
    expect(field.x + inset).toBeGreaterThan(icon.x + icon.width)
    await search.blur()
    await page.mouse.click(icon.x + icon.width / 2, icon.y + icon.height / 2)
    await expect(search).toBeFocused()
    await search.click({ trial: true })
    await expect(selected).toHaveCSS('height', '40px')
    const name = selected.locator('.model-picker-model')
    await expect(name).toHaveCSS('text-overflow', 'ellipsis')
    await expect(name).toHaveCSS('white-space', 'nowrap')
    expect(await name.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
    await expect(selected.locator('.model-picker-capacity')).toHaveText('128K')
    if (viewport.width === 1074) await expect(menu).toHaveCSS('width', '440px')
    await expectPinned('Demo')
  }
  // A short list exposes rows hidden behind the sticky header when navigating upward.
  await page.locator('html').evaluate((el) => el.classList.add('dark'))
  for (let i = 0; i < 4; i++) await search.press('ArrowDown')
  await expectPinned('Other')
  for (let i = 0; i < 4; i++) await search.press('ArrowUp')
  await expectPinned('Demo')
  await menu.getByRole('button', { name: '本会话' }).click()
  await menu.locator('#model-picker-context').click()
  await menu.locator('.model-picker-back').click()
  await menu.getByRole('button', { name: '本会话' }).click()
  await search.fill('-1')
  await expect(counts).toHaveText(['11', '7'])
  await search.fill('variant-38')
  await expect(counts).toHaveText(['1'])
  await expect(menu.getByRole('option')).toHaveCount(1)
  await menu.getByRole('option').hover()
  await expect(menu.getByRole('option')).toHaveAttribute('title', /^Demo\/vendor\/.*variant-38$/)
  await expect(menu.locator('.model-picker-model')).toHaveText(/^vendor\/.*variant-38$/)
  await search.press('Enter')
  await expect(menu).toBeHidden()
  await expect(page.locator('#model')).toBeFocused()

  const dialog = page.locator('dialog')
  await page.setViewportSize({ width: 1074, height: 746 })
  await page.addStyleTag({
    content: `
      dialog { width: min(560px, 95vw); height: 380px; padding: 20px; }
      form { width: 180px; margin-left: auto; height: 300px; overflow: auto; }
      form::after { content: ''; display: block; height: 600px; }
    `,
  })
  await dialog.evaluate((el) => {
    if (el instanceof HTMLDialogElement) el.showModal()
  })
  const short = dialog.locator('#short-trigger')
  await short.click()
  const scroller = dialog.locator('form')
  await scroller.evaluate((el) => {
    el.scrollTop = 20
  })
  await expect(menu).toBeHidden({ timeout: 1500 })
  await expect(scroller).toHaveJSProperty('scrollTop', 20)
  await scroller.evaluate((el) => {
    el.scrollTop = 0
  })
  await short.click()
  await expect(menu).toHaveCSS('width', '180px')
  await expect(menu.getByRole('option').first()).toHaveCSS('height', '34px')
  await page.keyboard.press('Escape')
  const fieldTrigger = dialog.locator('#field-trigger')
  await fieldTrigger.click()
  await expect(menu).toHaveCSS('width', '360px')
  const bounds = await dialog.boundingBox()
  const popup = await menu.boundingBox()
  const trigger = await fieldTrigger.boundingBox()
  if (!bounds || !popup || !trigger) throw new Error('Missing settings menu')
  expect(popup.x + popup.width).toBeCloseTo(trigger.x + trigger.width)
  expect(popup.y + popup.height).toBeLessThanOrEqual(bounds.y + bounds.height)
  await list.hover()
  await page.mouse.wheel(0, 3000)
  await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await page.mouse.wheel(0, 400)
  await expect(menu).toBeVisible()
  await expect(scroller).toHaveJSProperty('scrollTop', 0)
  await search.fill('shared')
  await expect(menu).toHaveCSS('width', '360px')
  await expect(menu.getByRole('option')).toHaveCount(3)
  await expect(menu.getByRole('option').first()).toHaveAttribute('title', 'Alpha\nshared')
  await search.press('ArrowDown')
  await search.press('Enter')
  await expect(dialog.locator('#field')).toHaveValue('second')
  await expect(fieldTrigger).toBeFocused()
  await expect(fieldTrigger).toHaveText('Beta')
  await fieldTrigger.click()
  await search.press('Escape')
  await expect(menu).toBeHidden()
  await expect(dialog).toBeVisible()
  await dialog.locator('form').evaluate((el) => {
    if (el instanceof HTMLFormElement) el.reset()
  })
  await expect(fieldTrigger).toHaveText('Alpha')
  await fieldTrigger.press('b')
  await expect(search).toHaveValue('b')
  await page.setViewportSize({ width: 320, height: 480 })
  await expect
    .poll(() =>
      menu.evaluate((el) => {
        const box = el.getBoundingClientRect()
        const parent = el.closest('dialog')?.getBoundingClientRect()
        return !!parent && box.left >= parent.left && box.right <= parent.right
      }),
    )
    .toBe(true)
  await search.press('Escape')
})
