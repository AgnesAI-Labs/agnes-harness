import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, type Page, test } from '@playwright/test'
import { build } from 'esbuild'
import { inCssLayer, readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'

async function openAccountSettings(page: Page, defaultAccountId: string | null, showDialogActions = false) {
  const web = resolve(import.meta.dirname, '..')
  const ui = resolve(web, '../web-ui')
  const vendor = createRequire(resolve(ui, 'package.json')).resolve('antd/dist/antd.css')
  const fixture = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: web,
      contents: `
        import {Button, createRegionRenderer} from '@agnes/web-ui'
        import {createSettingsController} from '@agnes/web-admin/settings'
        import {setLocaleTranslator} from '@agnes/web-foundation/locale-bridge'
        import {renderSettingsMarkup} from '@agnes/web-units/shell'
        import {zhT} from './test/helpers/locale'

        setLocaleTranslator(zhT)
        renderSettingsMarkup(document.querySelector('#config'))
        const id = 'openai-compatible'
        const baseUrl = 'https://work.example/v1'
        const ids = ['alpha', ...Array.from({length:10}, (_, i) => 'demo-' + i), 'beta']
        const models = ids.map(id => ({id, name:id, contextWindow:1048576, maxTokens:393216}))
        const account = {
          accountId:'work', label:'work', providerId:id, route:'account-work', baseUrl,
          model:'alpha', models, enabled:true, credentialConfigured:true, authType:'api-key'
        }
        let defaultAccountId = ${JSON.stringify(defaultAccountId)}
        const config = {
          get: async () => ({
            profile:'demo', revision:4, configured:true, accounts:[account], defaultAccountId,
            effect:'new-sessions', provider:{id, route:account.route, baseUrl, model:'alpha', credentialConfigured:true}
          }),
          account: async (input) => {
            document.body.dataset.accountAction = JSON.stringify(input)
            defaultAccountId = input.accountId
            return config.get()
          },
          providers: async (options) => ({providers:[
            {id, label:'Example', api:'openai-completions', baseUrl, modelEditor:options.modelEditor, explicitModelRemovals:options.explicitModelRemovals}
          ]}),
          test: async ({apiKey, includeRetainedModels}) => ({
            verified:true, models:[...models.slice(1,-1), {id:'new', name:'new'}],
            ...(includeRetainedModels && apiKey === 'fixture' ? {retainedModels:[models[0], models.at(-1)]} : {})
          }),
          save: async ({modelSelection, models, removedModelIds, preserveModelSelection}) => {
            document.body.dataset.saved = JSON.stringify({modelSelection, models, removedModelIds, preserveModelSelection})
            return config.get()
          }
        }
        const controller = createSettingsController({
          client:{config}, onSaved:async()=>{}, onError:console.error, onClose:()=>{}
        })
        await controller.open()
        if (${showDialogActions}) {
          const dialog = document.querySelector('#account-dialog')
          dialog.querySelector('#config-retry').hidden = false
          const probe = document.createElement('div')
          dialog.append(probe)
          createRegionRenderer(probe).render(
            <Button size="small" loading data-testid="loading-account-action">检查</Button>,
          )
          dialog.showModal()
        }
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
      body: '<!doctype html><html lang="zh-CN"><body data-agnes-region="app"><dialog id="config"></dialog></body></html>',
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
}

test('keeps the default model actions visible and uses standard settings buttons', async ({ page }) => {
  await openAccountSettings(page, null)
  const summaryAction = page.getByTestId('accounts-primary-summary-action')
  const rowAction = page.getByTestId('account-make-default-work')
  for (const [width, targetHeight] of [
    [1080, 26],
    [820, 32],
    [375, 44],
  ] as const) {
    await page.setViewportSize({ width, height: 740 })
    for (const action of [summaryAction, rowAction]) {
      await action.scrollIntoViewIfNeeded()
      await expect(action).toBeInViewport({ ratio: 1 })
      await expect(action).toHaveCSS('height', '26px')
      await expect(action).toHaveCSS('min-width', '40px')
      await expect(action).toHaveCSS('border-radius', '8px')
      await expect(action).toHaveCSS('padding', '4px 12px')
      await expect(action).toHaveCSS('gap', '8px')
      const hitHeight = await action.evaluate((button) => {
        const target = getComputedStyle(button, '::after')
        const height = (button as HTMLElement).offsetHeight
        if (target.content === 'none') return height
        return height - parseFloat(target.top) - parseFloat(target.bottom)
      })
      expect(hitHeight).toBe(targetHeight)
      await expect(action.locator('svg')).toHaveCount(0)
      const textButtonWidth = await action.evaluate((button) => (button as HTMLElement).offsetWidth)
      expect(textButtonWidth).toBeGreaterThanOrEqual(40)
      expect(textButtonWidth).toBeLessThan(104)
      await expect(action).toHaveCSS('box-shadow', 'none')
    }
  }
  await summaryAction.press('Enter')
  await expect(page.locator('body')).toHaveAttribute(
    'data-account-action',
    JSON.stringify({ accountId: 'work', action: 'default', expectedRevision: 4 }),
  )
  await expect(rowAction).toHaveCount(0)
})

test('uses compact buttons and centers the loading indicator in the standalone account dialog', async ({
  page,
}) => {
  await openAccountSettings(page, 'work', true)
  await page.setViewportSize({ width: 375, height: 740 })
  const retry = page.locator('#account-dialog #config-retry')
  await expect(retry).toBeVisible()
  await expect(retry).toHaveCSS('height', '26px')
  await expect(retry).toHaveCSS('border-radius', '8px')
  const loading = page.getByTestId('loading-account-action')
  await expect(loading).toHaveAttribute('aria-busy', 'true')
  const spinner = loading.locator('.ant-btn-icon')
  await expect(spinner).toHaveCSS('height', '26px')
  await expect(spinner).toHaveCSS('width', await loading.evaluate((button) => getComputedStyle(button).width))
})

test('edits account models inline and confirms discovery inside the settings dialog', async ({ page }) => {
  await openAccountSettings(page, 'work')
  await page.locator('[aria-label="work 的操作"]').click()
  await page.locator('[role=menuitem]').filter({ hasText: '编辑' }).click()
  const manager = page.locator('#config-account-model-manager')
  await expect(manager).toBeVisible()
  const guard = page.locator('#config-account-guard')
  await expect(guard).toBeVisible()
  const guardGap = () =>
    guard.evaluate((note) => {
      const list = document.querySelector('.account-model-list')
      if (!list) throw new Error('Missing model list')
      return note.getBoundingClientRect().top - list.getBoundingClientRect().bottom
    })
  expect(await guardGap()).toBeGreaterThanOrEqual(12)
  await expect(page.locator('#config-base-url')).toBeVisible()
  const key = page.locator('#config-api-key')
  const help = page.locator('#config-key-help-toggle')
  const note = page.locator('#config-key-help')
  const keyTop = () => key.evaluate((node) => node.getBoundingClientRect().top)
  // Finish the subpage entrance before measuring the position across a real click.
  await page.locator('.agnes-settings-subpage-body:visible').evaluate(async (body) => {
    await Promise.all(body.getAnimations().map((animation) => animation.finished))
  })
  const position = await keyTop()
  await help.click()
  await expect(note).toBeVisible()
  expect(await keyTop()).toBe(position)
  await help.press('Escape')
  await expect(note).toBeHidden()
  await expect(help).toBeFocused()
  await help.click()
  await expect(note).toBeVisible()
  await key.click()
  await expect(note).toBeHidden()
  await expect(key).toBeFocused()
  await key.fill('temporary')
  await expect(manager.locator('[data-model-id=beta]')).toHaveCount(0)
  await key.clear()
  await expect(manager.locator('[data-model-id=beta]')).toHaveCount(1)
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
  await key.fill('fixture')
  await expect(manager.locator('[data-model-id=beta]')).toHaveCount(0)
  await manager.getByTestId('compatible-fetch-models').click()
  const modal = page.locator('.agnes-ui-dialog[role=dialog]')
  await expect(modal).toBeVisible()
  await expect(modal.locator('input[value=beta]')).toBeChecked()
  const missing = modal.getByRole('group', { name: '未在最新列表中找到' })
  await expect(missing.getByRole('checkbox')).toHaveCount(2)
  await expect(missing.locator('small')).toHaveText('2')
  await expect(modal.locator('input[value=alpha]')).toBeDisabled()
  const search = modal.getByRole('searchbox')
  await search.fill('BET')
  await expect(missing.locator('small')).toHaveText('1')
  await expect(modal.locator('input[value=beta]')).toBeChecked()
  await expect(modal.locator('input[value=alpha]')).toHaveCount(0)
  await search.clear()
  await modal.getByRole('button', { name: '全选', exact: true }).click()
  await modal.getByRole('button', { name: '取消全选' }).click()
  await expect(modal.locator('input[value=beta]')).toBeChecked()
  await modal.getByRole('button', { name: '全选', exact: true }).click()
  await modal.getByRole('button', { name: '更新列表' }).click()
  await expect(manager.locator('[data-model-id=new]')).toBeVisible()
  const remove = manager.getByRole('button', { name: '移除 new', exact: true })
  await remove.click()
  await expect(modal).toContainText('new')
  await page.keyboard.press('Escape')
  await expect(modal).toBeHidden()
  await expect(remove).toBeFocused()
  await remove.click()
  await modal.getByRole('button', { name: '确认移除' }).click()
  await expect(manager.locator('[data-model-id=new]')).toHaveCount(0)
  await manager.getByTestId('compatible-fetch-models').click()
  await modal.locator('input[value=new]').check()
  await modal.getByRole('button', { name: '更新列表' }).click()
  await expect(remove).toBeVisible()
  const toggle = (id: string) => manager.locator(`[data-model-id="${id}"] .account-model-toggle`)
  const capacity = toggle('alpha').locator('.account-model-capacity')
  await expect(capacity).toHaveText('1M')
  await capacity.hover()
  await expect(capacity).toHaveAttribute('title', '1,048,576 Token')
  const area = page.locator('.config-detail-grid')
  const scrollTop = () => area.evaluate((node) => node.scrollTop)
  const settle = () =>
    manager.evaluate(async (node) => {
      const transitions = node
        .getAnimations({ subtree: true })
        .filter((a) => a instanceof CSSTransition && a.transitionProperty === 'grid-template-rows')
      await Promise.all(transitions.map((a) => a.finished))
    })
  await toggle('alpha').evaluate((button) => button.scrollIntoView({ block: 'start' }))
  await area.evaluate((node) => node.scrollBy(0, -40))
  const start = await scrollTop()
  await toggle('alpha').click()
  await settle()
  expect(await scrollTop()).toBe(start)
  const editor = manager.locator('[data-model-id="alpha"]')
  await expect(editor.getByLabel('上下文窗口')).toHaveValue('1048576')
  await expect(editor.getByLabel('最大输出 Token')).toHaveValue('393216')

  // Sample the real CSS transition at a fixed point, independent of frame rate on CI.
  const motion = await toggle('beta').evaluate(async (button) => {
    const row = button.closest<HTMLElement>('[data-model-id]')
    const grid = row?.closest<HTMLElement>('.config-detail-grid')
    if (!(button instanceof HTMLButtonElement) || !row || !grid) throw new Error('Missing model controls')
    grid.scrollTop = grid.scrollHeight
    const sample = () => ({ top: grid.scrollTop, height: row.getBoundingClientRect().height })
    const before = sample()
    button.click()
    await Promise.resolve()
    const transition = row
      .getAnimations({ subtree: true })
      .find((a) => a instanceof CSSTransition && a.transitionProperty === 'grid-template-rows')
    if (!transition) throw new Error('Missing expansion transition')
    transition.pause()
    transition.currentTime = Number(transition.effect?.getTiming().duration) / 2
    const frame = () => new Promise(requestAnimationFrame)
    await frame()
    await frame()
    const during = sample()
    transition.finish()
    await frame()
    await frame()
    const end = sample()
    return {
      growth: (during.height - before.height) / (end.height - before.height),
      scroll: (during.top - before.top) / (end.top - before.top),
      gap: grid.getBoundingClientRect().bottom - row.getBoundingClientRect().bottom,
    }
  })
  expect(motion.growth).toBeGreaterThan(0)
  expect(motion.growth).toBeLessThan(1)
  expect(motion.scroll).toBeCloseTo(motion.growth, 1)
  expect(motion.gap).toBeGreaterThanOrEqual(0)
  await expect(manager.locator('[data-open=true]')).toHaveCount(2)
  await expect(manager.locator('input[aria-label="模型 ID"]').first()).toHaveAttribute('readonly', '')
  // A later click owns the viewport, even if a lower row finishes its transition afterwards.
  await toggle('beta').click()
  await settle()
  await area.evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  const bottom = await scrollTop()
  // Pause the lower row at the start so the later pointer click happens during its transition.
  const betaTrack = manager.locator('[data-model-id="beta"] > .agh-expand-track')
  await betaTrack.evaluate(async (track) => {
    const button = track.parentElement?.querySelector<HTMLButtonElement>('.account-model-toggle')
    if (!button) throw new Error('Missing beta toggle')
    button.click()
    await Promise.resolve()
    const transition = track
      .getAnimations()
      .find(
        (animation) =>
          animation instanceof CSSTransition && animation.transitionProperty === 'grid-template-rows',
      )
    if (!transition) throw new Error('Missing beta expansion transition')
    transition.pause()
    transition.currentTime = 0
  })
  // The narrower settings dialog makes an earlier row unreachable at this scroll offset.
  const later = toggle('demo-5')
  const clickLater = async () => {
    await expect(later).toBeInViewport({ ratio: 1 })
    const box = await later.boundingBox()
    if (!box) throw new Error('Missing later model toggle')
    // Locator.click scrolls to the page's scroll-padding even when the whole toggle is visible.
    // Use the pointer at the visible button so the test measures the app's scrolling.
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await expect(later).toBeFocused()
  }
  expect(await scrollTop()).toBe(bottom)
  await clickLater()
  expect(await scrollTop()).toBe(bottom)
  await betaTrack.evaluate((track) => {
    const transition = track.getAnimations().find((animation) => animation.playState === 'paused')
    if (!transition) throw new Error('Missing paused beta expansion transition')
    transition.play()
  })
  await settle()
  await expect(manager.locator('[data-open=true]')).toHaveCount(3)
  expect(await scrollTop()).toBe(bottom)
  await clickLater()
  await settle()
  await expect(later).toHaveAttribute('aria-expanded', 'false')
  expect(await scrollTop()).toBe(bottom)
  await editor.getByRole('checkbox', { name: '图片', exact: true }).check()
  await editor.getByRole('button', { name: '使用目录输入类型' }).click()
  await expect(editor.getByText('保存后将使用目录中的输入类型。')).toBeVisible()
  await page.setViewportSize({ width: 390, height: 720 })
  expect(await guardGap()).toBeGreaterThanOrEqual(12)
  expect(await guard.evaluate((note) => note.scrollWidth <= note.clientWidth)).toBe(true)
  await expect
    .poll(() => manager.evaluate((node) => node.scrollWidth - node.clientWidth))
    .toBeLessThanOrEqual(1)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 390, height: 420 })
  await area.evaluate((node) => {
    node.scrollTop = node.scrollHeight
  })
  await toggle('new').click()
  await expect(toggle('new')).toBeInViewport({ ratio: 1 })
  await expect(manager.locator('[data-model-id=new] input[aria-label="模型 ID"]')).toBeInViewport({
    ratio: 1,
  })

  await manager.getByTestId('compatible-fetch-models').click()
  await modal.locator('input[value=beta]').uncheck()
  await modal.locator('input[value=new]').uncheck()
  await modal.getByRole('button', { name: '更新列表' }).click()
  await expect(modal).toContainText('移除 2 个模型')
  await expect(modal).toContainText('beta')
  await expect(modal).toContainText('new')
  await modal.getByRole('button', { name: '确认移除' }).click()
  await expect(toggle('beta')).toHaveCount(0)
  await expect(toggle('new')).toHaveCount(0)
  await expect(toggle('alpha')).toBeVisible()
  await page.locator('#config-save').click()
  await expect(page.locator('body')).toHaveAttribute('data-saved', /modelSelection/)
  const saved = JSON.parse((await page.locator('body').getAttribute('data-saved')) ?? '{}')
  expect(saved.removedModelIds).toEqual(['beta'])
  expect(saved.modelSelection).toHaveLength(11)
  const alpha = saved.models.find((model: { id: string }) => model.id === 'alpha')
  expect(alpha).toMatchObject({ inputUserOverride: false })
  expect(alpha).not.toHaveProperty('input')
  expect(saved).not.toHaveProperty('preserveModelSelection')
})
