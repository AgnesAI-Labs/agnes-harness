import { expect, test } from './fixtures.js'
import { openWorkspace } from './ui.js'

test('a refused first send removes the preview and restores the draft for one retry', async ({
  page,
  runtime,
}) => {
  let refuse: (() => void) | undefined
  await page.routeWebSocket('**', (socket) => {
    const server = socket.connectToServer()
    socket.onMessage((raw) => {
      const { method, id } = JSON.parse(raw.toString())
      if (method !== 'session/new' || refuse) return server.send(raw)
      refuse = () =>
        socket.send(
          JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: 'Creation failed' } }),
        )
    })
  })
  await openWorkspace(page, runtime)
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  const draft = '请检查 <strong>这段文本</strong>'
  await composer.fill(draft)
  await page.locator('#send').click()
  const preview = page.getByTestId('pending-first-prompt')
  await expect(preview).toHaveText(draft)
  await expect(page.locator('#composer-hint')).toBeEmpty()
  await expect(composer).toHaveValue('')
  await expect.poll(() => Boolean(refuse)).toBe(true)
  refuse?.()
  await expect(composer).toHaveValue(draft)
  await expect(preview).toHaveCount(0)
  await expect(page.getByTestId('conversation-turn')).toHaveCount(0)
  await composer.press('Enter')
  const turns = page.getByTestId('conversation-turn')
  await expect(turns).toHaveCount(1)
  await expect(turns.locator('.turn-user')).toContainText(draft)
  await expect(preview).toHaveCount(0)
})

test('A session that takes longer than 30 s to create still opens and sends', async ({ page, runtime }) => {
  test.setTimeout(180_000)
  let slowed = false,
    heldResponses = 0
  await page.routeWebSocket(/.*/, (ws) => {
    const server = ws.connectToServer()
    const held = new Set<number | string>()
    ws.onMessage((message) => {
      try {
        const frame = JSON.parse(String(message)) as { id?: number | string; method?: string }
        // The first creation answers late, the way a loaded daemon assembling its host would.
        if (!slowed && frame.method === 'session/new' && frame.id !== undefined) {
          slowed = true
          held.add(frame.id)
        }
      } catch {
        /* Not JSON-RPC. */
      }
      server.send(message)
    })
    server.onMessage((message) => {
      try {
        const frame = JSON.parse(String(message)) as { id?: number | string; method?: string }
        // Only the response is held; a daemon request that happens to reuse the id passes through.
        if (frame.id !== undefined && frame.method === undefined && held.has(frame.id)) {
          held.delete(frame.id)
          heldResponses++
          setTimeout(() => ws.send(message), 40_000)
          return
        }
      } catch {
        /* Not JSON-RPC. */
      }
      ws.send(message)
    })
  })
  await openWorkspace(page, runtime)
  const composer = page.getByRole('textbox', { name: 'Task content', exact: true })
  await composer.fill('请生成一个扫雷游戏的 HTML')
  await composer.press('Enter')
  const preview = page.getByTestId('pending-first-prompt')
  await expect(preview).toBeVisible({ timeout: 2_000 })
  await expect(preview).toHaveText('请生成一个扫雷游戏的 HTML')
  await expect(page.locator('#send')).toHaveAttribute('data-mode', 'pending')
  const hint = page.locator('#composer-hint')
  await expect(hint).toBeEmpty()
  await expect(page.getByText(/Preparing session/)).toHaveCount(0)
  await expect(page.getByTestId('conversation-turn')).toHaveCount(0)
  await expect.poll(() => heldResponses).toBe(1)
  await expect(hint).toHaveText('Sending…')
  await expect(hint).toBeVisible()
  // Past the old 30 s budget the request is still pending, not failed.
  await page.waitForTimeout(32_000)
  await expect(page.getByText('timed out')).toHaveCount(0)
  await expect(page.getByTestId('conversation-turn').first()).toContainText('扫雷', { timeout: 30_000 })
  await expect(preview).toHaveCount(0)
  await expect(hint).not.toHaveText('Sending…')
  await expect(page.getByTestId('conversation-turn')).toHaveCount(1)
  await expect(page.locator('.session-row')).toHaveCount(1)
  expect(slowed).toBe(true)
})
