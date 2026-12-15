import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { inCssLayer, readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'

test('edits account models inline and confirms discovery inside the settings dialog', async ({ page }) => {
  const web = resolve(import.meta.dirname, '..')
  const ui = resolve(web, '../web-ui')
  const vendor = createRequire(resolve(ui, 'package.json')).resolve('antd/dist/antd.css')
  const fixture = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: web,
      contents: `
        import {createSettingsController} from '@agnes/web-admin/settings'
        import {setLocaleTranslator} from '@agnes/web-foundation/locale-bridge'
        import {renderSettingsMarkup} from './src/settings-region'
        import {zhT} from './test/helpers/locale'

        setLocaleTranslator(zhT)
        renderSettingsMarkup(document.querySelector('#config'))
        const id = 'openai-compatible'
        const baseUrl = 'https://work.example/v1'
        const models = ['alpha', 'beta'].map(id => ({id, name:id, contextWindow:32000, maxTokens:4096}))
        const account = {
          accountId:'work', label:'work', providerId:id, route:'account-work', baseUrl,
          model:'alpha', models, enabled:true, credentialConfigured:true, authType:'api-key'
        }
        const config = {
          get: async () => ({
            profile:'demo', revision:4, configured:true, accounts:[account], defaultAccountId:'work',
            effect:'new-sessions', provider:{id, route:account.route, baseUrl, model:'alpha', credentialConfigured:true}
          }),
          providers: async () => ({providers:[
            {id, label:'Example', api:'openai-completions', baseUrl, modelEditor:true}
          ]}),
          test: async () => ({verified:true, models:[...models, {id:'new', name:'new'}]})
        }
        const controller = createSettingsController({
          client:{config}, onSaved:async()=>{}, onError:console.error, onClose:()=>{}
        })
        await controller.open()
        `,
    },
    outdir: 'out',
    bundle: true,
    format: 'esm',
    write: false,
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  await page.setViewportSize({ width: 1080, height: 740 })
  await page.route('**/*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html lang="zh-CN"><body><dialog id="config"></dialog></body></html>',
    }),
  )
  await page.goto('https://example.test/')
  await page.addStyleTag({
    content: [
      readWebStyleSource(resolve(web, 'public/style.css')),
      inCssLayer(readFileSync(vendor, 'utf8'), 'vendor'),
      readWebUiStyleSource(resolve(ui, 'src/tokens.css')),
    ].join('\n'),
  })
  const [script] = fixture.outputFiles
  if (!script) throw new Error('Missing bundled fixture')
  await page.addScriptTag({ type: 'module', content: script.text })
  await page.locator('[aria-label="work 的操作"]').click()
  await page.locator('[role=menuitem]').filter({ hasText: '编辑' }).click()
  const manager = page.locator('#config-account-model-manager')
  await expect(manager).toBeVisible()
  await expect(page.locator('#config-base-url')).toBeVisible()
  await expect(page.locator('#config-account-advanced')).not.toHaveAttribute('data-open', 'true')
  await expect(page.locator('#config-compatible-models')).toBeHidden()
  const advanced = page.locator('#config-account-advanced > .agh-disclosure-summary')
  await advanced.click()
  const name = page.locator('#config-account-name')
  await name.click()
  await expect(name).toBeFocused()
  // The shared focus ring extends 3px beyond both edges, even when the input fills the disclosure.
  const clearance = await name.evaluate((input) => {
    const field = input.getBoundingClientRect()
    let room = Infinity
    for (let parent = input.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent)
      if (style.overflowX === 'visible') continue
      const bounds = parent.getBoundingClientRect()
      const extra = style.overflowX === 'clip' ? parseFloat(style.overflowClipMargin) : 0
      room = Math.min(room, field.left - bounds.left + extra, bounds.right - field.right + extra)
    }
    return room
  })
  expect(clearance).toBeGreaterThanOrEqual(3)
  await advanced.click()
  await manager.getByTestId('compatible-fetch-models').click()
  const modal = page.locator('.agnes-ui-dialog[role=dialog]')
  await expect(modal).toBeVisible()
  await expect(modal.locator('input[value=beta]')).toBeChecked()
  await modal.locator('input[value=new]').check()
  await modal.getByRole('button', { name: '更新列表' }).click()
  await expect(manager.locator('[data-model-id=new]')).toBeVisible()
  for (const name of ['alpha', 'beta'])
    await manager.locator('[data-model-id=' + name + '] .account-model-toggle').click()
  await expect(manager.locator('[data-open=true]')).toHaveCount(2)
  await expect(manager.locator('input[aria-label="模型 ID"]').first()).toHaveAttribute('readonly', '')
  await page.setViewportSize({ width: 390, height: 720 })
  await expect
    .poll(() => manager.evaluate((node) => node.scrollWidth - node.clientWidth))
    .toBeLessThanOrEqual(1)
})
