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
      const root = createRegionRenderer(document.querySelector('#mount'))
      root.render(<ModelPickerControl t={zhT}
        state={{accessibleName: 'Model', disabled: false, pending: false, label: options[39].id,
          options, selected: options[39], settings: {capacity: 128000}}}
        onSettingsChange={async () => true} onSelect={async () => true} onError={console.error}/>)
      root.flush()

      const form = createRegionRenderer(document.querySelector('dialog form'))
      form.render(<ModelFieldSelect id="field" label="Model" defaultValue="first"
        options={[
          {value: 'first', label: 'Alpha', modelId: 'shared'},
          {value: 'missing', label: 'Unavailable', modelId: 'shared', disabled: true},
          {value: 'second', label: 'Beta', modelId: 'shared'},
          ...options.map(({id}) => ({value: id, label: id}))
        ]}/>)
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
  await expect(search).toBeFocused()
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
      await expect(menu.getByRole('button', { name: '本会话' })).toBeInViewport({ ratio: 1 })
    }
    await search.click({ trial: true })
    await expect(menu.getByRole('option', { selected: true })).toBeInViewport({ ratio: 0.99 })
  }
  await menu.getByRole('button', { name: '本会话' }).click()
  await menu.locator('#model-picker-context').click()
  await menu.locator('.model-picker-back').click()
  await menu.getByRole('button', { name: '本会话' }).click()
  await search.fill('variant-38')
  await expect(menu.getByRole('option')).toHaveCount(1)
  await expect(menu.getByRole('option')).toHaveAttribute('title', /^Demo\/vendor\/.*variant-38$/)
  await expect(menu.locator('.model-picker-model')).toHaveText(/^vendor\/.*variant-38$/)
  await search.press('Enter')
  await expect(menu).toBeHidden()
  await expect(page.locator('#model')).toBeFocused()

  const dialog = page.locator('dialog')
  await dialog.evaluate((el) => {
    if (el instanceof HTMLDialogElement) el.showModal()
  })
  const fieldTrigger = dialog.locator('#field-trigger')
  await fieldTrigger.click()
  await search.fill('shared')
  await expect(menu.getByRole('option')).toHaveCount(3)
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
  await search.press('Escape')
})
