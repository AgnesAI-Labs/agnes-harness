import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { inCssLayer, readWebStyleSource, readWebUiStyleSource } from '../../../tools/web-style-source.mjs'

test('anchors the workspace and permission popovers on the shared surface', async ({ page }) => {
  const web = resolve(import.meta.dirname, '..')
  const ui = resolve(web, '../web-ui')
  const vendor = createRequire(resolve(ui, 'package.json')).resolve('antd/dist/antd.css')
  const fixture = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: web,
      contents: `
        import { PermissionPickerControl } from '@agnes/web-admin/permission-picker'
        import { Button, createRegionRenderer, Icon, IconButton, Tooltip } from '@agnes/web-ui'
        import { ModelPickerControl } from './src/model-picker'
        import { SessionSearchButton } from './src/regions/session-tools'
        import { WorkspacePickerControl } from './src/workspace-picker-control'
        import { zhT } from './test/helpers/locale'
        const rows = ['Project', 'Desktop', 'Documents'].map(name => ({
          name, path: '/work/' + name, available: true, lastUsedAt: null, sessionCount: 0,
        }))
        const workspace = {
          label: 'Project', root: rows[0].path, title: rows[0].path, disabled: false, clearable: true,
          choices: rows,
        }
        const root = createRegionRenderer(document.querySelector('.composer-meta-start'))
        root.render(<>
          <WorkspacePickerControl workspace={workspace} hidden={false} t={zhT} onWorkspace={() => {}} onSelect={() => {}} />
          <div className="composer-controls" id="composer">
            <Tooltip title="上传文件">
              <Button id="composer-attach" appearance="ghost" aria-label="上传文件"><Icon name="plus" /></Button>
            </Tooltip>
            <PermissionPickerControl state={{selected:'view', pending:false, disabled:false}} onSelect={async () => true} onError={console.error} />
            <ModelPickerControl t={zhT}
              state={{accessibleName:'当前会话模型：demo-model', label:'demo-model', pending:false,
                disabled:false, options:[{id:'demo-model', label:'demo-model', route:'demo'}]}}
              onSelect={async () => true} onError={console.error} />
          </div>
        </>)
        root.flush()
        const sidebar = createRegionRenderer(document.querySelector('.sidebar'))
        sidebar.render(<>
          <div className="sidebar-head">
            <IconButton id="sidebar-close" className="sidebar-close" name="nav-panel" label="收起侧栏" />
          </div>
          <SessionSearchButton t={zhT} />
        </>)
        sidebar.flush()
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  await page.setContent(
    '<!doctype html><html lang="zh-CN" data-agnes-input="pointer"><body><aside class="sidebar"></aside><div class="composer-meta" style="position:fixed;left:16px;bottom:100px"><div class="composer-meta-start"></div></div></body></html>',
  )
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

  for (const id of ['session-search', 'sidebar-close']) {
    const button = page.locator(`#${id}`)
    await button.hover()
    const hint = page.getByRole('tooltip')
    await expect(hint).toHaveText((await button.getAttribute('aria-label'))!)
    const surface = page.locator('.agh-tooltip:visible .ant-tooltip-container')
    await expect(surface).toHaveCSS('background-color', 'rgb(31, 35, 41)')
    await expect(surface).toHaveCSS('border-radius', '8px')
    await expect(surface).toHaveCSS('box-shadow', 'none')
    await expect(page.locator('.agh-tooltip:visible .ant-tooltip-arrow')).toHaveCSS(
      '--ant-tooltip-arrow-background-color',
      '#1f2329',
    )
    await expect(button).toHaveCSS('background-color', 'rgba(103, 109, 131, 0.12)')
    const box = await button.boundingBox()
    const tooltip = await surface.boundingBox()
    if (!box || !tooltip) throw new Error('Missing sidebar tooltip geometry')
    expect(Math.abs(tooltip.x + tooltip.width / 2 - box.x - box.width / 2)).toBeLessThanOrEqual(2)
    expect(
      Math.min(Math.abs(tooltip.y - box.y - box.height), Math.abs(box.y - tooltip.y - tooltip.height)),
    ).toBeLessThanOrEqual(16)
    await page.mouse.move(700, 200)
    await expect(hint).toBeHidden()
  }

  for (const id of ['composer-attach', 'composer-permission', 'model']) {
    const button = page.locator(`#${id}`)
    await button.hover()
    const hint = page.getByRole('tooltip')
    await expect(hint).toBeVisible()
    const surface = page.locator('.agh-tooltip:visible .ant-tooltip-container')
    await expect(surface).toHaveCSS('height', '36px')
    const hover = await button.evaluate((element) => {
      const style = getComputedStyle(element, '::before')
      return {
        height: style.height,
        width: style.width,
        radius: style.borderRadius,
        fill: style.backgroundColor,
      }
    })
    expect(hover).toMatchObject({ height: '40px', radius: '12px', fill: 'rgba(103, 109, 131, 0.12)' })
    if (id === 'composer-attach') expect(hover.width).toBe('40px')
    await page.mouse.move(700, 200)
    await expect(hint).toBeHidden()
  }

  for (const width of [1080, 390]) {
    await page.setViewportSize({ width, height: 760 })
    const workspace = page.locator('#composer-workspace')
    const anchor = await workspace.boundingBox()
    await workspace.hover()
    await expect(page.getByRole('tooltip')).toHaveText('/work/Project')
    await expect(workspace).toHaveCSS('border-radius', '12px')
    if (width === 390) await workspace.press('Enter')
    else await workspace.click()
    const popup = page.getByRole('dialog', { name: '选择工作区', exact: true })
    await expect(popup.getByRole('searchbox')).toBeFocused()
    const surface = page.locator('.workspace-picker-surface:visible')
    await expect(surface.locator('.ant-popover-container')).toHaveCSS('width', '242px')
    await expect(surface).toHaveCSS('animation-name', 'none')
    const box = await popup.boundingBox()
    if (!box || !anchor) throw new Error('Missing picker geometry')
    expect(box.y + box.height).toBeLessThanOrEqual(anchor.y)
    expect(box.x + box.width).toBeLessThanOrEqual(width)
    expect(await workspace.boundingBox()).toEqual(anchor)
    await page.keyboard.press('Escape')
    await expect(popup).toBeHidden()
    await expect(workspace).toBeFocused()

    const permission = page.locator('#composer-permission')
    const permissionAnchor = await permission.boundingBox()
    await permission.hover()
    const triggerHint = page.locator('.composer-permission-tooltip:visible')
    await expect(triggerHint).toHaveText(
      (await permission.locator('[data-permission-label]').innerText()).trim(),
    )
    const hintSurface = triggerHint.locator('.ant-tooltip-container')
    await expect(hintSurface).toHaveCSS('background-color', 'rgb(31, 35, 41)')
    await expect(hintSurface).toHaveCSS('color', 'rgb(255, 255, 255)')
    await expect(hintSurface).toHaveCSS('border-radius', '8px')
    expect(await permission.evaluate((button) => getComputedStyle(button, '::before').backgroundColor)).toBe(
      'rgba(103, 109, 131, 0.12)',
    )
    expect(await permission.evaluate((button) => getComputedStyle(button, '::before').borderRadius)).toBe(
      '12px',
    )
    await permission.click()
    await expect(triggerHint).toBeHidden()
    const permissionSurface = page.locator('.permission-picker-surface:visible .ant-popover-container')
    await expect(permissionSurface).toHaveCSS('border-radius', '16px')
    await expect(permissionSurface).toHaveCSS('padding', '9px')
    if (await page.evaluate(() => CSS.supports('corner-shape', 'round'))) {
      await expect(permissionSurface).toHaveCSS('corner-shape', /^(round|superellipse\(1\))$/)
    }
    await expect(page.locator('.permission-picker-surface:visible')).toHaveCSS('filter', 'none')
    await expect(permissionSurface.locator('.permission-picker-title')).toBeVisible()
    const currentPermission = permissionSurface.getByRole('option', { selected: true })
    await expect(currentPermission).toHaveCSS('height', '40px')
    if (width === 1080) {
      const box = await permissionSurface.boundingBox()
      if (!box || !permissionAnchor) throw new Error('Missing permission picker geometry')
      expect(Math.abs(box.x - permissionAnchor.x)).toBeLessThanOrEqual(1)
      expect(Math.abs(permissionAnchor.y - (box.y + box.height) - 4)).toBeLessThanOrEqual(1)
      const workspacePermission = permissionSurface.locator('[data-permission="workspace"]')
      await workspacePermission.hover()
      const hint = page.locator('.composer-picker-tooltip:visible')
      await expect(hint).toContainText('文件工具可改工作区')
      await expect(hint).toHaveClass(/ant-tooltip-placement-right/)
      const row = await workspacePermission.boundingBox()
      const tooltip = await hint.boundingBox()
      if (!row || !tooltip) throw new Error('Missing permission tooltip geometry')
      expect(tooltip.x).toBeGreaterThanOrEqual(row.x + row.width - 1)
    }
    await page.keyboard.press('Escape')
    await expect(permissionSurface).toBeHidden()
  }
})
