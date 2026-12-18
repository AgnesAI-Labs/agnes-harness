import { createServer, type Server } from 'node:http'
import { expect, test } from './fixtures.js'
import { chooseWorkspace, preferences, selectValue, settings } from './ui.js'

async function startMockGateway(): Promise<{
  url: string
  altUrl: string
  hits(): number
  altHits(): number
  close(): Promise<void>
}> {
  let modelHits = 0
  let altModelHits = 0
  const server: Server = createServer((req, res) => {
    if (req.url === '/v1/models' || req.url === '/a/v1/models') {
      if (req.url === '/v1/models') modelHits += 1
      else altModelHits += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: 'gpt-4o', object: 'model' },
            { id: 'deepseek-embed', object: 'model' },
            {
              id: 'deepseek-chat',
              object: 'model',
              ...(req.url === '/a/v1/models'
                ? { reasoning: true, reasoning_levels: ['low', 'high', 'max'] }
                : {}),
            },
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
    altUrl: `http://localhost:${address.port}/a/v1`,
    hits: () => modelHits,
    altHits: () => altModelHits,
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

    // 0-account welcome card opens the 3-tier provider picker wall (Agnes AI, DeepSeek, custom compatible endpoint) without a duplicate "more" tile.
    await page.locator('#config-add-account').click()
    const providerChoices = page.locator('#config-provider-choices')
    await expect(providerChoices.locator('[data-provider="agnes-ai"]')).toBeVisible()
    await expect(providerChoices.locator('[data-provider="deepseek"]')).toBeVisible()
    await expect(providerChoices.locator('[data-provider="openai-compatible"]')).toBeVisible()
    await expect(providerChoices.locator('[data-provider="more"]')).toHaveCount(0)

    // Pick DeepSeek, test BOTH 51-char and 55-char whitespace-wrapped relay keys -> trim cleanly and show 4 one-click gateway switchers.
    const syntheticRelay51 = ['sk-', 'TestRelayKey0123456789abcdefghijklmnopqrstuvwxyz'].join('')
    expect(syntheticRelay51.length).toBe(51)
    expect(syntheticRelay.length).toBe(55)
    await providerChoices.locator('[data-provider="deepseek"]').click()
    const keyInput = page.locator('#config-api-key')
    await expect(keyInput).toBeVisible()
    await keyInput.fill(`  ${syntheticRelay51}  `)
    await keyInput.blur()
    await expect(keyInput).toHaveValue(syntheticRelay51)
    const relayGuide = page.getByTestId('account-relay-guide')
    await expect(relayGuide).toBeVisible()

    // Test all 4 one-click switch CTAs preserving the key AND keeping each gateway preset title in the heading.
    await page.getByTestId('relay-switch-agnes-cn').click()
    await expect(keyInput).toHaveValue(syntheticRelay51)
    await expect(page.locator('#config-detail-title')).toContainText('Agnes AI 国内网关')
    await expect(page.locator('#config-provider-name')).toHaveText('Agnes AI 国内网关')

    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="deepseek"]').click()
    await keyInput.fill(`  ${syntheticRelay}  `)
    await keyInput.blur()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(relayGuide).toBeVisible()

    await page.getByTestId('relay-switch-agnes-intl').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-detail-title')).toContainText('Agnes AI 国际版')
    await expect(page.locator('#config-provider-name')).toHaveText('Agnes AI 国际版')

    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="deepseek"]').click()
    await expect(relayGuide).toBeVisible()
    await page.getByTestId('relay-switch-llm-sg').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-base-url')).toHaveValue('https://api.llm.sg/v1')
    await expect(page.locator('#config-detail-title')).toContainText('llm.sg')
    await expect(page.locator('#config-provider-name')).toHaveText('llm.sg')

    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="deepseek"]').click()
    await expect(relayGuide).toBeVisible()
    await page.getByTestId('relay-switch-custom').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-base-url')).toHaveValue('')

    // Return to DeepSeek and test breadcrumb return to welcome wall -> custom compatible preserves 55-char key with 0 cross-origin auto-probes.
    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="deepseek"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await page.getByTestId('settings-subpage-back').click()
    await expect(page.locator('#config-add-account')).toBeVisible()
    await page.locator('#config-add-account').click()
    await expect(providerChoices.locator('[data-provider="openai-compatible"]')).toBeVisible()
    await providerChoices.locator('[data-provider="openai-compatible"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-state')).toContainText('已保留')
    const baseUrl = page.locator('#config-base-url')
    await expect(baseUrl).toBeVisible()

    // Filling a trailing-dot reserved .invalid. URL keeps Save disabled; filling a valid new URL must NOT auto-probe.
    const saveButton = page.locator('#config-save')
    const manager = page.locator('#config-account-model-manager')
    await manager.getByTestId('account-add-model').click()
    await manager.locator('input[aria-label="模型 ID"]:not([readonly])').fill('deepseek-chat')
    await manager.getByRole('button', { name: '添加到列表', exact: true }).click()
    await expect(saveButton).toBeDisabled()
    await baseUrl.fill('https://local.endpoint.invalid./v1')
    await expect(saveButton).toBeDisabled()
    await baseUrl.fill('not-a-url')
    await expect(saveButton).toBeDisabled()

    // Going back via "换一个服务商" (#config-provider-change) through Agnes AI and llm.sg into custom compatible preserves the 55-char key without leaking llm.sg baseUrl.
    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="agnes-ai"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(page.locator('#config-state')).toContainText('已保留')
    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="preset:llm-sg"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(baseUrl).toHaveValue('https://api.llm.sg/v1')
    await page.locator('#config-provider-change').click()
    await page.locator('#config-provider-choices [data-provider="openai-compatible"]').click()
    await expect(keyInput).toHaveValue(syntheticRelay)
    await expect(baseUrl).toHaveValue('')
    await expect(page.locator('#config-state')).toContainText('已保留')

    // Valid reachable mock gateway probes models only on explicit discovery, skips deepseek-embed, and selects deepseek-chat.
    await baseUrl.fill(gateway.url)
    await page.waitForTimeout(1150)
    expect(gateway.hits()).toBe(0)
    await expect(page.locator('#config-state')).toContainText('已保留')
    const discovery = page.getByRole('dialog', { name: '选择模型', exact: true })
    await manager.getByTestId('compatible-fetch-models').click()
    await expect(discovery).toBeVisible()
    await discovery.getByRole('button', { name: '全选', exact: true }).click()
    await discovery.getByRole('button', { name: '更新列表', exact: true }).click()
    await expect(discovery).toBeHidden()
    await expect(page.locator('#config-model')).toHaveValue('deepseek-chat')
    expect(gateway.hits()).toBeGreaterThanOrEqual(1)
    await manager.locator('[data-model-id="deepseek-chat"] .account-model-toggle').click()
    await expect(
      manager.locator('[data-model-id="deepseek-chat"]').getByRole('switch', { name: '支持推理' }),
    ).not.toBeChecked()

    // After explicit discovery on Endpoint X, editing Base URL to a DIFFERENT origin Endpoint Y must NOT auto-probe.
    await baseUrl.fill(gateway.altUrl)
    await baseUrl.blur()
    await page.waitForTimeout(1250)
    expect(gateway.altHits()).toBe(0)
    await expect(page.locator('#config-state')).toContainText('已保留')

    // Explicit discovery on Endpoint Y authorizes Endpoint Y, imports reasoning levels, and unlocks Save.
    await manager.getByTestId('compatible-fetch-models').click()
    await expect(discovery).toBeVisible()
    await discovery.getByRole('button', { name: '全选', exact: true }).click()
    await discovery.getByRole('button', { name: '更新列表', exact: true }).click()
    await expect(discovery).toBeHidden()
    await expect(page.locator('#config-model')).toHaveValue('deepseek-chat')
    expect(gateway.altHits()).toBeGreaterThanOrEqual(1)
    const chatRow = manager.locator('[data-model-id="deepseek-chat"]')
    await chatRow.locator('.account-model-toggle').click()
    await expect(chatRow.getByRole('switch', { name: '支持推理' })).toBeChecked()
    const effortSelect = chatRow.locator('.model-editor-effort select')
    await expect(effortSelect.locator('option[value="medium"]')).toHaveCount(0)
    const effortId = await effortSelect.getAttribute('id')
    if (!effortId) throw new Error('Expected id on reasoning effort select')
    await selectValue(page, effortId, 'low')
    await expect(saveButton).toBeEnabled()
    await saveButton.click()
    const summary = page.getByTestId('accounts-primary-summary')
    await expect(summary).toHaveAttribute('data-state', 'ready')
    await expect(
      page.locator('.agnes-settings-group.config-account-list [data-testid="accounts-primary-summary"]'),
    ).toBeVisible()
    await expect(page.locator('.config-account[data-selected="true"]')).toHaveCount(0)

    // Reveal password in a second draft, save an unverified compatible endpoint, confirm unverified badge & mask reset.
    await page.locator('#config-add-account').click()
    await page.locator('#config-provider-choices [data-provider="openai-compatible"]').click()
    await page.locator('.account-key-field .account-input button').click()
    await expect(keyInput).toHaveAttribute('type', 'text')
    await baseUrl.fill('http://127.0.0.1:9/v1')
    await manager.getByTestId('account-add-model').click()
    await manager.locator('input[aria-label="模型 ID"]:not([readonly])').fill('deepseek-chat')
    await manager.getByRole('button', { name: '添加到列表', exact: true }).click()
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

    // Warm-reopening Settings and immediately entering a DeepSeek draft preserves the 55-char key across background refresh.
    await page.locator('#config-account-cancel').click()
    await page.locator('#config-close').click()
    await expect(page.locator('#config[open]')).toBeHidden()
    await page.locator('#settings').click()
    await page.locator('#model-settings').click()
    await page.locator('#config-add-account').click()
    await page.locator('#config-provider-choices [data-provider="deepseek"]').click()
    await keyInput.fill(syntheticRelay)
    await page.waitForTimeout(450)
    await expect(page.locator('#config-provider')).toHaveValue('deepseek')
    await expect(keyInput).toHaveValue(syntheticRelay)

    // A brand-new incognito browser context must still render the unverified compatible account honestly (never claiming "已连接") and dual-client revision conflict is surfaced cleanly.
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

      // Dual-client CONFIG_REVISION_CONFLICT: Client B bumps revision while Client A holds a stale draft.
      await freshRow.locator('.config-account-select').click()
      const client = await runtime.connect()
      const snap = await client.config.get()
      const verified = snap.accounts?.find((row) => row.baseUrl === gateway.altUrl)
      expect(verified?.models.find((model) => model.id === 'deepseek-chat')).toMatchObject({
        thinkingLevelMap: { low: 'low', high: 'high', max: 'max' },
        defaultSettings: { thinking: 'low' },
      })
      const targetAcct = snap.accounts?.find((row) => row.baseUrl.includes('127.0.0.1:9'))
      expect(targetAcct).toBeDefined()
      await client.config.save({
        providerId: targetAcct!.providerId,
        accountId: targetAcct!.accountId,
        label: 'Updated Elsewhere',
        baseUrl: targetAcct!.baseUrl,
        model: targetAcct!.model,
        models: [...targetAcct!.models],
        expectedRevision: snap.revision,
      })
      const freshName = freshPage.locator('#config-account-name')
      if (!(await freshName.isVisible())) {
        await freshPage.locator('#config-account-advanced > .agh-disclosure-summary').click()
      }
      await freshName.fill('Stale Draft Name')
      await freshPage.locator('#config-save').click()
      await expect(freshPage.locator('#config-error')).toContainText(/别处|冲突|重新/)
    } finally {
      await incognito.close()
    }
  } finally {
    await gateway.close()
  }
})
