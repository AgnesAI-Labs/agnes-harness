import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { ConfigModel } from '@agnes/protocol'
import { expect, test } from './fixtures.js'
import { fresh, openWorkspace, turn } from './ui.js'

const PLANNER_MODEL: ConfigModel = {
  id: 'planner-pro',
  name: 'Planner Pro',
  contextWindow: 256_000,
  maxTokens: 32_768,
  thinkingEfforts: {
    off: 'none',
    minimal: 'minimal',
    low: 'low',
    medium: 'medium',
    high: 'high',
    xhigh: 'xhigh',
    max: 'max',
  },
}

const WORKER_MODEL: ConfigModel = {
  id: 'worker-fast',
  name: 'Worker Fast',
  contextWindow: 128_000,
  maxTokens: 16_384,
  thinkingEfforts: {
    low: 'low',
    medium: 'medium',
    high: 'high',
  },
}

async function startMultiModelFixture(reply: string) {
  const apiKey = randomBytes(24).toString('hex')
  const allowed = new Set([PLANNER_MODEL.id, WORKER_MODEL.id])
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${apiKey}`) {
      response
        .writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: '401 unauthorized', type: 'authentication_error' } }))
      return
    }
    if (request.method === 'GET' && request.url === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          object: 'list',
          data: [
            { id: PLANNER_MODEL.id, object: 'model' },
            { id: WORKER_MODEL.id, object: 'model' },
          ],
        }),
      )
      return
    }
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string }
    if (!body.model || !allowed.has(body.model)) {
      response.writeHead(400).end('unexpected model')
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    const event = { id: 'fusion-fixture', object: 'chat.completion.chunk', created: 0, model: body.model }
    response.write(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: { role: 'assistant', content: `${reply} (${body.model})` }, finish_reason: null }] })}\n\n`,
    )
    response.end(
      `data: ${JSON.stringify({ ...event, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 } })}\n\ndata: [DONE]\n\n`,
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Fusion fixture failed to bind')
  return {
    apiKey,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

test('Fusion draft disclosure, 8-tick slider layout at 360px, and Route 1 container lock', async ({
  page,
  runtime,
}) => {
  test.setTimeout(120_000)
  const client = await runtime.connect()
  const provider = await startMultiModelFixture('FUSION_ROUTE1_TURN1_OK')
  try {
    // 1. With fewer than 2 distinct models, the Fusion row is disabled with a single-source tooltip.
    await client.config.save({
      providerId: 'openai-compatible',
      accountId: 'fusion-fixture',
      label: 'Fusion loopback',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: PLANNER_MODEL.id,
      models: [PLANNER_MODEL],
      modelSelection: [PLANNER_MODEL.id],
      makeDefault: true,
      expectedRevision: (await client.config.get()).revision,
    })
    await openWorkspace(page, runtime)
    await page.addLocatorHandler(page.getByTestId('doctor-notice'), async () => {
      await page.getByTestId('doctor-notice').locator('button').last().click()
    })
    await page.locator('#model').click()
    const toggle = page.getByTestId('fusion-toggle')
    const row = page.locator('#model-picker-popover .fusion-row')
    await expect(toggle).toBeVisible()
    await expect(toggle).toBeDisabled()
    await expect(row).not.toHaveAttribute('title')
    await expect(page.locator('#fusion-models')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.locator('#model-picker-popover')).toBeHidden()

    // 2. With 2+ distinct models, first click on Fusion activates and inline auto-expands #fusion-models.
    await client.config.save({
      providerId: 'openai-compatible',
      accountId: 'fusion-fixture',
      label: 'Fusion loopback',
      baseUrl: provider.baseUrl,
      apiKey: provider.apiKey,
      model: PLANNER_MODEL.id,
      models: [PLANNER_MODEL, WORKER_MODEL],
      modelSelection: [PLANNER_MODEL.id, WORKER_MODEL.id],
      makeDefault: true,
      expectedRevision: (await client.config.get()).revision,
    })
    await fresh(page)
    await page.locator('#model').click()
    await expect(toggle).toBeEnabled()
    await toggle.click()
    const details = page.locator('#fusion-models')
    await expect(details).toBeVisible()
    await expect(page.locator('#model-picker-popover #fusion-models')).toHaveCount(1)
    await expect(page.locator('#model-picker-popover .fusion-role')).toHaveCount(2)

    // 3. Planner (8 ticks: Auto..Max) & Worker SteppedSlider click and keyboard navigation.
    const plannerSlider = page.getByTestId('fusion-planner-thinking')
    const plannerLabels = plannerSlider.locator('.agh-stepped-slider-label')
    await expect(plannerLabels).toHaveCount(8)
    await page.getByTestId('fusion-planner-thinking-step-high').click()
    await expect(page.getByTestId('fusion-planner-thinking-value')).toHaveText('High')
    const plannerRange = plannerSlider.getByRole('slider')
    await plannerRange.focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('fusion-planner-thinking-value')).toHaveText('Very high')
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('fusion-planner-thinking-value')).toHaveText('High')

    const workerSlider = page.getByTestId('fusion-worker-thinking')
    await page.getByTestId('fusion-worker-thinking-step-low').click()
    await expect(page.getByTestId('fusion-worker-thinking-value')).toHaveText('Low')
    await workerSlider.getByRole('slider').focus()
    await page.keyboard.press('ArrowRight')
    await expect(page.getByTestId('fusion-worker-thinking-value')).toHaveText('Medium')

    // 4. At 360px narrow viewport, controls span full width and all 8 tick labels have zero overlap.
    await page.setViewportSize({ width: 360, height: 780 })
    if (!(await details.isVisible())) {
      await page.locator('#model').click()
      if (!(await details.isVisible())) await toggle.click()
    }
    await expect(details).toBeVisible()
    await expect(details).toHaveAttribute('aria-busy', 'false')
    const noOverflow = await details.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)
    expect(noOverflow).toBe(true)
    const boxes = await plannerLabels.evaluateAll((nodes) =>
      nodes.map((node) => {
        const rect = node.getBoundingClientRect()
        return { text: node.textContent?.trim() ?? '', left: rect.left, right: rect.right, width: rect.width }
      }),
    )
    expect(boxes).toHaveLength(8)
    for (let i = 0; i < boxes.length; i++) {
      expect(boxes[i]!.width, `tick ${boxes[i]!.text} must have positive width`).toBeGreaterThan(0)
      if (i > 0) {
        expect(
          boxes[i - 1]!.right,
          `tick ${boxes[i - 1]!.text} (${boxes[i - 1]!.right}) overlapped ${boxes[i]!.text} (${boxes[i]!.left})`,
        ).toBeLessThanOrEqual(boxes[i]!.left + 0.5)
      }
    }
    await page.setViewportSize({ width: 1280, height: 900 })
    if (await page.getByTestId('fusion-done').isVisible()) {
      await page.getByTestId('fusion-done').click()
    }

    // 5. Sending Turn 1 transitions cleanly to LockedFusionPicker without reverting to draft toggle.
    let sawSingleModelRevert = false
    const watch = setInterval(() => {
      void page
        .locator('#model')
        .getAttribute('data-fusion')
        .then((attr) => {
          if (attr === null) sawSingleModelRevert = true
        })
        .catch(() => undefined)
    }, 40)
    try {
      await turn(page, 'Verify Route 1 Fusion container lock on Turn 1')
    } finally {
      clearInterval(watch)
    }
    expect(sawSingleModelRevert).toBe(false)
    await expect(page.getByTestId('conversation-turn').last()).toContainText('FUSION_ROUTE1_TURN1_OK')
    const locked = page.getByTestId('fusion-locked')
    await expect(locked).toBeVisible()
    await expect(locked).toHaveAttribute('data-fusion', 'locked')
    await locked.click()
    const lockedDetails = page.getByTestId('fusion-locked-details')
    await expect(lockedDetails).toBeVisible()
    await expect(lockedDetails.locator('.fusion-role')).toHaveCount(2)
    await expect(page.getByTestId('fusion-toggle')).toHaveCount(0)
    await expect(page.getByTestId('fusion-planner-thinking')).toHaveCount(0)
    await page.keyboard.press('Escape')

    // 6. Leaving Fusion in a new draft starts an ordinary single-model session without live Fusion toggle.
    await fresh(page)
    await page.locator('#model').click()
    await expect(row).toHaveAttribute('data-selected', 'true')
    await toggle.click()
    await expect(page.locator('#fusion-models')).toBeVisible()
    await page.getByTestId('fusion-leave').click()
    await expect(row).toHaveAttribute('data-selected', 'false')
    await page.keyboard.press('Escape')
    await turn(page, 'Ordinary single-model live session')
    await page.locator('#model').click()
    await expect(page.locator('#model-picker-popover')).toBeVisible()
    await expect(page.getByTestId('fusion-toggle')).toHaveCount(0)
    await expect(page.getByTestId('fusion-locked')).toHaveCount(0)
  } finally {
    await provider.close()
  }
})
