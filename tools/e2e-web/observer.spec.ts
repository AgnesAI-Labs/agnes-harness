import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Page, TestInfo } from '@playwright/test'
import { expect, test } from './fixtures.js'
import { accessible, translated } from './quality.js'
import { chooseWorkspace, closeSettings, fresh, preferences, section, settings, turn } from './ui.js'

const evidence = async (page: Page, info: TestInfo, name: string) => {
  await page.getByTestId('observer-overview').scrollIntoViewIfNeeded()
  await info.attach(`${name}.png`, {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })
}
const tag = (page: Page, id: string) => page.getByTestId(id)

test('Observer owner loop: fresh home off, local usage on, a turn recorded and viewed, then off', async ({
  page,
  runtime,
}, info) => {
  test.setTimeout(180_000)
  const client = await runtime.connect()
  await preferences(page, 'en', 'light')
  await page.goto(runtime.url)
  await chooseWorkspace(page, runtime)
  await settings(page)
  await section(page, 'diagnostics')

  // A fresh home: the Observer and every channel are off, and nothing is on disk.
  await expect(tag(page, 'observer-overview')).toHaveAttribute('aria-busy', 'false')
  await expect(tag(page, 'observer-state')).toHaveAttribute('data-state', 'off')
  await expect(tag(page, 'observer-otlp-state')).toHaveAttribute('data-state', 'off')
  await expect(tag(page, 'observer-usage-state')).toHaveAttribute('data-state', 'off')
  await expect(tag(page, 'observer-usage-external')).toHaveAttribute('data-state', 'unavailable')
  await expect(tag(page, 'observer-trajectory-state')).toHaveAttribute('data-state', 'off')
  await expect(tag(page, 'observer-usage-toggle')).toBeDisabled()
  await expect(tag(page, 'observer-trajectory-toggle')).toHaveCount(0)
  expect(existsSync(join(runtime.home, 'observability', 'usage'))).toBe(false)
  await translated(page)
  await accessible(page, info, 'observer-fresh-en')
  await evidence(page, info, 'observer-fresh-en')

  // Setup is an explicit owner action and leaves every channel off.
  await tag(page, 'observer-setup').click()
  await expect(page.getByRole('dialog', { name: 'Set up Observer?' })).toContainText(
    'Every channel starts off.',
  )
  await tag(page, 'observer-setup-confirm').click()
  await expect(tag(page, 'observer-setup')).toHaveCount(0)
  await expect(tag(page, 'observer-usage-toggle')).toBeEnabled()
  await expect(tag(page, 'observer-state')).toHaveAttribute('data-state', 'off')
  // Production has no verified receiving service: trajectory sharing stays unavailable, never offered.
  await expect(tag(page, 'observer-trajectory-state')).toHaveAttribute('data-state', 'unavailable')
  await expect(tag(page, 'observer-trajectory')).toContainText(
    'No verified receiving service is configured, so nothing is shared.',
  )
  await expect(tag(page, 'observer-trajectory-toggle')).toHaveCount(0)

  // Local usage recording on: no destination, external sending stays gated.
  await tag(page, 'observer-usage-toggle').click()
  await expect(tag(page, 'observer-usage-toggle')).toHaveAttribute('aria-checked', 'true')
  await expect(tag(page, 'observer-usage-state')).toHaveAttribute('data-state', 'recording')
  await expect(tag(page, 'observer-state')).toHaveAttribute('data-state', 'on')
  await expect(tag(page, 'observer-usage-external')).toHaveAttribute('data-state', 'unavailable')
  const owner = await client.request('_agnes/v1/admin.observer.get', {})
  expect(owner).toMatchObject({ state: 'ready', channels: { usage: { enabled: true, state: 'local' } } })
  expect(owner.state === 'ready' && owner.channels.usage.destinationId).toBeFalsy()
  await evidence(page, info, 'observer-recording-en')

  // The conversation opened before recording was on is not recorded, even for a turn run now.
  await closeSettings(page)
  await fresh(page)
  await turn(page, 'Observer turn in an earlier session')
  const earlier = new URL(page.url()).searchParams.get('session')
  expect(earlier).toBeTruthy()
  await settings(page)
  await section(page, 'diagnostics')
  await tag(page, 'observer-usage-records').click()
  await expect(tag(page, 'observer-records-state')).toHaveAttribute('data-state', 'local.outOfScope')
  await expect(tag(page, 'observer-records-empty')).toBeVisible()
  await page.getByTestId('settings-subpage-back').click()

  // A session created while recording is on, with one real turn.
  await closeSettings(page)
  await fresh(page)
  await turn(page, 'Observer usage record check')
  const sessionId = new URL(page.url()).searchParams.get('session')
  if (!sessionId) throw new Error('The new conversation has no session')
  expect(sessionId).not.toBe(earlier)

  // The viewer shows that session's whole stored record, byte for byte what the daemon returns.
  await settings(page)
  await section(page, 'diagnostics')
  await expect(tag(page, 'observer-usage-records')).toBeVisible()
  await tag(page, 'observer-usage-records').click()
  const records = tag(page, 'observer-records')
  await expect(async () => {
    await tag(page, 'observer-records-refresh').click()
    await expect(records).toContainText('"schemaVersion"', { timeout: 2_000 })
    // While a pass materializes the session it reads as updating; then it is recorded.
    await expect(tag(page, 'observer-records-state')).toHaveAttribute('data-state', 'local.active', {
      timeout: 2_000,
    })
  }).toPass({ timeout: 60_000 })
  const shown = await records.evaluate((node) => node.textContent ?? '')
  const stored = await client.request('_agnes/v1/admin.observer.usagePage', {
    sessionId,
    limit: 100,
  })
  expect(stored.records.length).toBeGreaterThan(0)
  expect(shown).toBe(stored.records.join(''))
  expect(shown.endsWith('\n')).toBe(true)
  expect(shown).not.toContain('Observer usage record check')
  expect(existsSync(join(runtime.home, 'observability', 'usage'))).toBe(true)
  await translated(page)
  await accessible(page, info, 'observer-records-en')
  await info.attach('observer-records-en.png', {
    body: await page.screenshot({ fullPage: false }),
    contentType: 'image/png',
  })

  // Turning recording off returns every card to off; the stored records stay viewable.
  await page.getByTestId('settings-subpage-back').click()
  await tag(page, 'observer-usage-toggle').click()
  await expect(tag(page, 'observer-usage-toggle')).toHaveAttribute('aria-checked', 'false')
  await expect(tag(page, 'observer-usage-state')).toHaveAttribute('data-state', 'off')
  await expect(tag(page, 'observer-state')).toHaveAttribute('data-state', 'off')
  expect(await client.request('_agnes/v1/admin.observer.get', {})).toMatchObject({
    state: 'ready',
    channels: { usage: { enabled: false, state: 'denied' } },
  })
  await evidence(page, info, 'observer-off-en')
  await tag(page, 'observer-usage-records').click()
  await expect(tag(page, 'observer-records')).toHaveText(shown)
  await page.getByTestId('settings-subpage-back').click()

  // The same cards in Chinese.
  await closeSettings(page)
  await preferences(page, 'zh-CN', 'light')
  await page.reload()
  await settings(page, 'zh-CN')
  await section(page, 'diagnostics')
  await expect(tag(page, 'observer-usage')).toContainText('用量摘要')
  await expect(tag(page, 'observer-otlp')).toContainText('运维导出（OTLP）')
  await expect(tag(page, 'observer-trajectory')).toContainText('没有已验证的接收服务，不会共享任何内容。')
  await expect(tag(page, 'observer-state')).toHaveText('关闭')
  await translated(page)
  await accessible(page, info, 'observer-off-zh-CN')
  await evidence(page, info, 'observer-off-zh-CN')
})
