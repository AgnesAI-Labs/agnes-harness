import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { expect, test } from './fixtures.js'
import { chooseWorkspace, preferences } from './ui.js'

async function startMultiModelFixture() {
  const token = randomBytes(24).toString('hex')
  const seenModels: string[] = []
  const models = [
    {
      id: 'gpt-5.4',
      name: 'GPT-5.4 Planner',
      thinkingEfforts: {
        off: 'none',
        minimal: 'minimal',
        low: 'low',
        medium: 'medium',
        high: 'high',
        xhigh: 'xhigh',
        max: 'max',
      },
      defaultSettings: { thinking: 'high' as const },
      contextWindow: 200000,
      maxTokens: 16384,
    },
    {
      id: 'gpt-5.4-mini',
      name: 'GPT-5.4 Mini Worker',
      thinkingEfforts: { low: 'low', medium: 'medium', high: 'high' },
      defaultSettings: { thinking: 'medium' as const },
      contextWindow: 128000,
      maxTokens: 8192,
    },
  ]
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'unauthorized' } }))
      return
    }
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: models.map(({ id }) => ({ id, object: 'model' })) }))
      return
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model?: string
        tools?: unknown[]
      }
      const modelId = body.model ?? 'unknown'
      if (Array.isArray(body.tools) && body.tools.length > 0) seenModels.push(modelId)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = {
        id: `fusion-e2e-${seenModels.length}`,
        object: 'chat.completion.chunk',
        created: 0,
        model: modelId,
      }
      res.write(
        `data: ${JSON.stringify({
          ...chunk,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: `FUSION_REPLY_${modelId}` },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      )
      res.end(
        `data: ${JSON.stringify({
          ...chunk,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        })}\n\ndata: [DONE]\n\n`,
      )
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Loopback provider failed to bind')
  return {
    token,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    models,
    seenModels,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  }
}

test('Fusion picker enforces <2-model gate, auto-expands inline, avoids 360px 8-tick overlap, and switches live', async ({
  page,
  runtime,
}) => {
  test.setTimeout(120_000)
  const provider = await startMultiModelFixture()
  try {
    const client = await runtime.connect()
    // 1. Start with a single model configured: Fusion row must be disabled with single-source tooltip.
    await client.config.save({
      providerId: 'openai-compatible',
      accountId: 'fusion-acct',
      label: 'Fusion Loopback',
      baseUrl: provider.baseUrl,
      apiKey: provider.token,
      model: provider.models[0]!.id,
      models: [provider.models[0]!],
      modelSelection: [provider.models[0]!.id],
      makeDefault: true,
      expectedRevision: (await client.config.get()).revision,
    })

    await page.setViewportSize({ width: 1280, height: 900 })
    await preferences(page, 'en', 'light')
    await page.goto(runtime.url)
    await chooseWorkspace(page, runtime, 'en')

    await page.locator('#model').click()
    const fusionRow = page.locator('#model-picker-popover .fusion-row')
    const fusionToggle = page.getByTestId('fusion-toggle')
    await expect(fusionRow).toHaveAttribute('data-disabled', 'true')
    await expect(fusionToggle).toBeDisabled()
    await expect(fusionRow.locator('.fusion-row-pair')).toHaveText('Requires at least 2 distinct models')
    expect(await fusionRow.getAttribute('title')).toBeNull()
    expect(await fusionToggle.getAttribute('title')).toBeNull()
    await expect(fusionRow.locator('.agh-tooltip-anchor')).toHaveAttribute(
      'aria-label',
      /Requires at least 2 distinct models/,
    )
    await page.keyboard.press('Escape')

    // 2. Add a second distinct model: first click on Fusion enables it and immediately auto-expands inline.
    await client.config.save({
      providerId: 'openai-compatible',
      accountId: 'fusion-acct',
      label: 'Fusion Loopback',
      baseUrl: provider.baseUrl,
      model: provider.models[0]!.id,
      models: [...provider.models],
      modelSelection: provider.models.map((entry) => entry.id),
      makeDefault: true,
      expectedRevision: (await client.config.get()).revision,
    })
    await page.reload()
    await expect(page.locator('#model')).toBeEnabled()
    await page.locator('#model').click()
    await expect(fusionToggle).toBeEnabled()
    await fusionToggle.click()

    const details = page.locator('#fusion-models')
    await expect(details).toBeVisible()
    await expect(page.locator('#model-picker-popover .model-picker-session')).toHaveCount(0)
    await expect(page.locator('#model')).toHaveAttribute('data-fusion', 'draft')

    // 3. SteppedThinkingSlider keyboard adjustment + 360px narrow viewport 8-tick zero-overlap check.
    const plannerSlider = page.getByTestId('fusion-planner-thinking').locator('input[type="range"]')
    const workerSlider = page.getByTestId('fusion-worker-thinking').locator('input[type="range"]')
    await plannerSlider.focus()
    await page.keyboard.press('End')
    await expect(page.getByTestId('fusion-planner-thinking-value')).toContainText(/Max/i)
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('fusion-planner-thinking-value')).toContainText(/Very high/i)

    await workerSlider.focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('fusion-worker-thinking-value')).toContainText(/Low/i)

    await page.getByTestId('fusion-done').click()
    await expect(page.locator('#model-picker-popover')).toBeHidden()
    await page.setViewportSize({ width: 360, height: 780 })
    await page.locator('#model').click()
    await page.getByTestId('fusion-configure').click()
    await expect(details).toBeVisible()
    const overlaps = await details.evaluate((root) => {
      const labels = Array.from(
        root.querySelectorAll<HTMLElement>('#fusion-role-planner .agh-stepped-slider-label'),
      )
      const boxes = labels.map((el) => ({ text: el.textContent ?? '', rect: el.getBoundingClientRect() }))
      const collisions: string[] = []
      for (let i = 0; i + 1 < boxes.length; i++) {
        const left = boxes[i]!
        const right = boxes[i + 1]!
        if (left.rect.right > right.rect.left + 0.5) {
          collisions.push(
            `${left.text}(${left.rect.right.toFixed(1)})>${right.text}(${right.rect.left.toFixed(1)})`,
          )
        }
      }
      return { count: boxes.length, collisions }
    })
    expect(overlaps.count).toBe(8)
    expect(overlaps.collisions).toEqual([])
    await page.getByTestId('fusion-done').click()
    await expect(page.locator('#model-picker-popover')).toBeHidden()

    // 4. Send Turn 1 in Fusion, adjust live slider smoothly without disable/focus loss, exit to single model, and re-enter Fusion live.
    await page.setViewportSize({ width: 1280, height: 900 })
    const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
    await composer.fill('Run first Fusion turn')
    await expect(page.locator('#send')).toBeEnabled()
    await composer.press('Enter')
    await expect(page.getByTestId('conversation-turn').first()).toContainText('FUSION_REPLY_gpt-5.4')
    await expect(page.getByTestId('conversation-turn').first()).toHaveAttribute('data-status', 'completed')

    // Live session slider repeat keeps focus and never disables input[type="range"].
    const runtimeNotice = page.getByRole('button', { name: 'Dismiss runtime notice', exact: true })
    if (await runtimeNotice.isVisible()) await runtimeNotice.click()
    await page.locator('#model').click()
    await page.getByTestId('fusion-configure').click()
    await expect(details).toBeVisible()
    const livePlannerSlider = page.getByTestId('fusion-planner-thinking').locator('input[type="range"]')
    await livePlannerSlider.focus()
    await page.keyboard.press('Home')
    await page.keyboard.press('ArrowRight')
    await page.keyboard.press('ArrowRight')
    await expect(livePlannerSlider).toBeEnabled()
    await expect(livePlannerSlider).toBeFocused()
    await expect(page.getByTestId('fusion-planner-thinking-value')).toContainText(/Minimal/i)

    // Exit live Fusion back to single model.
    await page.getByTestId('fusion-leave').click()
    await expect(page.locator('#model')).not.toHaveAttribute('data-fusion')
    await page.keyboard.press('Escape')
    await expect(page.locator('#model-picker-popover')).toBeHidden()

    await composer.fill('Run single-model turn after leaving Fusion')
    await expect(page.locator('#send')).toBeEnabled()
    await composer.press('Enter')
    await expect(page.getByTestId('conversation-turn').nth(1)).toContainText('FUSION_REPLY_')
    await expect(page.getByTestId('conversation-turn').nth(1)).toHaveAttribute('data-status', 'completed')

    // Re-enter Fusion live on the same session and verify inline auto-expand + Turn 3 completion.
    await page.locator('#model').click()
    await expect(page.getByTestId('fusion-toggle')).toBeEnabled()
    await page.getByTestId('fusion-toggle').click()
    await expect(details).toBeVisible()
    await expect(page.locator('#model')).toHaveAttribute('data-fusion', 'draft')
    await page.getByTestId('fusion-done').click()
    await expect(page.locator('#model-picker-popover')).toBeHidden()

    await composer.fill('Run re-entered Fusion turn')
    await expect(page.locator('#send')).toBeEnabled()
    await composer.press('Enter')
    await expect(page.getByTestId('conversation-turn').nth(2)).toContainText('FUSION_REPLY_gpt-5.4')
    await expect(page.getByTestId('conversation-turn').nth(2)).toHaveAttribute('data-status', 'completed')
  } finally {
    await provider.close()
  }
})
