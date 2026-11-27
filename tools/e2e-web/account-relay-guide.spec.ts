import { createServer, type Server } from 'node:http'
import { expect, test } from './fixtures.js'
import { chooseWorkspace, preferences, settings } from './ui.js'

async function startMockGateway(): Promise<{ url: string; close(): Promise<void> }> {
  const server: Server = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-4o', object: 'model' },
            { id: 'deepseek-embed', object: 'model' },
            { id: 'deepseek-chat', object: 'model' },
          ],
        }),
      )
      return
    }
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Mock gateway did not bind')
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

test('models and accounts relay guidance, draft preservation, endpoint validation and honest unverified state', async ({
  page,
  browser,
  runtime,
}) => {
  const gateway = await startMockGateway()
  const syntheticRelay = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyzABCD'].join('')
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await preferences(page, 'zh-CN', 'dark')
    await page.goto(runtime.url)
    await chooseWorkspace(page, runtime, 'zh-CN')
    await settings(page, 'zh-CN')
    await page.locator('#model-settings').click()

    // 0-account welcome wall renders all 3 tiers including Agnes AI, DeepSeek, and custom compatible endpoint.
    const accountsHost = page.locator('#config-accounts')
    await expect(accountsHost.locator('[data-provider="agnes-ai"]')).toBeVisible()
    await expect(accountsHost.locator('[data-provider="deepseek"]')).toBeVisible()
    await expect(accountsHost.locator('[data-provider="openai-compatible"]')).toBeVisible()

    // Pick DeepSeek, paste a whitespace-wrapped relay key -> trims key and displays relay guide card.
    await accountsHost.locator('[data-provider="deepseek"]').click()
    const keyInput = page.locator('#config-api-key')
    await expect(keyInput).toBeVisible()
    await keyInput.fill(`  ${syntheticRelay}  `)
    await keyInput.blur()
    await expect(keyInput).toHaveValue(syntheticRelay)
    const relayGuide = page.getByTestId('account-relay-guide')
    await expect(relayGuide).toBeVisible()
    await expect(page.getByTestId('relay-switch-agnes-cn')).toBeVisible()
    await expect(page.getByTestId('relay-switch-custom')).toBeVisible()

    // Switch to custom compatible gateway: key is preserved and base URL is focused.
    await page.getByTestId('relay-switch-custom').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    const baseUrl = page.locator('#config-base-url')
    await expect(baseUrl).toBeVisible()

    // Going back via "换一个服务商" (#config-provider-change) through Agnes AI and into custom compatible preserves the 55-char key and keeps state honest without cross-origin auto-probing.
    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="agnes-ai"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-state')).toContainText('已保留')
    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="openai-compatible"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-state')).toContainText('已保留')

    // Empty and malformed compatible URLs keep Save locked even after picking a quick-add model pill.
    const saveButton = page.locator('#config-save')
    await page.getByTestId('compatible-quick-model-deepseek-chat').click()
    await expect(saveButton).toBeDisabled()
    await baseUrl.fill('not-a-url')
    await expect(saveButton).toBeDisabled()

    // Valid reachable mock gateway probes models, skips deepseek-embed, auto-picks deepseek-chat, and unlocks Save.
    await baseUrl.fill(gateway.url)
    await page.locator('#config-test').click()
    await expect(page.locator('#config-model')).toHaveValue('deepseek-chat')
    await expect(saveButton).toBeEnabled()
    await saveButton.click()
    await expect(page.getByTestId('accounts-primary-summary')).toHaveAttribute('data-state', 'ready')

    // Reveal password in a second draft, save an unverified compatible endpoint, confirm unverified badge & mask reset.
    await page.locator('#config-add-account').click()
    await page.locator('#config-provider-choices [data-provider="openai-compatible"]').click()
    await page.locator('.account-key-field .account-input button').click()
    await expect(keyInput).toHaveAttribute('type', 'text')
    await baseUrl.fill('http://127.0.0.1:9/v1')
    await page.getByTestId('compatible-quick-model-deepseek-chat').click()
    await expect(saveButton).toBeEnabled()
    await saveButton.click()
    await expect(page.locator('#config-accounts')).toBeVisible()
    const unverifiedRow = page.locator('.config-account', { hasText: '127.0.0.1:9' })
    await expect(unverifiedRow).toBeVisible()
    await expect(unverifiedRow).toHaveAttribute('data-status', 'unverified')
    await expect(unverifiedRow.locator('.agnes-settings-logo')).toHaveText('GW')
    await expect(unverifiedRow.locator('.agh-tag[data-tone="warn"]')).toContainText('待验证')

    // Opening a new draft resets the password field back to masked type="password".
    await page.locator('#config-add-account').click()
    await page.locator('#config-provider-choices [data-provider="deepseek"]').click()
    await expect(keyInput).toHaveAttribute('type', 'password')

    // A brand-new incognito browser context must still render the unverified compatible account honestly (never claiming "已连接").
    const incognito = await browser.newContext({ viewport: { width: 1440, height: 900 } })
    try {
      const freshPage = await incognito.newPage()
      await preferences(freshPage, 'zh-CN', 'dark')
      await freshPage.goto(runtime.url)
      await settings(freshPage, 'zh-CN')
      await freshPage.locator('#model-settings').click()
      const freshRow = freshPage.locator('.config-account', { hasText: '127.0.0.1:9' })
      await expect(freshRow).toBeVisible()
      await expect(freshRow).toHaveAttribute('data-status', 'unverified')
      await expect(freshRow.locator('.agh-tag[data-tone="warn"]')).toContainText('待验证')
    } finally {
      await incognito.close()
    }
  } finally {
    await gateway.close()
  }
})
