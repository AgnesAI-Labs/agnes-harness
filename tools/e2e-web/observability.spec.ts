import { memoryCollector } from '@agnes/observability/testkit'
import { expect, test } from './fixtures.js'
import { accessible, translated } from './quality.js'
import { chooseWorkspace, expand, preferences, section, settings } from './ui.js'

test('OTLP settings save through Observer setup and report the unavailable connection test in both languages', async ({
  page,
  runtime,
  expectedBrowserErrors,
}, info) => {
  const collector = await memoryCollector()
  // Owner refusals the page reports: the unavailable connection test, and a save that met another
  // owner change still running (enabling export starts the Observer, whose first pass reconciles
  // the AGH_TELEMETRY_DISABLED override through the same owner queue).
  const refusals: Promise<unknown>[] = []
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/api/observability' && response.status() === 400)
      refusals.push(response.json().then((body) => body?.error?.data?.reason))
  })
  try {
    for (const locale of ['en', 'zh-CN']) {
      await preferences(page, locale, 'light')
      await page.goto(runtime.url)
      await chooseWorkspace(page, runtime, locale)
      await settings(page, locale)
      await section(page, 'diagnostics')
      // Export runs only under the owner's Observer policy: set it up once, with every channel off.
      await expect(page.getByTestId('observer-overview')).toHaveAttribute('aria-busy', 'false')
      if (await page.getByTestId('observer-setup').isVisible()) {
        await page.getByTestId('observer-setup').click()
        await page.getByTestId('observer-setup-confirm').click()
        await expect(page.getByTestId('observer-setup')).toHaveCount(0)
      }
      await expand(page.getByTestId('otlp-settings'))
      await expect(page.getByTestId('otlp-endpoint')).toBeEnabled()
      await page.getByTestId('otlp-endpoint').fill(collector.endpoint)
      await page.getByTestId('otlp-endpoint').blur()
      const enabled = page.getByTestId('otlp-enabled')
      if ((await enabled.getAttribute('aria-checked')) !== 'true') await enabled.click()
      await expect(enabled).toBeChecked()
      await page.locator('input[name="otlp-redaction"][value="content"]').click()
      await expect(page.getByTestId('otlp-privacy')).toBeVisible()
      await page.locator('input[name="otlp-redaction"][value="metadata"]').click()
      // The current editor accepts environment references, never raw header secrets.
      await page.getByTestId('otlp-header-name').fill('authorization')
      await page.getByTestId('otlp-header-env').fill('synthetic-plaintext')
      await page.getByTestId('otlp-header-add').click()
      await expect(page.getByTestId('otlp-header-env')).toHaveAttribute('aria-invalid', 'true')
      await expect(page.getByRole('alert')).not.toContainText('synthetic-plaintext')
      await expect(page.getByTestId('otlp-header')).toHaveCount(0)
      await page.getByTestId('otlp-header-env').fill('SYNTHETIC_OTLP_TOKEN')
      await page.getByTestId('otlp-header-add').click()
      await expect(page.getByTestId('otlp-header')).toContainText('env:SYNTHETIC_OTLP_TOKEN')
      await page.getByTestId('otlp-header').getByRole('button').click()
      await expect(page.getByTestId('otlp-header')).toHaveCount(0)
      const client = await runtime.connect()
      await expect
        .poll(async () => (await client.request('_agnes/v1/admin.observability', {})).settings)
        .toMatchObject({ enabled: true, endpoint: collector.endpoint, redaction: 'metadata' })
      // The removed header is gone; the daemon stores no empty header map.
      await expect
        .poll(async () => (await client.request('_agnes/v1/admin.observability', {})).settings.headers ?? {})
        .toEqual({})
      // The daemon owner has no synthetic probe: the page says so, and nothing reaches the collector.
      await expect(async () => {
        await page.getByTestId('otlp-test').click()
        await expect(page.getByTestId('otlp-notice')).toContainText(
          locale === 'en' ? 'Connection testing is not available' : '不支持连接测试',
          { timeout: 2_000 },
        )
      }).toPass({ timeout: 20_000 })
      expect(collector.requests).toEqual([])
      await expect(page.getByTestId('otlp-drops')).toContainText('0')
      await page.getByTestId('settings-subpage-back').click()
      // The operator export card shows the owner's effective state and the collector host.
      await expect(page.getByTestId('observer-otlp-state')).toHaveAttribute('data-state', 'on')
      await expect(page.getByTestId('observer-otlp-destination')).toHaveText(new URL(collector.endpoint).host)
      await expand(page.getByTestId('otlp-settings'))
      await translated(page)
      await accessible(page, info, `otlp-${locale}`)
      await page.locator('#config-close').click()
    }
    await page.goto(runtime.url)
    await chooseWorkspace(page, runtime, 'zh-CN')
    await settings(page, 'zh-CN')
    await section(page, 'diagnostics')
    await expand(page.getByTestId('otlp-settings'))
    await expect(page.getByTestId('otlp-enabled')).toBeChecked()
    await expect(page.getByTestId('otlp-endpoint')).toHaveValue(collector.endpoint)
    const reasons = await Promise.all(refusals)
    expect(reasons).toContain('observerPolicyUnavailable')
    for (const reason of reasons) {
      expect(['observerPolicyUnavailable', 'observerMutationPending']).toContain(reason)
      expectedBrowserErrors.push(
        'console: Failed to load resource: the server responded with a status of 400 (Bad Request)',
      )
    }
  } finally {
    await collector.close()
  }
})
